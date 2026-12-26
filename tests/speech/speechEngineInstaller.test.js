// @vitest-environment node
/**
 * tests/speech/speechEngineInstaller.test.js — the real engine binary
 * installer: verify, unpack, and refuse to install anything that does not
 * match.
 *
 * The download is stubbed (no network in tests) and the archive is built in
 * memory, so these assertions pin the two things that matter at a user's
 * desk: the payload lands FLAT in `bin/` with an executable bit, and a
 * mismatched or corrupt archive leaves nothing behind.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';

// Lets an install test use a small fixture archive in place of the pinned
// multi-megabyte download while keeping real download/unpack/swap mechanics.
const forcedSha256 = vi.hoisted(() => ({ value: null }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createHash: (algorithm, ...rest) => {
      const hash = actual.createHash(algorithm, ...rest);
      if (algorithm !== 'sha256' || !forcedSha256.value) return hash;
      return {
        update(...args) {
          hash.update(...args);
          return this;
        },
        digest(...args) {
          return args[0] === 'hex' ? forcedSha256.value : hash.digest(...args);
        },
      };
    },
  };
});

import {
  ENGINE_ASSETS,
  downloadEngineArchive,
  engineAssetFor,
  engineBinaryName,
  engineManifestPath,
  hasEngineBinary,
  installEngineBinary,
  isAllowedEngineRedirect,
  readEngineManifest,
  replaceEngineDirectory,
  unpackEngineArchive,
  verifyEngineArchive,
  writeEngineManifest,
} from '../../main/speechEngineInstaller.js';

/** Minimal structurally-real zip (stored or deflated entries). */
function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = Buffer.from(file.name, 'utf8');
    const raw = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8');
    const payload = file.deflate ? zlib.deflateRawSync(raw) : raw;
    const method = file.deflate ? 8 : 0;

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);

    locals.push(local, payload);
    centrals.push(central);
    offset += local.length + payload.length;
  }

  const centralSize = centrals.reduce((sum, entry) => sum + entry.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, ...centrals, end]);
}

