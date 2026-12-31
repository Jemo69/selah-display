/**
 * speech-engine/wsTransport.js — the renderer <-> engine WebSocket ingest.
 *
 * Plan section 3: "a raw ws://127.0.0.1 WebSocket to the engine ... both are
 * zero-dependency in the renderer — Chromium ships native WebSocket ... Inventing
 * a third transport would be pure cost." Node ships a WebSocket CLIENT
 * (globalThis.WebSocket) but no SERVER, and this package must stay at zero
 * dependencies (`package.json` `dependencies` is `{}` on purpose), so the
 * minimal RFC 6455 server surface is hand-rolled here:
 *
 *   IMPLEMENTED
 *     - the `101 Switching Protocols` handshake
 *       (`Sec-WebSocket-Accept` = base64(sha1(key + GUID)))
 *     - client frames: unmasking (clients MUST mask), the 7 / 16 / 64-bit
 *       length forms, binary opcode (0x2) payload delivery
 *     - control frames: close (0x8, echoed), ping (0x9 -> pong 0xA)
 *     - protocol-error close codes 1002 (malformed) / 1003 (wrong data) /
 *       1009 (message too big), and a clean teardown on socket end
 *
 *   DELIBERATELY SKIPPED (nothing in the contract needs them)
 *     - fragmentation: the upstream contract is one binary frame = one
 *       3200-byte PCM frame, back to back, never fragmented -> FIN=0 data is
 *       refused with a close frame instead of reassembled
 *     - permessage-deflate / any extension: no `Sec-WebSocket-Extensions` is
 *       ever offered, and RSV bits are refused (close 1002)
 *     - subprotocols, continuation frames, mask rotation tricks
 *
 * SECURITY (all three enforced here, not by convention):
 *   1. Loopback only by default. `attachWebSocketTransport` refuses a
 *      non-loopback BIND host through the same gate server.js uses, and
 *      additionally refuses any peer whose address is not loopback. With an
 *      explicit trusted-LAN opt-in (`--allow-lan` / LD_SPEECH_ALLOW_LAN=1)
 *      both gates widen — but the token gate never does.
 *   2. Origin. An upgrade carrying an `Origin` outside `ALLOWED_ORIGINS` is
 *      refused with 403 before the handshake completes. No Origin (a
 *      non-browser client) is allowed — the token still gates it. On a
 *      trusted LAN, any http(s) Origin is accepted; there is NO TLS, so the
 *      token and the PCM frames are visible to anyone on that LAN.
 *   3. Token. Plan 7.1: "requires it as an `x-ld-speech-token` header on REST
 *      and a query parameter on the WebSocket upgrade" — the token travels as
 *      `?token=<secret>` on the upgrade URL and is checked (timing-safe)
 *      BEFORE the 101 is written and before any frame is read.
 *   An optional `?lang=<BCP-47>` selects the engine session's language; an
 *   invalid value is refused with 400 before the handshake completes.
 *   Rejection responses are a bare status + JSON error code: the request line
 *   and query string are never echoed, because the token lives there. The
 *   token is never logged anywhere in this package.
 *
 * DATA FLOW (bus.js stays the single emission point — see its header):
 *   inbound   socket bytes -> unmask -> ingest() -> engine.transcribe()
 *             (endpointing below decides WHEN; the engine decides WHAT)
 *   outbound  every message the engine or this transport produces is
 *             `bus.emit(...)`-ed -> bus subscribers = [parent-process mirror
 *             (index.js), every connected WebSocket, anything else]. When the
 *             engine is forked, the mirror's `process.send` means main gets
 *             the exact messages the WebSocket clients see.
 *
 * ENDPOINTING (transport-local, so the canned engine behaves like a live
 * one): frames accumulate into one open segment; the segment is handed to
 * `engine.transcribe()` when silence reaches `SILENCE_FINALIZE_MS`, when the
 * segment reaches `HARD_SEGMENT_CAP_MS`, or when the connection closes (the
 * tail is finalized so the transcript log keeps the last words). The `vad`
 * message type reports speech/silence transitions. RMS is computed ONLY here,
 * ONLY as a number in memory — it is never logged, and neither are samples,
 * audio bytes, or transcript text (messages travel on the wire, not the log).
 */
