// server/logHub.js — locate, parse, group and tail the app's log files.
//
// Single source of truth for both /api/logs endpoints: the files the rest of
// the app already writes (main/logger.js, server/logger.js and
// main/diagnosticsLog.js all append through the shared BatchedLogWriter and
// name/format their lines via shared/logFiles.js, which this module reads
// back). The Electron main process hands the directory to this server via
// LD_LOG_DIR when it forks us; without it the endpoints report logs
// unavailable instead of guessing a path.
import { StringDecoder } from 'node:string_decoder';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { LOG_FILE_NAMES, RETAINED_ROTATIONS, formatLogLine } from '../shared/logFiles.js';

// `[2026-12-15T10:00:00.000Z] [WARN] [Category] message`
const LINE_RE = /^\[([^\]]+)\] \[([A-Za-z]+)\] \[([^\]]*)\] ([\s\S]*)$/;

const BACKLOG_BYTES = 64 * 1024;
const BACKLOG_LINES = 100;
const TAIL_INTERVAL_MS = 500;

// Secrets are masked here — on the read path — so every file /api/logs
// serves (main, server, diagnostics, and lines written before this code
// existed) passes one choke point instead of three writers each
// remembering to redact.
//
// The key runs are bounded ({0,64}) and anchored at a word start so a long
// tokenless word costs one linear scan, not a quadratic one (an unbounded
// version measured 232 ms on a single 8 KB line and never finished on a
// 2 MB line — redaction runs on the event loop that serves realtime
// updates). Accepted residuals, by design: values split across physical
// lines (PEM blocks, pretty-printed JSON, one-line PEM headers), unquoted
// values containing spaces (so only the first pair of `Cookie: a=1; b=2`),
// JWT segments shorter than 8 chars, scheme credentials shorter than 8
// chars (`Bearer abc1234`), keys with more than 64 chars before the
// keyword, bare `token <value>` prose — a space separator would mangle
// real lines like "token issued without admin key" — and aliases outside
// the keyword list (pwd/auth/passphrase/pin/code/key/signature), bare
// digitless scheme credentials (`Bearer abcdefghij`), and bare
// provider-prefixed tokens (`ghp_…`, `sk-…`) with no key context: widening
// to those collides with ordinary text (`exit code=`, `monkey=`), which the
// prose-safety tests pin, so these shapes stay fail-open by choice.
// The key is a CAPTURING group on purpose: the replacement strings below
// re-emit it as $1, and the quoted pattern's closing-quote backreference
// counts on stable group numbers.
const SECRET_KEY = String.raw`((?<![\w-])(?:[\w-]{0,64}(?:token|password|passwd|secret|apikey|api[-_]?key|admin[-_]?key|private[-_]?key|session|cookie|credential)[\w-]{0,64}|authorization))`;