/** Minimal structurally-real tar with GNU-style link targets. */
function buildTar(files) {
  const blocks = [];
  for (const file of files) {
    const nameBytes = Buffer.from(file.name, 'utf8');
    const data = Buffer.from(file.data ?? '', 'utf8');
    const header = Buffer.alloc(512);
    nameBytes.copy(header, 0);
    header.write('000755 \0', 100);
    header.write('000000 \0', 108);
    header.write('000000 \0', 116);
    header.write(`${data.length.toString(8).padStart(11, '0')} `, 124);
    header.write('00000000000 ', 136);
    header.write('        ', 148);
    header.write(file.type ?? '0', 156);
    if (file.link) header.write(file.link, 157, 'utf8');
    header.write('ustar\0', 257);
    header.write('00', 263);
    header.fill(0x20, 148, 156);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(header);
    const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
    data.copy(padded);
    blocks.push(padded);
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

const fixtureZip = () =>
  buildZip([
    { name: 'Release/whisper-cli', data: '#!/bin/sh\necho hi\n', deflate: true },
    { name: 'Release/libwhisper.so.1', data: 'shared object', deflate: true },
    { name: 'Release/README.md', data: 'read me' },
  ]);

const fixtureTarGz = () =>
  zlib.gzipSync(
    buildTar([
      { name: 'whisper-bin-ubuntu-x64/whisper-cli', data: '#!/bin/sh\necho hi\n' },
      { name: 'whisper-bin-ubuntu-x64/libwhisper.so.1.9.5', data: 'real shared object' },
      { name: 'whisper-bin-ubuntu-x64/libwhisper.so.1', type: '2', link: 'libwhisper.so.1.9.5' },
      { name: 'whisper-bin-ubuntu-x64/README.md', data: 'read me' },
    ])
  );

const ZIP_ASSET = {
  file: 'whisper-bin-x64.zip',
  kind: 'zip',
  payloadDir: 'Release',
  bytes: 0,
  sha256: 'unused',
};

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyric-engine-install-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('engineAssetFor — pinned platform table', () => {
  it('has a Windows and Linux build for both architectures, with real digests', () => {
    expect(engineAssetFor('win32', 'x64').file).toBe('whisper-bin-x64.zip');
    expect(engineAssetFor('win32', 'ia32').file).toBe('whisper-bin-Win32.zip');
    expect(engineAssetFor('linux', 'x64').file).toBe('whisper-bin-ubuntu-x64.tar.gz');
    expect(engineAssetFor('linux', 'arm64').file).toBe('whisper-bin-ubuntu-arm64.tar.gz');
    for (const asset of Object.values(ENGINE_ASSETS)) {
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(asset.bytes).toBeGreaterThan(0);
    }
  });

  it('reports unsupported platforms instead of guessing', () => {
    expect(engineAssetFor('darwin', 'arm64')).toBeNull();
  });

  it('names the binary per platform', () => {
    expect(engineBinaryName('win32')).toBe('whisper-cli.exe');
    expect(engineBinaryName('linux')).toBe('whisper-cli');
  });
});

describe('unpackEngineArchive', () => {
  it('writes the whole payload flat into bin/ and marks the binary executable', async () => {
    const binDir = path.join(tmp, 'bin');
    const result = await unpackEngineArchive({
      buffer: fixtureZip(),
      asset: ZIP_ASSET,
      binDir,
      platform: 'linux',
    });

    expect(result.ok).toBe(true);
    expect(result.files).toEqual(['README.md', 'libwhisper.so.1', 'whisper-cli']);
    expect(hasEngineBinary(binDir, 'linux')).toBe(true);
    // Libraries live next to the binary: the driver's RUNPATH is $ORIGIN.
    expect(fs.existsSync(path.join(binDir, 'libwhisper.so.1'))).toBe(true);
    expect(fs.statSync(path.join(binDir, 'whisper-cli')).mode & 0o111).not.toBe(0);
    expect(fs.statSync(path.join(binDir, 'libwhisper.so.1')).mode & 0o111).toBe(0);
  });

  it('refuses an archive without the binary', async () => {
    const result = await unpackEngineArchive({
      buffer: buildZip([{ name: 'Release/libwhisper.so.1', data: 'x' }]),
      asset: ZIP_ASSET,
      binDir: path.join(tmp, 'bin'),
      platform: 'linux',
    });
    expect(result).toMatchObject({ ok: false, code: 'corrupt-archive' });
  });

  it('contains a traversal entry inside bin/ instead of escaping the install directory', async () => {
    const binDir = path.join(tmp, 'bin');
    const result = await unpackEngineArchive({
      buffer: buildZip([
        { name: 'Release/whisper-cli', data: 'bin' },
        { name: 'Release/../evil.sh', data: 'nope' },
      ]),
      asset: ZIP_ASSET,
      binDir,
      platform: 'linux',
    });
    // The reader flattens to the basename, so a `..` segment cannot climb out.
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'evil.sh'))).toBe(false);
    expect(fs.existsSync(path.join(binDir, 'evil.sh'))).toBe(true);
  });

  it('unpacks a tar.gz from disk with symlinks resolved to copies', async () => {
    const archivePath = path.join(tmp, 'verified.tar.gz');
    fs.writeFileSync(archivePath, fixtureTarGz());
    const binDir = path.join(tmp, 'bin-linux');
    const result = await unpackEngineArchive({
      archivePath,
      asset: ENGINE_ASSETS['linux-x64'],
      binDir,
      platform: 'linux',
    });
    expect(result).toMatchObject({ ok: true, binaryName: 'whisper-cli' });
    expect(result.files).toEqual(['README.md', 'libwhisper.so.1', 'libwhisper.so.1.9.5', 'whisper-cli']);
    expect(fs.readFileSync(path.join(binDir, 'libwhisper.so.1'), 'utf8')).toBe('real shared object');
    expect(fs.statSync(path.join(binDir, 'whisper-cli')).mode & 0o111).not.toBe(0);
  });

  it('streams a deflated zip from disk one entry at a time into bin/', async () => {
    const archivePath = path.join(tmp, 'deflated.zip');
    fs.writeFileSync(archivePath, fixtureZip());
    const binDir = path.join(tmp, 'bin-stream');
    const result = await unpackEngineArchive({
      archivePath,
      asset: ZIP_ASSET,
      binDir,
      platform: 'linux',
    });
    expect(result).toMatchObject({ ok: true, binaryName: 'whisper-cli' });
    expect(result.files).toEqual(['README.md', 'libwhisper.so.1', 'whisper-cli']);
    expect(fs.readFileSync(path.join(binDir, 'whisper-cli'), 'utf8')).toContain('echo hi');
  });
});

