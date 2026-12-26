/**
 * speech-engine/drivers/whisperServer.js — the persistent whisper.cpp driver.
 *
 * WHY THIS EXISTS. The CLI driver spawns `whisper-cli` once per segment. That
 * is the right trade for a 31 MiB tiny model, but a production model is
 * hundreds of megabytes and model load dominates a 15-second chunk. Measured
 * on the 24-minute sermon: large-v3-turbo Q8 was ~0.98x real time on a 3-minute
 * clip and ~1.15x on a 35-second chunk from a fresh process — it cannot keep
 * up. `whisper-server` loads the model once and serves `/inference`; this
 * driver keeps that process alive for the engine session.
 *
 * THE CONTRACT IS THE SAME as whispercpp.js — kind/backend/health/models/
 * createSession/closeSession/hasSession/transcribe/close — so server.js,
 * index.js, the supervisor, and the renderer do not know which driver ran.
 *
 * AUDIO AND LOGS. The server gets one WAV per segment over loopback multipart;
 * no audio reaches a log. The server's stdout/stderr are captured only for
 * startup diagnostics and never printed: whisper can echo decoded text there.
 *
 * WHAT IT DOES NOT DO. No word timestamps, no prompt bias. Those are stated
 * false in health/models, same as the CLI driver, so the lane gates stay honest.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import catalog from '../../shared/speech/models.catalog.json' with { type: 'json' };
import {
  ENGINE_UNAVAILABLE,
  WHISPER_ROWS,
  framesToWav,
  resolveWeights,
  wavIsSilent,
  framesAreSilent,
} from './whispercpp.js';
import { createBackendLogObserver } from '../computeBackend.js';
import { createBoundedQueue, unknownSessionError } from './taskQueue.js';
import { primaryLanguageSubtag } from './language.js';

// Re-exported so the shared silence gate has one source of truth (silence.js)
// while existing imports from this module keep working.
export { wavIsSilent, framesAreSilent };

const SAMPLE_RATE = 16000;
const START_TIMEOUT_MS = 60_000;
const TRANSCRIBE_TIMEOUT_MS = 120_000;
const MAX_PORT_ATTEMPTS = 3;

/** Server binary name per platform. */
export function serverBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'whisper-server.exe' : 'whisper-server';
}

/** Is a usable whisper-server binary present at `dir`? */
export function hasServerBinary(dir) {
  if (typeof dir !== 'string' || !dir) return false;
  const full = path.join(dir, serverBinaryName());
  if (!existsSync(full)) return false;
  try {
    return statSync(full).size > 0;
  } catch {
    return false;
  }
}

/** Parse `/inference` JSON into contract text; null for empty/bracketed noise. */
export function parseServerAnswer(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw ?? '').trim());
  } catch {
    return null;
  }
  const text = typeof parsed?.text === 'string'
    ? parsed.text.replace(/\[[^\]]+\]/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  return text || null;
}

/** Reserve one loopback port, then release it for the child. */
function freePort() {
  return new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.unref();
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const port = socket.address().port;
      socket.close(() => resolve(port));
    });
  });
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Crash-safe termination of the `whisper-server` process TREE. On POSIX the
 * child is spawned detached (its own process group), so `process.kill(-pid)`
 * reaches any grandchild the server may have spawned. On Windows `taskkill /T`
 * does the same. A bare child.kill() could leave a model-holding grandchild
 * alive after shutdown or a parent crash.
 */
function killTree(child) {
  if (!child) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch { /* fall through to child.kill */ }
  } else if (child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Process group already gone — the direct kill below is the backstop.
    }
  }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

/**
 * Create the persistent whisper.cpp engine.
 *
 * @param {object} options
 * @param {object} options.bus
 * @param {string} options.binDir
 * @param {string} options.modelsDir
 * @param {string} [options.modelId]
 * @param {string} [options.language]
 * @param {number} [options.threads]
 * @returns {object}
 */
