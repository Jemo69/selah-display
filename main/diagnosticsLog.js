/**
 * main/diagnosticsLog.js — the detailed diagnostics file and its IPC surface.
 *
 * One dedicated file, `selah-diagnostics.log`, separate from the
 * main warn/error log: this one carries the verbose timing/count/outcome
 * entries the Diagnostics preferences section copies for support. Rotation
 * and per-line caps come from BatchedLogWriter, so a long service cannot
 * grow the file without bound.
 *
 * Two producers write here:
 *  1. the main process, via `diagMain(level, category, message, details)`
 *     (probe durations, start decisions, download outcomes, relay drops);
 *  2. the renderer, via the `diagnostics:append` channel (engine lifecycle,
 *     Bible navigation/search/import timings, UI errors).
 *
 * The renderer NEVER sends payload text: its diagnostics module redacts
 * transcript/audio/token keys before forwarding, and this module re-checks
 * the same denylist on the way in. Defence in both places, because a log
 * file full of sermon text would be the privacy hole the rest of the
 * feature was built to close.
 */
import { createRequire } from 'node:module';
import { open, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BatchedLogWriter } from './batchedLogWriter.js';
import { isTrustedIpcSender } from './ipcSecurity.js';
import createMainLogger from './logger.js';

const log = createMainLogger('Diagnostics');

/** Canonical key names (lowercase, alphanumeric only) that must never reach the log. */
const REDACTED_KEYS = new Set([
  'text',
  'transcript',
  'segment',
  'segments',
  'partial',
  'note',
  'audio',
  'frames',
  'frame',
  'pcm',
  'wav',
  'token',
  'enginetoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'key',
  'jwt',
  'secret',
  'password',
  'authorization',
  'versetext',
  'content',
  'body',
  'payload',
]);

/**
 * Safe, non-secret suffixes: these describe a secret (a count, length, type,
 * status, …) rather than carrying its value. Checked before the generic
 * token/secret/key suffix rule so diagnostics can still report e.g.
 * `tokenCount` or `safeKeyCounter` without redacting useful numbers.
 */
const SAFE_KEY_SUFFIXES =
  /(?:count|length|size|bytes|chars|type|kind|status|present|configured|required|enabled|available|source|hint|prefix|id|name|label|url|bits|version|attempts|failures|errors|masked|expiresat|ttl)$/;

const isRedactedKey = (key) => {
  const canonical = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (REDACTED_KEYS.has(canonical)) return true;
  if (SAFE_KEY_SUFFIXES.test(canonical)) return false;
  return /(?:token|secret|key|jwt|password|authorization)$/.test(canonical);
};

const MAX_READ_BYTES = 512 * 1024;

// Strip line breaks and other control characters so a renderer-supplied value
// cannot forge extra log lines, then scrub secrets embedded in free text.
// The optional (possibly backslash-escaped) quotes catch both JSON
// `"apiKey": "sk-live-999"` and escaped JSON inside a JSON string:
// `{"message":"{\"apiKey\":\"plain-secret-777\"}"}`.
const SECRET_IN_TEXT =
  /\b([A-Za-z0-9_-]*(?:api[_-]?key|apikey|key|jwt|token|secret|password|authorization))\b(?:\\?")?\s*[:=]\s*(?:\\?"([^"\\]*(?:\\.[^"\\]*)*)\\?"|\\?'([^'\\]*(?:\\.[^'\\]*)*)\\?'|([^\s,;}\]]+))/gi;
const JWT_IN_TEXT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const BEARER_IN_TEXT = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SK_KEY_IN_TEXT = /\bsk-[A-Za-z0-9_-]{4,}\b/g;

const scrubText = (value) =>
  String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(BEARER_IN_TEXT, 'Bearer [redacted]')
    .replace(SK_KEY_IN_TEXT, '[redacted]')
    .replace(SECRET_IN_TEXT, '$1=[redacted]')
    .replace(JWT_IN_TEXT, '[redacted]');

