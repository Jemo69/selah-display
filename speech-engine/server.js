/**
 * speech-engine/server.js — the v1 speech-engine REST surface.
 *
 * A zero-dependency `node:http` server that implements the contract in
 * shared/speech/protocol.js (ENGINE_ROUTES) and nothing else:
 *
 *   GET    /v1/health               -> { apiVersion, model, backend, rtf, memoryMb, pid, uptimeMs }
 *   GET    /v1/models               -> { models: [...] }
 *   POST   /v1/models/:id/download  -> 501 (downloader follow-up)
 *   DELETE /v1/models/:id           -> 501 (downloader follow-up)
 *   POST   /v1/session              -> { sessionId, model, sampleRate, messages }
 *   POST   /v1/session/:id/close    -> { ok: true, sessionId }
 *   POST   /v1/transcribe           -> { sessionId, messages: [ready?, partial, final, stats] }
 *   POST   /v1/benchmark            -> 501 (benchmark follow-up)
 *
 * SECURITY — all three rules are enforced here, not by convention:
 *   1. Loopback ONLY by default. The bind host is validated at construction
 *      AND at listen(); a non-loopback host throws unless the operator made
 *      an explicit, auditable trusted-LAN opt-in (--allow-lan or
 *      LD_SPEECH_ALLOW_LAN=1) AND supplied an explicit token.
 *   2. Origin. A request carrying an Origin header not in ALLOWED_ORIGINS is
 *      rejected with 403. No Origin (the app's main-process client, curl)
 *      is allowed — the token still gates it. The LAN opt-in relaxes this to
 *      any http(s) Origin on the trusted LAN; it does NOT drop the token.
 *   3. Token. Every request must carry TOKEN_HEADER matching the per-launch
 *      secret (timing-safe compare): 401 when missing, 403 when wrong. The
 *      only exemption is the CORS preflight (OPTIONS), which browsers send
 *      BEFORE the custom header exists — it is still origin-checked.
 *
 * TRUSTED-LAN CAVEAT: the opt-in uses plain HTTP and ws:// (no TLS). Raw PCM
 * audio from the microphone crosses the network to the engine. Only enable
 * it on a network you control; the token is a shared secret, not encryption.
 *
 * TRANSPORT DECISION (Phase 2): this file serves the REST surface over plain
 * HTTP only, and message-producing logic emits through bus.js — so the
 * WebSocket ingest (wsTransport.js, attached to this same http server by
 * index.js) subscribes to the bus and touches NONE of the routes above.
 * A browser client speaks both: REST for health/session control (main), a
 * raw ws://127.0.0.1 socket for PCM frames (renderer). See README.md.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import {
  SPEECH_PROTOCOL_VERSION,
  ALLOWED_ORIGINS,
  isAllowedOrigin,
  TOKEN_HEADER,
  ENGINE_ROUTES,
  ENGINE_HTTP_METHODS,
  isLoopbackHost,
} from '../shared/speech/protocol.js';
import { createMessageBus } from './bus.js';
import { runBenchmark, BenchmarkCancelled } from './benchmark.js';
import { computeBackendOf } from './computeBackend.js';

/** The only host this engine ever binds by default. Loopback, always. */
export const DEFAULT_BIND_HOST = '127.0.0.1';

/** Explicit opt-in flag/env for a trusted LAN. Never implied by a host value. */
export const LAN_OPT_IN_FLAG = '--allow-lan';
export const LAN_OPT_IN_ENV = 'LD_SPEECH_ALLOW_LAN';

/**
 * Is this an explicit LAN opt-in? `true` comes from the `--allow-lan` flag;
 * the env var must literally be `1` (or `true`) — never a host value.
 */
export function isLanOptIn(value) {
  if (value === true) return true;
  if (typeof value !== 'string') return false;
  const normalized = value.trim();
  return normalized === '1' || normalized === 'true';
}

