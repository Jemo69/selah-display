/**
 * speech-engine/test/regressions.test.js — targeted regressions from the
 * swarm audit. Every test here reproduces one concrete failure mode: silent
 * fake defaults, leaked secrets, silence billed to engines, close/finalize
 * tail loss, benchmark lies, and driver session/memory hygiene.
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { fork, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, chmodSync, mkdirSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TOKEN_HEADER,
  BYTES_PER_FRAME,
  SILENCE_FINALIZE_MS,
  FRAME_MS,
  validateMessage,
} from '../../shared/speech/protocol.js';
import {
  createSpeechEngineServer,
  tokenMatches,
  assertBindHost,
  isPeerAllowed,
  createAuthRateLimiter,
  benchmarkEngineAdapter,
} from '../server.js';
import { createFakeEngine } from '../fakeEngine.js';
import { createMessageBus } from '../bus.js';
import {
  attachWebSocketTransport,
  WS_PATH,
  WS_TOKEN_PARAM,
} from '../wsTransport.js';
import { runBenchmark, BenchmarkCancelled } from '../benchmark.js';
import { SILENCE_RMS_FLOOR } from '../silence.js';
import { computeBackendOf } from '../computeBackend.js';
import { chooseAutoModel } from '../../shared/speech/modelSelection.js';
import { runAutoModelSelection } from '../autoModel.js';
import { createBoundedQueue } from '../drivers/taskQueue.js';
import { createWhisperEngine, binaryName, hasBinary, framesAreSilent } from '../drivers/whispercpp.js';
import { createWhisperServerEngine, serverBinaryName, framesAreSilent as serverFramesAreSilent } from '../drivers/whisperServer.js';
import { createCloudOpenAiEngine } from '../drivers/cloudOpenAI.js';
import { createCloudOpenRouterEngine } from '../drivers/cloudOpenRouter.js';
import { createOsDeviceEngine, parseRecognition, OSDEVICE_MIN_CONFIDENCE } from '../drivers/osdevice.js';
import { createSherpaEngine, SHERPA_VERIFY_FILES, NEMOTRON_FILES, SILERO_VAD, sha256Of } from '../drivers/sherpaonnx.js';

const ENGINE_ENTRY = fileURLToPath(new URL('../index.js', import.meta.url));
const TOKEN = 't'.repeat(64);
const KNOWN_KEY = 'dGhlIHNhbXBsZSBub25jZQ==';

const openHandles = [];
afterEach(async () => {
  while (openHandles.length > 0) {
    const close = openHandles.pop();
    try { await close(); } catch { /* best effort */ }
  }
  delete process.env.LD_SPEECH_COMPUTE_BACKEND;
});

function tempRoot() {
  return mkdtempSync(path.join(tmpdir(), 'ld-reg-'));
}

function launchEngine(args, env = {}) {
  const child = spawn(process.execPath, [ENGINE_ENTRY, ...args], {
    env: { ...process.env, LD_SPEECH_TOKEN: TOKEN, LD_SPEECH_ENGINE: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c.toString(); });
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  openHandles.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('engine did not exit in time'));
    }, 8000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function request(port, { method = 'GET', path: reqPath = '/v1/health', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* text */ }
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startServer(options = {}) {
  const { track = true, ...serverOptions } = options;
  const bus = serverOptions.bus ?? createMessageBus();
  const engine = serverOptions.engine ?? createFakeEngine({ bus });
  const handle = createSpeechEngineServer({
    token: TOKEN,
    host: '127.0.0.1',
    bus,
    engine,
    ...serverOptions,
  });
  const { port } = await handle.listen(0, '127.0.0.1');
  if (track) openHandles.push(() => handle.close());
  return { port, bus, engine, handle };
}

function rawUpgrade(port, { token = TOKEN, origin, key = KNOWN_KEY, extraQuery = '' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': key,
    };
    if (origin !== undefined) headers.origin = origin;
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: `${WS_PATH}?${WS_TOKEN_PARAM}=${encodeURIComponent(token)}${extraQuery}`,
      headers,
      agent: false,
    });
    req.on('upgrade', (res, socket, head) => {
      // Bytes already parsed with the 101 response are delivered as `head`;
      // replay them on the next macrotask so listeners attached by the caller
      // see every server frame, including ones written in the same tick as 101.
      if (head && head.length > 0) setImmediate(() => socket.emit('data', head));
      resolve({ status: res.statusCode, socket, head });
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* text */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function sendMaskedFrame(socket, opcode, payload, fin = true) {
  const mask = Buffer.from([0x5a, 0xa5, 0x33, 0xcc]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
  const header = Buffer.alloc(payload.length < 126 ? 2 : 4);
  header[0] = (fin ? 0x80 : 0x00) | opcode;
  if (payload.length < 126) header[1] = 0x80 | payload.length;
  else {
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  socket.write(Buffer.concat([header, mask, masked]));
}

function loudFrame() {
  const frame = Buffer.alloc(BYTES_PER_FRAME);
  for (let i = 0; i + 1 < frame.length; i += 2) frame.writeInt16LE(i % 4 === 0 ? 1200 : -1200, i);
  return frame;
}

function silenceFrame() {
  return Buffer.alloc(BYTES_PER_FRAME);
}

function waitFor(predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('timed out'));
      setTimeout(check, 15);
    };
    check();
  });
}

/** One server frame matching `predicate`, parsed as JSON for text frames. */
function nextServerFrame(socket, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no matching frame in time')), 4000);
    let pending = Buffer.alloc(0);
    const onData = (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 2) return;
        const opcode = pending[0] & 0x0f;
        let length = pending[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (pending.length < 4) return;
          length = pending.readUInt16BE(2);
          offset = 4;
        }
        if (pending.length < offset + length) return;
        const payload = pending.subarray(offset, offset + length);
        pending = pending.subarray(offset + length);
        if (predicate(opcode, payload)) {
          clearTimeout(timer);
          socket.off('data', onData);
          const json = opcode === 0x1 ? JSON.parse(payload.toString('utf8')) : null;
          return resolve({ opcode, payload, json });
        }
      }
    };
    socket.on('data', onData);
  });
}

// --- 1. No silent fake default ---------------------------------------------

test('no silent fake default: CLI, server constructor, and fake model honesty', async () => {
  const missing = await launchEngine([], { LD_SPEECH_ENGINE: '' });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /no engine selected/i);
  assert.match(missing.stderr, /--engine=fake/);

  assert.throws(
    () => createSpeechEngineServer({ token: TOKEN }),
    /explicit engine is required/i
  );

  const bus = createMessageBus();
  const fake = createFakeEngine({ bus, model: 'large-v3' });
  assert.equal(fake.model, 'fake-canned');
  assert.equal(fake.health().model, 'fake-canned');
  const { session, messages } = fake.createSession({ model: 'large-v3' });
  assert.equal(session.model, 'fake-canned');
  assert.equal(messages[0].model, 'fake-canned');
});

