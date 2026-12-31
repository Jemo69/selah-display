// Route-level proof for the /api/logs endpoints: the dump really groups by
// day (newest first, chronological inside a day, source-tagged), the day
// filter narrows it, rotations are included, and the SSE stream replays a
// backlog then follows live appends until the client disconnects. Everything
// runs against a throwaway LD_LOG_DIR.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import createLogRouter, { createLogAccess } from '../server/logRoutes.js';

const router = createLogRouter();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  throw new Error('timed out waiting for condition');
};

const callRoute = (url) => new Promise((resolve, reject) => {
  const [pathname, search = ''] = url.split('?');
  const req = {
    method: 'GET',
    url: pathname,
    headers: {},
    query: Object.fromEntries(new URLSearchParams(search)),
    on: () => {}, // the dump never subscribes to connection events
  };
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      resolve(this);
    },
  };
  router.handle(req, res, (err) => (err ? reject(err) : resolve(res)));
});

const openStream = ({ writeResult = true } = {}) => {
  const req = new EventEmitter();
  req.method = 'GET';
  req.url = '/stream';
  req.headers = {};
  const chunks = [];
  const res = {
    headers: {},
    destroyed: false,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    flushHeaders() {},
    write(chunk) {
      chunks.push(String(chunk));
      return writeResult;
    },
    destroy() {
      this.destroyed = true;
    },
    on() {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
    },
  };
  router.handle(req, res, (err) => {
    if (err) throw err;
  });
  return { req, res, chunks };
};

let dir = null;

const writeLog = (name, lines) => fsp.writeFile(path.join(dir, name), `${lines.join('\n')}\n`);

// Local-time ISO stamps so day grouping is deterministic in any timezone.
const at = (month, day, hour, minute) => new Date(2026, month, day, hour, minute).toISOString();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-routes-'));
  process.env.LD_LOG_DIR = dir;
});

