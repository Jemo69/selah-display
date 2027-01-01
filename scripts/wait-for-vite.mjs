// Waits until this instance's Vite dev server answers, then exits 0 so
// `electron-dev` can start Electron against the right port. The port comes
// from VITE_PORT (default 5174), the same rule vite.config.js binds, so a
// side-by-side instance waits on ITS server instead of the first one's.
//
// No default timeout: `concurrently -k` tears this process down when vite
// dies, and a first run may spend a while in optimizeDeps.
import { pathToFileURL } from 'node:url';
import { resolveVitePort } from '../shared/devPorts.js';

/**
 * Poll `url` until any HTTP response arrives (a 404 still proves the server
 * is up) or `timeoutMs` elapses.
 *
 * @param {string} url
 * @param {{ intervalMs?: number, timeoutMs?: number, logEveryMs?: number,
 *          fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<void>}
 */
export async function waitForVite(
  url,
  { intervalMs = 250, timeoutMs = 0, logEveryMs = 10000, fetchImpl = fetch } = {}
) {
  const startedAt = Date.now();
  let lastLogAt = startedAt;
  for (;;) {
    try {
      await fetchImpl(url, { signal: AbortSignal.timeout(2000) });
      return;
    } catch {
      if (timeoutMs && Date.now() - startedAt >= timeoutMs) {
        throw new Error(`Vite dev server did not answer at ${url}`);
      }
      const now = Date.now();
      if (now - lastLogAt >= logEveryMs) {
        lastLogAt = now;
        console.log(`[wait-for-vite] waiting for ${url}`);
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const port = resolveVitePort(process.env);
  waitForVite(`http://127.0.0.1:${port}/`).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