test('installed small model is selected when no --model is given (B12)', async () => {
  if (process.platform === 'win32') return;
  const root = tempRoot();
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  writeFileSync(path.join(binDir, binaryName()), '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
  chmodSync(path.join(binDir, binaryName()), 0o755);
  // ggml-tiny.en.bin is the fileName of the tiny.en catalog row, not large-v3.
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');

  const child = spawn(process.execPath, [
    ENGINE_ENTRY, '--engine=whisper', '--driver=cli', '--port=0',
    `--bin-dir=${binDir}`, `--models-dir=${modelsDir}`,
  ], { env: { ...process.env, LD_SPEECH_TOKEN: TOKEN }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ready: ${stdout}`)), 8000);
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`exited ${code}`)); });
    child.stdout.on('data', (c) => {
      stdout += c.toString();
      const match = /listening on http:\/\/[^:]+:(\d+)/.exec(stdout);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
  openHandles.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const health = await request(port, { headers: { [TOKEN_HEADER]: TOKEN } });
  assert.equal(health.status, 200);
  assert.equal(health.json.model, 'tiny.en');
  assert.equal(health.json.backend, 'whispercpp', 'env never proves GPU execution');
});

// --- 2. LAN token env-only & auth hardening ---------------------------------

test('--token is refused; short LAN tokens are rejected loudly; token compare has no length leak', async () => {
  const flag = await launchEngine(['--engine=fake', '--token=' + TOKEN]);
  assert.equal(flag.code, 2);
  assert.match(flag.stderr, /--token is not supported/i);
  assert.doesNotMatch(flag.stderr, new RegExp(TOKEN));

  const short = await launchEngine(['--engine=fake', '--allow-lan'], {
    LD_SPEECH_TOKEN: 'short-token-1234567890',
  });
  assert.equal(short.code, 2);
  assert.match(short.stderr, /at least 32 characters/i);

  const bus = createMessageBus();
  const engine = createFakeEngine({ bus });
  assert.throws(
    () => assertBindHost('0.0.0.0', { allowLan: true, token: 'x'.repeat(20), engine }),
    /at least 32 characters/i
  );
  assert.equal(isPeerAllowed('192.168.1.42', false), false);
  assert.equal(isPeerAllowed('192.168.1.42', true), true);
  assert.equal(tokenMatches('abc', 'abcd'), false);
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
});

test('failed-auth rate limiting and exact allowedOrigins on REST and WS', async () => {
  const bus = createMessageBus();
  const engine = createFakeEngine({ bus });
  // Explicit allowlist excludes ordinary loopback origins.
  const { port } = await startServer({
    bus,
    engine,
    allowedOrigins: ['http://127.0.0.1:4000'],
  });
  const badOrigin = await request(port, {
    headers: { [TOKEN_HEADER]: TOKEN, origin: 'http://127.0.0.1:9999' },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.json.error, 'origin-not-allowed');

  for (let i = 0; i < 10; i += 1) {
    const wrong = await request(port, { headers: { [TOKEN_HEADER]: 'wrong-token-' + i } });
    assert.equal(wrong.status, 403);
  }
  const blocked = await request(port, { headers: { [TOKEN_HEADER]: TOKEN } });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.error, 'too-many-failed-auth');

  // A fresh server with an exact allowlist: WS upgrade enforces it too.
  const bus2 = createMessageBus();
  const engine2 = createFakeEngine({ bus: bus2 });
  const second = await startServer({
    bus: bus2,
    engine: engine2,
    allowedOrigins: ['http://127.0.0.1:4000'],
  });
  const wsRejected = await rawUpgrade(second.port, { origin: 'http://127.0.0.1:9999' });
  assert.equal(wsRejected.status, 403);
  assert.equal(wsRejected.json.error, 'origin-not-allowed');
  const limiter = createAuthRateLimiter({ limit: 2 });
  assert.equal(limiter.recordFailure('peer'), false);
  assert.equal(limiter.recordFailure('peer'), true);
  assert.equal(limiter.isBlocked('peer'), true);
  limiter.reset('peer');
  assert.equal(limiter.isBlocked('peer'), false);
});

// --- 3. Silence-only segment suppression -----------------------------------

test('WS drops silence-only segments before calling any engine', async () => {
  const bus2 = createMessageBus();
  let calls = 0;
  const spy = {
    kind: 'whispercpp',
    createSession: () => ({ session: { sessionId: 's1' }, messages: [{ t: 'ready', sessionId: 's1', model: 'tiny', sampleRate: 16000 }] }),
    closeSession: () => true,
    transcribe: () => { calls += 1; return { sessionId: 's1', messages: [] }; },
  };
  const s2 = await startServer({ bus: bus2, engine: spy });
  const transport = attachWebSocketTransport(s2.handle.server, {
    token: TOKEN, bus: bus2, engine: spy, host: '127.0.0.1',
  });
  openHandles.push(() => transport.close());
  const vads = [];
  const unsub = bus2.subscribe((m) => { if (m.t === 'vad') vads.push(m.state); });
  const { socket } = await rawUpgrade(s2.port);
  const needed = Math.ceil(SILENCE_FINALIZE_MS / FRAME_MS) + 2;
  for (let i = 0; i < needed; i += 1) sendMaskedFrame(socket, 0x2, silenceFrame());
  await waitFor(() => vads.includes('silence'));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls, 0, 'silence-only segments must never reach the engine');
  socket.destroy();
  unsub();
});

test('whispercpp and cloud drivers never process silence (no CLI, no billed HTTP)', async () => {
  const root = tempRoot();
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  const argvFile = path.join(root, 'argv.txt');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  writeFileSync(path.join(binDir, binaryName()),
    `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' "$@" > "${argvFile}"\nexit 0\n`, { mode: 0o755 });
  chmodSync(path.join(binDir, binaryName()), 0o755);
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');

  const whisper = createWhisperEngine({ bus: null, binDir, modelsDir, modelId: 'tiny.en' });
  const result = await whisper.transcribe({ frames: [silenceFrame()] });
  assert.equal(result.messages.some((m) => m.t === 'error'), false, 'no no-transcript banner on silence');
  assert.equal(existsSync(argvFile), false, 'whisper-cli was not spawned');
  whisper.close();

  let fetchCalls = 0;
  const fetchImpl = async () => { fetchCalls += 1; throw new Error('must not be called'); };
  const openai = createCloudOpenAiEngine({ apiKey: 'sk-test', fetchImpl });
  const router = createCloudOpenRouterEngine({ apiKey: 'sk-test', fetchImpl });
  const oa = await openai.transcribe({ frames: [silenceFrame()] });
  const or = await router.transcribe({ frames: [silenceFrame()] });
  assert.equal(oa.messages.some((m) => m.t === 'final' || m.t === 'error'), false);
  assert.equal(or.messages.some((m) => m.t === 'final' || m.t === 'error'), false);
  assert.equal(fetchCalls, 0, 'silence never bills cloud APIs');
  openai.close();
  router.close();
  assert.equal(SILENCE_RMS_FLOOR > 0, true);
  assert.equal(framesAreSilent([silenceFrame()]), serverFramesAreSilent([silenceFrame()]));
});

// --- 4. WS finalize/close race & routing -----------------------------------

test('WS awaits async finalize before unsubscribing and closeSession', async () => {
  const events = [];
  const bus = createMessageBus();
  const engine = {
    kind: 'whispercpp',
    createSession: () => ({ session: { sessionId: 's-tail' }, messages: [] }),
    closeSession: (id) => { events.push('closeSession:' + id); return true; },
    async transcribe({ sessionId, frames }) {
      events.push('transcribe:start:' + frames.length);
      await new Promise((r) => setTimeout(r, 60));
      events.push('transcribe:done');
      bus.emit({ t: 'final', sessionId, text: 'tail words', tStartMs: 0, tEndMs: 100 });
      return { sessionId, messages: [] };
    },
  };
  const { port, handle } = await startServer({ bus, engine });
  const transport = attachWebSocketTransport(handle.server, {
    token: TOKEN, bus, engine, host: '127.0.0.1',
  });
  openHandles.push(() => transport.close());
  const { socket } = await rawUpgrade(port);
  const tail = nextServerFrame(socket, (opcode, payload) =>
    opcode === 0x1 && JSON.parse(payload.toString('utf8')).t === 'final');
  sendMaskedFrame(socket, 0x2, loudFrame());
  for (let i = 0; i < Math.ceil(SILENCE_FINALIZE_MS / FRAME_MS); i += 1) {
    sendMaskedFrame(socket, 0x2, silenceFrame());
  }
  await waitFor(() => events.includes('transcribe:start:6'));
  sendMaskedFrame(socket, 0x8, Buffer.alloc(0)); // close frame while finalize is in flight
  const frame = await tail;
  assert.equal(frame.json.text, 'tail words');
  await waitFor(() => events.includes('closeSession:s-tail'));
  assert.ok(
    events.indexOf('transcribe:done') < events.indexOf('closeSession:s-tail'),
    `session closed before tail finalized: ${events.join(', ')}`
  );
  socket.destroy();
});

test('WS routes bus messages by sessionId and fails fatally on session-create error', async () => {
  const bus = createMessageBus();
  const s1 = { sessionId: 'A', model: 'fake-canned', sampleRate: 16000 };
  const s2 = { sessionId: 'B', model: 'fake-canned', sampleRate: 16000 };
  let next = 0;
  const engine = {
    createSession: () => ({ session: (++next === 1 ? s1 : s2), messages: [] }),
    closeSession: () => true,
    transcribe: () => ({ sessionId: '', messages: [] }),
  };
  const { port, handle } = await startServer({ bus, engine });
  const transport = attachWebSocketTransport(handle.server, {
    token: TOKEN, bus, engine, host: '127.0.0.1',
  });
  openHandles.push(() => transport.close());
  const a = await rawUpgrade(port);
  const b = await rawUpgrade(port);
  const seenB = [];
  b.socket.on('data', (chunk) => seenB.push(chunk.toString('utf8')));
  bus.emit({ t: 'final', sessionId: 'A', text: 'for A only', tStartMs: 0, tEndMs: 100 });
  await new Promise((r) => setTimeout(r, 60));
  assert.doesNotMatch(seenB.join(''), /for A only/, 'connection B must not hear session A');
  a.socket.destroy();
  b.socket.destroy();

  const brokenBus = createMessageBus();
  const broken = {
    createSession() { throw new Error('no recognizer'); },
    transcribe: () => ({ sessionId: '', messages: [] }),
  };
  const s3 = await startServer({ bus: brokenBus, engine: broken });
  const failingTransport = attachWebSocketTransport(s3.handle.server, {
    token: TOKEN, bus: brokenBus, engine: broken, host: '127.0.0.1',
  });
  openHandles.push(() => failingTransport.close());
  const c = await rawUpgrade(s3.port);
  let errorFrame = null;
  const closeFrame = await nextServerFrame(c.socket, (opcode, payload) => {
    if (opcode === 0x1 && payload.toString('utf8').includes('"t":"error"')) {
      errorFrame = JSON.parse(payload.toString('utf8'));
      return false;
    }
    return opcode === 0x8 && errorFrame !== null;
  });
  assert.equal(errorFrame.code, 'session-create-failed');
  assert.equal(errorFrame.fatal, true);
  assert.equal(closeFrame.payload.readUInt16BE(0), 1011);
  c.socket.destroy();
});

// --- 5. Benchmark cancel poison & honesty ----------------------------------

test('cancelled benchmark does not poison the next run for that model', async () => {
  let release;
  let runs = 0;
  const engine = {
    kind: 'whispercpp',
    async loadModel() { return {}; },
    transcribe() {
      runs += 1;
      if (runs === 1) return new Promise((resolve) => { release = () => resolve({ text: 'the lord is my shepherd' }); });
      return { text: 'the lord is my shepherd' };
    },
  };
  const { port } = await startServer({ engine });
  const clip = { pcm: Buffer.alloc(3200 * 5), transcript: 'the lord is my shepherd', sampleRate: 16000 };
  const first = request(port, {
    method: 'POST', path: '/v1/benchmark',
    headers: { [TOKEN_HEADER]: TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ modelId: 'tiny.en', clip }),
  });
  await waitFor(() => typeof release === 'function');
  const cancelled = await request(port, {
    method: 'POST', path: '/v1/benchmark/tiny.en/cancel', headers: { [TOKEN_HEADER]: TOKEN },
  });
  assert.equal(cancelled.json.cancelled, true);
  const firstResult = await first;
  assert.equal(firstResult.json.cancelled, true);
  release();

  const second = await request(port, {
    method: 'POST', path: '/v1/benchmark',
    headers: { [TOKEN_HEADER]: TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ modelId: 'tiny.en', clip }),
  });
  assert.equal(second.status, 200);
  assert.equal(second.json.measured, true, 'a cancelled run must not poison the rerun');
  assert.equal(second.json.wer, 0);
});

test('benchmark driver errors and empty finals are measured:false, never wer: 1', async () => {
  const clip = { pcm: Buffer.alloc(3200), transcript: 'the lord is my shepherd', sampleRate: 16000 };
  const adapter = benchmarkEngineAdapter({
    kind: 'whispercpp',
    createSession: () => ({ session: { sessionId: 's' }, messages: [] }),
    closeSession: () => true,
    async transcribe() {
      return { messages: [{ t: 'error', sessionId: 's', code: 'transcribe-failed', message: 'no', fatal: false }] };
    },
  });
  const failed = await runBenchmark({ engine: adapter, modelId: 'm', clip });
  assert.equal(failed.measured, false);
  assert.equal(failed.wer, null);
  assert.match(failed.reason, /transcribe-failed/);

  const noLoad = await runBenchmark({
    engine: { kind: 'whispercpp', async transcribe() { return { text: '   ' }; } },
    modelId: 'm',
    clip,
  });
  assert.equal(noLoad.measured, false);
  assert.equal(noLoad.loadTimeMs, null);
  assert.equal(noLoad.wer, null);

  const cancel = { cancelled: false };
  await assert.rejects(
    () => runBenchmark({
      engine: { kind: 'whispercpp', async transcribe() { cancel.cancelled = true; return new Promise(() => {}); } },
      modelId: 'm', clip, cancel,
    }),
    BenchmarkCancelled
  );
});

// --- 6. Driver reliability -------------------------------------------------

/** One 100 ms frame of audible PCM (above SILENCE_RMS_FLOOR). */
function frame(samples = 1600) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i + 1 < pcm.length; i += 2) pcm.writeInt16LE(i % 4 === 0 ? 1200 : -1200, i);
  return pcm;
}