afterEach(() => {
  delete process.env.LD_LOG_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe('GET /api/logs (dump)', () => {
  it('groups lines by day, newest day first, chronological inside a day', async () => {
    await writeLog('selah-main.log', [
      `[${at(11, 15, 21, 0)}] [WARN] [Backend] newest`,
      `[${at(11, 14, 9, 0)}] [INFO] [Backend] older day`,
      `[${at(11, 15, 8, 0)}] [ERROR] [Backend] morning`,
    ]);
    await writeLog('selah-server.log', [
      `[${at(11, 15, 10, 0)}] [INFO] [API] server line`,
    ]);

    const res = await callRoute('/');

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.headers['Cache-Control']).toBe('no-store'); // SEC-3
    expect(res.body.logDir).toBe(path.resolve(dir));
    expect(res.body.days.map((d) => d.day)).toEqual(['2026-12-15', '2026-12-14']);
    expect(res.body.days[0].lines).toEqual([
      `[main] [${at(11, 15, 8, 0)}] [ERROR] [Backend] morning`,
      `[server] [${at(11, 15, 10, 0)}] [INFO] [API] server line`,
      `[main] [${at(11, 15, 21, 0)}] [WARN] [Backend] newest`,
    ]);
    expect(res.body.days[1].lineCount).toBe(1);
    expect(res.body.totalLines).toBe(4);
  });

  it('includes rotated siblings so a dump reaches older days', async () => {
    await writeLog('selah-main.log.1', [`[${at(11, 13, 7, 0)}] [INFO] [Backend] rotated away`]);
    await writeLog('selah-main.log', [`[${at(11, 15, 7, 0)}] [INFO] [Backend] active`]);

    const res = await callRoute('/');

    expect(res.statusCode).toBe(200);
    expect(res.body.days.map((d) => d.day)).toEqual(['2026-12-15', '2026-12-13']);
    expect(res.body.days[1].lines).toEqual([
      `[main] [${at(11, 13, 7, 0)}] [INFO] [Backend] rotated away`,
    ]);
  });

  it('narrows to one day with ?day= and rejects a malformed day', async () => {
    await writeLog('selah-main.log', [
      `[${at(11, 14, 9, 0)}] [INFO] [Backend] keep`,
      `[${at(11, 15, 9, 0)}] [INFO] [Backend] skip`,
    ]);

    const filtered = await callRoute('/?day=2026-12-14');
    expect(filtered.statusCode).toBe(200);
    expect(filtered.body.days.map((d) => d.day)).toEqual(['2026-12-14']);
    expect(filtered.body.totalLines).toBe(1);

    const malformed = await callRoute('/?day=12/14/2026');
    expect(malformed.statusCode).toBe(400);
    expect(malformed.body.success).toBe(false);

    // Date.parse would roll this over to March — the route must not.
    const impossible = await callRoute('/?day=2026-02-31');
    expect(impossible.statusCode).toBe(400);
  });

  it('reports 503 when the server was started without a log directory', async () => {
    delete process.env.LD_LOG_DIR;

    const res = await callRoute('/');

    expect(res.statusCode).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('log-dir-unset');
  });

  it('sorts undated lines after every dated day', async () => {
    await writeLog('selah-main.log', [
      'plain line with no timestamp',
      `[${at(11, 15, 9, 0)}] [INFO] [Backend] dated`,
    ]);

    const res = await callRoute('/');

    expect(res.body.days.map((d) => d.day)).toEqual(['2026-12-15', 'undated']);
    expect(res.body.days[1].lines).toEqual(['[main] plain line with no timestamp']);
  });

  it('round-trips writer-formatted lines through the dump (format contract)', async () => {
    const { BatchedLogWriter } = await import('../shared/batchedLogWriter.js');
    const { formatLogLine } = await import('../shared/logFiles.js');
    const ts = new Date(2026, 11, 15, 12, 0).toISOString();
    const writer = new BatchedLogWriter(path.join(dir, 'selah-main.log'), { flushIntervalMs: 60000 });
    writer.write(formatLogLine({ ts, level: 'warn', category: 'Contract', message: 'round trip {"a":1}' }));
    await writer.drain();

    const res = await callRoute('/');

    expect(res.body.days.map((d) => d.day)).toEqual(['2026-12-15']);
    expect(res.body.days[0].lines).toEqual([
      `[main] [${ts}] [WARN] [Contract] round trip {"a":1}`,
    ]);
  });

  it('keeps an Error stack on one parsed line (no undated split)', async () => {
    const { BatchedLogWriter } = await import('../shared/batchedLogWriter.js');
    const { formatSinkLine } = await import('../shared/logFiles.js');
    const writer = new BatchedLogWriter(path.join(dir, 'selah-server.log'), { flushIntervalMs: 60000 });
    writer.write(formatSinkLine({
      ts: new Date(2026, 11, 15, 12, 0).toISOString(),
      level: 'error',
      category: 'Boom',
      args: ['kaboom', new Error('stack here')],
    }));
    await writer.drain();

    const res = await callRoute('/');

    expect(res.body.days.map((d) => d.day)).toEqual(['2026-12-15']); // nothing fell into 'undated'
    expect(res.body.totalLines).toBe(1);
    expect(res.body.days[0].lines[0]).toContain('Error: stack here');
    expect(res.body.days[0].lines[0]).toContain(' | '); // frames folded, not split
  });

  it('redacts secrets on the read path', async () => {
    await writeLog('selah-main.log', [
      `[${at(11, 15, 9, 0)}] [ERROR] [Auth] login failed {"accessToken":"abc123secret"}`,
      `[${at(11, 15, 9, 1)}] [WARN] [Net] header Authorization: Bearer opaquesecret999`,
      `[${at(11, 15, 9, 2)}] [ERROR] [Auth] raw jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sigpart123`,
      `[${at(11, 15, 9, 3)}] [INFO] [Server] api token issued without admin key`,
      `[${at(11, 15, 9, 4)}] [ERROR] [Auth] pw {"password":"correct horse battery"}`,
      `[${at(11, 15, 9, 5)}] [WARN] [Net] body {\\"accessToken\\":\\"escaped12345\\"}`,
      `[${at(11, 15, 9, 6)}] [ERROR] [Key] private_key=AAECAwQF`,
      `[${at(11, 15, 9, 7)}] [WARN] [Auth] issued Bearer opaquecred123`,
      `[${at(11, 15, 9, 8)}] [WARN] [Net] esc {\\"password\\":\\"sneaky escaped words\\"}`,
      `[${at(11, 15, 9, 9)}] [ERROR] [Auth] inner password="abc\\"xyztail"`,
      `[${at(11, 15, 9, 12)}] [WARN] [Token:dumpsecret99] cat line`,
      `[${at(11, 15, 9, 13)}] [WARN] [A] arr tokens=["abc123secret"]`,
      `[bogus-timestamp] [INFO] [Cat] hello there`,
      `[bogus-ts] [WARN] [Token:secretBogus11] password=hunter2xyz`,
      `no-structure line password=supersecretvalue`,
      `[Mon, 15 Dec 2026 09:00:00 GMT (password=topsecret123)] [WARN] [Auth] legacy ts line`,
      `db connect mysql://root:pw12345@dbhost/prod`,
      `[${at(11, 15, 9, 11)}] [WARN] [A] dblenc {\\"password\\":\\"a\\\\\\"bSupersecret\\",\\"note\\":\\"visible\\"}`,
      `[${at(11, 15, 9, 10)}] [WARN] [A] esc-fields {\\"password\\":\\"a\\",\\"note\\":\\"visible\\"}`,
    ]);

    const res = await callRoute('/');
    const text = res.body.days[0].lines.join('\n');

    expect(text).not.toContain('abc123secret');
    expect(text).not.toContain('opaquesecret999');
    expect(text).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(text).not.toContain('correct horse battery'); // quoted multi-word value
    expect(text).not.toContain('escaped12345'); // escaped JSON separator
    expect(text).not.toContain('AAECAwQF'); // private_key=
    expect(text).not.toContain('opaquecred123'); // bare Bearer credential
    expect(text).not.toContain('sneaky escaped words'); // escaped multi-word value
    expect(text).not.toContain('xyztail'); // escaped quote inside a quoted value
    // Sibling fields survive an escaped-delimited redaction, exactly.
    expect(text).toContain('{\\"password\\":\\"[redacted]\\",\\"note\\":\\"visible\\"}');
    expect(text).toContain('[redacted');
    // Prose that merely contains the word "token" is never mangled.
    expect(text).toContain('api token issued without admin key');
    // Structure comes from the original line: redaction never breaks it.
    expect(text).not.toContain('dumpsecret99');
    expect(text).toContain('[Token:[redacted]]');
    expect(text).not.toContain('abc123secret'); // array-shaped value
    expect(text).toContain('tokens=[redacted]');
    // Undated lines keep their prefix but never their secrets — both
    // shapes (bogus timestamp, no structure at all) are masked just like
    // every dated line.
    expect(res.body.days.map((d) => d.day)).toContain('undated');
    const undated = res.body.days.find((d) => d.day === 'undated');
    expect(undated.lineCount).toBe(4); // + the structureless mysql:// line
    expect(undated.lines).toContain('[main] [bogus-timestamp] [INFO] [Cat] hello there');
    expect(undated.lines.join('\n')).toContain('[bogus-ts] [WARN]');
    expect(undated.lines.join('\n')).toContain('password=[redacted]');
    const allText = res.body.days.flatMap((d) => d.lines).join('\n');
    expect(allText).not.toContain('hunter2xyz');
    expect(allText).not.toContain('supersecretvalue');
    // Date.parse accepts legacy timestamps with trailing parenthesized text —
    // the secret inside ts must be masked on the served line too.
    expect(allText).not.toContain('topsecret123');
    expect(allText).toContain('legacy ts line');
    expect(allText).not.toContain('pw12345');
    expect(allText).toContain('mysql://[redacted]@dbhost/prod');
    // Double-encoded inner quote: the value runs to its structural close.
    expect(text).not.toContain('bSupersecret');
    const dblLine = res.body.days.flatMap((d) => d.lines).find((l) => l.includes('dblenc'));
    expect(dblLine).toContain('{\\"password\\":\\"[redacted]\\",\\"note\\":\\"visible\\"}');
  });

  it('parses a truncated backslash run without freezing the event loop', async () => {
    // An unclosed quote plus a backslash run used to block the event loop
    // (22 s at 40 backslashes, hours at 80): the value branches must stay
    // disjoint. Run it in a child with a hard timeout — an exponential
    // regression hangs the child, not this suite.
    await writeLog('selah-main.log', [
      `[${at(11, 15, 9, 0)}] [ERROR] [Auth] trunc password="${'\\'.repeat(80)}`,
    ]);
    const script = [
      `process.env.LD_LOG_DIR = ${JSON.stringify(dir)};`,
      `const { collectLogs } = await import(${JSON.stringify(pathToFileURL(path.resolve('server/logHub.js')).href)});`,
      'const t0 = Date.now();',
      'await collectLogs();',
      'process.exit(Date.now() - t0 > 3000 ? 2 : 0);',
    ].join('\n');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      timeout: 8000,
      encoding: 'utf8',
    });
    expect(child.status).toBe(0);
  }, 15000);

  it('caps concurrent dumps at four with 429', async () => {
    await writeLog('selah-main.log', [`[${at(11, 15, 9, 0)}] [INFO] [A] line`]);
    // Each handler bumps the counter synchronously before its first await,
    // so five back-to-back calls deterministically hit the cap.
    const inFlight = [callRoute('/'), callRoute('/'), callRoute('/'), callRoute('/')];
    const fifth = await callRoute('/');
    expect(fifth.statusCode).toBe(429);
    expect(fifth.body.success).toBe(false);
    const results = await Promise.all(inFlight);
    for (const res of results) expect(res.statusCode).toBe(200);
  });
});