import crypto from 'node:crypto';
import {
  ALLOWED_ORIGINS,
  isAllowedOrigin,
  FRAME_MS,
  BYTES_PER_FRAME,
  SILENCE_FINALIZE_MS,
  HARD_SEGMENT_CAP_MS,
} from '../shared/speech/protocol.js';
import {
  tokenMatches,
  assertBindHost,
  assertLoopbackBindHost,
  isLanAllowedOrigin,
  isLoopbackPeer,
  isPeerAllowed,
  isExactAllowedOrigin,
  createAuthRateLimiter,
} from './server.js';
import { SILENCE_RMS_FLOOR, rmsOfPcm } from './silence.js';

// Re-exported so existing callers/tests of wsTransport's peer gates keep working;
// server.js owns the single implementation used by both REST and WS.
export { isLoopbackPeer, isPeerAllowed };

/** Upgrade path for the audio stream. Mirrored by the renderer client. */
export const WS_PATH = '/v1/stream';

/** Query parameter carrying the per-launch token on the upgrade (plan 7.1). */
export const WS_TOKEN_PARAM = 'token';

/** Optional query parameter selecting the session language (BCP-47 / 'auto'). */
export const WS_LANG_PARAM = 'lang';

/**
 * Validate a requested session language. Only ASCII BCP-47-shaped tags and
 * 'auto' are accepted — the value reaches a driver's CLI arguments or a cloud
 * prompt, so shell-unsafe or arbitrary text must never pass the upgrade gate.
 */
export function isValidSessionLanguage(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 35) return false;
  return /^(?:auto|[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/.test(value);
}

/**
 * Normalize a validated BCP-47 tag while KEEPING the full culture.
 *
 * osdevice's PowerShell recognizer needs the full tag (`fr-CA`, `de-DE`);
 * reducing to the primary subtag here would flatten its culture globally.
 * Each driver that only accepts a primary subtag (whisper.cpp `-l`, OpenAI's
 * `language` field) reduces it at its own boundary. 'auto' stays a sentinel;
 * absence (null) means the caller did not specify a language.
 *
 * @param {string|null} value validated tag, or null when absent
 * @returns {string|null}
 */
export function normalizeSessionLanguage(value) {
  if (value === null || value === undefined) return null;
  return value.toLowerCase() === 'auto' ? 'auto' : value;
}

/** RFC 6455 magic GUID, for `Sec-WebSocket-Accept` = base64(sha1(key+GUID)). */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Largest accepted payload, before unmasking (one PCM frame is 3200 bytes). */
const MAX_PAYLOAD_BYTES = 64 * 1024;

/**
 * After a close frame is written, how long a peer that never finishes the
 * closing handshake may hold the socket before it is destroyed anyway.
 * unref()'d — it never keeps a process (or `node --test`) alive.
 */
const CLOSE_HANDSHAKE_DRAIN_MS = 500;

/**
 * Speech/silence floor shared with the drivers' silence gate (silence.js) so
 * the transport and the drivers agree on what counts as speech.
 */
const VAD_RMS_FLOOR = SILENCE_RMS_FLOOR;

const OPCODE = Object.freeze({ CONTINUATION: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa });
const CLOSE_CODE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL: 1002,
  UNSUPPORTED: 1003,
  TOO_BIG: 1009,
  INTERNAL: 1011,
});

/**
 * Encode ONE server->client frame (servers never mask). Text frames carry
 * UTF-8 JSON downstream messages; close/ping/pong carry their small payloads.
 *
 * @param {number} opcode
 * @param {Buffer} [payload]
 * @returns {Buffer}
 */
export function encodeServerFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, payload]);
}

/**
 * Unmask ONE client frame payload in place (RFC 6455 5.3): byte[i] ^= key[i
 * & 3]. Exported so the test can assert on known bytes directly.
 *
 * @param {Buffer} payload mutated in place
 * @param {Buffer} mask 4 bytes
 * @returns {Buffer} the same buffer
 */