describe('installEngineBinary', () => {
  const stubFetch = (buffer, { ok = true, status = 200 } = {}) =>
    async () => ({ ok, status, arrayBuffer: async () => buffer });
  // A structurally real zip of the pinned byte length: the filler entry is
  // outside the payload folder, so it is drained but never written to bin/.
  const paddedFixture = (asset, entries) => {
    const fillerName = 'padding.bin';
    const fillerLength = asset.bytes - buildZip(entries).length - (76 + fillerName.length * 2);
    const zip = buildZip([
      ...entries,
      { name: fillerName, data: Buffer.alloc(fillerLength) },
    ]);
    expect(zip.length).toBe(asset.bytes);
    return zip;
  };

  it('refuses a download that does not match the pinned value, and leaves no bytes behind', async () => {
    const asset = ENGINE_ASSETS['win32-x64'];
    const wrongBytes = Buffer.alloc(asset.bytes, 0x41);
    const result = await installEngineBinary({
      binDir: path.join(tmp, 'bin'),
      downloadsDir: path.join(tmp, 'downloads'),
      platform: 'win32',
      arch: 'x64',
      fetchImpl: stubFetch(wrongBytes),
    });

    expect(result).toMatchObject({ ok: false, code: 'digest-mismatch' });
    expect(fs.existsSync(path.join(tmp, 'bin'))).toBe(false);
    expect(fs.readdirSync(path.join(tmp, 'downloads'))).toEqual([]);
  });

  it('reports a failed HTTP response without touching the bin directory', async () => {
    const result = await installEngineBinary({
      binDir: path.join(tmp, 'bin'),
      downloadsDir: path.join(tmp, 'downloads'),
      platform: 'linux',
      arch: 'x64',
      fetchImpl: stubFetch(Buffer.alloc(0), { ok: false, status: 503 }),
    });
    expect(result).toMatchObject({ ok: false, code: 'download-failed' });
    expect(fs.existsSync(path.join(tmp, 'bin'))).toBe(false);
  });

  it('reports unsupported platforms before any network call', async () => {
    let called = false;
    const result = await installEngineBinary({
      binDir: path.join(tmp, 'bin'),
      downloadsDir: path.join(tmp, 'downloads'),
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: async () => {
        called = true;
        return { ok: true, arrayBuffer: async () => Buffer.alloc(0) };
      },
    });
    expect(result).toMatchObject({ ok: false, code: 'unsupported-platform' });
    expect(result.message).toBe('No ready-made engine is available for this computer.');
    expect(result.message).not.toMatch(/no manual setup is required/i);
    expect(called).toBe(false);
  });

  it('completes a full ok:true verified install with a padded fixture', async () => {
    const asset = ENGINE_ASSETS['win32-x64'];
    const archive = paddedFixture(asset, [
      { name: 'Release/whisper-cli.exe', data: 'binary' },
      { name: 'Release/ggml-base.dll', data: 'shared library' },
    ]);
    const binDir = path.join(tmp, 'bin');
    const downloadsDir = path.join(tmp, 'downloads');
    forcedSha256.value = asset.sha256;
    let result;
    try {
      result = await installEngineBinary({
        binDir,
        downloadsDir,
        platform: 'win32',
        arch: 'x64',
        fetchImpl: stubFetch(archive),
      });
    } finally {
      forcedSha256.value = null;
    }

    expect(result.ok).toBe(true);
    expect(result).toMatchObject({
      binDir,
      bytes: asset.bytes,
      sha256: asset.sha256,
      backend: 'cpu',
      manifestWritten: true,
    });
    expect(result.files).toEqual(['ggml-base.dll', 'whisper-cli.exe']);
    expect(fs.readFileSync(path.join(binDir, 'whisper-cli.exe'), 'utf8')).toBe('binary');
    expect(hasEngineBinary(binDir, 'win32')).toBe(true);
    expect(readEngineManifest(binDir)).toMatchObject({ backend: 'cpu', version: result.version });
    expect(fs.readdirSync(downloadsDir)).toEqual([]);
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith('.engine-staging-'))).toEqual([]);
  });

  it('propagates backupCleanupFailed through installEngineBinary', async () => {
    const asset = ENGINE_ASSETS['win32-x64'];
    const archive = paddedFixture(asset, [
      { name: 'Release/whisper-cli.exe', data: 'binary' },
      { name: 'Release/ggml-base.dll', data: 'shared library' },
    ]);
    const binDir = path.join(tmp, 'bin-backup-fail');
    const downloadsDir = path.join(tmp, 'downloads-backup-fail');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'old.dll'), 'old');

    const origRm = fsp.rm.bind(fsp);
    const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation(async (target, opts) => {
      if (String(target).includes('.backup-')) {
        throw Object.assign(new Error('locked'), { code: 'EPERM' });
      }
      return origRm(target, opts);
    });
    forcedSha256.value = asset.sha256;
    let result;
    try {
      result = await installEngineBinary({
        binDir,
        downloadsDir,
        platform: 'win32',
        arch: 'x64',
        fetchImpl: stubFetch(archive),
      });
    } finally {
      forcedSha256.value = null;
      rmSpy.mockRestore();
    }

    expect(result).toMatchObject({
      ok: true,
      backupCleanupFailed: true,
      backupCleanupCode: 'EPERM',
    });
  });

  it('aborts before unpacking when cancelled as the verified download settles', async () => {
    const asset = ENGINE_ASSETS['win32-x64'];
    const archive = paddedFixture(asset, [
      { name: 'Release/whisper-cli.exe', data: 'binary' },
    ]);
    const controller = new AbortController();
    const binDir = path.join(tmp, 'bin');
    const downloadsDir = path.join(tmp, 'downloads');
    forcedSha256.value = asset.sha256;
    let result;
    try {
      result = await installEngineBinary({
        binDir,
        downloadsDir,
        platform: 'win32',
        arch: 'x64',
        fetchImpl: stubFetch(archive),
        signal: controller.signal,
        onProgress: (event) => {
          // Cancel on the final 100% report, after the digest check matched.
          if (event.receivedBytes === asset.bytes) controller.abort();
        },
      });
    } finally {
      forcedSha256.value = null;
    }

    expect(result).toMatchObject({ ok: false, code: 'download-cancelled' });
    expect(fs.existsSync(binDir)).toBe(false);
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith('.engine-staging-'))).toEqual([]);
    expect(fs.readdirSync(downloadsDir)).toEqual([]);
  });

  it('aborts before swapping when cancelled during unpack', async () => {
    const asset = ENGINE_ASSETS['win32-x64'];
    const archive = paddedFixture(asset, [
      { name: 'Release/whisper-cli.exe', data: 'binary' },
      { name: 'Release/ggml-cuda.dll', data: 'cuda' },
    ]);
    const controller = new AbortController();
    const binDir = path.join(tmp, 'bin');
    const downloadsDir = path.join(tmp, 'downloads');
    const originalRename = fsp.rename;
    const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation(async (...args) => {
      const out = await originalRename(...args);
      // The manifest rename is the last write before replaceEngineDirectory().
      if (typeof args[1] === 'string' && args[1].endsWith('engine-manifest.json')) {
        controller.abort();
      }
      return out;
    });
    forcedSha256.value = asset.sha256;
    let result;
    try {
      result = await installEngineBinary({
        binDir,
        downloadsDir,
        platform: 'win32',
        arch: 'x64',
        fetchImpl: stubFetch(archive),
        signal: controller.signal,
      });
    } finally {
      forcedSha256.value = null;
      renameSpy.mockRestore();
    }

    expect(result).toMatchObject({ ok: false, code: 'download-cancelled' });
    expect(fs.existsSync(binDir)).toBe(false);
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith('.engine-staging-'))).toEqual([]);
    expect(fs.readdirSync(downloadsDir)).toEqual([]);
  });

  it('completes a real Linux tar.gz install round-trip from verified archive through manifest and swap', async () => {
    // The pinned linux-x64 asset is a tar.gz; its unpack path used to pass only
    // archivePath into readArchiveEntries(undefined), corrupting every install.
    // Pin the fixture's own digest (the real asset's digest cannot match a
    // locally built tar) and run the exact post-download install sequence:
    // verify -> unpack to staging -> write manifest -> swap into bin/.
    const pinned = ENGINE_ASSETS['linux-x64'];
    const archive = fixtureTarGz();
    const digest = createHash('sha256').update(archive).digest('hex');
    const asset = { ...pinned, bytes: archive.length, sha256: digest };
    const archivePath = path.join(tmp, 'downloads', `${pinned.file}.part`);
    fs.mkdirSync(path.dirname(archivePath), { recursive: true });
    fs.writeFileSync(archivePath, archive);

    expect(verifyEngineArchive(archive, asset)).toBe(true);
    const binDir = path.join(tmp, 'bin');
    const stagingDir = path.join(tmp, 'staging');

    const unpacked = await unpackEngineArchive({
      archivePath,
      asset,
      binDir: stagingDir,
      platform: 'linux',
    });
    expect(unpacked).toMatchObject({ ok: true, binaryName: 'whisper-cli' });
    expect(unpacked.files).toEqual(['README.md', 'libwhisper.so.1', 'libwhisper.so.1.9.5', 'whisper-cli']);

    await writeEngineManifest(stagingDir, {
      backend: 'cpu',
      assetKey: 'linux-x64',
      version: 'b5454',
    });
    const replaced = await replaceEngineDirectory({ stagingDir, binDir });
    expect(replaced.ok).toBe(true);

    expect(fs.readFileSync(path.join(binDir, 'libwhisper.so.1'), 'utf8')).toBe('real shared object');
    expect(fs.statSync(path.join(binDir, 'whisper-cli')).mode & 0o111).not.toBe(0);
    expect(hasEngineBinary(binDir, 'linux')).toBe(true);
    expect(readEngineManifest(binDir)).toMatchObject({ assetKey: 'linux-x64', backend: 'cpu', version: 'b5454' });
    expect(fs.existsSync(stagingDir)).toBe(false);
  });

  it('verifies a digest against the pinned value', () => {
    const buffer = Buffer.from('abc');
    const digest = createHash('sha256').update(buffer).digest('hex');
    expect(verifyEngineArchive(buffer, { sha256: digest })).toBe(true);
    expect(verifyEngineArchive(buffer, { sha256: 'deadbeef' })).toBe(false);
  });
});

