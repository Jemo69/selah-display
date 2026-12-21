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
    next();
  });
  app.use('/api/v1/mcp/extensions', createMcpExtensionRouter());

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
};

describe('MCP extension REST routes', () => {
  let server;
  let baseUrl;

  const call = (path, { method = 'GET', permissions = 'admin:full', body } = {}) => fetch(
    `${baseUrl}/api/v1/mcp/extensions${path}`,
    {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-test-permissions': permissions,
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