function fakePowershell(captured, { stdout = '{"text":"amen","confidence":0.81}' } = {}) {
  return (bin, argv) => {
    captured.push({ bin, argv });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => process.nextTick(() => child.emit('close', null));
    process.nextTick(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      child.emit('close', 0);
    });
    return child;
  };
}

test('real drivers refuse unknown sessions instead of resurrecting them', async () => {
  const root = tempRoot();
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  writeFileSync(path.join(binDir, binaryName()), '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
  chmodSync(path.join(binDir, binaryName()), 0o755);
  writeFileSync(path.join(binDir, serverBinaryName()), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  chmodSync(path.join(binDir, serverBinaryName()), 0o755);
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');

  const whisper = createWhisperEngine({ bus: null, binDir, modelsDir, modelId: 'tiny.en' });
  await assert.rejects(() => whisper.transcribe({ sessionId: 'gone', frames: [loudFrame()] }), (e) => e.code === 'unknown-session');
  whisper.close();

  const serverEngine = createWhisperServerEngine({ binDir, modelsDir, modelId: 'tiny.en' });
  await assert.rejects(() => serverEngine.transcribe({ sessionId: 'gone', frames: [loudFrame()] }), (e) => e.code === 'unknown-session');
  serverEngine.close();

  const openai = createCloudOpenAiEngine({ apiKey: 'sk-test', fetchImpl: async () => ({ ok: true, json: async () => ({ text: 'amen' }) }) });
  await assert.rejects(() => openai.transcribe({ sessionId: 'gone', frames: [loudFrame()] }), (e) => e.code === 'unknown-session');
  openai.close();

  const router = createCloudOpenRouterEngine({ apiKey: 'sk-test', fetchImpl: async () => ({ ok: true, json: async () => ({ output: [] }) }) });
  await assert.rejects(() => router.transcribe({ sessionId: 'gone', frames: [loudFrame()] }), (e) => e.code === 'unknown-session');
  router.close();

  const os = createOsDeviceEngine({
    bus: null, platform: 'win32', spawnImpl: fakePowershell([]),
    spawnSyncImpl: () => ({ status: 0 }),
  });
  await assert.rejects(() => os.transcribe({ sessionId: 'gone', frames: [frame()] }), (e) => e.code === 'unknown-session');
  os.close();
});

test('bounded FIFO queue drops oldest and signals overload', async () => {
  const queue = createBoundedQueue({ maxPending: 2 });
  const order = [];
  const gate = [];
  let firstRelease;
  const blocking = new Promise((r) => { firstRelease = r; });
  const p1 = queue.enqueue(async () => { await blocking; order.push(1); return 1; });
  const p2 = queue.enqueue(async () => { await gate[0]; order.push(2); return 2; });
  const p3 = queue.enqueue(async () => { order.push(3); return 3; });
  gate[0] = p2;
  const p4 = queue.enqueue(async () => { order.push(4); return 4; });
  const p5 = queue.enqueue(async () => { order.push(5); return 5; });
  firstRelease();
  assert.equal(await p1, 1, 'running task completes');
  assert.equal(await p2, null, 'oldest queued task dropped');
  assert.equal(await p3, null, 'next-oldest queued task dropped');
  assert.equal(await p4, 4);
  assert.equal(await p5, 5);
  assert.equal(queue.dropped(), 2);
  assert.deepEqual(order, [1, 4, 5]);
});

test('language is threaded through whispercpp CLI and OpenRouter prompt', async () => {
  if (process.platform === 'win32') return;
  const root = tempRoot();
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  const argvFile = path.join(root, 'argv.txt');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  writeFileSync(path.join(binDir, binaryName()),
    `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' "$@" > "${argvFile}"\nexit 0\n`, { mode: 0o755 });
  chmodSync(path.join(binDir, binaryName()), 0o755);
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');
  const whisper = createWhisperEngine({ bus: null, binDir, modelsDir, modelId: 'tiny.en', language: 'fr' });
  const { session } = whisper.createSession({});
  await whisper.transcribe({ sessionId: session.sessionId, frames: [loudFrame()] });
  const argv = readFileSync(argvFile, 'utf8').trim().split('\n');
  assert.equal(argv[argv.indexOf('-l') + 1], 'fr');
  whisper.close();

  let body;
  const router = createCloudOpenRouterEngine({
    apiKey: 'sk-test',
    language: 'es',
    fetchImpl: async (url, init) => {
      body = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ output: [{ content: [{ type: 'output_text', text: 'amen' }] }] }) };
    },
  });
  await router.transcribe({ frames: [loudFrame()] });
  assert.match(body.input[0].content[0].text, /es/, 'language reaches the OpenRouter prompt');
  router.close();
});