const SECRET_PATTERNS = [
  // JWT-shaped strings, wherever they appear.
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-jwt]'],
  // Plain-delimited quoted values: run to the closing plain quote, consume
  // escape pairs inside, and re-emit an escaped close via $5 — so
  // {"password":"correct horse battery"} and password="abc\"xyztail" are
  // fully masked while sibling fields after a plain close survive. The two
  // value branches are disjoint (pairs start at a backslash, the other
  // refuses one), so a truncated backslash run is linear, not exponential.
  [new RegExp(`${SECRET_KEY}(\\\\?["']?\\s*[=:]\\s*)(["'])((?:\\\\.|(?!\\\\|\\3)[\\s\\S])*)(\\\\?)\\3`, 'gi'), '$1$2$3[redacted]$5$3'],
  // Escaped-delimited quoted values end only at a STRUCTURAL \" — one
  // followed by , or } — so sibling fields survive ({\"password\":\"a\",
  // \"note\":\"visible\"} keeps note) while double-encoded inner quotes
  // (a\\\"b) are consumed with the value instead of leaking their tail.
  // Residual: a value containing an escaped quote directly followed by , or
  // } ends early (fail-open on that shape only). Each position matches at
  // most one way, so the scan stays linear.
  [new RegExp(`${SECRET_KEY}(\\\\?["']?\\s*[=:]\\s*)(\\\\")((?:(?!\\\\"(?=[,}]))[\\s\\S])*)\\3`, 'gi'), '$1$2$3[redacted]$3'],
  // Unquoted values: key=value, bare JSON, escaped JSON (optional
  // backslashes around the separator), scheme-prefixed credentials
  // (Authorization: Bearer <opaque>).
  [new RegExp(`${SECRET_KEY}(\\\\?["']?\\s*[=:]\\s*\\\\?["']?)(?:(?:bearer|basic)\\s+)?(?:(?:\\[[^\\]]*\\])|(?:[^\\s"',}&\\\\]|\\\\(?!")))+`, 'gi'), '$1$2[redacted]'],
  // Bare scheme + credential. The digit lookahead keeps prose like
  // "Basic authentication failed" intact; 8+ chars keeps "Bearer of" safe.
  [/\b(bearer|basic)\s+(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  // URL userinfo: mysql://root:pw@host — everything between :// and @ is a
  // credential wherever it appears.
  [/\b([a-z][a-z0-9+.-]*):\/\/[^/\s:@]+:[^/\s@]+@/gi, '$1://[redacted]@'],
];

// Cheap linear pre-filter: most log lines contain none of these, and skip
// every pattern when they do not.
const SECRET_HINT_RE = /eyJ|token|password|passwd|secret|apikey|api[-_]?key|admin[-_]?key|private[-_]?key|session|cookie|credential|authorization|bearer|basic|:\/\//i;

const redactSecrets = (text) => (SECRET_HINT_RE.test(text)
  ? SECRET_PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text)
  : text);

/**
 * Parse first — structure (ts/level/category boundaries) always comes from
 * the ORIGINAL line, so redaction can never break LINE_RE — then redact the
 * two fields that can carry secrets: category and message. ts and level are
 * format-constrained single tokens and cannot hold a key=value secret.
 */
const parseAndRedact = (raw) => {
  const parsed = parseLogLine(raw);
  if (parsed.category) parsed.category = redactSecrets(parsed.category);
  parsed.message = redactSecrets(parsed.message);
  return parsed;
};

/** The configured log directory, or null when the server was started without one. */
export const resolveLogDir = () => (process.env.LD_LOG_DIR ? path.resolve(process.env.LD_LOG_DIR) : null);

/** Every readable log file for a directory with its source tag: oldest rotation first, active last. */
const logFiles = (dir) => Object.entries(LOG_FILE_NAMES).flatMap(([source, name]) => [
  ...Array.from({ length: RETAINED_ROTATIONS }, (_, i) => ({
    file: path.join(dir, `${name}.${RETAINED_ROTATIONS - i}`),
    source,
  })),
  { file: path.join(dir, name), source },
]);

/** Split one log line into the fields every consumer needs. Never throws. */
const parseLogLine = (raw) => {
  const match = LINE_RE.exec(raw);
  if (!match) return { ts: null, level: null, category: null, message: raw, raw };
  const ts = Number.isNaN(Date.parse(match[1])) ? null : match[1];
  return { ts, level: match[2].toUpperCase(), category: match[3], message: match[4], raw };
};