/** Any http(s) Origin is acceptable on an explicitly trusted LAN (token still gates). */
export function isLanAllowedOrigin(origin) {
  if (origin === undefined) return true; // non-browser client: token still gates
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Maximum accepted JSON body (PCM clips travel base64-encoded). */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

/**
 * Reduce a host-ish value (bare host, host:port, [v6]:port, full URL) to a
 * hostname, or null when it cannot produce one.
 *
 * @param {unknown} host
 * @returns {string|null}
 */
export function hostnameOf(host) {
  const raw = typeof host === 'string' ? host.trim() : '';
  if (!raw) return null;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      return new URL(raw).hostname;
    } catch {
      return null;
    }
  }
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end === -1 ? null : raw.slice(1, end);
  }
  const match = /^([^:]+)(?::\d+)?$/.exec(raw);
  return match ? match[1] : raw;
}

/**
 * Validate a bind host.
 *
 * Loopback is always allowed. A non-loopback host is allowed ONLY with an
 * explicit opt-in AND an explicit token, and is logged as an audit line
 * (no token in the log). Default callers keep the old loopback-only rule.
 *
 * @param {unknown} host
 * @param {{allowLan?: boolean, token?: unknown}} [options]
 * @returns {string} the normalized hostname (port/brackets stripped)
 * @throws {Error} when the host is missing, non-loopback without opt-in, or
 *   opted in without a token.
 */
export function assertBindHost(host, { allowLan = false, token = null } = {}) {
  const hostname = hostnameOf(host);
  if (!hostname) {
    throw new Error(
      'speech-engine: a bind host is required — loopback (127.0.0.1) is the default'
    );
  }
  if (isLoopbackHost(hostname)) return hostname;

  if (!allowLan) {
    throw new Error(
      `speech-engine: refusing to bind non-loopback host ${JSON.stringify(String(host ?? ''))} — ` +
        'the engine may only listen on loopback (127.0.0.1 / localhost / ::1) ' +
        'unless --allow-lan (or LD_SPEECH_ALLOW_LAN=1) is explicitly set with a token'
    );
  }
  if (typeof token !== 'string' || token.length < 32) {
    throw new Error(
      'speech-engine: --allow-lan requires an explicit LD_SPEECH_TOKEN ' +
        'of at least 32 characters — no generated fallback for a LAN bind'
    );
  }

  // Auditable, once per gate: the operator asked for a LAN bind. Plain HTTP
  // and raw PCM audio over the network are not a local-only posture.
  console.warn(
    `speech-engine: LAN OPT-IN — binding ${hostname} on a trusted LAN. ` +
      'No TLS: raw microphone audio crosses the network. Keep this LAN trusted.'
  );
  return hostname;
}

/**
 * Validate a bind host with the original, unconditionally loopback-only rule.
 * Kept as the named chokepoint existing callers/tests import.
 */
export function assertLoopbackBindHost(host) {
  return assertBindHost(host, { allowLan: false });
}

/**
 * Timing-safe token comparison with no length leak: both inputs are hashed to
 * a fixed 32-byte digest before `timingSafeEqual`. Exported for the WebSocket
 * upgrade in wsTransport.js, which gates on the `?token=` query parameter with
 * the SAME compare the REST header uses.
 *
 * @param {unknown} provided
 * @param {unknown} expected
 * @returns {boolean}
 */
export function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/** Is `address` a loopback peer? Tolerates IPv4-mapped spellings. */
export function isLoopbackPeer(address) {
  if (typeof address !== 'string') return false;
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return isLoopbackHost(normalized);
}

/** The peer gate shared by REST and WebSocket — LAN peers need the opt-in. */
export function isPeerAllowed(address, allowLan = false) {
  return allowLan === true || isLoopbackPeer(address);
}

/** Failed-auth attempts allowed per peer before a short lockout. */
export const AUTH_FAIL_LIMIT = 10;
export const AUTH_FAIL_WINDOW_MS = 60_000;

/**
 * Simple per-peer failed-auth rate limiter, shared by the REST and WS gates.
 * Successful auth resets the counter, so an occasional typo never locks out a
 * legitimate operator while a brute-force stream gets 429s.
 */