describe('engine manifest and atomic replacement', () => {
  it('records the backend that was actually installed', async () => {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    await writeEngineManifest(binDir, {
      backend: 'cuda',
      assetKey: 'win32-x64-cuda-12.4',
      version: 'b5454',
      selectionCode: null,
      gpuBackend: 'cuda',
    });
    expect(readEngineManifest(binDir)).toMatchObject({
      backend: 'cuda',
      assetKey: 'win32-x64-cuda-12.4',
      version: 'b5454',
      gpuBackend: 'cuda',
    });
    expect(engineManifestPath(binDir)).toBe(path.join(binDir, 'engine-manifest.json'));
  });

  it('treats an old engine with no manifest as unknown, not as GPU', () => {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    expect(readEngineManifest(binDir)).toBeNull();
  });

  it('swaps a complete staging directory into place and removes the old one', async () => {
    const binDir = path.join(tmp, 'bin');
    const stagingDir = path.join(tmp, 'staging');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'old.dll'), 'old');
    fs.writeFileSync(path.join(stagingDir, 'whisper-cli'), 'new', { mode: 0o755 });

    const result = await replaceEngineDirectory({ stagingDir, binDir });
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(binDir, 'old.dll'))).toBe(false);
    expect(fs.readFileSync(path.join(binDir, 'whisper-cli'), 'utf8')).toBe('new');
    expect(fs.existsSync(stagingDir)).toBe(false);
  });

  it('restores the old engine when a replacement cannot be swapped in', async () => {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'whisper-cli'), 'old');
    const result = await replaceEngineDirectory({
      stagingDir: path.join(tmp, 'missing-staging'),
      binDir,
    });
    expect(result).toMatchObject({ ok: false, code: 'install-failed' });
    expect(fs.readFileSync(path.join(binDir, 'whisper-cli'), 'utf8')).toBe('old');
  });

  it('preserves the working binDir when the first rename (moving it to backup) fails', async () => {
    const binDir = path.join(tmp, 'bin');
    const stagingDir = path.join(tmp, 'staging');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'whisper-cli'), 'working engine');
    fs.writeFileSync(path.join(stagingDir, 'whisper-cli'), 'new engine');

    const renameSpy = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('EBUSY: file locked'));
    let result;
    try {
      result = await replaceEngineDirectory({ stagingDir, binDir });
    } finally {
      renameSpy.mockRestore();
    }

    expect(result).toMatchObject({ ok: false, code: 'install-failed' });
    expect(fs.readFileSync(path.join(binDir, 'whisper-cli'), 'utf8')).toBe('working engine');
    expect(fs.existsSync(stagingDir)).toBe(true);
  });

  it('surfaces a failed backup cleanup instead of silently swallowing it', async () => {
    const binDir = path.join(tmp, 'bin');
    const stagingDir = path.join(tmp, 'staging');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'old.dll'), 'old');
    fs.writeFileSync(path.join(stagingDir, 'whisper-cli'), 'new', { mode: 0o755 });

    let backupDir = null;
    const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation(async (target) => {
      backupDir = String(target);
      throw Object.assign(new Error('locked'), { code: 'EPERM' });
    });
    let result;
    try {
      result = await replaceEngineDirectory({ stagingDir, binDir });
    } finally {
      rmSpy.mockRestore();
    }

    expect(result).toMatchObject({ ok: true, backupCleanupFailed: true, backupCleanupCode: 'EPERM' });
    expect(backupDir).toContain('.backup-');
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.readFileSync(path.join(binDir, 'whisper-cli'), 'utf8')).toBe('new');
  });
});