test('compute backend env is declared/unverified, never reported as GPU proof', () => {
  process.env.LD_SPEECH_COMPUTE_BACKEND = 'Metal';
  const root = tempRoot();
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  writeFileSync(path.join(binDir, binaryName()), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(path.join(binDir, serverBinaryName()), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');
  const cli = createWhisperEngine({ bus: null, binDir, modelsDir, modelId: 'tiny.en' });
  const srv = createWhisperServerEngine({ binDir, modelsDir, modelId: 'tiny.en' });
  assert.equal(cli.backend, 'whispercpp');
  assert.equal(cli.health().computeBackendDeclared, 'Metal');
  assert.equal(cli.health().computeBackendVerified, false);
  assert.equal(srv.backend, 'whispercpp');
  assert.equal(srv.health().computeBackendVerified, false);
  cli.close();
  srv.close();
});

test('cloud drivers retry 429/5xx with bounded backoff', async () => {
  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    return attempts < 3
      ? { ok: false, status: 429, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => ({ text: 'amen' }) };
  };
  const openai = createCloudOpenAiEngine({ apiKey: 'sk-test', fetchImpl, retryDelayMs: 1 });
  const result = await openai.transcribe({ frames: [loudFrame()] });
  assert.equal(attempts, 3);
  assert.equal(result.messages.find((m) => m.t === 'final').text, 'amen');
  openai.close();
});

test('osdevice fails closed without confidence and reports actual fallback culture', () => {
  assert.equal(parseRecognition('{"text":"hi"}').confidence, null);
  assert.ok(OSDEVICE_MIN_CONFIDENCE > 0);
  const os = createOsDeviceEngine({
    bus: null,
    platform: 'win32',
    spawnImpl: fakePowershell([], { stdout: '{"text":"amen"}' }),
    spawnSyncImpl: () => ({ status: 0 }),
  });
  return os.transcribe({ frames: [frame()] }).then((result) => {
    assert.equal(result.messages.some((m) => m.t === 'final'), false);
    assert.equal(result.messages.find((m) => m.t === 'error').code, 'confidence-missing');
    os.close();
  });
});

test('sherpaonnx verifies Silero VAD and tracks child cleanup', () => {
  assert.ok(SHERPA_VERIFY_FILES.some((e) => e.file === SILERO_VAD.file));
  assert.equal(NEMOTRON_FILES.length + 1, SHERPA_VERIFY_FILES.length);
  const root = tempRoot();
  const modelDir = path.join(root, 'model');
  mkdirSync(modelDir);
  const expected = [];
  for (const entry of SHERPA_VERIFY_FILES) {
    const full = path.join(modelDir, entry.file);
    writeFileSync(full, 'x-' + entry.file);
    expected.push({ file: entry.file, sha256: sha256Of(full) });
  }
  writeFileSync(path.join(modelDir, SILERO_VAD.file), 'corrupt-vad');
  // Default expectedFiles includes Silero; the corrupt VAD must be caught.
  assert.throws(
    () => createSherpaEngine({ bus: null, binDir: root, modelDir, expectedFiles: expected }),
    (e) => e.code === 'unavailable'
  );
});

test('whisperServer restarts when a session requests a different language', async () => {
  if (process.platform === 'win32') return;
  const root = tempRoot();
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  const logFile = path.join(root, 'langs.log');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');
  // A minimal whisper-server stand-in: responds to the readiness probe and
  // records the `-l` argument of every server it starts.
  writeFileSync(path.join(binDir, serverBinaryName()), `#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const lang = process.argv[process.argv.indexOf('-l') + 1];
fs.appendFileSync(${JSON.stringify(logFile)}, lang + '\\n');
http.createServer((req, res) => { res.end('Whisper.cpp server'); }).listen(port, '127.0.0.1');
`, { mode: 0o755 });
  chmodSync(path.join(binDir, serverBinaryName()), 0o755);

  const engine = createWhisperServerEngine({ binDir, modelsDir, modelId: 'tiny.en', language: 'en' });
  const a = engine.createSession({});
  const first = await engine.loadModel({ modelId: 'tiny.en' });
  assert.ok(first.loadTimeMs >= 0);
  const b = engine.createSession({ language: 'es' });
  await engine.transcribe({ sessionId: b.session.sessionId, frames: [loudFrame()] });
  const langs = readFileSync(logFile, 'utf8').trim().split('\n');
  assert.deepEqual(langs, ['en', 'es'], 'a different language starts a fresh server');
  engine.close();
  void a;
});

test('handle.runBenchmark uses the same adapter as POST /v1/benchmark', async () => {
  const engine = {
    kind: 'whispercpp',
    createSession: () => ({ session: { sessionId: 's' }, messages: [] }),
    closeSession: () => true,
    async transcribe() {
      return { messages: [{ t: 'error', sessionId: 's', code: 'transcribe-failed', message: 'no', fatal: false }] };
    },
  };
  const { handle } = await startServer({ engine });
  const clip = { pcm: Buffer.alloc(3200), transcript: 'amen', sampleRate: 16000 };
  const result = await handle.runBenchmark({ modelId: 'm', clip });
  assert.equal(result.measured, false);
  assert.equal(result.wer, null);
  assert.match(result.reason, /transcribe-failed/);
});

test('osdevice reports the actual fallback culture instead of hiding it', async () => {
  const captured = [];
  const os = createOsDeviceEngine({
    bus: null,
    platform: 'win32',
    spawnImpl: fakePowershell(captured, {
      stdout: JSON.stringify({
        text: 'amen', confidence: 0.81,
        culture: 'en-US', requestedCulture: 'de-DE', fallback: true,
      }),
    }),
    spawnSyncImpl: () => ({ status: 0 }),
  });
  const result = await os.transcribe({ frames: [frame()] });
  const final = result.messages.find((m) => m.t === 'final');
  assert.equal(final.culture, 'en-US');
  assert.equal(final.requestedCulture, 'de-DE');
  assert.equal(final.cultureFallback, true);
  os.close();
});

test('WS upgrades are rate-limited on repeated bad tokens', async () => {
  const bus2 = createMessageBus();
  const fake = createFakeEngine({ bus: bus2 });
  const s = await startServer({ bus: bus2, engine: fake });
  const limiter = createAuthRateLimiter({ limit: 3, windowMs: 60_000 });
  const t2 = attachWebSocketTransport(s.handle.server, {
    token: TOKEN, bus: bus2, engine: fake, host: '127.0.0.1', authLimiter: limiter,
  });
  openHandles.push(() => t2.close());
  for (let i = 0; i < 3; i += 1) {
    const res = await rawUpgrade(s.port, { token: 'wrong-token-' + i });
    assert.equal(res.status, 403);
  }
  const blocked = await rawUpgrade(s.port, { token: TOKEN });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.error, 'too-many-failed-auth');
});

// --- Addendum (S48, N9, S52, N12) ------------------------------------------

test('WS validates 3200-byte frames, caps PING echo, and malformed URI is 404', async () => {
  const bus2 = createMessageBus();
  const fake = createFakeEngine({ bus: bus2 });
  const s = await startServer({ bus: bus2, engine: fake });
  const stream = attachWebSocketTransport(s.handle.server, {
    token: TOKEN, bus: bus2, engine: fake, host: '127.0.0.1',
  });
  openHandles.push(() => stream.close());

  const badSize = await rawUpgrade(s.port);
  sendMaskedFrame(badSize.socket, 0x2, Buffer.alloc(BYTES_PER_FRAME - 1));
  const close = await nextServerFrame(badSize.socket, (opcode) => opcode === 0x8);
  assert.equal(close.payload.readUInt16BE(0), 1003);
  badSize.socket.destroy();

  const ping = await rawUpgrade(s.port);
  const bigPing = Buffer.alloc(200, 0x41);
  sendMaskedFrame(ping.socket, 0x9, bigPing);
  const pong = await nextServerFrame(ping.socket, (opcode) => opcode === 0xa);
  assert.ok(pong.payload.length <= 125, 'RFC 6455 control frames are <= 125 bytes');
  ping.socket.destroy();

  const malformed = await request(s.port, {
    method: 'POST',
    path: '/v1/session/%E0%A4%A/close',
    headers: { [TOKEN_HEADER]: TOKEN },
  });
  assert.equal(malformed.status, 404, 'a malformed percent-encoding is a 404, not a 500');
});

test('autoModel honors {ok:false} stops and refuses mislabelled benchmark rows', async () => {
  const models = [{ id: 'big', displayName: 'big', downloadBytes: 1000 }];
  const base = {
    candidateIds: ['big'],
    models,
    verifyModel: async () => ({ ok: true, verified: true }),
    startModel: async () => ({ ok: true, health: { model: 'big' } }),
    benchmarkModel: async () => ({ measured: true, modelId: 'big', wer: 0.01, rtf: 0.5 }),
  };
  const refusedStop = await runAutoModelSelection({ ...base, stopModel: async () => ({ ok: false }) });
  assert.equal(refusedStop.ok, false);
  assert.equal(refusedStop.code, 'engine-stop-failed');

  const mislabelled = await runAutoModelSelection({
    ...base,
    benchmarkModel: async () => ({ measured: true, modelId: 'small', wer: 0.01, rtf: 0.5 }),
    stopModel: async () => ({ ok: true }),
  });
  assert.equal(mislabelled.results[0].measured, false);
  assert.match(mislabelled.results[0].reason, /labelled "small"/);
});

// --- Round 2 surgical fixes -------------------------------------------------