export function createWhisperServerEngine({
  bus,
  binDir,
  modelsDir,
  modelId,
  language = 'auto',
  threads = Math.max(1, Math.min(8, Math.floor((os.cpus()?.length || 4) / 2))),
} = {}) {
  if (!hasServerBinary(binDir)) {
    throw Object.assign(new Error('whisper-server binary not installed'), { code: ENGINE_UNAVAILABLE });
  }

  const model = modelId || catalog.defaultModelId;
  const weights = resolveWeights(modelsDir, model);
  if (!weights) {
    throw Object.assign(new Error(`whisper.cpp weights not installed: ${model}`), {
      code: ENGINE_UNAVAILABLE,
    });
  }

  const sessions = new Map();
  const elapsed = new Map();
  const queue = createBoundedQueue({ maxPending: 4 });
  let isClosed = false;
  let server = null;
  let startMutex = Promise.resolve();
  let pendingChild = null;
  // LD_SPEECH_COMPUTE_BACKEND is a declaration, not proof of GPU execution.
  const declaredBackend = typeof process.env.LD_SPEECH_COMPUTE_BACKEND === 'string'
    ? process.env.LD_SPEECH_COMPUTE_BACKEND.trim() || null
    : null;
  // Only verified binary output from a ready server can prove a GPU backend.
  let verifiedComputeBackend = 'cpu';
  let computeBackendVerified = false;

  function resetComputeBackend() {
    verifiedComputeBackend = 'cpu';
    computeBackendVerified = false;
  }

  function alive(child) {
    return Boolean(child) && child.exitCode === null && child.signalCode === null;
  }

  function stopServer() {
    for (const child of new Set([server?.child, pendingChild])) {
      killTree(child);
    }
    server = null;
    pendingChild = null;
    resetComputeBackend();
  }

  /** Serialize start/stop decisions so concurrent sessions cannot orphan a model. */
  function withStartLock(task) {
    const run = startMutex.then(task, task);
    startMutex = run.catch(() => {});
    return run;
  }

  // Safety net for an abrupt parent exit (crash / SIGKILL): kill the whole
  // whisper-server tree rather than orphaning a model-holding process.
  const onParentExit = () => stopServer();
  process.on('exit', onParentExit);

  function closedResult(sessionId, created = []) {
    return {
      sessionId: sessionId || '',
      messages: [
        ...created,
        {
          t: 'error',
          sessionId: sessionId || '',
          code: 'engine-closed',
          message: 'Speech engine has closed.',
          fatal: false,
        },
      ],
    };
  }

  function startServer(sessionLanguage) {
    if (isClosed) return Promise.reject(Object.assign(new Error('Speech engine has closed.'), { code: 'engine-closed' }));
    return withStartLock(() => startServerLocked(sessionLanguage));
  }

  async function startServerLocked(sessionLanguage) {
    if (isClosed) throw Object.assign(new Error('Speech engine has closed.'), { code: 'engine-closed' });
    // Explicit 'auto' is a distinct server language; only absence inherits the
    // constructor's configured language.
    const requested = sessionLanguage === 'auto'
      ? 'auto'
      : (typeof sessionLanguage === 'string' && sessionLanguage ? sessionLanguage : (language || 'auto'));

    if (server) {
      // Exact language match required: an 'auto' server cannot silently serve
      // a session that asked for 'en', nor can an 'en' server serve 'es'.
      if (alive(server.child) && server.language === requested) return server;
      stopServer();
    }

    return (async () => {
      // freePort() has a TOCTOU window between releasing the probe socket and
      // the child binding it; a bounded retry with a FRESH port recovers from
      // a collision instead of failing the segment.
      for (let portTry = 0; portTry < MAX_PORT_ATTEMPTS; portTry += 1) {
        resetComputeBackend();
        const port = await freePort();
        const args = [
          '-m', weights,
          '-t', String(threads),
          '--host', '127.0.0.1',
          '--port', String(port),
          '-nt',
          '-l', primaryLanguageSubtag(requested),
        ];
        const child = spawn(path.join(binDir, serverBinaryName()), args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          detached: process.platform !== 'win32',
        });
        pendingChild = child;
        let spawnError = null;
        // stdout/stderr are never printed (whisper can echo decoded text);
        // only known ASCII ggml backend-init markers are observed.
        const backendLog = createBackendLogObserver();
        child.stderr?.on('data', (chunk) => backendLog.push(chunk));
        child.stdout?.on('data', (chunk) => backendLog.push(chunk));
        child.on('error', (error) => { spawnError = error; });
        child.on('exit', () => {
          // An unexpected crash must not leave a dead process's verified GPU
          // claim on health() or on the next session's ready message.
          if (server?.child === child) {
            server = null;
            resetComputeBackend();
          }
          if (pendingChild === child) {
            pendingChild = null;
            resetComputeBackend();
          }
        });

        const deadline = Date.now() + START_TIMEOUT_MS;
        let collided = false;
        while (Date.now() < deadline) {
          if (isClosed) throw Object.assign(new Error('Speech engine has closed.'), { code: 'engine-closed' });
          if (spawnError) {
            throw Object.assign(new Error(`whisper-server could not start: ${spawnError.code || 'error'}`), {
              code: 'server-start-failed',
            });
          }
          if (!alive(child)) {
            collided = true;
            break;
          }
          try {
            const res = await fetch(`http://127.0.0.1:${port}/`, {
              signal: AbortSignal.timeout(1000),
            });
            const body = await res.text();
            if (res.ok && /Whisper\.cpp/i.test(body)) {
              pendingChild = null;
              server = { child, port, language: requested };
              const observed = backendLog.backend();
              if (observed) {
                verifiedComputeBackend = observed;
                computeBackendVerified = true;
              }
              return server;
            }
          } catch {
            // still loading the model, or the port was stolen
          }
          await delay(150);
        }

        killTree(child);
        pendingChild = null;
        if (!collided || portTry === MAX_PORT_ATTEMPTS - 1) {
          throw Object.assign(new Error('whisper-server did not become ready'), { code: 'server-start-failed' });
        }
      }
      throw Object.assign(new Error('whisper-server did not become ready'), { code: 'server-start-failed' });
    })().catch((error) => {
      killTree(pendingChild);
      pendingChild = null;
      resetComputeBackend();
      throw error;
    });
  }

  function createSessionInternal(options = {}) {
    const sessionId = randomUUID();
    const session = {
      sessionId,
      model,
      sampleRate: SAMPLE_RATE,
      // Distinguish an explicit 'auto' from an absent language: the former asks
      // for a dedicated auto server, the latter inherits the configured one.
      language: options.language !== undefined && options.language !== null ? options.language : language,
    };
    sessions.set(sessionId, session);
    elapsed.set(sessionId, 0);
    return {
      session,
      messages: [{
        t: 'ready',
        sessionId,
        model,
        sampleRate: SAMPLE_RATE,
        backend: 'whispercpp',
        // Before the server proves its GPU backend, do not report 'cpu' as
        // though startup had already established the compute identity.
        ...(computeBackendVerified ? { computeBackend: verifiedComputeBackend } : {}),
        computeBackendVerified,
        wordTimestamps: false,
      }],
    };
  }

  async function transcribeOne(body = {}) {
    if (isClosed) return closedResult(body.sessionId);
    const frames = Array.isArray(body.frames) ? body.frames : [];
    if (frames.length === 0) return { sessionId: body.sessionId || '', messages: [] };
    if (body.sessionId !== undefined && body.sessionId !== null && !sessions.has(body.sessionId)) {
      throw unknownSessionError(body.sessionId);
    }

    let sessionId = body.sessionId;
    const created = [];
    if (!sessionId) {
      const opened = createSessionInternal({});
      sessionId = opened.session.sessionId;
      created.push(...opened.messages);
    }
    if (isClosed) return closedResult(sessionId, created);
    const session = sessions.get(sessionId);
    const offsetMs = elapsed.get(sessionId) || 0;
    const wav = framesToWav(frames);
    const audioDurationMs = Math.round(((wav.length - 44) / (SAMPLE_RATE * 2)) * 1000);

    // Silence is not a segment. Do not load/query the model for it, and do not
    // emit a final that a hallucinated word could turn into a suggestion.
    if (wavIsSilent(wav)) {
      if (sessions.has(sessionId)) elapsed.set(sessionId, offsetMs + audioDurationMs);
      return { sessionId, messages: created };
    }

    try {
      const { port } = await startServer(session?.language);
      if (isClosed) return closedResult(sessionId, created);
      const form = new FormData();
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'segment.wav');
      form.append('response_format', 'json');
      const response = await fetch(`http://127.0.0.1:${port}/inference`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw Object.assign(new Error(`whisper-server HTTP ${response.status}`), {
          code: 'transcribe-failed',
        });
      }
      const text = parseServerAnswer(await response.text());
      if (isClosed) return closedResult(sessionId, created);
      if (sessions.has(sessionId)) {
        elapsed.set(sessionId, offsetMs + audioDurationMs);
      }
      if (!text) {
        return {
          sessionId,
          messages: [
            ...created,
            {
              t: 'error',
              sessionId,
              code: 'no-transcript',
              message: 'The speech engine decoded this segment but produced no transcript.',
              fatal: false,
            },
          ],
        };
      }
      return {
        sessionId,
        messages: [
          ...created,
          {
            t: 'final',
            sessionId,
            text,
            tStartMs: offsetMs,
            tEndMs: offsetMs + audioDurationMs,
            startMs: offsetMs,
            endMs: offsetMs + audioDurationMs,
          },
        ],
      };
    } catch (error) {
      if (isClosed) return closedResult(sessionId, created);
      if (sessions.has(sessionId)) {
        elapsed.set(sessionId, offsetMs + audioDurationMs);
      }
      const code = error?.code || (error?.name === 'TimeoutError' ? 'timeout' : 'transcribe-failed');
      return {
        sessionId,
        messages: [
          ...created,
          {
            t: 'error',
            sessionId,
            code,
            message: 'The speech engine could not transcribe this segment.',
            fatal: false,
          },
        ],
      };
    }
  }

  return {
    kind: 'whispercpp-server',
    // Provider identity; the verified compute backend is reported separately.
    backend: 'whispercpp',
    get computeBackend() { return verifiedComputeBackend; },
    model,

    /** Warm up the persistent server so benchmarks can separate load from RTF. */
    async loadModel({ modelId } = {}) {
      if (modelId && modelId !== model) {
        const error = new Error(`model mismatch: ${modelId}`);
        error.code = 'model-mismatch';
        throw error;
      }
      const startedAt = Date.now();
      await startServer();
      return { modelPath: weights, loadTimeMs: Date.now() - startedAt };
    },

    health() {
      return {
        model,
        backend: 'whispercpp',
        computeBackend: verifiedComputeBackend,
        computeBackendDeclared: declaredBackend,
        computeBackendVerified,
        wordTimestamps: false,
        biasSupport: false,
        binaryReady: hasServerBinary(binDir),
        weightsReady: Boolean(resolveWeights(modelsDir, model)),
      };
    },

    models() {
      return WHISPER_ROWS.map((row) => ({
        ...row,
        installed: Boolean(resolveWeights(modelsDir, row.id)),
      }));
    },

    createSession: createSessionInternal,

    closeSession(sessionId) {
      elapsed.delete(sessionId);
      return sessions.delete(sessionId);
    },

    hasSession(sessionId) {
      return sessions.has(sessionId);
    },

    close() {
      isClosed = true;
      process.removeListener('exit', onParentExit);
      queue.close();
      stopServer();
      sessions.clear();
      elapsed.clear();
    },

    transcribe(body = {}) {
      if (isClosed) {
        return Promise.resolve({
          sessionId: body?.sessionId || '',
          messages: [{
            t: 'error',
            sessionId: body?.sessionId || '',
            code: 'engine-closed',
            message: 'Speech engine has closed.',
            fatal: false,
          }],
        });
      }
      if (body.sessionId !== undefined && body.sessionId !== null && !sessions.has(body.sessionId)) {
        return Promise.reject(unknownSessionError(body.sessionId));
      }
      const overload = () => ({
        sessionId: body?.sessionId || '',
        messages: [{
          t: 'error',
          sessionId: body?.sessionId || '',
          code: 'queue-overloaded',
          message: 'The speech engine is behind; an older buffered segment was dropped.',
          fatal: false,
        }],
      });
      return queue
        .enqueue(() => (isClosed ? Promise.resolve(closedResult(body?.sessionId)) : transcribeOne(body)))
        .then((result) => (result === null ? overload() : result));
    },
  };
}

export default createWhisperServerEngine;
