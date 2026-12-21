// server/requestTrust.js
// One definition of "this request really came from a local page".
//
// A loopback peer address alone proves nothing: a drive-by page in the
// operator's browser also reaches 127.0.0.1, and a DNS-rebound hostname
// resolves there too. The peer, the Host header, and (when present) the
// Origin and Sec-Fetch-Site headers must all agree on loopback.
import { isLoopbackRemoteAddress } from './mcpCore.js';
import { isLoopbackHost } from '../shared/speech/protocol.js';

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

// A no-cors browser request (iframe/img/script tag) carries no Origin, so
// the Origin check alone cannot see a drive-by page — but fetch metadata
// can: browsers label it cross-origin/cross-site. Absent header (curl,
// EventSource) stays allowed; same-site keeps local dev pages working.
const hasAcceptableFetchSite = (req) => {
  const site = req.headers['sec-fetch-site'];
  if (!site) return true;
  // A browser page that sent a loopback Origin is local even when the dev
  // server (localhost:5174) and backend (127.0.0.1:4000) are different
  // origins. Without an Origin, the metadata header is the only evidence.
  if (req.headers.origin && hasAcceptableOrigin(req)) return true;
  return site === 'none' || site === 'same-origin' || site === 'same-site';
};

export function isTrustedLoopbackRequest(req) {
  return isLoopbackRemoteAddress(req)
    && isLoopbackHost(req.hostname)
    && hasAcceptableOrigin(req)
    && hasAcceptableFetchSite(req);
}
