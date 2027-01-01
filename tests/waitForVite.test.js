import { describe, it, expect } from 'vitest';
import http from 'node:http';
import { waitForVite } from '../scripts/wait-for-vite.mjs';

const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });

const close = (server) => new Promise((resolve) => server.close(resolve));

const addressOf = (server) => {
  const { port } = server.address();
  return `http://127.0.0.1:${port}/`;
};

describe('waitForVite', () => {
  it('resolves once the dev server answers', async () => {
    const server = await listen((_req, res) => res.end('ok'));
    try {
      await expect(
        waitForVite(addressOf(server), { intervalMs: 10, logEveryMs: 60000 })
      ).resolves.toBeUndefined();
    } finally {
      await close(server);
    }
  });

  it('treats any HTTP response as up, including a 404', async () => {
    const server = await listen((_req, res) => {
      res.statusCode = 404;
      res.end('nope');
    });
    try {
      await expect(
        waitForVite(addressOf(server), { intervalMs: 10, logEveryMs: 60000 })
      ).resolves.toBeUndefined();
    } finally {
      await close(server);
    }
  });

  it('rejects after the timeout when nothing is listening', async () => {
    // Bind then release to learn a port that is guaranteed closed.
    const probe = await listen(() => {});
    const url = addressOf(probe);
    await close(probe);

    await expect(
      waitForVite(url, { intervalMs: 10, timeoutMs: 300, logEveryMs: 60000 })
    ).rejects.toThrow(/did not answer/);
  });

  it('polls until a server that starts late answers', async () => {
    // Reserve a port, release it, then start serving 150ms later: the poll
    // must survive connection refused on every attempt before that.
    const probe = await listen(() => {});
    const { port } = probe.address();
    await close(probe);

    let late = null;
    const timer = setTimeout(() => {
      late = http.createServer((_req, res) => res.end('ok'));
      late.on('error', () => {});
      late.listen(port, '127.0.0.1');
    }, 150);

    try {
      await expect(
        waitForVite(`http://127.0.0.1:${port}/`, {
          intervalMs: 25,
          timeoutMs: 5000,
          logEveryMs: 60000,
        })
      ).resolves.toBeUndefined();
    } finally {
      clearTimeout(timer);
      if (late) await close(late);
    }
  });
});
