// @vitest-environment node
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  APP_CONFIG_SECTIONS,
  createDefaultAppConfig,
  sanitizeAppConfigSection,
} from '../shared/appConfig.js';
import {
  MCP_TOOLS,
  handleMcpMessage,
} from '../server/mcpCore.js';
import { createMcpRouter } from '../server/mcpHttp.js';
import {
  installMcpExtension,
  removeMcpExtension,
  setExtensionsEnabled,
  shutdownMcpExtensions,
} from '../server/mcpExtensionHost.js';
import {
  getAppConfigSnapshot,
  resetAppConfigSectionInternal,
  updateAppConfigInternal,
} from '../server/events.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

describe('shared/appConfig', () => {
  it('defaults mcp.enabled to true and speech.enabled to false', () => {
    const cfg = createDefaultAppConfig();
    expect(cfg.mcp).toEqual({ enabled: true, allowRemote: false });
    expect(cfg.experimental.mcpSelfApprove).toBe(false);
    expect(cfg.speech.enabled).toBe(false);
    expect(cfg.speech.where).toBe('local');
  });

  it('rejects non-boolean speech.enabled in strict mode and clamps uiScale', () => {
    expect(() => sanitizeAppConfigSection('speech', { enabled: 'yes' }, null, { strict: true })).toThrow();
    const ui = sanitizeAppConfigSection('interface', { uiScale: 999 }, null, { strict: true });
    expect(ui.uiScale).toBe(150);
  });
});