test('stream.close() returns a Promise awaiting in-flight finalize before engine close', async (t) => {
  const events = [];
  const bus = createMessageBus();
  const engine = {
    kind: 'whispercpp',
    createSession: () => ({ session: { sessionId: 's-shutdown' }, messages: [] }),
    closeSession: (id) => { events.push('closeSession:' + id); return true; },
    async transcribe({ sessionId, frames }) {
      events.push('transcribe:start:' + frames.length);
      await new Promise((r) => setTimeout(r, 70));
      bus.emit({ t: 'final', sessionId, text: 'last words', tStartMs: 0, tEndMs: 100 });
      events.push('transcribe:done');
      return { sessionId, messages: [] };
    },
  };
  const { port, handle } = await startServer({ bus, engine, track: false });
  const stream = attachWebSocketTransport(handle.server, {
    token: TOKEN, bus, engine, host: '127.0.0.1',
  });
  t.after(async () => { await stream.close(); await handle.close(); });
  const { socket } = await rawUpgrade(port);
  sendMaskedFrame(socket, 0x2, loudFrame());
  // Confirm the server actually ingested the frame before initiating shutdown.
  const vad = nextServerFrame(socket, (opcode, payload) =>
    opcode === 0x1 && JSON.parse(payload.toString('utf8')).t === 'vad');
  await vad;
  const tailReceived = new Promise((resolve, reject) => {
    let received = '';
    const timer = setTimeout(() => reject(new Error('tail frame not received')), 1000);
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8');
      if (received.includes('"text":"last words"')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  // The single loud frame stays in the open segment until close() finalizes it.
  const closing = stream.close();
  assert.equal(typeof closing?.then, 'function', 'close() returns a Promise');
  await closing;
  assert.ok(events.includes('transcribe:done'), 'async finalize completed before close() resolved');
  await tailReceived;
  assert.ok(
    events.indexOf('transcribe:done') < events.indexOf('closeSession:s-shutdown'),
    `engine closed before tail finalized: ${events.join(', ')}`
  );
  assert.equal(stream.connectionCount(), 0);
  socket.destroy();
});

test('closeConnection queues the tail behind an in-flight endpoint finalize', async (t) => {
  let active = 0;
  let maxActive = 0;
  const events = [];
  const bus = createMessageBus();
  const engine = {
    kind: 'whispercpp',
    createSession: () => ({ session: { sessionId: 's-overlap' }, messages: [] }),
    closeSession: (id) => { events.push('closeSession:' + id); return true; },
    async transcribe({ sessionId, frames }) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      events.push('start:' + frames.length);
      await new Promise((r) => setTimeout(r, 60));
      active -= 1;
      events.push('done:' + frames.length);
      return { sessionId, messages: [] };
    },
  };
  const { port, handle } = await startServer({ bus, engine, track: false });
  const stream = attachWebSocketTransport(handle.server, {
    token: TOKEN, bus, engine, host: '127.0.0.1',
  });
  t.after(async () => { await stream.close(); await handle.close(); });
  const { socket } = await rawUpgrade(port);
  const needed = Math.ceil(SILENCE_FINALIZE_MS / FRAME_MS);
  sendMaskedFrame(socket, 0x2, loudFrame());
  for (let i = 0; i < needed; i += 1) sendMaskedFrame(socket, 0x2, silenceFrame());
  await waitFor(() => events.includes('start:' + (needed + 1)));

  // A tail frame arrives while the endpoint transcription is still running.
  // Wait for the transport to ingest it before initiating close().
  const tailSpeech = new Promise((resolve) => {
    const unsubscribe = bus.subscribe((message) => {
      if (message.t === 'vad' && message.state === 'speech') {
        unsubscribe();
        resolve();
      }
    });
  });
  sendMaskedFrame(socket, 0x2, loudFrame());
  await tailSpeech;
  await stream.close();

  assert.equal(maxActive, 1, 'close must not overlap an in-flight engine.transcribe');
  assert.equal(events.filter((event) => event.startsWith('start:')).length, 2);
  assert.ok(events.indexOf('closeSession:s-overlap') > events.lastIndexOf('done:'));
  socket.destroy();
});

test('WS validates ?lang= and forwards it to engine.createSession', async (t) => {
  const seen = [];
  const bus = createMessageBus();
  const engine = {
    kind: 'whispercpp',
    createSession: (options) => {
      seen.push(options);
      return { session: { sessionId: 's-lang' }, messages: [] };
    },
    closeSession: () => true,
    transcribe: () => ({ sessionId: 's-lang', messages: [] }),
  };
  const { port, handle } = await startServer({ bus, engine, track: false });
  const stream = attachWebSocketTransport(handle.server, {
    token: TOKEN, bus, engine, host: '127.0.0.1',
  });
  t.after(async () => { await stream.close(); await handle.close(); });

  const ok = await rawUpgrade(port, { extraQuery: '&lang=fr-CA' });
  assert.equal(ok.status, 101);
  await waitFor(() => seen.length === 1);
  assert.deepEqual(seen[0], { language: 'fr-CA' }, 'full BCP-47 culture is preserved for osdevice');
  ok.socket.destroy();

  const auto = await rawUpgrade(port, { extraQuery: '&lang=auto' });
  assert.equal(auto.status, 101);
  await waitFor(() => seen.length === 2);
  assert.deepEqual(seen[1], { language: 'auto' });
  auto.socket.destroy();

  const bad = await rawUpgrade(port, { extraQuery: '&lang=' + encodeURIComponent('en; rm -rf /') });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'invalid-language');
  assert.equal(seen.length, 2, 'invalid language never opens a session');
});

test('WS parses coalesced valid frames >64 KiB in one TCP chunk without 1009', async (t) => {
  const bus = createMessageBus();
  const calls = [];
  const engine = {
    kind: 'whispercpp',
    createSession: () => ({ session: { sessionId: 's-bulk' }, messages: [] }),
    closeSession: () => true,
    transcribe: ({ sessionId, frames }) => {
      calls.push(frames.length);
      return { sessionId, messages: [] };
    },
  };
  const { port, handle } = await startServer({ bus, engine, track: false });
  const stream = attachWebSocketTransport(handle.server, {
    token: TOKEN, bus, engine, host: '127.0.0.1',
  });
  t.after(async () => { await stream.close(); await handle.close(); });
  const { socket } = await rawUpgrade(port);
  const mask = Buffer.from([0x5a, 0xa5, 0x33, 0xcc]);
  const chunk = [];
  // 22 loud frames = 22 * 3206 = 70,532 bytes in ONE TCP write, well above
  // the 64 KiB cap for a single frame. Endpointing's finalize is deferred by a
  // microtask, so the 5 silence frames that trip it go in a second write.
  const maskedFrame = (payload) => {
    const masked = Buffer.from(payload);
    for (let j = 0; j < masked.length; j += 1) masked[j] ^= mask[j & 3];
    const header = Buffer.alloc(4);
    header[0] = 0x82;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, mask, masked]);
  };
  for (let i = 0; i < 22; i += 1) chunk.push(maskedFrame(loudFrame()));
  socket.write(Buffer.concat(chunk));

  const pong = nextServerFrame(socket, (opcode) => opcode === 0xa);
  const maskPing = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const pingPayload = Buffer.from('alive');
  const pingHeader = Buffer.from([0x89, 0x80 | pingPayload.length]);
  const maskedPing = Buffer.from(pingPayload);
  for (let j = 0; j < maskedPing.length; j += 1) maskedPing[j] ^= maskPing[j & 3];
  socket.write(Buffer.concat([pingHeader, maskPing, maskedPing]));

  assert.equal((await pong).payload.toString('utf8'), 'alive', 'connection survived the coalesced chunk');
  for (let i = 0; i < Math.ceil(SILENCE_FINALIZE_MS / FRAME_MS); i += 1) {
    socket.write(maskedFrame(silenceFrame()));
  }
  await waitFor(() => calls.length === 1);
  assert.equal(calls[0], 27, 'all 22 coalesced speech frames plus the 5 trailing silence frames were ingested');
  assert.equal(stream.connectionCount(), 1);
  socket.destroy();
});

test('osdevice and sherpaonnx REST paths apply the shared silence gate before spawning', async () => {
  const captured = [];
  const os = createOsDeviceEngine({
    bus: null,
    platform: 'win32',
    spawnImpl: fakePowershell(captured),
    spawnSyncImpl: () => ({ status: 0 }),
  });
  const osResult = await os.transcribe({ frames: [silenceFrame()] });
  assert.equal(captured.length, 0, 'PowerShell was not spawned for silence');
  assert.equal(osResult.messages.some((m) => m.t === 'final' || m.t === 'error'), false);
  os.close();

  if (process.platform !== 'win32') {
    const root = tempRoot();
    const binDir = path.join(root, 'bin');
    const modelDir = path.join(root, 'model');
    const flag = path.join(root, 'sherpa-spawned');
    mkdirSync(binDir);
    mkdirSync(modelDir);
    const name = process.platform === 'win32' ? 'sherpa-onnx.exe' : 'sherpa-onnx';
    writeFileSync(path.join(binDir, name),
      `#!/bin/sh\ntouch ${JSON.stringify(flag)}\ncat > /dev/null\nprintf 'Amen\\n'\n`, { mode: 0o755 });
    chmodSync(path.join(binDir, name), 0o755);
    const expected = SHERPA_VERIFY_FILES.map((entry) => {
      const full = path.join(modelDir, entry.file);
      writeFileSync(full, 'x-' + entry.file);
      return { file: entry.file, sha256: sha256Of(full) };
    });
    const sherpa = createSherpaEngine({ bus: null, binDir, modelDir, expectedFiles: expected });
    const result = await sherpa.transcribe({ frames: [silenceFrame()] });
    assert.equal(existsSync(flag), false, 'sherpa-onnx was not spawned for silence');
    assert.equal(result.messages.some((m) => m.t === 'final' || m.t === 'error'), false);
    sherpa.close();
  }
});

