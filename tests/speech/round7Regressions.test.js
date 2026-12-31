// @vitest-environment node
/**
 * tests/speech/round7Regressions.test.js — focused Round 7/8 regressions:
 *   - diagnostics error detail strips POSIX/Windows (incl. spaces), macOS
 *     Application Support, UNC paths, and URLs;
 *   - engine archive downloader reports download-timeout on pre-header stall;
 *   - downloadEngineArchive isolates a rejecting reader.cancel();
 *   - model downloader catches unguarded mkdir errors without leaking paths;
 *   - downloadModel closes FileHandle before failTerminal unlink on range-mismatch.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { classifyBinaryFailure } from '../../main/speechEngineDiagnostics.js';
import { downloadEngineArchive } from '../../main/speechEngineInstaller.js';
import { downloadModel } from '../../main/speechDownloader.js';

const tmpDirs = [];
const makeTmp = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Round 7 privacy & error hygiene', () => {
  it('strips POSIX/Windows paths and URLs from binary-failed diagnostics detail', () => {
    const posix = classifyBinaryFailure({
      exitCode: 127,
      stderr: '/home/volunteer/.config/Selah/bin/whisper-cli: error while loading shared libraries: libfoo.so.1',
      stdout: '',
      arch: 'x64',
    });
    expect(posix.code).toBe('binary-failed');
    expect(posix.message).not.toContain('/home/volunteer');
    expect(posix.message).toContain('[path]');
    expect(posix.message).toContain('libfoo.so.1');

    const win = classifyBinaryFailure({
      exitCode: 1,
      stderr: 'C:\\Users\\Alice Smith\\AppData\\Selah\\bin\\whisper-cli.exe failed fetching https://example.com/secret',
      stdout: '',
      arch: 'x64',
    });
    expect(win.message).not.toContain('Alice');
    expect(win.message).not.toContain('Smith');
    expect(win.message).not.toContain('https://example.com');
    expect(win.message).toContain('[path]');
    expect(win.message).toContain('[url]');

    const mac = classifyBinaryFailure({
      exitCode: 1,
      stderr: '/Users/alice/Library/Application Support/Selah/bin/whisper-cli failed',
      stdout: '',
      arch: 'arm64',
    });
    expect(mac.message).not.toContain('alice');
    expect(mac.message).not.toContain('Application Support');
    expect(mac.message).toContain('[path]');

    const unc = classifyBinaryFailure({
      exitCode: 1,
      stderr: '\\\\server\\share\\Users\\Alice\\whisper-cli.exe failed',
      stdout: '',
      arch: 'x64',
    });
    expect(unc.message).not.toContain('server');
    expect(unc.message).not.toContain('Alice');
    expect(unc.message).toContain('[path]');
  });

  it('returns download-timeout on a pre-header fetch stall instead of AbortError text', async () => {
    const dir = makeTmp('selah-r7-timeout-');
    const archivePath = path.join(dir, 'engine.zip.part');
    const fetchImpl = (_url, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('This operation was aborted.'), { name: 'AbortError' }));
        });
      });
    const res = await downloadEngineArchive({
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/tiny.zip',
      asset: { file: 'tiny.zip', bytes: 100, sha256: '0'.repeat(64) },
      archivePath,
      fetchImpl,
      timeoutMs: 20,
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('download-timeout');
    expect(res.message).not.toMatch(/operation was aborted/i);
  });

  it('swallows a rejecting reader.cancel() during discard without unhandledRejection', async () => {
    const dir = makeTmp('selah-r7-cancel-');
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const res = await downloadEngineArchive({
        url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/tiny.zip',
        asset: { file: 'tiny.zip', bytes: 100, sha256: '0'.repeat(64) },
        archivePath: path.join(dir, 'engine.zip.part'),
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: { get: () => '100' },
          body: {
            getReader: () => ({
              read: () => Promise.reject(new Error('stream broke')),
              cancel: () => Promise.reject(new Error('cancel boom')),
            }),
          },
        }),
      });
      await new Promise((r) => setImmediate(r));
      expect(res.ok).toBe(false);
      expect(res.code).toBe('download-failed');
      expect(res.message).not.toContain('stream broke');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('catches mkdir failure in downloadModel and never leaks raw paths', async () => {
    const dir = makeTmp('selah-r7-mkdir-');
    const secretPath = path.join(dir, 'private-user-path', 'models');
    vi.spyOn(fsp, 'mkdir').mockRejectedValueOnce(
      Object.assign(new Error(`EACCES: permission denied, mkdir '${secretPath}'`), { code: 'EACCES' })
    );
    const res = await downloadModel({
      model: { id: 'tiny.en', fileName: 'ggml-tiny.en.bin', url: 'https://huggingface.co/test/resolve/main/ggml-tiny.en.bin', sizeBytes: 10, sha256: '0'.repeat(64) },
      modelsDir: secretPath,
      fetchImpl: async () => ({ ok: true, status: 200 }),
    });
    expect(res).toMatchObject({ ok: false, code: 'storage-error' });
    expect(res.message).not.toContain('private-user-path');
  });

  it('closes the open FileHandle BEFORE failTerminal unlink on range-mismatch', async () => {
    const dir = makeTmp('selah-r7-range-');
    const partPath = path.join(dir, 'ggml-tiny.en.bin.part');
    fs.writeFileSync(partPath, Buffer.alloc(4));
    const events = [];
    const origOpen = fsp.open.bind(fsp);
    const origUnlink = fsp.unlink.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementationOnce(async (p, mode) => {
      const h = await origOpen(p, mode);
      const origStat = h.stat.bind(h);
      const origClose = h.close.bind(h);
      h.stat = async () => ({ ...(await origStat()), size: 99 }); // mismatch!
      h.close = async () => { events.push('close'); return origClose(); };
      return h;
    });
    vi.spyOn(fsp, 'unlink').mockImplementationOnce(async (p) => {
      events.push('unlink');
      return origUnlink(p);
    });
    const res = await downloadModel({
      model: { id: 'tiny.en', fileName: 'ggml-tiny.en.bin', url: 'https://huggingface.co/test/resolve/main/ggml-tiny.en.bin', sizeBytes: 100, sha256: '0'.repeat(64) },
      modelsDir: dir,
      fetchImpl: async () => ({
        ok: true,
        status: 206,
        headers: { get: (k) => (k.toLowerCase() === 'content-range' ? 'bytes 4-99/100' : null) },
        body: new ReadableStream({ start(c) { c.close(); } }),
      }),
    });
    expect(res).toMatchObject({ ok: false, code: 'range-mismatch' });
    expect(events).toEqual(['close', 'unlink']);
  });
});
