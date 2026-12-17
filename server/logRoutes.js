// server/logRoutes.js — GET /api/logs (day-sorted dump) and
// GET /api/logs/stream (SSE tail of the whole app's logs).
// Mounted in server/index.js; the gate is createLogAccess below.
import express from 'express';
import { isLoopbackRemoteAddress } from './mcpCore.js';
import { isLoopbackHost } from '../shared/speech/protocol.js';
import createServerLogger from './logger.js';
import { collectLogs, createLogTailer, resolveLogDir } from './logHub.js';

const log = createServerLogger('LogRoutes');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_STREAMS = 8;
const MAX_DUMPS = 4;
// res.write returns false once the socket buffer is full. A burst of writes
// (the backlog replay) can fill a healthy slow reader's buffer instantly, so
// the guard is time-based, not count-based: destroy the stream only after
// this long of continuous backpressure with no drain — a reader that is
// merely slow resets on `drain` or the first successful write, a dead one
// never does.
const MAX_STALL_MS = 3000;

const UNCONFIGURED = {
  success: false,
  code: 'log-dir-unset',
  error: 'Log directory not configured (server started without LD_LOG_DIR)',
};

// A browser page proves its own origin here: curl and same-origin GETs send
// no Origin header, local dev sends a loopback origin, and a drive-by or
// DNS-rebound page sends anything else.
const hasAcceptableOrigin = (req) => {
  const origin = req.headers?.origin;
  if (!origin) return true;
  try {
    return isLoopbackHost(new URL(origin).hostname);
  } catch {
    return false;
  }
};

// Date.parse rolls impossible dates over (2026-02-31 becomes March), so day
// validity is a component round-trip, not a parse.
const isValidDay = (day) => {
  if (!DAY_RE.test(day)) return false;
  const [year, month, date] = day.split('-').map(Number);
  const parsed = new Date(year, month - 1, date);
  return parsed.getFullYear() === year
    && parsed.getMonth() === month - 1
    && parsed.getDate() === date;
};

/**
 * The mount gate for /api/logs: a request passes without a token only when
 * the peer, the Host, and (when present) the Origin are all loopback — a
 * drive-by page or DNS-rebinding client fails one of the three. Everyone
 * else goes through the supplied authenticator (an admin-capable JWT),
 * because log lines carry paths and error detail. Exported so the boundary
 * is testable without booting the whole server.
 */
// A no-cors browser request (iframe/img/script tag) carries no Origin, so
// the Origin check alone cannot see a drive-by page — but fetch metadata
// can: browsers label it cross-origin/cross-site. Absent header (curl,
// EventSource) stays allowed; same-site keeps local dev pages working.
const hasAcceptableFetchSite = (req) => {
  const site = req.headers['sec-fetch-site'];
  if (!site) return true;
  return site === 'none' || site === 'same-origin' || site === 'same-site';
};

export const createLogAccess = (authenticate) => (req, res, next) => {
  const local = isLoopbackRemoteAddress(req)
    && isLoopbackHost(req.hostname)
    && hasAcceptableOrigin(req)
    && hasAcceptableFetchSite(req);
  return local ? next() : authenticate(req, res, next);
};

const createLogRouter = () => {
  const router = express.Router();
  let activeStreams = 0;
  let activeDumps = 0;

  // Dump every log file (rotations included) grouped into days, newest day
  // first. ?day=YYYY-MM-DD narrows it to one day. The concurrency cap keeps
  // a loopback client from stacking full-directory reads on the event loop
  // that also serves realtime updates.
  router.get('/', async (req, res) => {
    if (activeDumps >= MAX_DUMPS) {
      return res.status(429).json({ success: false, error: 'Too many log dumps in flight' });
    }
    activeDumps += 1;
    try {
      const rawDay = req.query?.day;
      const day = rawDay === undefined ? null : String(rawDay);
      if (day !== null && !isValidDay(day)) {
        return res.status(400).json({ success: false, error: 'day must be a valid YYYY-MM-DD date' });
      }
      const dump = await collectLogs(day);
      if (!dump) return res.status(503).json(UNCONFIGURED);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, generatedAt: new Date().toISOString(), ...dump });
    } catch (error) {
      log.error('Log dump failed:', error);
      res.status(500).json({ success: false, error: 'Failed to read logs' });
    } finally {
      activeDumps -= 1;
    }
  });

  // Server-sent events: a short backlog first (event: ready, then event:
  // line), then every new line the app writes, until the client disconnects.
  router.get('/stream', (req, res) => {
    const dir = resolveLogDir();
    if (!dir) return res.status(503).json(UNCONFIGURED);
    if (activeStreams >= MAX_STREAMS) {
      return res.status(429).json({ success: false, error: 'Too many log streams' });
    }
    activeStreams += 1;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // proxies must not buffer SSE
    res.flushHeaders();

    let closed = false;
    let stalledSince = null;
    let tailer = null;
    let heartbeat = null;
    const close = () => {
      if (closed) return;
      closed = true;
      activeStreams -= 1;
      tailer?.stop();
      if (heartbeat) clearInterval(heartbeat);
      // Free the socket too: a stalled reader would otherwise keep the fd
      // (and its stream slot) alive after we stop writing.
      res.destroy();
    };

    // Node's write returns false on a destroyed or backed-up socket rather
    // than throwing; req's close event is the cleanup path. send/write are
    // fire-and-forget — no caller consumes a return value.
    const send = (chunk) => {
      if (closed) return;
      const ok = res.write(chunk);
      if (ok) {
        stalledSince = null;
      } else if (stalledSince === null) {
        stalledSince = Date.now();
      } else if (Date.now() - stalledSince >= MAX_STALL_MS) {
        close();
      }
    };
    res.on('drain', () => {
      stalledSince = null;
    });

    const write = (event, data) => {
      send(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send('retry: 3000\n\n');

    tailer = createLogTailer({
      dir,
      onReady: (info) => write('ready', info),
      onLine: (entry) => write('line', entry),
    });

    heartbeat = setInterval(() => send(': heartbeat\n\n'), 15000);
    heartbeat.unref?.();

    req.on('close', close);
  });

  return router;
};

export default createLogRouter;