export function createAuthRateLimiter({ limit = AUTH_FAIL_LIMIT, windowMs = AUTH_FAIL_WINDOW_MS } = {}) {
  /** @type {Map<string, {count: number, until: number}>} */
  const failures = new Map();
  const keyOf = (peer) => String(peer || 'unknown');

  return {
    isBlocked(peer) {
      const entry = failures.get(keyOf(peer));
      if (!entry) return false;
      if (Date.now() >= entry.until) {
        failures.delete(keyOf(peer));
        return false;
      }
      return entry.count >= limit;
    },
    recordFailure(peer) {
      const key = keyOf(peer);
      const now = Date.now();
      const entry = failures.get(key);
      if (!entry || now >= entry.until) {
        failures.set(key, { count: 1, until: now + windowMs });
        return 1 >= limit;
      }
      entry.count += 1;
      return entry.count >= limit;
    },
    reset(peer) {
      failures.delete(keyOf(peer));
    },
  };
}

/**
 * Origin check when the caller explicitly passed `allowedOrigins`: exact match,
 * not protocol.js's loopback-wide default. `undefined` Origin (non-browser
 * client) still reaches the token gate.
 */
export function isExactAllowedOrigin(origin, allowedOrigins) {
  if (origin === undefined) return true;
  return Array.isArray(allowedOrigins) && allowedOrigins.includes(origin);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function corsHeaders(origin) {
  return origin === undefined
    ? {}
    : {
        'access-control-allow-origin': origin,
        'access-control-allow-headers': `content-type, ${TOKEN_HEADER}`,
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        vary: 'Origin',
      };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error('request body too large');
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim() === '') return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const error = new Error('request body is not valid JSON');
        error.status = 400;
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

/** JSON transports carry Buffers as {type:'Buffer',data:[...]}; accept both. */
function pcmBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value && value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
  if (Array.isArray(value)) return Buffer.from(value);
  if (typeof value === 'string' && value.length > 0) {
    try { return Buffer.from(value, 'base64'); } catch { return Buffer.alloc(0); }
  }
  return Buffer.alloc(0);
}

/** Return benchmark-shaped PCM as contract frames (3200 bytes each). */
function pcmFrames(pcm, frameBytes = 3200) {
  const frames = [];
  for (let offset = 0; offset < pcm.length; offset += frameBytes) {
    const slice = pcm.subarray(offset, offset + frameBytes);
    frames.push(slice.length === frameBytes ? slice : Buffer.concat([slice, Buffer.alloc(frameBytes - slice.length)]));
  }
  return frames;
}

/**
 * The benchmark harness calls `transcribe({ pcm })` and expects `{ text }`.
 * The real drivers speak the session/frames contract, so adapt here rather
 * than adding a second shape to every driver. Without this, the first real
 * benchmark reported `measured:true, wer:1` because no text was ever read.
 */
export function benchmarkEngineAdapter(engine) {
  if (!engine || typeof engine.transcribe !== 'function' || typeof engine.createSession !== 'function') {
    return engine;
  }
  return {
    kind: engine.kind,
    // Compute backend for benchmark rows, separate from the provider name.
    backend: computeBackendOf(engine),
    provider: engine.backend ?? null,
    ...(typeof engine.loadModel === 'function' ? { loadModel: engine.loadModel.bind(engine) } : {}),
    async transcribe({ pcm } = {}) {
      const frames = pcmFrames(pcmBuffer(pcm));
      if (frames.length === 0) return { text: '' };
      const opened = engine.createSession({});
      try {
        const result = await engine.transcribe({
          sessionId: opened.session.sessionId,
          frames,
        });
        const messages = result?.messages || [];
        // A driver `error` message is a FAILED measurement, never an empty
        // transcript: scoring '' against the reference produced wer: 1 and
        // made an engine failure look like a measured result.
        const failure = messages.find((message) => message?.t === 'error');
        if (failure) {
          const error = new Error('benchmark transcription failed');
          error.code = String(failure.code || 'transcribe-failed');
          throw error;
        }
        const text = messages
          .filter((message) => message?.t === 'final')
          .map((message) => message.text)
          .join(' ')
          .trim();
        return {
          text,
          backend: computeBackendOf(engine),
          provider: engine.backend ?? null,
        };
      } finally {
        try { engine.closeSession(opened.session.sessionId); } catch { /* best effort */ }
      }
    },
  };
}

