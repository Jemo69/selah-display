/**
 * ipcSecurity.js — sender validation for sensitive IPC handlers (#12).
 *
 * Threat: any renderer with the preload bridge can `invoke()` any channel.
 * The in-app browser hosts remote web content, and a compromised/navigated
 * window must not be able to mint JWTs, read the admin key, touch the token
 * store, write files, fire network requests, or rotate secrets.
 *
 * Policy: a sensitive handler only serves senders whose owning BrowserWindow
 * AND invoking frame currently show app content — `file://` (production),
 * `app://`, or a loopback dev/backend server (`localhost` / `127.0.0.1` /
 * `::1` over http/https).
 *
 * Fail open ONLY when there is no event at all outside Electron (direct unit
 * test invocation of a handler). In Electron, or whenever an event exists but
 * its sender, WebContents lookup, or URL cannot be verified, validation fails
 * closed. Every rejection is logged without payload details and never
 * includes tokens/secrets.
 */
import { BrowserWindow } from 'electron';
import { createRequire } from 'node:module';
import createMainLogger from './logger.js';

const log = createMainLogger('IPCSecurity');

const APP_SCHEME_HOST = 'selah';
const PACKAGED_RENDERER_PATH = /(?:^|\/)(?:app\.asar|app\.asar\.unpacked|resources\/app|dist)\/.*?index\.html$/i;

const getElectronAppPath = () => {
  try {
    if (!globalThis.process?.versions?.electron) return null;
    return createRequire(import.meta.url)('electron')?.app?.getAppPath?.() ?? null;
  } catch {
    return null;
  }
};

const normalizeSlashes = (value) => String(value || '').replace(/\\/g, '/');

function isSafeRendererPath(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (!decoded.startsWith('/') || /[\\\0]|\.\./.test(decoded)) return false;
  const appPath = normalizeSlashes(getElectronAppPath()).replace(/\/+$/, '');
  if (appPath && (decoded === appPath || decoded.startsWith(`${appPath}/`))) return true;
  return PACKAGED_RENDERER_PATH.test(decoded)
    || decoded === '/index.html'
    || decoded === '/app/index.html';
}

function isLoopbackHost(host) {
  const normalized = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  );
}

/**
 * Parse with WHATWG URL so userinfo tricks (`http://127.0.0.1:4000@evil.com/`)
 * cannot masquerade as a loopback origin. Only exact loopback http(s) origins,
 * the app's own `app://` scheme, and packaged renderer `file://` paths pass.
 */
export function isAllowedAppUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return isLoopbackHost(parsed.hostname);
  }
  if (parsed.protocol === 'app:') {
    return parsed.hostname === APP_SCHEME_HOST && isSafeRendererPath(parsed.pathname);
  }
  if (parsed.protocol === 'file:') {
    if (parsed.hostname && parsed.hostname !== 'localhost') return false;
    return isSafeRendererPath(parsed.pathname);
  }
  return false;
}

function urlProtocol(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    return new URL(url.trim()).protocol;
  } catch {
    return null;
  }
}

/** Only HTTP(S) URLs may be loaded inside the in-app browser. */
export function isAllowedHttpUrl(url) {
  const protocol = urlProtocol(url);
  return protocol === 'http:' || protocol === 'https:';
}

/** The control window also supports opening email links in the OS handler. */
export function isAllowedExternalUrl(url) {
  const protocol = urlProtocol(url);
  return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:';
}

/**
 * True when `event` comes from a trusted app window and frame.
 * No event outside Electron is the legacy direct-invocation path used by
 * unit tests; any determinable sender must pass every check below.
 */
export function isTrustedIpcSender(event) {
  if (event == null) return !globalThis.process?.versions?.electron;

  try {
    const sender = event.sender;
    if (!sender) {
      log.warn('Blocked IPC with missing sender');
      return false;
    }

    const fromWebContents =
      typeof BrowserWindow?.fromWebContents === 'function'
        ? BrowserWindow.fromWebContents
        : null;
    if (!fromWebContents) {
      log.warn('Blocked IPC: WebContents owner lookup unavailable');
      return false;
    }

    let win = null;
    try {
      win = fromWebContents(sender);
    } catch {
      log.warn('Blocked IPC: WebContents owner lookup failed');
      return false;
    }
    if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) return false;

    let winUrl = '';
    try {
      winUrl = win.webContents?.getURL?.() || '';
    } catch {
      log.warn('Blocked IPC: owning window URL unavailable');
      return false;
    }
    // Mid-navigation window with no committed URL: nothing to trust.
    if (!winUrl || !isAllowedAppUrl(winUrl)) {
      log.warn('Blocked IPC from untrusted or empty window URL');
      return false;
    }

    // A remote subframe inside an app page must not inherit the window's trust.
    // If a frame is present but its URL is not a string, fail closed.
    const frame = event.senderFrame;
    if (frame) {
      if (typeof frame.url !== 'string') {
        log.warn('Blocked IPC: sender frame URL unavailable');
        return false;
      }
      const frameUrl = frame.url.trim();
      if (!frameUrl || !isAllowedAppUrl(frameUrl)) {
        log.warn('Blocked IPC from untrusted or empty sender frame URL');
        return false;
      }
    }
    return true;
  } catch (error) {
    log.warn('IPC sender validation failed closed:', error?.message || error);
    return false;
  }
}

export function untrustedIpcResponse(channel) {
  return { success: false, error: `Untrusted IPC sender blocked (${channel})` };
}