test('queued transcribe on a closed session rejects unknown-session without resurrecting it', async () => {
  const root = tempRoot();
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  const modelDir = path.join(root, 'sherpa-model');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  mkdirSync(modelDir);
  const gate = path.join(root, 'gate');
  const marker = path.join(root, 'spawned');
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');
  const blockingScript = `#!/bin/sh\ntouch ${JSON.stringify(marker)}\ncat > /dev/null\n` +
    `while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done\n`;
  writeFileSync(path.join(binDir, binaryName()), blockingScript + `printf '[00:00:00.000 --> 00:00:00.100] amen\\n'\n`, { mode: 0o755 });
  chmodSync(path.join(binDir, binaryName()), 0o755);
  const sherpaBin = process.platform === 'win32' ? 'sherpa-onnx.exe' : 'sherpa-onnx';
  writeFileSync(path.join(binDir, sherpaBin), blockingScript + `printf 'amen\\n'\n`, { mode: 0o755 });
  chmodSync(path.join(binDir, sherpaBin), 0o755);
  const expected = SHERPA_VERIFY_FILES.map((entry) => {
    const full = path.join(modelDir, entry.file);
    writeFileSync(full, 'x-' + entry.file);
    return { file: entry.file, sha256: sha256Of(full) };
  });

  const makeGate = () => {
    let release;
    const gatePromise = new Promise((r) => { release = r; });
    return { gatePromise, release };
  };

  const cases = [];
  if (process.platform !== 'win32') {
    cases.push(() => createWhisperEngine({ bus: null, binDir, modelsDir, modelId: 'tiny.en' }));
    cases.push(() => createSherpaEngine({ bus: null, binDir, modelDir, expectedFiles: expected }));
    // whisper-server: readiness probe succeeds, /inference blocks on the gate.
    writeFileSync(path.join(binDir, serverBinaryName()), `#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const gate = ${JSON.stringify(gate)};
const marker = ${JSON.stringify(marker)};
http.createServer(async (req, res) => {
  if (req.url === '/') { res.end('Whisper.cpp server'); return; }
  fs.writeFileSync(marker, '1');
  while (!fs.existsSync(gate)) await new Promise((r) => setTimeout(r, 20));
  res.end(JSON.stringify({ text: 'amen' }));
}).listen(port, '127.0.0.1');
`, { mode: 0o755 });
    chmodSync(path.join(binDir, serverBinaryName()), 0o755);
    cases.push(() => ({
      engine: createWhisperServerEngine({ binDir, modelsDir, modelId: 'tiny.en' }),
      release: () => writeFileSync(gate, 'go'),
      entered: () => existsSync(marker),
      name: 'whispercpp-server',
    }));
  }
  for (const [label, answer] of [
    ['openai', { text: 'amen' }],
    ['openrouter', { output: [{ content: [{ type: 'output_text', text: 'amen' }] }] }],
  ]) {
    cases.push(() => {
      const { gatePromise, release } = makeGate();
      let calls = 0;
      const fetchImpl = async () => {
        calls += 1;
        if (calls === 1) await gatePromise;
        return { ok: true, status: 200, json: async () => answer };
      };
      const created = label === 'openai'
        ? createCloudOpenAiEngine({ apiKey: 'sk-test', fetchImpl })
        : createCloudOpenRouterEngine({ apiKey: 'sk-test', fetchImpl });
      return { engine: created, release, entered: () => calls >= 1, name: `cloud-${label}` };
    });
  }
  cases.push(() => {
    const { gatePromise, release } = makeGate();
    let calls = 0;
    const engine = createOsDeviceEngine({
      bus: null, platform: 'win32', spawnSyncImpl: () => ({ status: 0 }),
      spawnImpl: () => {
        calls += 1;
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => process.nextTick(() => child.emit('close', null));
        (async () => {
          if (calls === 1) await gatePromise;
          child.stdout.emit('data', Buffer.from('{"text":"amen","confidence":0.9}'));
          child.emit('close', 0);
        })();
        return child;
      },
    });
    return { engine, release, entered: () => calls >= 1, name: 'osdevice' };
  });

  for (const build of cases) {
    const built = build();
    const engine = built.engine || built;
    const name = built.name || engine.kind;
    const release = built.release || (() => writeFileSync(gate, 'go'));
    const entered = built.entered || (() => existsSync(marker));
    rmSync(marker, { force: true });
    rmSync(gate, { force: true });
    const { session } = engine.createSession({});
    const id = session.sessionId;
    const first = engine.transcribe({ sessionId: id, frames: [loudFrame()] });
    await waitFor(entered);
    rmSync(marker, { force: true });
    const queued = engine.transcribe({ sessionId: id, frames: [loudFrame()] });
    assert.equal(engine.closeSession(id), true);
    release();
    await first;
    await assert.rejects(() => queued, (e) => e.code === 'unknown-session',
      `${name} resurrected a closed session`);
    assert.equal(engine.hasSession(id), false, `${name} re-created the closed session`);
    engine.close();
  }
});

test('concurrent benchmark runs isolate cancel tokens and refuse same-model duplicates', async (t) => {
  let releaseA;
  let transcribes = 0;
  const engine = {
    kind: 'whispercpp',
    createSession: () => ({ session: { sessionId: 's-bench' }, messages: [] }),
    closeSession: () => true,
    transcribe({ sessionId }) {
      transcribes += 1;
      if (transcribes === 1) {
        return new Promise((resolve) => {
          releaseA = () => resolve({ messages: [{ t: 'final', sessionId, text: 'amen' }] });
        });
      }
      return { messages: [{ t: 'final', sessionId, text: 'amen' }] };
    },
  };
  const { port, handle } = await startServer({ engine, track: false });
  t.after(() => handle.close());
  const clip = { pcm: Buffer.alloc(3200 * 2), transcript: 'amen', sampleRate: 16000 };
  const postBenchmark = (modelId) => request(port, {
    method: 'POST', path: '/v1/benchmark',
    headers: { [TOKEN_HEADER]: TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ modelId, clip }),
  });

  const first = postBenchmark('tiny.en');
  await waitFor(() => typeof releaseA === 'function');
  // Same model in flight -> 409, never a second token overwriting the first.
  const duplicate = await postBenchmark('tiny.en');
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json.error, 'benchmark-already-running');

  const second = await postBenchmark('base.en');
  assert.equal(second.json.measured, true, 'a different model ran while tiny.en was blocked');
  assert.equal(handle.runningBenchmarks(), 1, 'base.en completion did not delete tiny.en token');

  const cancel = await request(port, {
    method: 'POST', path: '/v1/benchmark/tiny.en/cancel', headers: { [TOKEN_HEADER]: TOKEN },
  });
  assert.equal(cancel.json.cancelled, true, 'tiny.en token survived base.en completion');
  const firstResult = await first;
  assert.equal(firstResult.json.cancelled, true);
  releaseA();
  await waitFor(() => handle.runningBenchmarks() === 0);
});

test('autoModel requires verified===true and always stops when onProgress throws', async () => {
  let starts = 0;
  let stops = 0;
  const missingVerified = await runAutoModelSelection({
    candidateIds: ['big'],
    verifyModel: async () => ({ ok: true }),
    startModel: async () => { starts += 1; return { ok: true, health: { model: 'big' } }; },
    benchmarkModel: async () => ({ measured: true, modelId: 'big', wer: 0.01, rtf: 0.5 }),
    stopModel: async () => { stops += 1; },
  });
  assert.equal(starts, 0, 'ok:true without verified:true is not a verified model');
  assert.deepEqual(missingVerified.verified, []);
  assert.equal(missingVerified.results[0].measured, false);

  stops = 0;
  await assert.rejects(
    () => runAutoModelSelection({
      candidateIds: ['big'],
      verifyModel: async () => ({ ok: true, verified: true }),
      startModel: async () => ({ ok: true, health: { model: 'big' } }),
      benchmarkModel: async () => ({ measured: true, modelId: 'big', wer: 0.01, rtf: 0.5 }),
      stopModel: async () => { stops += 1; },
      onProgress: () => { throw new Error('progress listener exploded'); },
    }),
    /progress listener exploded/
  );
  assert.ok(stops >= 1, 'final stop() ran in finally despite an onProgress throw');
});

test('raceWithCancel leaves no unhandled rejection when cancel is already set', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const clip = { pcm: Buffer.alloc(3200), transcript: 'amen', sampleRate: 16000 };
    // Flip cancel AFTER runBenchmark's initial throwIfCancelled gate so
    // raceWithCancel sees cancel.cancelled === true on entry while its promise
    // is already rejected — the early-return path that previously leaked an
    // unhandled rejection.
    const cancel = { cancelled: false };
    await assert.rejects(
      () => runBenchmark({
        engine: {
          kind: 'whispercpp',
          loadModel: () => Promise.reject(new Error('load boom')),
        },
        modelId: 'm', clip, cancel,
        onProgress: ({ stage }) => { if (stage === 'loading') cancel.cancelled = true; },
      }),
      BenchmarkCancelled
    );
    const cancel2 = { cancelled: false };
    await assert.rejects(
      () => runBenchmark({
        engine: {
          kind: 'whispercpp',
          transcribe: () => Promise.reject(new Error('transcribe boom')),
        },
        modelId: 'm', clip, cancel: cancel2,
        onProgress: ({ stage }) => { if (stage === 'transcribing') cancel2.cancelled = true; },
      }),
      BenchmarkCancelled
    );
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, [], 'abandoned promises must already have a rejection handler');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('verified compute backend is reported separately from the provider name', async () => {
  delete process.env.LD_SPEECH_COMPUTE_BACKEND;
  const root = tempRoot();
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  writeFileSync(path.join(binDir, binaryName()), `#!/bin/sh\ncat > /dev/null\n` +
    `printf 'ggml_cuda_init: found 1 CUDA devices:\\n' >&2\n` +
    `printf '[00:00:00.000 --> 00:00:00.100] amen\\n'\n`, { mode: 0o755 });
  chmodSync(path.join(binDir, binaryName()), 0o755);
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');

  const engine = createWhisperEngine({ bus: null, binDir, modelsDir, modelId: 'tiny.en' });
  assert.equal(engine.backend, 'whispercpp', 'provider identity unchanged');
  assert.equal(engine.computeBackend, 'cpu', 'no GPU claim before runtime evidence');
  assert.equal(engine.health().computeBackend, 'cpu');
  const { session } = engine.createSession({});
  await engine.transcribe({ sessionId: session.sessionId, frames: [loudFrame()] });
  assert.equal(engine.computeBackend, 'cuda', 'binary output proved CUDA');
  assert.equal(engine.health().computeBackendVerified, true);
  assert.equal(engine.health().backend, 'whispercpp', 'provider and compute stay separate');

  const adapter = benchmarkEngineAdapter(engine);
  assert.equal(adapter.backend, 'cuda', 'benchmark row gets the compute backend');
  assert.equal(adapter.provider, 'whispercpp', 'benchmark row carries provider separately');

  const gpuDecision = chooseAutoModel({
    results: [{ measured: true, modelId: 'tiny.en', wer: 0.02, rtf: 0.4, backend: 'cuda', provider: 'whispercpp' }],
    installedModelIds: ['tiny.en'],
    expectedAccel: true,
  });
  assert.equal(gpuDecision.ok, true);
  const cpuDecision = chooseAutoModel({
    results: [{ measured: true, modelId: 'tiny.en', wer: 0.02, rtf: 0.4, backend: 'cpu', provider: 'whispercpp' }],
    installedModelIds: ['tiny.en'],
    expectedAccel: true,
  });
  assert.equal(cpuDecision.ok, false, 'a CPU fallback is still refused when CUDA was expected');
  assert.equal(computeBackendOf({ kind: 'whispercpp', backend: 'whispercpp' }), 'cpu');
  engine.close();
});

