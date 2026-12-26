// @vitest-environment node
/**
 * tests/diagnosticsLog.test.js — the support journal.
 *
 * What this proves:
 *  - entries redact transcript/audio/token/verse-text keys at any depth, so a
 *    caller that forwards a whole engine message cannot leak it into the log;
 *  - the ring is capped (oldest entries age out, newest survive);
 *  - diagTime measures, reports success, and reports failure THEN rethrows;
 *  - a throwing sink never breaks the caller, and the ring keeps the entry;
 *  - the main-process side writes lines, caps the read, and redacts too.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { trustedEvent } = vi.hoisted(() => ({
  trustedEvent: (url = 'http://localhost:5174/') => {
    const win = { isDestroyed: () => false, webContents: { getURL: () => url } };
    const sender = { __electronWin: win };
    return { sender, senderFrame: { url } };
  },
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: (sender) => sender?.__electronWin ?? null },
}));
import {
  diag,
  diagInfo,
  diagTime,
  getDiagnosticsEntries,
  clearDiagnosticsEntries,
  setDiagnosticsSink,
  __maxEntriesForTest,
  __sanitizeForTest,
} from '../src/utils/diagnosticsLog.js';

beforeEach(() => {
  clearDiagnosticsEntries();
  setDiagnosticsSink(null);
  delete globalThis.window;
});

afterEach(() => {
  clearDiagnosticsEntries();
  setDiagnosticsSink(null);
  delete globalThis.window;
});

describe('diagnostics ring (renderer)', () => {
  it('records entries oldest-first with sequence, timestamp, and level', () => {
    diagInfo('bible', 'passage navigated', { book: 'John' });
    diag('warn', 'engine', 'slow segment', { durationMs: 1234 });
    const entries = getDiagnosticsEntries();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ level: 'info', category: 'bible', message: 'passage navigated' });
    expect(entries[1].level).toBe('warn');
    expect(entries[1].seq).toBeGreaterThan(entries[0].seq);
    expect(new Date(entries[0].ts).toString()).not.toBe('Invalid Date');
  });

  it('caps the ring so a long service cannot grow memory without bound', () => {
    for (let i = 0; i < __maxEntriesForTest + 50; i += 1) {
      diagInfo('test', `entry ${i}`);
    }
    const entries = getDiagnosticsEntries();
    expect(entries).toHaveLength(__maxEntriesForTest);
    // Oldest aged out, newest survived.
    expect(entries[0].message).toBe('entry 50');
    expect(entries[entries.length - 1].message).toBe(`entry ${__maxEntriesForTest + 49}`);
  });

  it('redacts payload text at any depth, keeping counts and codes', () => {
    diagInfo('sermon-assist', 'final received', {
      sessionId: 's1',
      text: 'the sermon words go here',
      nested: { transcript: 'more words', code: 'ok', frames: [1, 2, 3] },
      token: 'abc123',
      durationMs: 42,
    });
    const details = getDiagnosticsEntries()[0].details;
    expect(details.sessionId).toBe('s1');
    expect(details.durationMs).toBe(42);
    expect(details.text).toMatch(/redacted 24 chars/);
    expect(details.nested.code).toBe('ok');
    expect(details.nested.transcript).toMatch(/redacted/);
    expect(details.nested.frames).toMatch(/redacted array/);
    expect(details.token).toMatch(/redacted/);
    const flat = JSON.stringify(details);
    expect(flat).not.toContain('sermon words');
  });

  it('redacts canonicalized secret key names and scrubs free-text tokens', () => {
    const cleaned = __sanitizeForTest({
      accessToken: 'at-secret-value',
      openaiApiKey: 'sk-live-openai-999',
      'api-key': 'dash-secret-value',
      'API_KEY': 'underscore-secret-value',
      apiKey: 'camel-secret-value',
      key: 'plain-secret-value',
      jwt: 'eyJhbGciOiJIUzI1NiJ9.abc.def',
      nested: { 'X-Access-Token': 'nested-secret-value' },
      safeKeyCounter: 7,
      reason: 'Authorization: Bearer tok-abcdef123456 and sk-proj-987654321',
    });
    expect(cleaned.accessToken).toMatch(/redacted/);
    expect(cleaned.openaiApiKey).toMatch(/redacted/);
    expect(cleaned['api-key']).toMatch(/redacted/);
    expect(cleaned.API_KEY).toMatch(/redacted/);
    expect(cleaned.apiKey).toMatch(/redacted/);
    expect(cleaned.key).toMatch(/redacted/);
    expect(cleaned.jwt).toMatch(/redacted/);
    expect(cleaned.nested['X-Access-Token']).toMatch(/redacted/);
    expect(cleaned.safeKeyCounter).toBe(7);
    const flat = JSON.stringify(cleaned);
    for (const secret of [
      'at-secret-value', 'sk-live-openai-999', 'dash-secret-value',
      'underscore-secret-value', 'camel-secret-value', 'plain-secret-value',
      'eyJhbGciOiJIUzI1NiJ9', 'nested-secret-value', 'tok-abcdef123456', 'sk-proj-987654321',
    ]) {
      expect(flat).not.toContain(secret);
    }

    diagInfo('engine', 'auth failed: Bearer tok-abcdef123456 with sk-proj-987654321');
    const message = getDiagnosticsEntries()[0].message;
    expect(message).not.toContain('tok-abcdef123456');
    expect(message).not.toContain('sk-proj-987654321');
  });

  it('redacts sessionToken/clientSecret/privateKey and generic suffixes, keeping safe counters', () => {
    const cleaned = __sanitizeForTest({
      sessionToken: 'session-secret-111',
      clientSecret: 'client-secret-222',
      privateKey: 'private-secret-333',
      signingKey: 'signing-secret-444',
      webhookToken: 'hook-secret-555',
      tokenCount: 12,
      keyLength: 256,
      secretBytes: 48,
      tokenStatus: 'present',
      safeKeyCounter: 7,
      note: 'message {"apiKey":"plain-secret-777"} and {\"apiKey\":\"plain-secret-888\"}',
    });
    for (const value of Object.values(cleaned)) {
      if (typeof value === 'string') {
        for (const secret of [
          'session-secret-111', 'client-secret-222', 'private-secret-333',
          'signing-secret-444', 'hook-secret-555', 'plain-secret-777', 'plain-secret-888',
        ]) {
          expect(value).not.toContain(secret);
        }
      }
    }
    expect(cleaned.sessionToken).toMatch(/redacted/);
    expect(cleaned.clientSecret).toMatch(/redacted/);
    expect(cleaned.privateKey).toMatch(/redacted/);
    expect(cleaned.signingKey).toMatch(/redacted/);
    expect(cleaned.webhookToken).toMatch(/redacted/);
    expect(cleaned.tokenCount).toBe(12);
    expect(cleaned.keyLength).toBe(256);
    expect(cleaned.secretBytes).toBe(48);
    expect(cleaned.tokenStatus).toBe('present');
    expect(cleaned.safeKeyCounter).toBe(7);
  });

  it('does not forward when no sink or bridge exists, and never throws', () => {
    expect(() => diagInfo('test', 'quiet entry')).not.toThrow();
    expect(getDiagnosticsEntries()).toHaveLength(1);
  });

  it('forwards to an explicit sink, and a throwing sink keeps the ring intact', () => {
    const seen = [];
    setDiagnosticsSink((entry) => {
      seen.push(entry);
    });
    diagInfo('bible', 'translation imported', { books: 66 });
    expect(seen).toHaveLength(1);
    expect(seen[0].message).toBe('translation imported');

    setDiagnosticsSink(() => {
      throw new Error('sink is down');
    });
    expect(() => diagInfo('bible', 'still recorded')).not.toThrow();
    expect(getDiagnosticsEntries()).toHaveLength(2);
  });

  it('reads window.electronAPI.diagnostics.append as the default sink', async () => {
    const appended = [];
    globalThis.window = {
      electronAPI: { diagnostics: { append: (entry) => void appended.push(entry) } },
    };
    diagInfo('engine', 'transport start settled', { ok: true });
    expect(appended).toHaveLength(1);
    expect(appended[0].category).toBe('engine');
  });

  it('an async sink rejection never breaks the caller', async () => {
    globalThis.window = {
      electronAPI: { diagnostics: { append: async () => { throw new Error('ipc down'); } } },
    };
    expect(() => diagInfo('engine', 'still fine')).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getDiagnosticsEntries()).toHaveLength(1);
  });
});

describe('diagTime', () => {
  it('measures a success and reports the described outcome', async () => {
    const result = await diagTime('bible', 'translations bulk-loaded', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { loaded: 3 };
    }, (value) => ({ loaded: value.loaded }));
    expect(result).toEqual({ loaded: 3 });
    const entry = getDiagnosticsEntries()[0];
    expect(entry.level).toBe('info');
    expect(entry.details.ok).toBe(true);
    expect(entry.details.loaded).toBe(3);
    expect(entry.details.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('reports a failure with the error, then rethrows the original', async () => {
    const failure = Object.assign(new Error('disk is gone'), { code: 'EIO' });
    await expect(
      diagTime('bible', 'translation stored', async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    const entry = getDiagnosticsEntries()[0];
    expect(entry.level).toBe('error');
    expect(entry.details.ok).toBe(false);
    expect(entry.details.code).toBe('EIO');
    expect(entry.details.error).toMatch(/disk is gone/);
  });
});

describe('diagnostics file (main)', () => {
  const ipcHandles = {};
  const mockIpcMain = { handle: (channel, handler) => { ipcHandles[channel] = handler; } };
  let tmpDir;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyric-diag-test-'));
    vi.resetModules();
    const diagnostics = await import('../main/diagnosticsLog.js');
    diagnostics.configureMainDiagnosticsDir(tmpDir);
    diagnostics.registerDiagnosticsIpc({ ipcMain: mockIpcMain });
    await diagnostics.flushDiagnostics();
  });

  afterEach(() => {
    vi.resetModules();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const key of Object.keys(ipcHandles)) delete ipcHandles[key];
  });

  it('registers append, info, and read channels', () => {
    expect(typeof ipcHandles['diagnostics:append']).toBe('function');
    expect(typeof ipcHandles['diagnostics:info']).toBe('function');
    expect(typeof ipcHandles['diagnostics:read']).toBe('function');
  });

  it('persists a renderer entry and reads it back, redacted', async () => {
    const reply = await ipcHandles['diagnostics:append'](trustedEvent(), {
      level: 'info',
      category: 'sermon-assist',
      message: 'final received',
      details: { sessionId: 's1', text: 'the sermon words', textChars: 16 },
    });
    expect(reply).toEqual({ ok: true });

    const read = await ipcHandles['diagnostics:read'](trustedEvent(), {});
    expect(read.ok).toBe(true);
    expect(read.content).toMatch(/final received/);
    expect(read.content).toMatch(/\[redacted 16 chars\]/);
    expect(read.content).not.toContain('the sermon words');
  });

  it('caps the read so a huge log cannot flood the clipboard path', async () => {
    for (let i = 0; i < 30; i += 1) {
      await ipcHandles['diagnostics:append'](trustedEvent(), {
        level: 'info', category: 'test', message: `line ${i} ` + 'x'.repeat(5000),
      });
    }
    const read = await ipcHandles['diagnostics:read'](trustedEvent(), { maxBytes: 1024 });
    expect(read.ok).toBe(true);
    expect(read.truncated).toBe(true);
    expect(read.content.length).toBeLessThan(10000);
  });

  it('info reports the path and size once anything was logged', async () => {
    // A fresh directory has no file yet: info is honestly negative.
    const before = await ipcHandles['diagnostics:info'](trustedEvent());
    expect(before.ok).toBe(false);
    expect(before.reason).toBe('unreadable');

    await ipcHandles['diagnostics:append'](trustedEvent(), {
      level: 'info', category: 'test', message: 'first line',
    });
    const info = await ipcHandles['diagnostics:info'](trustedEvent());
    expect(info.ok).toBe(true);
    expect(info.path).toMatch(/selah-diagnostics\.log$/);
    expect(info.bytes).toBeGreaterThan(0);
  });

  it('rejects append, info, and read from untrusted or empty senders', async () => {
    const events = [
      {},
      { sender: {} },
      trustedEvent('https://evil.example/page'),
      { ...trustedEvent(), senderFrame: { url: 'https://evil.example/frame' } },
    ];
    for (const event of events) {
      expect(await ipcHandles['diagnostics:append'](event, {
        level: 'info', category: 'test', message: 'must not be written',
      })).toEqual({ ok: false, reason: 'untrusted-sender' });
      expect(await ipcHandles['diagnostics:info'](event)).toEqual({ ok: false, reason: 'untrusted-sender' });
      expect(await ipcHandles['diagnostics:read'](event, {})).toEqual({ ok: false, reason: 'untrusted-sender' });
    }
    expect(fs.existsSync(path.join(tmpDir, 'selah-diagnostics.log'))).toBe(false);
  });

  it('strips control characters and scrubs secrets in message, category, and details', async () => {
    await ipcHandles['diagnostics:append'](trustedEvent(), {
      level: 'info',
      category: 'engine\r[INFO] [forged]',
      message: 'sync apiKey=sk-live-123 jwt=eyJhbGciOiJIUzI1NiJ9.abc.def\n[2026] [ERROR] [forged] injected',
      details: {
        API_KEY: 'top-secret-value',
        key: 'another-secret',
        jwt: 'jwt-secret',
        text: 'sermon transcript words',
        safeKeyCounter: 7,
      },
    });
    const read = await ipcHandles['diagnostics:read'](trustedEvent(), {});
    expect(read.ok).toBe(true);
    expect(read.content.slice(0, -1)).not.toMatch(/[\r\n]/);
    expect(read.content.trimEnd().split('\n')).toHaveLength(1);
    // The injected break became a space: one line, no forged log entry.
    expect(read.content).toContain('jwt=[redacted] [2026] [ERROR] [forged] injected ');
    expect(read.content).not.toContain('sk-live-123');
    expect(read.content).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(read.content).not.toContain('top-secret-value');
    expect(read.content).not.toContain('another-secret');
    expect(read.content).not.toContain('jwt-secret');
    expect(read.content).not.toContain('sermon transcript words');
    expect(read.content).toContain('[redacted]');
    expect(read.content).toContain('"safeKeyCounter":7');
  });

  it('canonicalizes secret keys and scrubs JSON-quoted, Bearer, and sk- secrets in main', async () => {
    await ipcHandles['diagnostics:append'](trustedEvent(), {
      level: 'info',
      category: 'engine',
      message: 'response {"apiKey": "sk-live-999", "accessToken": "at-secret-777"} Bearer tok-secret-555',
      details: {
        accessToken: 'at-secret-111',
        openaiApiKey: 'sk-proj-22222222',
        'api-key': 'dash-secret-333',
        apiKey: 'camel-secret-444',
        key: 'plain-secret-555',
        jwt: 'eyJhbGciOiJIUzI1NiJ9.abc.def',
        nested: { 'API-KEY': 'nested-secret-666' },
        safeKeyCounter: 7,
      },
    });
    const read = await ipcHandles['diagnostics:read'](trustedEvent(), {});
    expect(read.ok).toBe(true);
    for (const secret of [
      'sk-live-999', 'at-secret-777', 'tok-secret-555', 'at-secret-111',
      'sk-proj-22222222', 'dash-secret-333', 'camel-secret-444',
      'plain-secret-555', 'eyJhbGciOiJIUzI1NiJ9', 'nested-secret-666',
    ]) {
      expect(read.content).not.toContain(secret);
    }
    expect(read.content).toContain('"safeKeyCounter":7');
    expect(read.content).toContain('[redacted]');
  });

  it('mirrors the renderer redaction for sessionToken/clientSecret/privateKey and escaped JSON quotes', async () => {
    await ipcHandles['diagnostics:append'](trustedEvent(), {
      level: 'info',
      category: 'engine',
      message: 'nested {"message":"{\\"apiKey\\":\\"plain-secret-777\\",\\"sessionToken\\":\\"tok-888\\"}"}',
      details: {
        sessionToken: 'session-secret-111',
        clientSecret: 'client-secret-222',
        privateKey: 'private-secret-333',
        tokenCount: 12,
        keyLength: 256,
        secretBytes: 48,
      },
    });
    const read = await ipcHandles['diagnostics:read'](trustedEvent(), {});
    expect(read.ok).toBe(true);
    for (const secret of [
      'plain-secret-777', 'tok-888', 'session-secret-111',
      'client-secret-222', 'private-secret-333',
    ]) {
      expect(read.content).not.toContain(secret);
    }
    expect(read.content).toContain('"tokenCount":12');
    expect(read.content).toContain('"keyLength":256');
    expect(read.content).toContain('"secretBytes":48');
  });

  it('tails from a byte offset without corrupting multibyte UTF-8', async () => {
    const filePath = path.join(tmpDir, 'selah-diagnostics.log');
    // The 700-byte tail starts mid-'中' (byte 10083, 82 bytes into that line),
    // then crosses a newline into a long line of 2-byte 'é' characters.
    // Slicing UTF-16 code units by a byte count would include the '中' line
    // and exceed maxBytes.
    fs.writeFileSync(
      filePath,
      'a'.repeat(10000) + '\n' + '中'.repeat(60) + '\n' + 'é'.repeat(300) + '\n',
      'utf8'
    );
    const read = await ipcHandles['diagnostics:read'](trustedEvent(), { maxBytes: 700 });
    expect(read.ok).toBe(true);
    expect(read.truncated).toBe(true);
    expect(read.content).toBe('é'.repeat(300) + '\n');
    expect(Buffer.byteLength(read.content, 'utf8')).toBeLessThanOrEqual(700);
    expect(read.content).not.toContain('中');
    expect(read.content).not.toContain('\uFFFD');
  });
});