describe('downloadEngineArchive — streaming, timeout, cancel, byte cap', () => {
  const data = Buffer.from('streamed engine archive bytes');
  const asset = {
    file: 'tiny.zip',
    bytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'),
  };
  const archivePath = () => path.join(tmp, 'downloads', `${asset.file}.part`);

  const streamResponse = (chunks, { neverEnd = false } = {}) => ({
    ok: true,
    status: 200,
    body: new ReadableStream({
      async start(controller) {
        for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
        if (!neverEnd) controller.close();
      },
    }),
  });

  it('streams to .part with a running hash and reports progress', async () => {
    const progress = [];
    const result = await downloadEngineArchive({
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/tiny.zip',
      asset,
      archivePath: archivePath(),
      fetchImpl: async () => streamResponse([data.subarray(0, 10), data.subarray(10)]),
      onProgress: (event) => progress.push(event),
    });
    expect(result).toMatchObject({ ok: true, bytes: data.length, sha256: asset.sha256 });
    expect(fs.readFileSync(archivePath())).toEqual(data);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toMatchObject({ receivedBytes: data.length, totalBytes: data.length });
  });

  it('times out a hung response and removes the partial', async () => {
    const result = await downloadEngineArchive({
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/tiny.zip',
      asset,
      archivePath: archivePath(),
      fetchImpl: async () => streamResponse([data.subarray(0, 10)], { neverEnd: true }),
      timeoutMs: 60,
    });
    expect(result).toMatchObject({ ok: false, code: 'download-timeout' });
    expect(fs.existsSync(archivePath())).toBe(false);
  });

  it('cancels on AbortSignal and removes the partial', async () => {
    const controller = new AbortController();
    const result = await downloadEngineArchive({
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/tiny.zip',
      asset,
      archivePath: archivePath(),
      fetchImpl: async () => streamResponse([data.subarray(0, 10)], { neverEnd: true }),
      signal: controller.signal,
      timeoutMs: 10000,
      onProgress: () => controller.abort(),
    });
    expect(result).toMatchObject({ ok: false, code: 'download-cancelled' });
    expect(fs.existsSync(archivePath())).toBe(false);
  });

  it('rechecks abort after the final progress report and discards .part instead of returning ok:true', async () => {
    const controller = new AbortController();
    const result = await downloadEngineArchive({
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/tiny.zip',
      asset,
      archivePath: archivePath(),
      fetchImpl: async () => streamResponse([data]),
      signal: controller.signal,
      onProgress: (event) => {
        if (event.exact === true || event.receivedBytes === asset.bytes) controller.abort();
      },
    });
    expect(result).toMatchObject({ ok: false, code: 'download-cancelled' });
    expect(fs.existsSync(archivePath())).toBe(false);
  });

  it('isolates a throwing progress listener instead of failing a verified download', async () => {
    const result = await downloadEngineArchive({
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/tiny.zip',
      asset,
      archivePath: archivePath(),
      fetchImpl: async () => streamResponse([data]),
      onProgress: () => {
        throw new Error('UI progress listener crashed');
      },
    });
    expect(result).toMatchObject({ ok: true, bytes: data.length, sha256: asset.sha256 });
    expect(fs.readFileSync(archivePath())).toEqual(data);
  });

  it('enforces the pinned byte cap instead of writing an oversized stream', async () => {
    const result = await downloadEngineArchive({
      url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/tiny.zip',
      asset,
      archivePath: archivePath(),
      fetchImpl: async () => streamResponse([data, Buffer.from('extra')]),
    });
    expect(result).toMatchObject({ ok: false, code: 'size-mismatch' });
    expect(fs.existsSync(archivePath())).toBe(false);
  });

  it('only redirects to allowed HTTPS hosts', () => {
    const url = 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/tiny.zip';
    expect(isAllowedEngineRedirect('https://objects.githubusercontent.com/a.zip', url)).toBe(true);
    expect(isAllowedEngineRedirect('https://evil.example.com/a.zip', url)).toBe(false);
    expect(isAllowedEngineRedirect('http://github.com/a.zip', url)).toBe(false);
  });

  it('unpacks a verified zip from disk without buffering the whole archive', async () => {
    const zipPath = path.join(tmp, 'verified.zip');
    fs.writeFileSync(zipPath, fixtureZip());
    const result = await unpackEngineArchive({
      archivePath: zipPath,
      asset: ZIP_ASSET,
      binDir: path.join(tmp, 'bin-from-disk'),
      platform: 'linux',
    });
    expect(result).toMatchObject({ ok: true, binaryName: 'whisper-cli' });
    expect(hasEngineBinary(path.join(tmp, 'bin-from-disk'), 'linux')).toBe(true);
  });
});