test('pinned Silero VAD digest matches the upstream release', () => {
  assert.equal(
    SILERO_VAD.sha256,
    '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6'
  );
});

// --- Round 3 surgical fixes -------------------------------------------------

test('every driver ready message carries its provider backend identity', async () => {
  const root = tempRoot();
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  const sherpaModelDir = path.join(root, 'sherpa-model');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  mkdirSync(sherpaModelDir);
  writeFileSync(path.join(binDir, binaryName()), '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
  chmodSync(path.join(binDir, binaryName()), 0o755);
  writeFileSync(path.join(binDir, serverBinaryName()), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  chmodSync(path.join(binDir, serverBinaryName()), 0o755);
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');

  const engines = [
    createFakeEngine({ bus: createMessageBus() }),
    createWhisperEngine({ bus: null, binDir, modelsDir, modelId: 'tiny.en' }),
    createWhisperServerEngine({ binDir, modelsDir, modelId: 'tiny.en' }),
    createCloudOpenAiEngine({ apiKey: 'sk-test' }),
    createCloudOpenRouterEngine({ apiKey: 'sk-test' }),
    createOsDeviceEngine({
      bus: null, platform: 'win32', spawnImpl: fakePowershell([]),
      spawnSyncImpl: () => ({ status: 0 }),
    }),
  ];

  if (process.platform !== 'win32') {
    const name = 'sherpa-onnx';
    writeFileSync(path.join(binDir, name), '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(path.join(binDir, name), 0o755);
    const expected = SHERPA_VERIFY_FILES.map((entry) => {
      const full = path.join(sherpaModelDir, entry.file);
      writeFileSync(full, 'x-' + entry.file);
      return { file: entry.file, sha256: sha256Of(full) };
    });
    engines.push(createSherpaEngine({ bus: null, binDir, modelDir: sherpaModelDir, expectedFiles: expected }));
  }

  for (const engine of engines) {
    const { messages } = engine.createSession({});
    const ready = messages.find((m) => m.t === 'ready');
    assert.ok(ready, `${engine.kind} emits a ready message`);
    assert.equal(ready.backend, engine.health().backend, `${engine.kind} ready carries provider identity`);
    assert.ok(validateMessage(ready).ok, `${engine.kind} ready passes the wire schema`);
    if (ready.computeBackend !== undefined) {
      assert.equal(ready.computeBackend, engine.health().computeBackend, `${engine.kind} ready carries compute identity`);
    }
    engine.close?.();
  }
});

function installWhisperServerStub(root, { logFile, gpuLang = null } = {}) {
  if (process.platform === 'win32') return null;
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const lang = process.argv[process.argv.indexOf('-l') + 1];
fs.appendFileSync(${JSON.stringify(logFile)}, lang + ' ' + process.pid + '\\n');
if (${JSON.stringify(gpuLang)} === lang) {
  process.stderr.write('ggml_cuda_init: found 1 CUDA devices\\n');
}
http.createServer((req, res) => { res.end('Whisper.cpp server'); }).listen(port, '127.0.0.1');
`;
  writeFileSync(path.join(binDir, serverBinaryName()), script, { mode: 0o755 });
  chmodSync(path.join(binDir, serverBinaryName()), 0o755);
  return { binDir, modelsDir };
}

test('whisperServer serializes concurrent different-language starts without orphaning a process', async () => {
  if (process.platform === 'win32') return;
  const root = tempRoot();
  const logFile = path.join(root, 'starts.log');
  const dirs = installWhisperServerStub(root, { logFile });
  const engine = createWhisperServerEngine({ ...dirs, modelId: 'tiny.en' });

  const en = engine.createSession({ language: 'en' }).session;
  const es = engine.createSession({ language: 'es' }).session;
  await Promise.all([
    engine.transcribe({ sessionId: en.sessionId, frames: [loudFrame()] }),
    engine.transcribe({ sessionId: es.sessionId, frames: [loudFrame()] }),
  ]);

  const lines = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => line.split(' '));
  assert.deepEqual(lines.map(([lang]) => lang), ['en', 'es'], 'each language starts one server in order');
  const pids = lines.map(([, pid]) => Number(pid));
  engine.close();
  // Poll until the OS reaps the children; a fixed sleep flakes on a busy host.
  const deadline = Date.now() + 2000;
  for (const pid of pids) {
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        assert.equal(error.code, 'ESRCH', `server ${pid} did not outlive its engine`);
        break;
      }
      assert.ok(Date.now() < deadline, `server ${pid} did not exit within ${2000}ms`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
});

test('whisperServer resets the verified compute backend on every spawn and stop', async () => {
  if (process.platform === 'win32') return;
  const root = tempRoot();
  const logFile = path.join(root, 'starts.log');
  const dirs = installWhisperServerStub(root, { logFile, gpuLang: 'en' });
  const engine = createWhisperServerEngine({ ...dirs, modelId: 'tiny.en' });

  const en = engine.createSession({ language: 'en' }).session;
  await engine.transcribe({ sessionId: en.sessionId, frames: [loudFrame()] });
  assert.equal(engine.health().computeBackend, 'cuda');
  assert.equal(engine.health().computeBackendVerified, true);

  const es = engine.createSession({ language: 'es' }).session;
  await engine.transcribe({ sessionId: es.sessionId, frames: [loudFrame()] });
  assert.equal(engine.health().computeBackend, 'cpu', 'a new spawn cannot inherit the previous GPU claim');
  assert.equal(engine.health().computeBackendVerified, false);
  engine.close();
  assert.equal(engine.health().computeBackend, 'cpu', 'stop resets the verified compute backend');
});

test('whisperServer distinguishes an explicit auto language from an absent one', async () => {
  if (process.platform === 'win32') return;
  const root = tempRoot();
  const logFile = path.join(root, 'starts.log');
  const dirs = installWhisperServerStub(root, { logFile });
  const engine = createWhisperServerEngine({ ...dirs, modelId: 'tiny.en', language: 'en' });

  const inherited = engine.createSession({}).session;
  assert.equal(inherited.language, 'en');
  const explicitAuto = engine.createSession({ language: 'auto' }).session;
  assert.equal(explicitAuto.language, 'auto');

  await engine.transcribe({ sessionId: explicitAuto.sessionId, frames: [loudFrame()] });
  const lines = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => line.split(' ')[0]);
  assert.deepEqual(lines, ['auto'], 'explicit auto does not inherit the configured language');
  engine.close();
});

test('bad-token WS upgrade followed by client RST does not crash the engine', async (t) => {
  const bus = createMessageBus();
  const engine = createFakeEngine({ bus });
  const { port, handle } = await startServer({ bus, engine, track: false });
  const stream = attachWebSocketTransport(handle.server, {
    token: TOKEN, bus, engine, host: '127.0.0.1',
  });
  t.after(async () => { await stream.close(); await handle.close(); });

  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  try {
    const socket = net.connect(port, '127.0.0.1');
    const response = await new Promise((resolve, reject) => {
      let body = '';
      socket.on('connect', () => socket.write(
        `GET ${WS_PATH}?token=wrong-token-that-is-long-enough-1234 HTTP/1.1\r\n` +
        'Host: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${KNOWN_KEY}\r\n\r\n`
      ));
      socket.on('data', (chunk) => {
        body += chunk.toString();
        if (body.includes('invalid-token')) resolve(body);
      });
      socket.on('error', reject);
    });
    assert.match(response, /^HTTP\/1\.1 403/);
    socket.resetAndDestroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(uncaught, [], 'ECONNRESET on the rejected upgrade must not escape');
    const health = await request(port, { headers: { [TOKEN_HEADER]: TOKEN } });
    assert.equal(health.status, 200, 'engine still serves after the reset');
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }
});

