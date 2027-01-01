// Port rules for running several dev instances on one machine.
//
// Every rule reads an env object so tests can pass plain objects; production
// callers use the default (process.env). Parsing matches the historical
// backendBaseUrl rule: Number(value) must be an integer in 1..65535, so
// unset, empty, or garbage values fall back to the default.

export const DEFAULT_BACKEND_PORT = 4000;
export const DEFAULT_VITE_PORT = 5174;

const parsePort = (value) => {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
};

/**
 * The port this instance's backend binds. PORT is the only authority: the
 * Electron main process forks server/index.js with PORT inherited, and
 * `npm run server` reads PORT. VITE_SERVER_PORT never changes what binds.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export const resolveBackendPort = (env = process.env) =>
  parsePort(env.PORT) ?? DEFAULT_BACKEND_PORT;

/**
 * True when PORT explicitly selects a non-default port, which marks a
 * second side-by-side instance (its own data directory, its own lock).
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export const hasCustomBackendPort = (env = process.env) => {
  const port = parsePort(env.PORT);
  return port !== null && port !== DEFAULT_BACKEND_PORT;
};

/**
 * Where a Vite dev server sends /api, /socket.io, and /media traffic.
 * VITE_SERVER_PORT wins when a browser workflow sets it (backend running in
 * another terminal), otherwise the bound PORT, otherwise the default.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export const resolveViteBackendPort = (env = process.env) =>
  parsePort(env.VITE_SERVER_PORT) ?? parsePort(env.PORT) ?? DEFAULT_BACKEND_PORT;

/**
 * This instance's Vite dev-server port (VITE_PORT). Electron's dev URL and
 * the wait-for-vite script resolve it with this same rule.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export const resolveVitePort = (env = process.env) =>
  parsePort(env.VITE_PORT) ?? DEFAULT_VITE_PORT;