/**
 * Create the engine HTTP server.
 *
 * @param {Object} options
 * @param {string} options.token required per-launch secret checked on every
 *   request (32+ chars; `generateEngineToken()` produces 64 hex).
 * @param {string} [options.host=DEFAULT_BIND_HOST] bind host — loopback unless
 *   `allowLan` was explicitly set.
 * @param {boolean} [options.allowLan=false] trusted-LAN opt-in; requires a token.
 * @param {object} options.engine explicit engine implementation — no silent fake.
 * @param {{api:number, minor:number}} [options.apiVersion] version reported
 *   by GET /v1/health (overridable so compatibility tests can fake a major).
 * @param {readonly string[]} [options.allowedOrigins]
 * @param {object} [options.bus] message bus (defaults to a fresh one).
 * @returns {{ bus: object, engine: object, server: import('node:http').Server,
 *             authLimiter: object,
 *             listen: (port?: number, host?: string) => Promise<{port:number, host:string}>,
 *             close: () => Promise<void>,
 *             address: () => {host:string, port:number}|null }}
 */
export function createSpeechEngineServer(options = {}) {
  const {
    token,
    host = DEFAULT_BIND_HOST,
    allowLan = false,
    engine = null,
    apiVersion = SPEECH_PROTOCOL_VERSION,
    allowedOrigins,
    bus = createMessageBus(),
    server: existingServer = null,
  } = options;

  if (typeof token !== 'string' || token.length < 16) {
    throw new Error('speech-engine: a token of at least 16 characters is required (LD_SPEECH_TOKEN)');
  }
  if (!engine) {
    throw new Error(
      'speech-engine: an explicit engine is required — no silent fake fallback. ' +
        'Pass --engine=fake explicitly for canned test mode.'
    );
  }

  // Fails fast (and loudly) on any non-loopback host, at construction time.
  // The LAN opt-in is explicit and token-gated — a host string alone is never
  // enough to widen the bind.
  const bindHost = assertBindHost(host, { allowLan, token });
  const activeEngine = engine;
  const authLimiter = createAuthRateLimiter();

  /**
   * Live benchmark runs, keyed by model. The value is a plain `{ cancelled }`
   * token rather than an AbortSignal so cancelling needs no plumbing through
   * the engine, and so the token is inspectable from a test.
   */
  const benchmarkCancels = new Map();

  /** One benchmark per model at a time — a second request supersedes the first. */
  const benchmarkTaskId = (modelId) => (typeof modelId === 'string' && modelId ? modelId : 'unknown');

  /** Cancel a running benchmark. Exposed so `POST /v1/benchmark/:id/cancel` can reach it. */
  const cancelBenchmark = (modelId) => {
    const token = benchmarkCancels.get(benchmarkTaskId(modelId));
    if (token) token.cancelled = true;
    return Boolean(token);
  };

  /** How many benchmarks are in flight — reported on /v1/health for the UI. */
  const runningBenchmarks = () => benchmarkCancels.size;
  const startedAt = Date.now();

  const emitAll = (messages) => {
    for (const message of messages) bus.emit(message);
    return messages;
  };

  const server = existingServer || http.createServer();

  server.on('request', (req, res) => {
    handle(req, res).catch((error) => {
      const status = typeof error?.status === 'number' ? error.status : 500;
      sendJson(res, status, {
        error: status === 500 ? 'internal-error' : 'bad-request',
        message: status === 500 ? 'speech-engine internal error' : String(error.message || 'bad request'),
      });
    });
  });

  async function handle(req, res) {
    const origin = req.headers.origin;
    const originAllowed = allowLan
      ? isLanAllowedOrigin(origin)
      : (allowedOrigins !== undefined
          ? isExactAllowedOrigin(origin, allowedOrigins)
          : isAllowedOrigin(origin, ALLOWED_ORIGINS));

    // 1. Origin gate — before anything else, and including preflight.
    //    The trusted-LAN opt-in accepts any http(s) Origin; the token gate
    //    below is unchanged and still required on every real request.
    if (!originAllowed) {
      sendJson(res, 403, { error: 'origin-not-allowed' });
      return;
    }

    // 2. REST peer gate — matches the WebSocket peer gate: LAN peers are
    //    refused even with the right token unless --allow-lan was set.
    const peer = req.socket?.remoteAddress;
    if (!isPeerAllowed(peer, allowLan)) {
      sendJson(res, 403, { error: 'non-loopback-peer' });
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://${DEFAULT_BIND_HOST}`);
    } catch {
      sendJson(res, 400, { error: 'bad-request-target' });
      return;
    }
    const cors = corsHeaders(origin);

    // 3. CORS preflight: origin-checked, token-less by browser design.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    // 4. Token gate — every real request, no exceptions, rate-limited.
    if (authLimiter.isBlocked(peer)) {
      sendJson(res, 429, { error: 'too-many-failed-auth' }, cors);
      return;
    }
    const provided = req.headers[TOKEN_HEADER];
    if (provided === undefined || provided === '') {
      sendJson(res, 401, { error: 'missing-token' }, cors);
      return;
    }
    if (!tokenMatches(provided, token)) {
      authLimiter.recordFailure(peer);
      sendJson(res, 403, { error: 'invalid-token' }, cors);
      return;
    }
    authLimiter.reset(peer);

    // 4. Routes (ENGINE_ROUTES / ENGINE_HTTP_METHODS from the contract).
    const pathname = url.pathname;

    if (pathname === ENGINE_ROUTES.health.path) {
      requireMethod(req, res, ENGINE_HTTP_METHODS.health, cors);
      if (res.writableEnded) return;
      const metrics = activeEngine.health();
      sendJson(res, 200, {
        status: 'ok',
        apiVersion,
        ...metrics,
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
      }, cors);
      return;
    }

    if (pathname === ENGINE_ROUTES.models.path) {
      requireMethod(req, res, ENGINE_HTTP_METHODS.models, cors);
      if (res.writableEnded) return;
      sendJson(res, 200, { backend: activeEngine.backend, models: activeEngine.models() }, cors);
      return;
    }

    if (pathname === ENGINE_ROUTES.session.path) {
      requireMethod(req, res, ENGINE_HTTP_METHODS.session, cors);
      if (res.writableEnded) return;
      const body = await readJsonBody(req);
      const created = activeEngine.createSession(body);
      sendJson(res, 200, {
        sessionId: created.session.sessionId,
        model: created.session.model,
        sampleRate: created.session.sampleRate,
        messages: emitAll(created.messages),
      }, cors);
      return;
    }

    const sessionClose = matchSessionClose(pathname);
    if (sessionClose) {
      requireMethod(req, res, ENGINE_HTTP_METHODS.sessionClose, cors);
      if (res.writableEnded) return;
      const closed = activeEngine.closeSession(sessionClose);
      if (!closed) {
        sendJson(res, 404, { error: 'unknown-session' }, cors);
        return;
      }
      sendJson(res, 200, { ok: true, sessionId: sessionClose, closed: true }, cors);
      return;
    }

    if (pathname === ENGINE_ROUTES.transcribe.path) {
      requireMethod(req, res, ENGINE_HTTP_METHODS.transcribe, cors);
      if (res.writableEnded) return;
      const body = await readJsonBody(req);
      let result;
      try {
        result = await activeEngine.transcribe(body);
      } catch (error) {
        if (error?.code === 'unknown-session') {
          sendJson(res, 404, { error: 'unknown-session' }, cors);
          return;
        }
        throw error;
      }
      sendJson(res, 200, {
        sessionId: result.sessionId,
        messages: emitAll(result.messages),
      }, cors);
      return;
    }

    if (matchModelDownload(pathname)) {
      requireMethod(req, res, ENGINE_HTTP_METHODS.modelDownload, cors);
      if (res.writableEnded) return;
      sendJson(res, 501, { error: 'not-implemented', feature: 'model-download' }, cors);
      return;
    }

    if (matchModelDelete(pathname)) {
      requireMethod(req, res, ENGINE_HTTP_METHODS.modelDelete, cors);
      if (res.writableEnded) return;
      sendJson(res, 501, { error: 'not-implemented', feature: 'model-delete' }, cors);
      return;
    }

    if (pathname === ENGINE_ROUTES.benchmark.path) {
      requireMethod(req, res, ENGINE_HTTP_METHODS.benchmark, cors);
      if (res.writableEnded) return;
      const body = await readJsonBody(req);
      // A JSON Buffer arrives as {type:'Buffer',data:[...]}; normalize once so
      // both audioDurationMsOf() and the adapter see a real Buffer.
      const benchmarkClip = body?.clip && typeof body.clip === 'object'
        ? { ...body.clip, pcm: pcmBuffer(body.clip.pcm) }
        : (body?.clip ?? null);
      // A benchmark measures the model the engine has LOADED. The drivers do
      // not hot-swap weights, so benchmarking "large-v3" while tiny is running
      // would label tiny's numbers as large-v3 — the exact fabrication this
      // harness exists to prevent. Refuse with a sentence the panel can show.
      const activeModel = activeEngine?.model ?? null;
      const canned = /fake|canned/i.test(String(activeEngine?.kind ?? ''));
      if (!canned && body?.modelId && activeModel && body.modelId !== activeModel) {
        sendJson(res, 200, {
          ok: true,
          measured: false,
          modelId: body.modelId,
          engineKind: activeEngine?.kind ?? null,
          reason: `The engine is running ${activeModel}. Select ${body.modelId} before benchmarking it.`,
          wer: null,
          rtf: null,
          firstPartialMs: null,
          backend: null,
          loadTimeMs: null,
          gpuUtilMean: null,
          gpuUtilPeak: null,
          peakRssBytes: null,
          firstThirdRtf: null,
          lastThirdRtf: null,
        }, cors);
        return;
      }
      // Phase 3: a real harness run, not a stub. `clip` carries the audio AND
      // its hand-verified transcript; a missing transcript is refused rather
      // than guessed, because scoring against an invented reference would
      // produce a confident, meaningless number.
      const id = benchmarkTaskId(body?.modelId);
      // One benchmark per model at a time: a second concurrent run would
      // overwrite the first run's cancel token and leave one of them uncancellable.
      if (benchmarkCancels.has(id)) {
        sendJson(res, 409, { error: 'benchmark-already-running', modelId: body?.modelId ?? null }, cors);
        return;
      }
      // Own this exact token object: `finally` only deletes it if it is still
      // the one registered for `id`, so a run for model A can never delete
      // model B's in-flight cancel token.
      const cancelToken = { cancelled: false };
      benchmarkCancels.set(id, cancelToken);
      let outcome;
      try {
        outcome = await runBenchmark({
          engine: benchmarkEngineAdapter(activeEngine),
          modelId: body?.modelId,
          clip: benchmarkClip,
          onProgress: (progress) => {
            // Progress rides the message bus, so a subscriber on any transport
            // (WebSocket, or the parent-process mirror) sees the stages.
            //
            // `stage` is an additive field: MESSAGE_SCHEMAS.progress ignores
            // unknown keys, so extra stage detail rides along without failing
            // validation (a swallowed rejection here would look like a hang).
            const taskId = `benchmark:${body?.modelId ?? 'unknown'}`;
            try {
              bus.emit({
                t: 'progress',
                taskId,
                receivedBytes: 0,
                totalBytes: 0,
                mbps: 0,
                stage: progress.stage,
              });
            } catch {
              /* an invalid progress message must never fail the run */
            }
          },
          cancel: cancelToken,
        });
      } catch (error) {
        if (error instanceof BenchmarkCancelled || error?.cancelled) {
          sendJson(res, 200, { ok: true, cancelled: true, modelId: body?.modelId ?? null }, cors);
          return;
        }
        sendJson(res, 500, { error: 'benchmark-failed', modelId: body?.modelId ?? null }, cors);
        return;
      } finally {
        // ALWAYS release our own token — including cancel and error paths. A
        // stale cancelled token left in the map would silently kill the next
        // run; only delete when this run still owns the slot.
        if (benchmarkCancels.get(id) === cancelToken) benchmarkCancels.delete(id);
      }
      sendJson(res, 200, { ok: true, ...outcome }, cors);
      return;
    }

    // Cancel a running benchmark. A real stop, not a hidden result
    // (plan 9.4: "a cancel that actually stops the work").
    const matchBenchmarkCancel = compileIdRoute('/v1/benchmark/:id/cancel');
    const cancelId = matchBenchmarkCancel(pathname);
    if (cancelId) {
      requireMethod(req, res, 'POST', cors);
      if (res.writableEnded) return;
      const stopped = cancelBenchmark(cancelId);
      sendJson(res, 200, { ok: true, cancelled: stopped, modelId: cancelId }, cors);
      return;
    }

    sendJson(res, 404, { error: 'not-found' }, cors);
  }

  function requireMethod(req, res, expected, cors) {
    if (req.method === expected) return;
    res.setHeader?.('allow', expected);
    sendJson(res, 405, { error: 'method-not-allowed', expected }, cors);
  }

  // --- :id route matchers, compiled from the contract's own path templates --
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /** Compile `/prefix/:id/suffix` -> matcher returning the decoded id or null. */
  const compileIdRoute = (templatePath) => {
    const index = templatePath.indexOf(':id');
    if (index === -1) throw new Error(`speech-engine: route template has no :id segment: ${templatePath}`);
    const prefix = templatePath.slice(0, index);
    const suffix = templatePath.slice(index + ':id'.length);
    const pattern = new RegExp(`^${escapeRegExp(prefix)}([^/]+)${escapeRegExp(suffix)}$`);
    return (pathname) => {
      const match = pattern.exec(pathname);
      if (!match) return null;
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return null; // malformed percent-encoding -> 404, never a 500
      }
    };
  };

  const matchSessionClose = compileIdRoute(ENGINE_ROUTES.sessionClose.path);
  const matchModelDownload = compileIdRoute(ENGINE_ROUTES.modelDownload.path);
  const matchModelDelete = compileIdRoute(ENGINE_ROUTES.modelDelete.path);

  return {
    bus,
    engine: activeEngine,
    server,
    authLimiter,
    /**
     * Phase 3 benchmark control. `runBenchmark` goes through the SAME adapter
     * as POST /v1/benchmark so a direct caller cannot get different honesty
     * guarantees from the HTTP route.
     */
    runBenchmark: (options) =>
      runBenchmark({ engine: benchmarkEngineAdapter(activeEngine), ...options }),
    cancelBenchmark,
    runningBenchmarks,

    /**
     * Validate the host AGAIN (listen-time override may differ from
     * construction time) and bind. Resolves with the actual address.
     *
     * @param {number} [port=0]
     * @param {string} [listenHost=bindHost]
     */
    async listen(port = 0, listenHost = bindHost) {
      // async so a synchronous refusal surfaces as a rejected promise.
      // Re-check at listen() too: the override may differ from construction.
      const hostname = assertBindHost(listenHost, { allowLan, token });
      return new Promise((resolve, reject) => {
        const onError = (error) => {
          server.removeListener('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const address = server.address();
          resolve({ port: address.port, host: hostname });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(Number(port), hostname);
      });
    },

    close() {
      return new Promise((resolve) => {
        // Node >= 18.2: drop idle keep-alive sockets so close() finishes.
        server.closeIdleConnections?.();
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },

    address() {
      const address = server.address();
      if (!address || typeof address === 'string') return null;
      return { host: address.address, port: address.port };
    },
  };
}