test('stream.close() awaits a socket-initiated finalize already in flight', async (t) => {
  const events = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const bus = createMessageBus();
  const engine = {
    kind: 'whispercpp',
    createSession: () => ({ session: { sessionId: 's-inflight' }, messages: [] }),
    closeSession: (id) => { events.push('closeSession:' + id); return true; },
    async transcribe({ sessionId }) {
      events.push('transcribe:start');
      await gate;
      events.push('transcribe:done');
      return { sessionId, messages: [] };
    },
  };
  const { port, handle } = await startServer({ bus, engine, track: false });
  const stream = attachWebSocketTransport(handle.server, {
    token: TOKEN, bus, engine, host: '127.0.0.1',
  });
  t.after(async () => { release(); await stream.close(); await handle.close(); });

  const { socket } = await rawUpgrade(port);
  sendMaskedFrame(socket, 0x2, loudFrame());
  // Client CLOSE initiates closeConnection -> finalize on the socket path.
  sendMaskedFrame(socket, 0x8, Buffer.alloc(0));
  await waitFor(() => events.includes('transcribe:start'));

  let resolved = false;
  const closing = stream.close().then(() => { resolved = true; });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(resolved, false, 'repeated close must await the in-flight finalize');
  release();
  await closing;
  assert.deepEqual(events, ['transcribe:start', 'transcribe:done', 'closeSession:s-inflight']);
  socket.destroy();
});

test('BCP-47 culture reaches osdevice intact while whisper/OpenAI get the primary subtag', async (t) => {
  const root = tempRoot();
  const binDir = path.join(root, 'bin');
  const modelsDir = path.join(root, 'models');
  const whisperLangLog = path.join(root, 'whisper-langs.log');
  mkdirSync(binDir);
  mkdirSync(modelsDir);
  writeFileSync(path.join(modelsDir, 'ggml-tiny.en.bin'), 'weights');
  writeFileSync(path.join(binDir, binaryName()),
    `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(whisperLangLog)}\n` +
    `cat > /dev/null\nprintf '[00:00:00.000 --> 00:00:00.100] amen\\n'\n`, { mode: 0o755 });
  chmodSync(path.join(binDir, binaryName()), 0o755);

  const osCultures = [];
  const openAiLanguages = [];
  const osEngine = createOsDeviceEngine({
    bus: null,
    platform: 'win32',
    spawnSyncImpl: () => ({ status: 0, stdout: '', stderr: '' }),
    spawnImpl: (bin, argv) => {
      const script = readFileSync(argv[argv.indexOf('-File') + 1], 'utf8');
      osCultures.push(script.match(/requestedCulture = '([^']+)'/)?.[1] ?? null);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      process.nextTick(() => {
        child.stdout.emit('data', Buffer.from('{"text":"amen","confidence":0.9}'));
        child.emit('close', 0);
      });
      return child;
    },
  });
  const whisperEngine = createWhisperEngine({ bus: null, binDir, modelsDir, modelId: 'tiny.en' });
  const openAiEngine = createCloudOpenAiEngine({
    apiKey: 'sk-test-key',
    fetchImpl: async (url, options) => {
      openAiLanguages.push(options.body.get('language'));
      return { ok: true, status: 200, json: async () => ({ text: 'amen' }) };
    },
  });

  const routes = new Map();
  const engine = {
    kind: 'mixed',
    createSession(options) {
      const os = osEngine.createSession(options).session.sessionId;
      const whisper = whisperEngine.createSession(options).session.sessionId;
      const openAi = openAiEngine.createSession(options).session.sessionId;
      const sessionId = `mix-${routes.size + 1}`;
      routes.set(sessionId, { os, whisper, openAi });
      return { session: { sessionId }, messages: [] };
    },
    async transcribe({ sessionId, frames }) {
      const route = routes.get(sessionId);
      const [osResult, whisperResult] = await Promise.all([
        osEngine.transcribe({ sessionId: route.os, frames }),
        whisperEngine.transcribe({ sessionId: route.whisper, frames }),
        openAiEngine.transcribe({ sessionId: route.openAi, frames }),
      ]);
      return { sessionId, messages: [...osResult.messages, ...whisperResult.messages] };
    },
    closeSession(sessionId) {
      const route = routes.get(sessionId);
      if (route) {
        osEngine.closeSession(route.os);
        whisperEngine.closeSession(route.whisper);
        openAiEngine.closeSession(route.openAi);
      }
      return routes.delete(sessionId);
    },
    close() {
      osEngine.close();
      whisperEngine.close();
      openAiEngine.close();
    },
  };
  t.after(() => engine.close());

  const bus = createMessageBus();
  const { port, handle } = await startServer({ bus, engine, track: false });
  const stream = attachWebSocketTransport(handle.server, {
    token: TOKEN, bus, engine, host: '127.0.0.1',
  });
  t.after(async () => { await stream.close(); await handle.close(); });

  for (const tag of ['fr-CA', 'de-DE']) {
    const { socket } = await rawUpgrade(port, { extraQuery: `&lang=${tag}` });
    sendMaskedFrame(socket, 0x2, loudFrame());
    const needed = Math.ceil(SILENCE_FINALIZE_MS / FRAME_MS);
    for (let i = 0; i < needed; i += 1) sendMaskedFrame(socket, 0x2, silenceFrame());
    await waitFor(() => osCultures.includes(tag));
    socket.destroy();
    await waitFor(() => stream.connectionCount() === 0);
  }
  assert.deepEqual(osCultures, ['fr-CA', 'de-DE'], 'osdevice keeps the full BCP-47 culture');
  const args = readFileSync(whisperLangLog, 'utf8').trim().split('\n');
  const whisperLangs = args.filter((arg, index) => index > 0 && args[index - 1] === '-l');
  assert.deepEqual(whisperLangs, ['fr', 'de'], 'whisper.cpp gets the primary subtag');
  assert.deepEqual(openAiLanguages, ['fr', 'de'], 'OpenAI gets the primary subtag');
});

test('forked engine exits and frees its port when the parent dies abruptly', async (t) => {
  if (process.platform === 'win32') return;
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const bound = probe.address().port;
      probe.close(() => resolve(bound));
    });
  });
  const parentScript = `
    const { fork } = require('node:child_process');
    const child = fork(${JSON.stringify(ENGINE_ENTRY)}, ['--engine=fake', '--port=${port}'], {
      env: { ...process.env, LD_SPEECH_TOKEN: ${JSON.stringify(TOKEN)}, LD_SPEECH_ENGINE: '' },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    child.on('message', (message) => {
      if (message.status === 'ready') {
        process.stdout.write(JSON.stringify({ status: 'ready', pid: child.pid }) + '\\n');
      }
    });
    setInterval(() => {}, 1000);
  `;
  const parent = spawn(process.execPath, ['-e', parentScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let enginePid = null;
  t.after(() => {
    try { parent.kill('SIGKILL'); } catch { /* already gone */ }
    try { if (enginePid) process.kill(enginePid, 'SIGKILL'); } catch { /* already gone */ }
  });

  enginePid = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('fork parent did not report ready')), 8000);
    parent.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const line = buffer.split('\n').find((entry) => entry.includes('"status":"ready"'));
      if (line) {
        clearTimeout(timer);
        resolve(Number(JSON.parse(line).pid));
      }
    });
    parent.on('error', (error) => { clearTimeout(timer); reject(error); });
  });
  assert.ok(enginePid > 0);
  assert.equal((await request(port, { headers: { [TOKEN_HEADER]: TOKEN } })).status, 200,
    'engine serves before parent crash');

  // SIGKILL the supervisor: no SIGTERM/SIGINT reaches the forked engine, so
  // only IPC disconnect can save it from holding port 4731 (here: `port`).
  parent.kill('SIGKILL');
  const deadline = Date.now() + 4000;
  let exited = false;
  let portClosed = false;
  while (Date.now() < deadline && !(exited && portClosed)) {
    if (!exited) {
      try { process.kill(enginePid, 0); } catch (error) {
        if (error.code === 'ESRCH') exited = true;
      }
    }
    if (!portClosed) {
      try {
        await request(port);
      } catch (error) {
        if (error.code === 'ECONNREFUSED') portClosed = true;
      }
    }
    if (!(exited && portClosed)) await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.equal(exited, true, 'engine exited after IPC disconnect');
  assert.equal(portClosed, true, 'engine released its bind port');
});

test('whisperServer unexpected child crash clears the verified GPU backend', async () => {
  if (process.platform === 'win32') return;
  const root = tempRoot();
  const logFile = path.join(root, 'starts.log');
  const dirs = installWhisperServerStub(root, { logFile, gpuLang: 'en' });
  const engine = createWhisperServerEngine({ ...dirs, modelId: 'tiny.en' });

  const first = engine.createSession({ language: 'en' });
  assert.equal(first.messages[0].computeBackend, undefined, 'ready does not claim cpu before GPU init');
  assert.equal(first.messages[0].computeBackendVerified, false);
  await engine.transcribe({ sessionId: first.session.sessionId, frames: [loudFrame()] });
  assert.equal(engine.health().computeBackend, 'cuda');
  assert.equal(engine.health().computeBackendVerified, true);

  const pid = Number(readFileSync(logFile, 'utf8').trim().split('\n').pop().split(' ')[1]);
  process.kill(pid, 'SIGKILL');
  await waitFor(() => engine.health().computeBackendVerified === false);

  assert.equal(engine.health().computeBackend, 'cpu', 'dead GPU server is not reported');
  const next = engine.createSession({ language: 'en' });
  assert.equal(next.messages[0].computeBackend, undefined, 'next ready does not inherit the dead GPU claim');
  assert.equal(next.messages[0].computeBackendVerified, false);
  engine.close();
});

test('malformed REST request target returns 400 instead of 500', async () => {
  const { port } = await startServer();
  const res = await request(port, { path: '//[', headers: { [TOKEN_HEADER]: TOKEN } });
  assert.equal(res.status, 400);
  assert.equal(res.json.error, 'bad-request-target');
});