describe('GET /api/logs/stream (SSE)', () => {
  it('replays a backlog, follows live lines, stops after the client closes', async () => {
    const file = path.join(dir, 'selah-main.log');
    await writeLog('selah-main.log', [`[${at(11, 15, 9, 0)}] [INFO] [Boot] backlog line`]);

    const { req, res, chunks } = openStream();
    const all = () => chunks.join('');

    await waitFor(() => chunks.some((c) => c.includes('event: ready')));
    expect(res.headers['Content-Type']).toContain('text/event-stream');
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(all()).toContain('backlog line');
    expect(all()).toContain('"source":"main"');

    await fsp.appendFile(file, `[${at(11, 15, 9, 1)}] [WARN] [Live] live line\n`);
    await waitFor(() => all().includes('live line'));
    expect(all()).toContain('"level":"WARN"');
    const liveEvent = chunks.find((c) => c.includes('live line'));
    expect(liveEvent).toContain('"source":"main"');

    req.emit('close');
    await fsp.appendFile(file, `[${at(11, 15, 9, 2)}] [ERROR] [After] after close\n`);
    await sleep(750); // longer than one 500 ms poll tick
    expect(all()).not.toContain('after close');
  });

  it('reports 503 without a log directory', async () => {
    delete process.env.LD_LOG_DIR;

    const { res } = openStream();

    await waitFor(() => res.body !== undefined);
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe('log-dir-unset');
  });

  it('reads a rotated replacement from byte zero even when it is larger than the old offset', async () => {
    const file = path.join(dir, 'selah-server.log');
    await writeLog('selah-server.log', [`[${at(11, 15, 9, 0)}] [INFO] [Gen] first generation`]);

    const { req, chunks } = openStream();
    const all = () => chunks.join('');
    await waitFor(() => all().includes('first generation'));

    // Rotation: old content renamed away, replacement immediately larger
    // than the live offset — a size-only check would skip its head.
    await fsp.rename(file, `${file}.1`);
    await fsp.writeFile(
      file,
      `[${at(11, 15, 9, 1)}] [INFO] [Gen] ${'x'.repeat(4000)}\n[${at(11, 15, 9, 2)}] [INFO] [Gen] second line after rotation\n`
    );

    await waitFor(() => all().includes('second line after rotation'));
    // The replacement's head must survive: its timestamp parsed into the
    // event proves the reader did not skip to the old offset.
    expect(all()).toContain(`"ts":"${at(11, 15, 9, 1)}"`);
    req.emit('close');
  });

  it('rejects a ninth concurrent stream with 429', async () => {
    const open = [];
    try {
      for (let i = 0; i < 8; i += 1) open.push(openStream());
      const ninth = openStream();
      await waitFor(() => ninth.res.body !== undefined || ninth.res.statusCode === 429);
      expect(ninth.res.statusCode).toBe(429);
      expect(ninth.res.body.success).toBe(false);
    } finally {
      for (const stream of open) stream.req.emit('close');
    }
  });

  it('emits lines appended just before a rotation (drained from .1)', async () => {
    const file = path.join(dir, 'selah-main.log');
    await writeLog('selah-main.log', [`[${at(11, 15, 9, 0)}] [INFO] [Rot] generation one`]);

    const { req, chunks } = openStream();
    const all = () => chunks.join('');
    await waitFor(() => all().includes('generation one'));

    // Append and rotate back-to-back inside one tick window: no tick can
    // observe the append in the active file, so only the .1 drain can
    // deliver it.
    await fsp.appendFile(file, `[${at(11, 15, 9, 1)}] [WARN] [Rot] last line before rotation\n`);
    await fsp.rename(file, `${file}.1`);
    await fsp.writeFile(file, `[${at(11, 15, 9, 2)}] [INFO] [Rot] new generation\n`);

    await waitFor(() => all().includes('last line before rotation'));
    expect(all()).toContain('"level":"WARN"');
    const drainedEvent = chunks.find((c) => c.includes('last line before rotation'));
    expect(drainedEvent).toContain('"source":"main"');
    // The replacement can land on a later poll tick than the drained tail
    // (the tailer polls at 500ms, and a tick may observe the append before
    // the rename), so wait for it instead of asserting on the same instant.
    await waitFor(() => all().includes('new generation'));
    req.emit('close');
  });

  it('survives a backlog burst, destroys after sustained backpressure', async () => {
    const file = path.join(dir, 'selah-main.log');
    const burst = Array.from({ length: 120 }, (_, i) => `[${at(11, 15, 9, i % 60)}] [INFO] [Spam] line ${i}`);
    await writeLog('selah-main.log', burst);

    const { res, chunks } = openStream({ writeResult: false });

    // The burst itself must not destroy a reader that might still drain —
    // a count-based guard would close at the 100th false write, mid-replay.
    await waitFor(() => chunks.filter((c) => c.includes('event: line')).length >= 99);
    expect(res.destroyed).toBe(false);

    // Sustained false writes past MAX_STALL_MS (no drain ever) do destroy it.
    const deadline = Date.now() + 8000;
    let n = 120;
    while (!res.destroyed && Date.now() < deadline) {
      await fsp.appendFile(file, `[${at(11, 15, 9, n % 60)}] [INFO] [Spam] line ${n}\n`);
      n += 1;
      await sleep(150);
    }
    expect(res.destroyed).toBe(true);
  });

  it('keeps the first backlog line when the window starts on a line boundary', async () => {
    // 40-char prefix + 65495 payload + \n = 65536, so the 64 KB backlog
    // window starts exactly after line one's newline.
    const bigLine = (ch) => `[${at(11, 15, 9, 0)}] [INFO] [Win] ${ch.repeat(65495)}`;
    await writeLog('selah-main.log', [bigLine('x'), bigLine('y')]);

    const { req, chunks } = openStream();
    await waitFor(() => chunks.some((c) => c.includes('event: ready')));

    const ready = chunks.find((c) => c.includes('event: ready'));
    expect(ready).toContain('"backlogLines":1');
    expect(chunks.join('')).toContain('yyyy');
    req.emit('close');
  });

  it('drops a torn head when the window starts mid-line', async () => {
    // Short line, then a line longer than the 64 KB window: the window
    // starts inside it, so the fragment must not be replayed.
    await writeLog('selah-main.log', [
      `[${at(11, 15, 9, 0)}] [INFO] [Win] short`,
      `[${at(11, 15, 9, 1)}] [INFO] [Win] ${'x'.repeat(70000)}`,
    ]);

    const { req, chunks } = openStream();
    await waitFor(() => chunks.some((c) => c.includes('event: ready')));

    const ready = chunks.find((c) => c.includes('event: ready'));
    expect(ready).toContain('"backlogLines":0');
    req.emit('close');
  });

  it('redacts secrets in streamed line events', async () => {
    await writeLog('selah-server.log', [
      `[${at(11, 15, 9, 0)}] [ERROR] [Auth] login {"password":"correct horse battery"}`,
      `[${at(11, 15, 9, 1)}] [WARN] [Token:secretxyz] category secret`,
      `[Mon, 15 Dec 2026 09:00:00 GMT (password=topsecret123)] [WARN] [Auth] legacy ts line`,
    ]);

    const { req, chunks } = openStream();
    const all = () => chunks.join('');
    await waitFor(() => all().includes('login'));

    expect(all()).not.toContain('correct horse battery');
    expect(all()).not.toContain('secretxyz'); // category segment, pre-parse
    expect(all()).not.toContain('topsecret123'); // secret riding inside ts
    expect(all()).toContain('[redacted]');
    // Structure comes from the original line: no field can come back null.
    expect(all()).toContain('"category":"Token:[redacted]"');
    expect(all()).not.toContain('"ts":null');
    expect(all()).not.toContain('"category":null');

    // The LIVE path (emit, after connect) must redact too, not just backlog.
    await fsp.appendFile(
      path.join(dir, 'selah-server.log'),
      `[${at(11, 15, 9, 2)}] [WARN] [Token:livetoken999] live secret\n`
    );
    await waitFor(() => all().includes('live secret'));
    expect(all()).not.toContain('livetoken999');
    req.emit('close');
  });
});