const sanitize = (value, depth = 0) => {
  if (depth > 6) return '[truncated: depth]';
  if (Array.isArray(value)) {
    return value.length > 50
      ? value.slice(0, 50).map((entry) => sanitize(entry, depth + 1)).concat([`… +${value.length - 50} more`])
      : value.map((entry) => sanitize(entry, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = isRedactedKey(key)
        ? (typeof entry === 'string' ? `[redacted ${entry.length} chars]` : '[redacted]')
        : sanitize(entry, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') {
    const clean = scrubText(value);
    if (clean.length > 2000) {
      return `${clean.slice(0, 2000)}… [truncated ${clean.length - 2000} chars]`;
    }
    return clean;
  }
  return value;
};

const formatLine = (entry) => {
  const ts = scrubText(typeof entry?.ts === 'string' ? entry.ts : new Date().toISOString());
  const level = scrubText(entry?.level || 'info').toUpperCase();
  const category = scrubText(entry?.category || 'app');
  const message = scrubText(entry?.message || '');
  let suffix = '';
  if (entry?.details && typeof entry.details === 'object') {
    try {
      suffix = ` ${JSON.stringify(sanitize(entry.details))}`;
    } catch {
      suffix = ' [details unserializable]';
    }
  }
  return `[${ts}] [${level}] [${category}] ${message}${suffix}`;
};

let configuredDir = null;
let writer = null;

let cachedElectronApp = null;
let electronAppResolved = false;

/** Electron's app only — null under plain node (control server) or tests. */
const electronApp = () => {
  if (electronAppResolved) return cachedElectronApp;
  electronAppResolved = true;
  try {
    if (!globalThis.process?.versions?.electron) return null;
    const req = createRequire(import.meta.url);
    cachedElectronApp = req('electron')?.app ?? null;
  } catch {
    cachedElectronApp = null;
  }
  return cachedElectronApp;
};

const resolveLogDir = () => {
  if (configuredDir) return configuredDir;
  try {
    const app = electronApp();
    if (app && typeof app.getPath === 'function') return app.getPath('logs');
  } catch {
    // Plain node (control server) or tests — caller must configure.
  }
  return null;
};

/** Override the log directory (tests, portable setups). */
export const configureMainDiagnosticsDir = (dir) => {
  configuredDir = dir || null;
  if (writer) {
    void writer.close().catch(() => {});
    writer = null;
  }
};

export const diagnosticsFilePath = () => {
  const dir = resolveLogDir();
  return dir ? path.join(dir, 'selah-diagnostics.log') : null;
};

const ensureWriter = () => {
  if (writer) return writer;
  const filePath = diagnosticsFilePath();
  if (!filePath) return null;
  try {
    writer = new BatchedLogWriter(filePath);
  } catch {
    writer = null;
  }
  return writer;
};

/**
 * Record one main-process diagnostics entry. Best-effort and synchronous
 * from the caller's point of view (the writer batches). Never throws.
 */
export const diagMain = (level, category, message, details) => {
  try {
    const target = ensureWriter();
    if (!target) return null;
    const line = formatLine({ ts: new Date().toISOString(), level, category, message, details });
    target.write(line);
    return line;
  } catch {
    return null;
  }
};

/** Flush queued lines (tests, and before `diagnostics:read`).
 *
 * Waits for the queue to drain instead of firing a single flush: the
 * writer auto-flushes mid-batch without awaiting, and a lone `flush()`
 * issued while that auto-flush is in flight is a documented no-op. A copy
 * taken in that window would read a stale (or missing) file.
 */
export const flushDiagnostics = async () => {
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (!writer) return;
      if ((writer.pendingLines ?? 0) === 0 && !writer.flushing) return;
      await writer.flush();
      if ((writer.pendingLines ?? 0) === 0 && !writer.flushing) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } catch {
    // Ignore.
  }
};

/** Synchronous flush for fatal crash handlers (before app.exit(1)). */
export const flushDiagnosticsSync = () => {
  try {
    writer?.flushSync();
  } catch {
    // Ignore.
  }
};

/** Flush and stop the diagnostics sink (app shutdown). */
export const closeDiagnosticsSync = () => {
  try {
    writer?.closeSync();
    writer = null;
  } catch {
    // Ignore.
  }
};

/**
 * Register the renderer's diagnostics IPC surface (Electron main only).
 * Registration only — no filesystem touch until the first append or read.
 * Pass { ipcMain } explicitly in tests; otherwise resolved lazily from
 * Electron, and a no-op without the bridge (control server, plain node).
 */
export const registerDiagnosticsIpc = ({ ipcMain = null } = {}) => {
  try {
    if (!ipcMain) {
      if (!globalThis.process?.versions?.electron) return { diagMain, flushDiagnostics, diagnosticsFilePath };
      const req = createRequire(import.meta.url);
      ipcMain = req('electron')?.ipcMain ?? null;
    }
  } catch {
    ipcMain = null;
  }
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    return { diagMain, flushDiagnostics, diagnosticsFilePath };
  }

  const rejectUntrusted = (event) => {
    log.warn('Blocked diagnostics IPC from untrusted sender');
    return { ok: false, reason: 'untrusted-sender' };
  };

  ipcMain.handle('diagnostics:append', (event, entry) => {
    if (!isTrustedIpcSender(event)) return rejectUntrusted(event);
    if (!entry || typeof entry !== 'object') return { ok: false, reason: 'bad-entry' };
    diagMain(entry.level, entry.category, entry.message, entry.details);
    return { ok: true };
  });

  ipcMain.handle('diagnostics:info', async (event) => {
    if (!isTrustedIpcSender(event)) return rejectUntrusted(event);
    const filePath = diagnosticsFilePath();
    if (!filePath) return { ok: false, reason: 'no-log-dir' };
    try {
      await flushDiagnostics();
      const info = await stat(filePath);
      return { ok: true, path: filePath, bytes: info.size, mtimeMs: info.mtimeMs };
    } catch (error) {
      return { ok: false, reason: 'unreadable', error: error?.message || String(error), path: filePath };
    }
  });

  ipcMain.handle('diagnostics:read', async (event, options = {}) => {
    if (!isTrustedIpcSender(event)) return rejectUntrusted(event);
    const filePath = diagnosticsFilePath();
    if (!filePath) return { ok: false, reason: 'no-log-dir' };
    try {
      await flushDiagnostics();
      const info = await stat(filePath);
      const maxBytes = Math.min(
        Number(options?.maxBytes) > 0 ? Number(options.maxBytes) : MAX_READ_BYTES,
        MAX_READ_BYTES
      );
      const start = Math.max(0, info.size - maxBytes);
      const handle = await readFileChunk(filePath, start, info.size - start);
      return {
        ok: true,
        path: filePath,
        bytes: info.size,
        truncated: start > 0,
        content: handle,
      };
    } catch (error) {
      return { ok: false, reason: 'unreadable', error: error?.message || String(error), path: filePath };
    }
  });

  return { diagMain, flushDiagnostics, diagnosticsFilePath };
};

const readFileChunk = async (filePath, start, length) => {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    const content = buffer.subarray(0, bytesRead).toString('utf8');
    // Drop a partial first line when tailing: it may be half a JSON detail.
    if (start > 0) {
      const newline = content.indexOf('\n');
      return newline >= 0 ? content.slice(newline + 1) : content;
    }
    return content;
  } finally {
    await handle.close();
  }
};