/** Local calendar day of an ISO timestamp — the day a church would name it. */
const dayOf = (ts) => {
  if (!ts) return null;
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/** Chronological by parsed time; undated lines sort after dated ones. */
const byTimestamp = (a, b) => {
  const at = a.ts ? Date.parse(a.ts) : NaN;
  const bt = b.ts ? Date.parse(b.ts) : NaN;
  if (Number.isNaN(at)) return Number.isNaN(bt) ? 0 : 1;
  if (Number.isNaN(bt)) return -1;
  return at - bt;
};

/**
 * Read every log file (rotations included) grouped into days: newest day
 * first, lines inside a day chronological, source-tagged (`[main] …`) and
 * secret-redacted. Returns null when no log directory is configured.
 */
export const collectLogs = async (day = null) => {
  const dir = resolveLogDir();
  if (!dir) return null;

  const days = new Map(); // day -> [{ ts, source, raw }]
  let totalLines = 0;

  for (const { file, source } of logFiles(dir)) {
    let content;
    try {
      content = await fsp.readFile(file, 'utf8');
    } catch {
      continue; // rotation or file not written yet — not an error
    }
    for (const raw of content.split('\n')) {
      if (!raw) continue;
      const parsed = parseAndRedact(raw);
      const lineDay = dayOf(parsed.ts) ?? 'undated';
      if (day !== null && lineDay !== day) continue;
      // Lines with a parseable timestamp are rebuilt from their (redacted)
      // fields; everything else — never matched, or a timestamp Date.parse
      // rejects — is served as its original (redacted) text, prefix intact,
      // matching what the stream emits for the same line.
      const line = parsed.ts
        ? formatLogLine({ ts: redactSecrets(parsed.ts), level: parsed.level, category: parsed.category, message: parsed.message })
        : redactSecrets(parsed.raw);
      let bucket = days.get(lineDay);
      if (!bucket) {
        bucket = [];
        days.set(lineDay, bucket);
      }
      bucket.push({ ts: parsed.ts, source, raw: line });
      totalLines += 1;
    }
  }

  // Newest day first; 'undated' (lines without a parseable timestamp) is not
  // a date, so it goes last instead of sorting under 'u' past every date.
  const dateKeys = [...days.keys()].filter((key) => key !== 'undated').sort().reverse();
  const orderedKeys = days.has('undated') ? [...dateKeys, 'undated'] : dateKeys;

  return {
    logDir: dir,
    day,
    totalLines,
    days: orderedKeys.map((key) => {
      const lines = days.get(key).sort(byTimestamp);
      return {
        day: key,
        lineCount: lines.length,
        lines: lines.map(({ source, raw }) => `[${source}] ${raw}`),
      };
    }),
  };
};

/**
 * Follow the active log files and hand new lines to onLine as they land.
 *
 * Polls byte offsets instead of watching the directory: rotation renames the
 * active file away, which breaks watchers, while an identity (dev:ino) change
 * or a shrink resets the offset trivially — and the old inode's unemitted
 * tail is drained from `.1` first, so a rotation never drops lines. Every
 * stat and read happens on one open handle, so identity, size and bytes
 * always describe the same inode. One state record per file holds offset,
 * partial line, decoder and identity together. A short backlog — sorted
 * chronologically, like the dump — is replayed through onLine after onReady.
 * Files created after start (the server log's first write) join at offset 0.
 */
export const createLogTailer = ({ dir, onReady, onLine }) => {
  const states = new Map(); // file -> { offset, pending, decoder, identity }
  let stopped = false;
  let ticking = false;
  let timer = null;

  const deliver = (entry) => {
    if (stopped) return;
    try {
      onLine(entry);
    } catch {
      // A dead stream must not stop the tailer's caller from continuing.
    }
  };

  const toEntry = (line, source) => {
    const { ts, level, category, message } = parseAndRedact(line);
    // Date.parse accepts legacy timestamps with trailing parenthesized text
    // (RFC strings + junk), so ts itself can carry a secret — mask it here;
    // day bucketing and ordering already used the unredacted value.
    return { ts: ts === null ? null : redactSecrets(ts), level, category, source, message };
  };
  const emit = (raw, source) => deliver(toEntry(raw, source));

  /** Open once, run, always close — stat and read then share one inode. */
  const withHandle = async (file, fn) => {
    const handle = await fsp.open(file, 'r');
    try {
      return await fn(handle);
    } finally {
      await handle.close().catch(() => {});
    }
  };

  /** Decode a chunk into completed lines, keeping the partial tail in state. */
  const splitLines = (state, chunk) => {
    const text = state.pending + state.decoder.write(chunk);
    const pieces = text.split('\n');
    state.pending = pieces.pop();
    return pieces;
  };

  /** Read a file's tail for backlog and set the live offset past it. */
  const prime = async (file) => {
    try {
      return await withHandle(file, async (handle) => {
        const info = await handle.stat();
        const start = Math.max(0, info.size - BACKLOG_BYTES);
        const buffer = Buffer.alloc(info.size - start);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
        const state = {
          offset: start + bytesRead,
          pending: '',
          decoder: new StringDecoder('utf8'), // keeps a partial multibyte char for the next read
          identity: `${info.dev}:${info.ino}`,
        };
        states.set(file, state);
        const lines = splitLines(state, buffer.subarray(0, bytesRead));
        // Drop a torn first line when the window cut it — and only then: a
        // window starting exactly after a \n begins with a whole line.
        let dropFirst = false;
        if (start > 0 && lines.length > 0) {
          const prev = Buffer.alloc(1);
          const { bytesRead: checked } = await handle.read(prev, 0, 1, start - 1);
          dropFirst = checked === 1 && prev[0] !== 0x0a;
        }
        const kept = (dropFirst ? lines.slice(1) : lines).filter(Boolean);
        return kept.slice(-BACKLOG_LINES);
      });
    } catch {
      return []; // file absent at connect — it joins live at offset 0 instead
    }
  };

  const resetState = (state) => {
    state.offset = 0;
    state.pending = '';
    state.decoder = new StringDecoder('utf8');
  };

  /**
   * Lines appended to the old inode after our last tick were renamed into
   * `.1` by the rotation — read them before switching to the new file.
   * Only drained when `.1` really is our old inode (a second rotation
   * within one tick moves it to `.2`; that narrow loss is accepted).
   */
  const drainRotatedTail = async (file, source, state) => {
    try {
      await withHandle(`${file}.1`, async (handle) => {
        const info = await handle.stat();
        if (`${info.dev}:${info.ino}` !== state.identity || info.size <= state.offset) return;
        const length = info.size - state.offset;
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, state.offset);
        for (const raw of splitLines(state, buffer.subarray(0, bytesRead))) {
          if (raw) emit(raw, source);
        }
      });
    } catch {
      // The rotated file is already gone — accept the loss rather than fail the stream.
    }
  };

  const tick = async () => {
    if (stopped || ticking) return; // never overlap: concurrent ticks would re-read the same offset
    ticking = true;
    try {
      for (const [source, name] of Object.entries(LOG_FILE_NAMES)) {
        const file = path.join(dir, name);
        const existing = states.get(file) ?? null;
        try {
          await withHandle(file, async (handle) => {
            const info = await handle.stat();
            let state = existing;
            if (!state) {
              state = { offset: 0, pending: '', decoder: new StringDecoder('utf8'), identity: null };
              states.set(file, state);
            }
            const identity = `${info.dev}:${info.ino}`;
            // A new inode at the same path is a rotation: the replacement can
            // already be larger than our offset, so size alone cannot detect it.
            if (state.identity !== null && state.identity !== identity) {
              await drainRotatedTail(file, source, state);
              resetState(state);
            }
            if (info.size < state.offset) resetState(state); // same file truncated
            state.identity = identity;
            if (info.size <= state.offset) return;
            const length = info.size - state.offset;
            const buffer = Buffer.alloc(length);
            const { bytesRead } = await handle.read(buffer, 0, length, state.offset);
            state.offset += bytesRead;
            for (const raw of splitLines(state, buffer.subarray(0, bytesRead))) {
              if (raw) emit(raw, source);
            }
          });
        } catch (error) {
          if (error?.code === 'ENOENT' && existing) {
            // Rotated away and not yet recreated — drain the tail we still
            // owe, then forget the file until it reappears.
            await drainRotatedTail(file, source, existing);
            states.delete(file);
          }
          // Otherwise missing or unreadable right now — the next tick re-checks.
        }
        if (stopped) return;
      }
    } finally {
      ticking = false;
    }
  };

  const start = async () => {
    const backlog = [];
    for (const [source, name] of Object.entries(LOG_FILE_NAMES)) {
      const lines = await prime(path.join(dir, name));
      for (const raw of lines) backlog.push(toEntry(raw, source));
      if (stopped) return;
    }
    backlog.sort(byTimestamp);
    try {
      onReady({ logDir: dir, files: Object.values(LOG_FILE_NAMES), backlogLines: backlog.length });
    } catch {
      // Stream already gone — nothing to announce.
    }
    for (const entry of backlog) deliver(entry);
    if (stopped) return;
    timer = setInterval(() => { void tick(); }, TAIL_INTERVAL_MS);
    timer.unref?.();
  };

  const stop = () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  void start().catch(() => {
    // A tailer that cannot start leaves the stream with no lines; it must
    // never become an unhandled rejection in the server.
  });
  return { stop };
};