export function unmaskPayload(payload, mask) {
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] ^= mask[i & 3];
  }
  return payload;
}

/** Timing-safe reject: status + error code, never the URL or query string. */
function rejectUpgrade(socket, status, code) {
  if (socket.destroyed || socket.writableEnded) return;
  // The HTTP parser owns upgrade sockets; a peer that resets (ECONNRESET)
  // right after our rejection would otherwise emit an uncaught 'error' and
  // kill the whole engine. Swallow only this socket's expected errors, and
  // detach the listener once it closes.
  const swallowError = () => {};
  const clearErrorListener = () => socket.removeListener('error', swallowError);
  socket.on('error', swallowError);
  socket.once('close', clearErrorListener);
  const body = JSON.stringify({ error: code });
  socket.end(
    `HTTP/1.1 ${status} ${code}\r\n` +
      'content-type: application/json; charset=utf-8\r\n' +
      `content-length: ${Buffer.byteLength(body)}\r\n` +
      'connection: close\r\n' +
      '\r\n' +
      body
  );
  // A rejected peer that never finishes closing the connection must
  // not hold the socket open. unref()'d, so it can never keep a
  // process (or `node --test`) alive.
  const drain = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, CLOSE_HANDSHAKE_DRAIN_MS);
  drain.unref?.();
}

/**
 * Attach the WebSocket upgrade surface to an ALREADY BOUND engine server
 * (same host, same port as the REST surface — one engine, one socket).
 *
 * @param {import('node:http').Server} server the engine's http server
 * @param {Object} options
 * @param {string} options.token per-launch secret required as `?token=`
 * @param {{emit:Function, subscribe:Function}} options.bus single emission point
 * @param {object} options.engine engine implementation (fake today)
 * @param {readonly string[]} [options.allowedOrigins] when given, an exact
 *   allowlist; otherwise defaults to protocol.js's loopback-wide check.
 * @param {boolean} [options.allowLan=false] trusted-LAN opt-in: allow LAN
 *   origins/peers. Requires an explicit token — there is no TLS.
 * @param {object} [options.authLimiter] rate limiter shared with REST
 * @param {string} [options.path=WS_PATH] upgrade path
 * @returns {{path: string, connectionCount: () => number, close: () => Promise<void>}}
 * @throws {Error} when the token/bus/engine are missing or the BIND host
 *   option (if given) is not loopback — same chokepoint as server.js.
 */