describe('log access gate (createLogAccess)', () => {
  const runGate = ({ remoteAddress, hostname = 'localhost', headers = {} }) => {
    const next = vi.fn();
    const authenticate = vi.fn((req, res, done) => done());
    const req = { socket: { remoteAddress }, headers, hostname };
    createLogAccess(authenticate)(req, {}, next);
    return { next, authenticate };
  };

  it('passes a loopback peer with a loopback Host without authenticating', () => {
    const { next, authenticate } = runGate({ remoteAddress: '127.0.0.1' });
    expect(next).toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('passes an IPv4-mapped loopback peer without authenticating', () => {
    const { next, authenticate } = runGate({ remoteAddress: '::ffff:127.0.0.1' });
    expect(next).toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('accepts a local dev page origin on another port', () => {
    const { next, authenticate } = runGate({
      remoteAddress: '127.0.0.1',
      headers: { origin: 'http://localhost:5174' },
    });
    expect(next).toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('routes a remote peer through the authenticator despite spoofed Host and X-Forwarded-For', () => {
    const { authenticate } = runGate({
      remoteAddress: '10.0.0.32',
      hostname: 'localhost',
      headers: { host: 'localhost', 'x-forwarded-for': '127.0.0.1', origin: 'http://localhost' },
    });
    // The gate itself never grants a remote peer — only the authenticator's
    // decision (a valid admin JWT) can reach next.
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it('does not bypass on a loopback peer with a rebound Host', () => {
    const { authenticate } = runGate({
      remoteAddress: '127.0.0.1',
      hostname: 'attacker.example',
    });
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it('does not bypass on a loopback peer fetching from a drive-by page', () => {
    const { authenticate } = runGate({
      remoteAddress: '127.0.0.1',
      headers: { origin: 'http://evil.example' },
    });
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it('accepts a cross-site fetch from a loopback dev origin', () => {
    const { next, authenticate } = runGate({
      remoteAddress: '127.0.0.1',
      headers: { origin: 'http://localhost:5174', 'sec-fetch-site': 'cross-site' },
    });
    expect(next).toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('rejects a cross-origin no-cors probe via Sec-Fetch-Site', () => {
    const { authenticate } = runGate({
      remoteAddress: '127.0.0.1',
      headers: { 'sec-fetch-site': 'cross-origin' },
    });
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it('accepts a same-site local dev page', () => {
    const { next, authenticate } = runGate({
      remoteAddress: '127.0.0.1',
      headers: { 'sec-fetch-site': 'same-site' },
    });
    expect(next).toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('rejects an unparseable Origin (sandboxed null)', () => {
    const { authenticate } = runGate({
      remoteAddress: '127.0.0.1',
      headers: { origin: 'null' },
    });
    expect(authenticate).toHaveBeenCalledTimes(1);
  });

  it('does not treat a missing socket as local', () => {
    const next = vi.fn();
    const authenticate = vi.fn((req, res, done) => done());
    createLogAccess(authenticate)({ headers: {}, hostname: 'localhost' }, {}, next);
    expect(authenticate).toHaveBeenCalledTimes(1);
  });
});
