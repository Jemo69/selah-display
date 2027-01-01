import { createLogger } from './logger.js';

const log = createLogger('Network');

const parsePort = (value) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
};

const defaultPort = parsePort(import.meta.env.VITE_SERVER_PORT) ?? 4000;

// Electron's bridge reports the PORT this instance's backend binds. It wins
// over the build-time constant, which cannot know a custom-PORT boot or
// which side-by-side instance loaded this page.
const resolveDefaultPort = () =>
  (typeof window !== 'undefined' ? parsePort(window.electronAPI?.backendPort) : null) ??
  defaultPort;

const isLocalHostname = (hostname = '') => {
  const normalized = hostname.toLowerCase();
  if (!normalized) return false;
  if (normalized === 'localhost') return true;
  if (normalized === '::1' || normalized === '[::1]') return true;
  if (normalized === '0.0.0.0') return true;
  if (normalized.startsWith('127.')) return true;
  return false;
};

const parseHostname = (value) => {
  if (!value) return '';
  try {
    return new URL(value).hostname;
  } catch (error) {
    return '';
  }
};

const normalizeOrigin = (origin) => {
  if (!origin) return '';
  return origin.endsWith('/') ? origin.slice(0, -1) : origin;
};

const getBrowserOrigin = () => {
  if (typeof window === 'undefined') return '';
  const origin = window.location?.origin;
  if (typeof origin !== 'string' || !origin.startsWith('http')) {
    return '';
  }
  return normalizeOrigin(origin);
};

const isDefaultPortForProtocol = (protocol = 'http:', portValue = '') => {
  if (!portValue) return false;
  const parsed = Number.parseInt(portValue, 10);
  if (!Number.isFinite(parsed)) return false;
  if (protocol === 'https:' && parsed === 443) return true;
  if (protocol === 'http:' && parsed === 80) return true;
  return false;
};

const toLoopbackOrigin = (origin, port, forceIPv4Loopback = false) => {
  if (!origin) return '';
  try {
    const url = new URL(origin);
    if (!isLocalHostname(url.hostname)) {
      return normalizeOrigin(origin);
    }

    if (forceIPv4Loopback) {
      const protocol = url.protocol || 'http:';
      const portValue = url.port || `${port}`;
      const portSuffix = isDefaultPortForProtocol(protocol, portValue) ? '' : `:${portValue}`;
      return normalizeOrigin(`${protocol}//127.0.0.1${portSuffix}`);
    }

    if (url.hostname.startsWith('127.')) {
      return normalizeOrigin(origin);
    }

    if (url.hostname === 'localhost') {
      return normalizeOrigin(origin);
    }

    const protocol = url.protocol || 'http:';
    const portValue = url.port || `${port}`;
    const portSuffix = isDefaultPortForProtocol(protocol, portValue) ? '' : `:${portValue}`;
    return normalizeOrigin(`${protocol}//127.0.0.1${portSuffix}`);
  } catch (error) {
    return normalizeOrigin(origin);
  }
};

export const resolveBackendOrigin = (port = resolveDefaultPort()) => {
  const envUrl = (import.meta.env.VITE_SOCKET_SERVER_URL ?? '').trim();
  const envOrigin = envUrl ? normalizeOrigin(envUrl) : '';
  const envHost = parseHostname(envOrigin);
  const envIsLocal = isLocalHostname(envHost);

  const inBrowser = typeof window !== 'undefined';
  const hasElectronBridge = inBrowser && !!window.electronAPI;

  if (envOrigin && !envIsLocal) {
    log.debug('Using remote env origin', { origin: envOrigin });
    return envOrigin;
  }

  // Electron desktop should talk directly to the backend server. Using the
  // Vite dev-server proxy for Socket.IO can leave the control panel stuck in
  // connecting state, especially under Bun/Vite proxy compatibility issues.
  if (hasElectronBridge) {
    log.debug('Using Electron loopback', { port });
    return `http://127.0.0.1:${port}`;
  }

  const browserOrigin = getBrowserOrigin();
  if (browserOrigin) {
    const browserUrl = new URL(browserOrigin);
    const browserPort = browserUrl.port;
    const browserHost = browserUrl.hostname;
    const browserIsLocal = isLocalHostname(browserHost);

    // If we're in the browser and loaded from a local page that is not the
    // backend itself (the Vite dev server on any VITE_PORT, for example),
    // connect straight to the backend. Avoid Socket.IO through Vite's proxy
    // because it can time out/close websocket upgrades in this Electron+Bun
    // dev setup.
    if (browserIsLocal || hasElectronBridge) {
        // If it's already on the expected port (or default 4000), return it
        if (browserPort === String(port) || (!browserPort && (port === 80 || port === 443))) {
          log.debug('Resolved backend origin (same port)', { origin: browserOrigin });
          return browserOrigin;
        }

        // Local page on a different port (a dev server): remap to the backend.
        const resolved = `${browserUrl.protocol}//${browserHost}:${port}`;
        log.debug('Resolved backend origin (local remap)', { origin: resolved });
        return resolved;
    }

    log.debug('Resolved backend origin (browser)', { origin: browserOrigin });
    return browserOrigin;
  }

  // Fallback for non-browser environments or when window.location is unavailable
  if (import.meta.env.DEV || import.meta.env.MODE === 'development') {
    const fallback = `http://localhost:${port}`;
    log.debug('Resolved backend origin (dev fallback)', { origin: fallback });
    return fallback;
  }

  const fallback = `http://127.0.0.1:${port}`;
  log.debug('Resolved backend origin (prod fallback)', { origin: fallback });
  return fallback;
};

export const resolveBackendUrl = (path = '/', port = resolveDefaultPort()) => {
  const origin = resolveBackendOrigin(port);
  if (!path) return origin;
  const normalizedOrigin = normalizeOrigin(origin);
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalizedOrigin}${normalizedPath}`;
};