export function attachWebSocketTransport(server, options = {}) {
  const {
    token,
    bus,
    engine,
    allowedOrigins,
    allowLan = false,
    authLimiter = createAuthRateLimiter(),
    path = WS_PATH,
    host = null,
  } = options;

  if (!server || typeof server.on !== 'function') {
    throw new Error('speech-engine: attachWebSocketTransport requires an http server');
  }
  if (typeof token !== 'string' || token.length < 16) {
    throw new Error('speech-engine: a token of at least 16 characters is required on the WebSocket upgrade');
  }
  if (!bus || typeof bus.emit !== 'function' || typeof bus.subscribe !== 'function') {
    throw new Error('speech-engine: attachWebSocketTransport requires a message bus');
  }
  if (!engine || typeof engine.transcribe !== 'function') {
    throw new Error('speech-engine: attachWebSocketTransport requires an engine');
  }
  // Bind gate for this surface too (defense in depth: server.js already
  // refuses a non-loopback bind without the opt-in, and a caller may pass
  // `host` here). Default callers keep the unconditional loopback rule.
  if (host !== null) {
    if (allowLan) assertBindHost(host, { allowLan, token });
    else assertLoopbackBindHost(host);
  }

  /** Live connections, so close() can tear every one down. */
  const connections = new Set();

  /** Serialize finalizations so close() can await every in-flight engine call. */
  const queueFinalize = (connection, reason) => {
    // Start the next finalize ONLY once the previous one has settled — creating
    // the finalize promise eagerly would overlap two engine.transcribe calls.
    const run = () => Promise.resolve().then(() => connection.finalize?.(reason)).catch(() => {});
    const chained = connection.pendingFinalize
      ? connection.pendingFinalize.then(run)
      : run();
    connection.pendingFinalize = chained;
    chained.finally(() => {
      if (connection.pendingFinalize === chained) connection.pendingFinalize = null;
    });
    return chained;
  };

  const onUpgrade = (req, socket, head) => {
    handleUpgrade(req, socket, head);
  };

  function handleUpgrade(req, socket, head) {
    // 1. Method / handshake prerequisites (RFC 6455 4.2.1).
    if (req.method !== 'GET') {
      rejectUpgrade(socket, 405, 'method-not-allowed');
      return;
    }
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      rejectUpgrade(socket, 400, 'not-a-websocket-upgrade');
      return;
    }
    if (String(req.headers['sec-websocket-version'] || '') !== '13') {
      rejectUpgrade(socket, 400, 'unsupported-websocket-version');
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || key.length === 0) {
      rejectUpgrade(socket, 400, 'missing-websocket-key');
      return;
    }

    // 2. Origin gate — an Origin that is not ours never reaches the token check.
    //    The trusted-LAN opt-in accepts any http(s) Origin (no TLS: the token
    //    and audio are only as trustworthy as that network).
    const origin = req.headers.origin;
    const originAllowed = allowLan
      ? isLanAllowedOrigin(origin)
      : (allowedOrigins !== undefined
          ? isExactAllowedOrigin(origin, allowedOrigins)
          : isAllowedOrigin(origin, ALLOWED_ORIGINS));
    if (!originAllowed) {
      rejectUpgrade(socket, 403, 'origin-not-allowed');
      return;
    }

    // 3. Peer gate: engine traffic never arrives from the LAN unless the
    //    operator explicitly opted in AND supplied the token.
    if (!isPeerAllowed(req.socket.remoteAddress, allowLan)) {
      rejectUpgrade(socket, 403, 'non-loopback-peer');
      return;
    }

    // 4. Parse the request target once: path, token, and optional language.
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      rejectUpgrade(socket, 400, 'bad-request-target');
      return;
    }
    if (url.pathname !== path) {
      rejectUpgrade(socket, 404, 'not-found');
      return;
    }
    const requestedLanguage = url.searchParams.get(WS_LANG_PARAM);
    if (requestedLanguage !== null && !isValidSessionLanguage(requestedLanguage)) {
      rejectUpgrade(socket, 400, 'invalid-language');
      return;
    }
    const language = normalizeSessionLanguage(requestedLanguage);

    // 5. Token gate (plan 7.1: a QUERY PARAMETER on the upgrade), before the
    //    101, before any frame is read. Timing-safe compare + failed-auth
    //    rate limiting shared with REST.
    const peer = req.socket?.remoteAddress;
    if (authLimiter.isBlocked(peer)) {
      rejectUpgrade(socket, 429, 'too-many-failed-auth');
      return;
    }
    const provided = url.searchParams.get(WS_TOKEN_PARAM);
    if (provided === null || provided === '') {
      rejectUpgrade(socket, 401, 'missing-token');
      return;
    }
    if (!tokenMatches(provided, token)) {
      authLimiter.recordFailure(peer);
      rejectUpgrade(socket, 403, 'invalid-token');
      return;
    }
    authLimiter.reset(peer);

    // 6. Accept the upgrade.
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'upgrade: websocket\r\n' +
        'connection: Upgrade\r\n' +
        `sec-websocket-accept: ${accept}\r\n` +
        '\r\n'
    );
    socket.setNoDelay?.(true);
    openConnection(socket, head, language);
  }

  function openConnection(socket, head, language = null) {
    /** Per-connection state: one engine session + one open segment. */
    const connection = {
      socket,
      sessionId: null,
      closed: false,
      closing: false,
      handlers: null,
      unsubscribe: null,
      pending: Buffer.alloc(0),
      segment: [],
      segmentMs: 0,
      silenceMs: 0,
      segmentHasSpeech: false,
      pendingFinalize: null,
      closingPromise: null,
      vad: null,
      framesIn: 0,
      bytesIn: 0,
    };
    connections.add(connection);

    // Outbound: this connection is a BUS SUBSCRIBER — the seam bus.js
    // documents. Nothing is written to a socket without going through the bus.
    // Route by sessionId so two live connections never cross-hear one another;
    // bus-wide messages with no sessionId (e.g. stats, progress) still pass.
    connection.unsubscribe = bus.subscribe((message) => {
      if (connection.closed || socket.destroyed) return;
      const msgSession = message?.sessionId;
      // Bus-wide messages (stats, progress, fatal startup errors) carry no
      // sessionId and still reach every connection.
      if (msgSession != null && msgSession !== connection.sessionId) return;
      socket.write(encodeServerFrame(OPCODE.TEXT, Buffer.from(JSON.stringify(message), 'utf8')));
    });

    // One engine session per connection; `ready` rides out on the bus like
    // every other downstream message. A create failure is fatal: continuing
    // with no session would either resurrect unknown sessions or stream audio
    // into a broken engine.
    if (typeof engine.createSession === 'function') {
      try {
        const created = engine.createSession(language ? { language } : {});
        connection.sessionId = created.session.sessionId;
        for (const message of created.messages) bus.emit(message);
      } catch {
        connection.sessionId = null;
        try {
          bus.emit({
            t: 'error',
            code: 'session-create-failed',
            message: 'The speech engine could not open a session.',
            fatal: true,
          });
        } catch { /* best effort */ }
        closeConnection(connection, CLOSE_CODE.INTERNAL, null, 'session-create-failed');
        return;
      }
    }

    const emitIngestError = (code, reason, error) => {
      try {
        bus.emit({
          t: 'error',
          code,
          message: `speech-engine could not consume the buffered segment (${reason}: ${error?.code || 'error'})`,
          fatal: false,
        });
      } catch { /* a malformed error must not break teardown */ }
    };

    /** Hand the open segment to the engine; engine output rides the bus. */
    connection.finalize = (reason) => {
      if (connection.segment.length === 0) return Promise.resolve();
      const frames = connection.segment;
      const hadSpeech = connection.segmentHasSpeech;
      connection.segment = [];
      connection.segmentMs = 0;
      connection.silenceMs = 0;
      connection.segmentHasSpeech = false;
      // Silence-only segments never reach any engine (local or billed cloud).
      if (!hadSpeech) return Promise.resolve();

      const emitResult = (resolved) => {
        for (const message of resolved?.messages || []) {
          try { bus.emit(message); } catch { /* never abort teardown on one bad message */ }
        }
      };
      try {
        const body = connection.sessionId ? { sessionId: connection.sessionId, frames } : { frames };
        const result = engine.transcribe(body);
        if (result && typeof result.then === 'function') {
          return Promise.resolve(result).then(emitResult, (error) => {
            emitIngestError(
              error?.code === 'unknown-session' ? 'unknown-session' : 'engine-ingest-failed',
              reason,
              error
            );
          });
        }
        emitResult(result);
      } catch (error) {
        // Code only — the failure message may not carry audio or text.
        emitIngestError(
          error?.code === 'unknown-session' ? 'unknown-session' : 'engine-ingest-failed',
          reason,
          error
        );
      }
      return Promise.resolve();
    };

    /** Route ONE inbound binary frame into the engine's endpointing logic. */
    const ingest = (payload) => {
      connection.framesIn += 1;
      connection.bytesIn += payload.length;
      // One binary frame = one 3200-byte (100 ms) PCM frame. Any other size
      // means a broken/malicious peer; treating it as FRAME_MS would drift the
      // endpointing clock and mix sample rates into the WAV.
      if (payload.length !== BYTES_PER_FRAME) {
        closeConnection(connection, CLOSE_CODE.UNSUPPORTED, null, 'unexpected-frame-size');
        return;
      }
      connection.segment.push(payload);
      connection.segmentMs += FRAME_MS;

      const state = rmsOfPcm(payload) >= VAD_RMS_FLOOR ? 'speech' : 'silence';
      if (state === 'speech') connection.segmentHasSpeech = true;
      if (connection.vad !== state) {
        connection.vad = state;
        if (connection.sessionId) bus.emit({ t: 'vad', sessionId: connection.sessionId, state });
      }
      if (state === 'silence') connection.silenceMs += FRAME_MS;
      else connection.silenceMs = 0;

      if (connection.silenceMs >= SILENCE_FINALIZE_MS || connection.segmentMs >= HARD_SEGMENT_CAP_MS) {
        queueFinalize(connection, 'endpoint');
      }
    };

    /** Handle ONE fully unmasked frame. */
    const onFrame = (fin, opcode, payload) => {
      if (connection.closed || connection.closing) return;
      switch (opcode) {
        case OPCODE.CLOSE:
          closeConnection(connection, CLOSE_CODE.NORMAL, payload);
          return;
        case OPCODE.PING:
          // RFC 6455 5.5: control frames are at most 125 bytes. Never echo a
          // larger payload, which would itself be an invalid control frame.
          if (!socket.destroyed) socket.write(encodeServerFrame(OPCODE.PONG, payload.subarray(0, 125)));
          return;
        case OPCODE.PONG:
          return;
        case OPCODE.BINARY:
          if (!fin) {
            closeConnection(connection, CLOSE_CODE.UNSUPPORTED, null, 'fragmentation-not-supported');
            return;
          }
          ingest(payload);
          return;
        case OPCODE.TEXT:
          closeConnection(connection, CLOSE_CODE.UNSUPPORTED, null, 'binary-frames-only');
          return;
        case OPCODE.CONTINUATION:
          closeConnection(connection, CLOSE_CODE.PROTOCOL, null, 'fragmentation-not-supported');
          return;
        default:
          closeConnection(connection, CLOSE_CODE.PROTOCOL, null, 'unknown-opcode');
      }
    };

    /** Incremental parser: consume as many complete frames as are buffered. */
    const drain = () => {
      while (!connection.closed && !connection.closing) {
        const buffer = connection.pending;
        if (buffer.length < 2) return;

        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const rsv = b0 & 0x70;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let length = b1 & 0x7f;
        let offset = 2;

        if (rsv !== 0) {
          closeConnection(connection, CLOSE_CODE.PROTOCOL, null, 'no-extensions-negotiated');
          return;
        }
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          const big = buffer.readBigUInt64BE(2);
          if (big > BigInt(MAX_PAYLOAD_BYTES)) {
            closeConnection(connection, CLOSE_CODE.TOO_BIG, null, 'payload-too-large');
            return;
          }
          length = Number(big);
          offset = 10;
        }
        // RFC 6455 5.1: client frames MUST be masked.
        if (!masked) {
          closeConnection(connection, CLOSE_CODE.PROTOCOL, null, 'client-frames-must-be-masked');
          return;
        }
        if (length > MAX_PAYLOAD_BYTES) {
          closeConnection(connection, CLOSE_CODE.TOO_BIG, null, 'payload-too-large');
          return;
        }
        if (buffer.length < offset + 4 + length) return; // wait for more bytes

        const mask = buffer.subarray(offset, offset + 4);
        const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
        unmaskPayload(payload, mask);
        connection.pending = buffer.subarray(offset + 4 + length);
        onFrame(fin, opcode, payload);
      }
    };

    const onData = (chunk) => {
      if (connection.closed || connection.closing) return;
      connection.pending = connection.pending.length
        ? Buffer.concat([connection.pending, chunk])
        : chunk;
      // Parse/drain FIRST: several valid 3200-byte frames arriving in one TCP
      // chunk easily total >64 KiB, and rejecting on the combined buffer size
      // would drop legitimate audio. drain() enforces the cap on each frame's
      // declared length; only an incomplete frame still over the cap after
      // draining is refused as a backstop against unbounded buffering.
      drain();
      if (!connection.closed && !connection.closing && connection.pending.length > MAX_PAYLOAD_BYTES + 16) {
        closeConnection(connection, CLOSE_CODE.TOO_BIG, null, 'payload-too-large');
      }
    };

    const onEnd = () => closeConnection(connection, CLOSE_CODE.NORMAL, null, 'peer-closed');
    const onError = () => closeConnection(connection, CLOSE_CODE.GOING_AWAY, null, 'socket-error');
    const onClose = () => closeConnection(connection, CLOSE_CODE.NORMAL, null, 'socket-closed');

    // Kept on the connection so closeConnection can remove exactly these —
    // "no dangling listeners" is a teardown guarantee, not a hope.
    connection.handlers = { onData, onEnd, onError, onClose };

    socket.on('data', onData);
    socket.on('end', onEnd);
    socket.on('error', onError);
    socket.on('close', onClose);
    if (head && head.length > 0) onData(head);
  }

  function closeConnection(connection, code, payload = null, reason = 'closed') {
    if (connection.closingPromise) return connection.closingPromise;
    if (connection.closed) return Promise.resolve();
    connection.closing = true;
    // Repeated close calls (socket 'end'/'error'/'close' arriving while
    // stream.close() is shutting down) must await the SAME teardown instead
    // of returning immediately while finalize is still in flight.
    connection.closingPromise = finalizeConnection(connection, code, payload, reason);
    return connection.closingPromise;
  }

  async function finalizeConnection(connection, code, payload, reason) {
    // Finalize AND AWAIT every in-flight finalize() BEFORE unsubscribing or
    // calling engine.closeSession(). Otherwise an async driver's tail
    // transcription lands after the session was closed, silently resurrecting
    // an unknown session (or losing the last words).
    try {
      await queueFinalize(connection, reason);
      if (connection.pendingFinalize) await connection.pendingFinalize;
    } catch {
      // A broken engine must not keep the socket alive.
    }
    connection.closed = true;

    try {
      connection.unsubscribe?.();
    } catch {
      // best effort
    }
    connection.unsubscribe = null;

    if (
      connection.sessionId &&
      typeof engine.closeSession === 'function'
    ) {
      try {
        engine.closeSession(connection.sessionId);
      } catch {
        // session already gone
      }
    }

    const socket = connection.socket;
    // Remove exactly the handlers this connection registered: a torn-down
    // connection leaves no listener behind holding the closure alive.
    const handlers = connection.handlers;
    connection.handlers = null;
    if (handlers && typeof socket.removeListener === 'function') {
      socket.removeListener('data', handlers.onData);
      socket.removeListener('end', handlers.onEnd);
      socket.removeListener('error', handlers.onError);
      socket.removeListener('close', handlers.onClose);
    }

    if (!socket.destroyed && !socket.writableEnded) {
      try {
        // The teardown owns the socket now and its handlers were
        // just removed — a write to a peer that already reset
        // would otherwise surface as an uncaught 'error' event.
        // One swallow-all listener covers the final close frame.
        socket.once('error', () => { /* peer gone — teardown already ran */ });
        const body = Buffer.alloc(2);
        body.writeUInt16BE(code, 0);
        socket.write(encodeServerFrame(OPCODE.CLOSE, body));
        socket.end();
        // Backstop: a peer that never finishes the closing handshake must not
        // hold the socket open. unref()'d, so it can never keep a test alive.
        const drain = setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, CLOSE_HANDSHAKE_DRAIN_MS);
        drain.unref?.();
      } catch {
        // socket already tearing down
      }
    }
    connections.delete(connection);
    // `reason` is a machine token for diagnostics — never audio, never text.
    void reason;
    void payload;
  }

  server.on('upgrade', onUpgrade);

  return {
    path,
    connectionCount: () => connections.size,
    /** Detach the upgrade listener and await every connection's finalization. */
    async close() {
      server.removeListener('upgrade', onUpgrade);
      await Promise.allSettled(
        [...connections].map((connection) =>
          closeConnection(connection, CLOSE_CODE.GOING_AWAY, null, 'server-shutdown')
        )
      );
    },
  };
}
