// @vitest-environment node
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMcpExtensionRouter } from '../server/mcpExtensionRoutes.js';
import { shutdownMcpExtensions } from '../server/mcpExtensionHost.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeServer = path.join(here, 'fixtures', 'fakeMcpServer.mjs');

const startServer = async () => {
  const app = express();
  app.use(express.json());
  // Stand-in for server/index.js authenticateRequest: the real desktop token
  // carries admin:full, web/mobile tokens do not.
  app.use((req, _res, next) => {
    const raw = req.get('x-test-permissions') || '';
    req.user = { permissions: raw ? raw.split(',') : [] };
    if (req.get('x-test-remote') === '1') {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.1.55', configurable: true });
    }
    next();
  });
  app.use('/api/v1/mcp/extensions', createMcpExtensionRouter());

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
};

const startFakeHttpMcp = async () => {
  const app = express();
  app.use(express.json());
  app.post('/mcp', (req, res) => {
    const message = req.body;
    if (message.method === 'initialize') {
      return res.json({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-http', version: '1.0.0' },
        },
      });
    }
    if (message.method === 'notifications/initialized') return res.status(202).end();
    if (message.method === 'tools/list') {
      return res.json({ jsonrpc: '2.0', id: message.id, result: { tools: [] } });
    }
    return res.status(404).end();
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/mcp` };
};

describe('MCP extension REST routes', () => {
  let server;
  let baseUrl;

  const call = (path, { method = 'GET', permissions = 'admin:full', body, remote = false } = {}) => fetch(
    `${baseUrl}/api/v1/mcp/extensions${path}`,
    {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-test-permissions': permissions,
        ...(remote ? { 'x-test-remote': '1' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );

  beforeEach(async () => {
    await shutdownMcpExtensions();
    ({ server, baseUrl } = await startServer());
  });

  afterEach(async () => {
    await shutdownMcpExtensions();
    await new Promise((resolve) => server.close(resolve));
  });

  it('requires settings:read to list and admin:full to change anything', async () => {
    expect((await call('', { permissions: '' })).status).toBe(403);
    expect((await call('', { permissions: 'settings:read' })).status).toBe(200);

    expect((await call('/settings', {
      method: 'PUT', permissions: 'settings:write', body: { enabled: true },
    })).status).toBe(403);

    expect((await call('', {
      method: 'POST',
      permissions: 'settings:write',
      body: { label: 'Nope', transport: 'stdio', command: 'node' },
    })).status).toBe(403);
  });

  it('authorizes management by admin token, not network location', async () => {
    const fake = await startFakeHttpMcp();
    try {
      // A remote admin can toggle, install HTTP, and remove.
      expect((await call('/settings', {
        method: 'PUT', remote: true, body: { enabled: true },
      })).status).toBe(200);

      const install = await call('', {
        method: 'POST',
        remote: true,
        body: { label: 'Remote HTTP', transport: 'http', url: fake.url },
      });
      expect(install.status).toBe(201);
      const installed = await install.json();
      expect(installed.extension.status).toBe('ready');

      expect((await call(`/${installed.extension.id}`, { method: 'DELETE', remote: true })).status).toBe(200);

      // But stdio is code execution: a remote admin is refused.
      expect((await call('', {
        method: 'POST',
        remote: true,
        body: { label: 'Remote Local', transport: 'stdio', command: 'node' },
      })).status).toBe(403);

      // settings:write is not enough for any management route.
      expect((await call('/settings', {
        method: 'PUT', remote: true, permissions: 'settings:write', body: { enabled: true },
      })).status).toBe(403);
      expect((await call('', {
        method: 'POST',
        remote: true,
        permissions: 'settings:write',
        body: { label: 'Nope', transport: 'http', url: fake.url },
      })).status).toBe(403);
      expect((await call('/missing', {
        method: 'DELETE', remote: true, permissions: 'settings:write',
      })).status).toBe(403);

      // Reads stay available to a remote settings:read client.
      expect((await call('', { permissions: 'settings:read', remote: true })).status).toBe(200);
    } finally {
      await new Promise((resolve) => fake.server.close(resolve));
    }
  });

  it('validates the settings payload and tears extensions down when disabled', async () => {
    expect((await call('/settings', { method: 'PUT', body: { enabled: 'yes' } })).status).toBe(400);

    expect((await call('/settings', { method: 'PUT', body: { enabled: true } })).status).toBe(200);
    const install = await call('', {
      method: 'POST',
      body: { label: 'Fake', transport: 'stdio', command: process.execPath, args: [fakeServer] },
    });
    expect(install.status).toBe(201);

    const disable = await call('/settings', { method: 'PUT', body: { enabled: false } });
    expect((await disable.json()).enabled).toBe(false);
    const after = await (await call('', { permissions: 'settings:read' })).json();
    expect(after.extensions).toEqual([]);
  });

  it('installs and removes a temporary extension with an admin token', async () => {
    const disabledInstall = await call('', {
      method: 'POST',
      body: { label: 'Fake', transport: 'stdio', command: process.execPath, args: [fakeServer] },
    });
    expect(disabledInstall.status).toBe(400);
    expect((await disabledInstall.json()).error).toMatch(/disabled/i);

    const enable = await call('/settings', { method: 'PUT', body: { enabled: true } });
    expect(enable.status).toBe(200);
    expect((await enable.json()).enabled).toBe(true);

    const install = await call('', {
      method: 'POST',
      body: { label: 'Fake', transport: 'stdio', command: process.execPath, args: [fakeServer] },
    });
    expect(install.status).toBe(201);
    const installed = await install.json();
    expect(installed.extension.status).toBe('ready');
    expect(installed.extension.env).toBeUndefined();
    expect(installed.extension.headers).toBeUndefined();
    const id = installed.extension.id;

    const list = await call('', { permissions: 'settings:read' });
    const listed = await list.json();
    expect(listed.extensions.map((extension) => extension.id)).toContain(id);

    expect((await call(`/${id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await call(`/${id}`, { method: 'DELETE' })).status).toBe(404);

    const after = await (await call('', { permissions: 'settings:read' })).json();
    expect(after.extensions).toEqual([]);
  });
});