describe('server/mcpCore JSON-RPC protocol', () => {
  beforeEach(() => {
    resetAppConfigSectionInternal('all');
  });

  afterEach(async () => {
    await shutdownMcpExtensions();
  });

  it('handles initialize, ping, notifications, and lists all tools/resources/prompts', async () => {
    const init = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } },
    });
    expect(init.result.protocolVersion).toBe('2025-03-26');
    expect(init.result.serverInfo.name).toBe('selah-display-mcp');

    expect(await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    expect(await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 2, result: {} });

    const toolsRes = await handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(toolsRes.result.tools.map((t) => t.name)).toEqual(MCP_TOOLS.map((t) => t.name));

    const resourcesRes = await handleMcpMessage({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
    expect(resourcesRes.result.resources.map((r) => r.uri)).toContain('selah://config');

    const promptsRes = await handleMcpMessage({ jsonrpc: '2.0', id: 5, method: 'prompts/list' });
    expect(promptsRes.result.prompts.length).toBeGreaterThanOrEqual(3);
  });

  it('requires explicitly enabling Live Changes before accepting proposals', async () => {
    const blocked = await handleMcpMessage({
      jsonrpc: '2.0', id: 9, method: 'tools/call',
      params: { name: 'get_live_change_context', arguments: { target: 'stream' } },
    });
    expect(blocked.result.isError).toBe(true);
    expect(blocked.result.content[0].text).toMatch(/Experimental Features/);
  });

  it('updates and resets app config and output settings via tools/call', async () => {
    const update = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'update_app_config',
        arguments: {
          config: {
            interface: { darkMode: true, uiScale: 120 },
            lyrics: { autoGroupLines: false },
            bible: { settings: { splitLongVerses: true, splitMethod: 'legacy' } },
          },
        },
      },
    });
    expect(update.result.isError).toBe(false);
    expect(update.result.structuredContent.updatedSections).toEqual(['interface', 'lyrics', 'bible']);
    expect(getAppConfigSnapshot().interface.darkMode).toBe(true);
    expect(getAppConfigSnapshot().interface.uiScale).toBe(120);
    expect(getAppConfigSnapshot().lyrics.autoGroupLines).toBe(false);
    expect(getAppConfigSnapshot().bible.settings.splitMethod).toBe('legacy');

    const outUpdate = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'update_output_settings',
        arguments: {
          output: 'stream',
          settings: { streamBandHeightPercent: 40, streamBandBackdrop: 'solid', fontSize: 96 },
        },
      },
    });
    expect(outUpdate.result.isError).toBe(false);
    expect(outUpdate.result.structuredContent.settings.streamBandHeightPercent).toBe(40);
    expect(outUpdate.result.structuredContent.settings.streamBandBackdrop).toBe('solid');

    const show = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'set_show_state', arguments: { state: 'CLEAR' } },
    });
    expect(show.result.structuredContent).toEqual({ showState: 'CLEAR', isOutputOn: false });

    const reset = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'reset_config_section', arguments: { section: 'interface' } },
    });
    expect(reset.result.structuredContent.config.interface.darkMode).toBe(false);
    expect(reset.result.structuredContent.config.interface.uiScale).toBe(100);
  });

  it('reads selah://config and selah://schema resources', async () => {
    const res = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 20,
      method: 'resources/read',
      params: { uri: 'selah://schema' },
    });
    const parsed = JSON.parse(res.result.contents[0].text);
    expect(parsed.sections).toEqual(APP_CONFIG_SECTIONS);
  });

  it('reports the server clock and offers endsAt in the countdown schema', async () => {
    const before = Date.now();
    const res = await handleMcpMessage({
      jsonrpc: '2.0', id: 35, method: 'tools/call',
      params: { name: 'get_server_time', arguments: {} },
    });
    expect(res.result.isError).toBe(false);
    const t = res.result.structuredContent;
    expect(t.epochMs).toBeGreaterThanOrEqual(before);
    expect(t.epochMs).toBeLessThanOrEqual(Date.now());
    expect(new Date(t.iso).getTime()).toBe(t.epochMs);
    expect(typeof t.timezone).toBe('string');
    expect(t.utcOffsetMinutes).toBe(-new Date().getTimezoneOffset());

    const tools = (await handleMcpMessage({ jsonrpc: '2.0', id: 36, method: 'tools/list' })).result.tools;
    const preview = tools.find((tool) => tool.name === 'preview_live_change');
    const countdown = preview.inputSchema.properties.change.oneOf
      .find((schema) => schema.properties.kind.const === 'countdown');
    expect(countdown.properties.endsAt.description).toMatch(/server-clock/);
    expect(countdown.properties.seconds.maximum).toBe(43200);
    expect(preview.inputSchema.properties.minutes.maximum).toBe(720);
  });

  it('proxies an installed extension tool and gates install to loopback callers', async () => {
    await setExtensionsEnabled(true);
    const extension = await installMcpExtension({
      label: 'Proxy Test',
      transport: 'stdio',
      command: process.execPath,
      args: [path.join(here, 'fixtures', 'fakeMcpServer.mjs')],
    });

    const toolsRes = await handleMcpMessage({ jsonrpc: '2.0', id: 30, method: 'tools/list' });
    const proxy = toolsRes.result.tools.find((tool) => tool.name.endsWith('__echo'));
    expect(proxy).toBeTruthy();

    const call = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: { name: proxy.name, arguments: { text: 'hello' } },
    }, { isLoopback: true, permissions: ['admin:full'] });
    expect(call.result.isError).toBe(false);
    expect(call.result.structuredContent).toEqual({ echo: 'hello' });
    expect(call.result.content[0].text).toBe('echo:hello');

    const failProxy = toolsRes.result.tools.find((tool) => tool.name.endsWith('__fail'));
    const failed = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 34,
      method: 'tools/call',
      params: { name: failProxy.name, arguments: {} },
    }, { isLoopback: true, permissions: ['admin:full'] });
    expect(failed.result.isError).toBe(true);
    expect(failed.result.structuredContent).toBeUndefined();

    const remoteCall = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 33,
      method: 'tools/call',
      params: { name: proxy.name, arguments: { text: 'remote' } },
    }, { isLoopback: false, permissions: ['settings:write'] });
    expect(remoteCall.result.isError).toBe(true);
    expect(remoteCall.result.content[0].text).toMatch(/admin access/);

    const denied = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 32,
      method: 'tools/call',
      params: {
        name: 'install_mcp_extension',
        arguments: { label: 'Denied', transport: 'stdio', command: 'node' },
      },
    }, { isLoopback: false, permissions: ['settings:write'] });
    expect(denied.result.isError).toBe(true);
    expect(denied.result.content[0].text).toMatch(/admin:full/);

    // Even a loopback MCP caller cannot install a local stdio server through
    // the meta-tool: that would be model-driven code execution on the host.
    const stdioInstall = await handleMcpMessage({
      jsonrpc: '2.0',
      id: 36,
      method: 'tools/call',
      params: {
        name: 'install_mcp_extension',
        arguments: {
          label: 'Local',
          transport: 'stdio',
          command: process.execPath,
          args: [path.join(here, 'fixtures', 'fakeMcpServer.mjs')],
        },
      },
    }, { isLoopback: true, permissions: ['admin:full'] });
    expect(stdioInstall.result.isError).toBe(true);
    expect(stdioInstall.result.content[0].text).toMatch(/only installs remote HTTP/i);
    const installSchema = MCP_TOOLS.find((tool) => tool.name === 'install_mcp_extension').inputSchema;
    expect(installSchema.properties.transport.enum).toEqual(['http']);
    expect(installSchema.properties.command).toBeUndefined();

    // Remote HTTP stays available to a remote admin: management is
    // authorized by token, not by network location.
    const httpApp = express();
    httpApp.use(express.json());
    httpApp.post('/mcp', (req, res) => {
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
        return res.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            tools: [{
              name: 'remote_echo',
              description: 'Remote echo.',
              inputSchema: { type: 'object', properties: {} },
            }],
          },
        });
      }
      if (message.method === 'tools/call') {
        return res.json({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: 'remote-ok' }] },
        });
      }
      return res.status(404).end();
    });
    const httpServer = http.createServer(httpApp);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    try {
      const httpInstall = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 37,
        method: 'tools/call',
        params: {
          name: 'install_mcp_extension',
          arguments: {
            label: 'Remote HTTP',
            transport: 'http',
            url: `http://127.0.0.1:${httpServer.address().port}/mcp`,
          },
        },
      }, { isLoopback: false, permissions: ['admin:full'] });
      expect(httpInstall.result.isError).toBe(false);
      expect(httpInstall.result.structuredContent.label).toBe('Remote HTTP');
      expect(httpInstall.result.structuredContent.status).toBe('ready');
      const httpId = httpInstall.result.structuredContent.id;

      // A remote admin may call the extension's proxied tools.
      const remoteProxy = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 39,
        method: 'tools/call',
        params: {
          name: httpInstall.result.structuredContent.tools[0].exposedName,
          arguments: {},
        },
      }, { isLoopback: false, permissions: ['admin:full'] });
      expect(remoteProxy.result.isError).toBe(false);
      expect(remoteProxy.result.content[0].text).toBe('remote-ok');

      // settings:write is not enough to install, even an HTTP server.
      const deniedHttp = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: {
          name: 'install_mcp_extension',
          arguments: {
            label: 'Denied HTTP',
            transport: 'http',
            url: `http://127.0.0.1:${httpServer.address().port}/mcp`,
          },
        },
      }, { isLoopback: false, permissions: ['settings:write'] });
      expect(deniedHttp.result.isError).toBe(true);
      expect(deniedHttp.result.content[0].text).toMatch(/admin:full/);

      // remove_mcp_extension needs admin:full, and a remote admin may remove.
      const deniedRemove = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 35,
        method: 'tools/call',
        params: { name: 'remove_mcp_extension', arguments: { id: httpId } },
      }, { isLoopback: false, permissions: ['settings:write'] });
      expect(deniedRemove.result.isError).toBe(true);
      expect(deniedRemove.result.content[0].text).toMatch(/admin:full/);

      const remoteRemove = await handleMcpMessage({
        jsonrpc: '2.0',
        id: 38,
        method: 'tools/call',
        params: { name: 'remove_mcp_extension', arguments: { id: httpId } },
      }, { isLoopback: false, permissions: ['admin:full'] });
      expect(remoteRemove.result.isError).toBe(false);
      expect(remoteRemove.result.structuredContent.removed).toBe(httpId);
    } finally {
      await new Promise((resolve) => httpServer.close(resolve));
    }

    await removeMcpExtension(extension.id);
  });
});

describe('HTTP /mcp transport and stdio bridge (server/mcp.js)', () => {
  let server;
  let baseUrl;
  let forceRemoteIp = false;

  beforeEach(() => {
    resetAppConfigSectionInternal('all');
    forceRemoteIp = false;
  });

  const startServer = async () => {
    if (server) return;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (forceRemoteIp) {
        Object.defineProperty(req.socket, 'remoteAddress', { value: '192.168.1.55', configurable: true });
      }
      next();
    });
    app.use('/mcp', createMcpRouter({
      getMcpConfig: () => getAppConfigSnapshot().mcp,
      verifyBearerToken: (token) => (token === 'valid-token'
        ? { clientType: 'api', permissions: ['settings:write'] }
        : null),
      getClientPermissions: () => ['settings:write'],
    }));
    await new Promise((resolve) => {
      server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  };

  afterAll(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
  });

  it('serves GET /mcp info, POST /mcp JSON-RPC sessions, and honors mcp.enabled toggle', async () => {
    await startServer();

    const infoRes = await fetch(`${baseUrl}/mcp`);
    expect(infoRes.status).toBe(200);
    const info = await infoRes.json();
    expect(info.ok).toBe(true);
    expect(info.tools).toContain('update_app_config');

    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();

    const notifRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    // Disable MCP via config and verify /mcp refuses subsequent calls with 503
    updateAppConfigInternal({ mcp: { enabled: false } });
    const disabledRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(disabledRes.status).toBe(503);

    updateAppConfigInternal({ mcp: { enabled: true } });
    const deleteRes = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sessionId },
    });
    expect(deleteRes.status).toBe(204);
  });

  it('trusts loopback pages across dev origins but not foreign origins', async () => {
    await startServer();

    const devProbe = await fetch(`${baseUrl}/mcp`, {
      headers: { Origin: 'http://localhost:5174', 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(devProbe.status).toBe(200);

    const foreign = await fetch(`${baseUrl}/mcp`, {
      headers: { Origin: 'http://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    });
    expect(foreign.status).toBe(403);
  });

  it('blocks remote MCP calls unless allowRemote=true and Bearer token is valid', async () => {
    await startServer();
    forceRemoteIp = true;

    const denied = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(denied.status).toBe(403);

    updateAppConfigInternal({ mcp: { allowRemote: true } });
    const missingAuth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(missingAuth.status).toBe(401);

    const authorized = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    });
    expect(authorized.status).toBe(200);
    const data = await authorized.json();
    expect(data.result.tools.length).toBe(MCP_TOOLS.length);
  });

  it('bridges stdio JSON-RPC through server/mcp.js to the running /mcp server', async () => {
    await startServer();
    const mcpScript = path.join(repoRoot, 'server', 'mcp.js');
    const child = spawn(process.execPath, [mcpScript], {
      env: { ...process.env, SELAH_URL: baseUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines = [];
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) lines.push(JSON.parse(line));
      }
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'update_app_config',
        arguments: { section: 'interface', settings: { darkMode: true } },
      },
    })}\n`);

    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for stdio MCP response')), 5000);
      const check = setInterval(() => {
        if (lines.length >= 2) {
          clearInterval(check);
          clearTimeout(deadline);
          resolve();
        }
      }, 25);
    });

    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));

    expect(lines[0].id).toBe(1);
    expect(lines[0].result.serverInfo.name).toBe('selah-display-mcp');
    expect(lines[1].id).toBe(2);
    expect(lines[1].result.structuredContent.config.interface.darkMode).toBe(true);
    expect(getAppConfigSnapshot().interface.darkMode).toBe(true);
  });
  it('renews a rejected token with the admin key and retries once', async () => {
    const app = express();
    app.use(express.json());
    const attempts = [];
    app.post('/api/auth/token', (req, res) => {
      expect(req.body.adminKey).toBe('correct-key');
      res.json({ token: 'new-token' });
    });
    app.post('/mcp', (req, res) => {
      attempts.push(req.get('authorization'));
      if (req.get('authorization') !== 'Bearer new-token') return res.status(401).json({ error: 'expired' });
      return res.json({ jsonrpc: '2.0', id: req.body.id, result: { ok: true } });
    });
    const authServer = http.createServer(app);
    await new Promise((resolve) => authServer.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${authServer.address().port}`;
    const child = spawn(process.execPath, [path.join(repoRoot, 'server', 'mcp.js')], {
      env: { ...process.env, SELAH_URL: url, SELAH_MCP_URL: `${url}/mcp`, SELAH_API_TOKEN: 'expired-token', SELAH_ADMIN_KEY: 'correct-key' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      const reply = new Promise((resolve, reject) => {
        child.stdout.once('data', (chunk) => resolve(JSON.parse(chunk.toString())));
        child.once('error', reject);
      });
      child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
      expect(await reply).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } });
      expect(attempts).toEqual(['Bearer expired-token', 'Bearer new-token']);
    } finally {
      child.kill();
      await new Promise((resolve) => authServer.close(resolve));
    }
  });

  it('does not exchange an expired token without an admin key', async () => {
    const app = express();
    app.use(express.json());
    let authRequests = 0;
    app.post('/api/auth/token', (_req, res) => { authRequests += 1; res.status(403).end(); });
    app.post('/mcp', (req, res) => res.status(401).json({ jsonrpc: '2.0', id: req.body.id, error: { code: -32000, message: 'Invalid or expired token' } }));
    const authServer = http.createServer(app);
    await new Promise((resolve) => authServer.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${authServer.address().port}`;
    const child = spawn(process.execPath, [path.join(repoRoot, 'server', 'mcp.js')], {
      env: { ...process.env, SELAH_URL: url, SELAH_MCP_URL: `${url}/mcp`, SELAH_API_TOKEN: 'expired-token', SELAH_ADMIN_KEY: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      const reply = new Promise((resolve, reject) => {
        child.stdout.once('data', (chunk) => resolve(JSON.parse(chunk.toString())));
        child.once('error', reject);
      });
      child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
      expect((await reply).error.message).toBe('Invalid or expired token');
      expect(authRequests).toBe(0);
    } finally {
      child.kill();
      await new Promise((resolve) => authServer.close(resolve));
    }
  });
});

describe('live change visibility over MCP', () => {
  beforeEach(() => {
    resetAppConfigSectionInternal('all');
  });

  it('exposes toggle_live_change behind the Live Changes flag', async () => {
    const tools = (await handleMcpMessage({ jsonrpc: '2.0', id: 50, method: 'tools/list' })).result.tools;
    expect(tools.map((tool) => tool.name)).toContain('toggle_live_change');

    const off = await handleMcpMessage({
      jsonrpc: '2.0', id: 51, method: 'tools/call',
      params: { name: 'toggle_live_change', arguments: { id: 'nope' } },
    });
    expect(off.result.isError).toBe(true);
    expect(off.result.content[0].text).toMatch(/Experimental Features/);

    updateAppConfigInternal({ experimental: { liveChangesEnabled: true } });
    const unknown = await handleMcpMessage({
      jsonrpc: '2.0', id: 52, method: 'tools/call',
      params: { name: 'toggle_live_change', arguments: { id: 'nope' } },
    });
    expect(unknown.result.isError).toBe(true);
    expect(unknown.result.content[0].text).toMatch(/Unknown live change ID/);
  });
});

describe('MCP self-approve policy', () => {
  beforeEach(() => {
    resetAppConfigSectionInternal('all');
  });

  it('defaults off and gates approve_live_change until an operator enables it', async () => {
    const tools = (await handleMcpMessage({ jsonrpc: '2.0', id: 69, method: 'tools/list' })).result.tools;
    expect(tools.map((tool) => tool.name)).toContain('approve_live_change');

    const call = (args, id) => handleMcpMessage({
      jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'approve_live_change', arguments: args },
    });

    updateAppConfigInternal({ experimental: { liveChangesEnabled: true } });
    const off = await call({ id: 'nope' }, 70);
    expect(off.result.isError).toBe(true);
    expect(off.result.content[0].text).toMatch(/mcpSelfApprove/);

    updateAppConfigInternal({ experimental: { mcpSelfApprove: true } });
    const unknown = await call({ id: 'nope' }, 71);
    expect(unknown.result.isError).toBe(true);
    expect(unknown.result.content[0].text).toMatch(/Unknown live change ID/);
  });
});

describe('app update over MCP', () => {
  beforeEach(() => {
    resetAppConfigSectionInternal('all');
  });

  it('lists the update tools and refuses outside the desktop app process', async () => {
    const tools = (await handleMcpMessage({ jsonrpc: '2.0', id: 80, method: 'tools/list' })).result.tools;
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('get_app_update');
    expect(names).toContain('install_app_update');

    const check = await handleMcpMessage({
      jsonrpc: '2.0', id: 81, method: 'tools/call',
      params: { name: 'get_app_update', arguments: {} },
    });
    expect(check.result.isError).toBe(true);
    expect(check.result.content[0].text).toMatch(/running Selah desktop app/);

    const noConfirm = await handleMcpMessage({
      jsonrpc: '2.0', id: 82, method: 'tools/call',
      params: { name: 'install_app_update', arguments: {} },
    });
    expect(noConfirm.result.isError).toBe(true);
    expect(noConfirm.result.content[0].text).toMatch(/confirm: true/);
  });
});

describe('weak-model guidance over MCP', () => {
  beforeEach(() => {
    resetAppConfigSectionInternal('all');
  });

  it('teaches the live-change recipe in instructions and tool descriptions', async () => {
    const init = await handleMcpMessage({
      jsonrpc: '2.0', id: 30, method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect(init.result.instructions).toMatch(/get_live_change_context/);
    expect(init.result.instructions).toMatch(/apply_live_change/);
    expect(init.result.instructions).toMatch(/rollback_live_change/);
    expect(init.result.instructions).toMatch(/expire 5 minutes after staging/);

    const tools = (await handleMcpMessage({ jsonrpc: '2.0', id: 31, method: 'tools/list' })).result.tools;
    const preview = tools.find((tool) => tool.name === 'preview_live_change');
    expect(preview.inputSchema.properties.goal.description).toMatch(/240/);
    expect(preview.description).toMatch(/5 minutes/);
    expect(preview.inputSchema.properties.change.description).toMatch(/countdown/);
    expect(preview.inputSchema.properties.target.description).toMatch(/case-insensitive/);
    expect(preview.inputSchema.properties.minutes.description).toMatch(/expires 5 minutes after staging/);
    const apply = tools.find((tool) => tool.name === 'apply_live_change');
    expect(apply.description).toMatch(/get_live_change_status/);
  });

  it('runs a live change from sloppy arguments end to end over tools/call', async () => {
    updateAppConfigInternal({ experimental: { liveChangesEnabled: true } });
    const call = (name, args, id) => handleMcpMessage({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
    }).then((response) => response.result);

    const ctx = await call('get_live_change_context', { target: 'Stream' }, 40);
    expect(ctx.isError).toBe(false);
    expect(ctx.structuredContent.target).toBe('stream');

    const preview = await call('preview_live_change', {
      target: 'Stream',
      goal: 'Countdown to the start of service. '.repeat(30),
      change: { kind: 'Countdown', label: '  Starts soon  ', seconds: '60' },
      minutes: '5',
    }, 41);
    expect(preview.isError).toBe(false);
    expect(preview.structuredContent).toMatchObject({ target: 'stream', kind: 'countdown', state: 'preview' });
    expect(preview.structuredContent.goal.length).toBeLessThanOrEqual(240);

    const early = await call('apply_live_change', { id: preview.structuredContent.id }, 42);
    expect(early.isError).toBe(true);
    expect(early.content[0].text).toMatch(/get_live_change_status/);

    const missingTarget = await call('get_live_change_context', {}, 43);
    expect(missingTarget.isError).toBe(true);
    expect(missingTarget.content[0].text).toMatch(/stream, output1, output2, stage/);
  });
});
