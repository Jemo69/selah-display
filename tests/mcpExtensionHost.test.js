// @vitest-environment node
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  callMcpExtensionTool,
  getExposedMcpTools,
  installMcpExtension,
  listMcpExtensions,
  removeMcpExtension,
  setExtensionsEnabled,
  setLocalServerPort,
  shutdownMcpExtensions,
} from '../server/mcpExtensionHost.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeServer = path.join(here, 'fixtures', 'fakeMcpServer.mjs');

const localServer = {
  label: 'Fake Local',
  transport: 'stdio',
  command: process.execPath,
  args: [fakeServer],
};

describe('MCP extension host', () => {
  beforeEach(async () => {
    await shutdownMcpExtensions();
  });

  afterEach(async () => {
    await shutdownMcpExtensions();
  });

  it('refuses to install while extensions are disabled', async () => {
    await expect(installMcpExtension(localServer)).rejects.toThrow(/disabled/i);
    expect(listMcpExtensions()).toEqual({ enabled: false, extensions: [] });
  });

  it('connects a local stdio server, exposes its tools, calls one, and removes it', async () => {
    await setExtensionsEnabled(true);
    const extension = await installMcpExtension(localServer);

    expect(extension.status).toBe('ready');
    expect(extension.transport).toBe('stdio');
    expect(extension.tools.map((tool) => tool.name).sort()).toEqual(['close_stdin', 'echo', 'env_keys', 'fail', 'huge']);

    const exposed = getExposedMcpTools();
    expect(exposed).toHaveLength(5);
    const echo = exposed.find((tool) => tool.name.endsWith('__echo'));
    expect(echo).toBeTruthy();
    expect(echo.description).toMatch(/^\[Untrusted MCP extension "Fake Local"\]/);
    expect(echo.annotations).toEqual({ readOnlyHint: false, openWorldHint: true });

    const result = await callMcpExtensionTool(echo.name, { text: 'hi' });
    expect(result.structuredContent).toEqual({ echo: 'hi' });
    expect(result.content[0].text).toBe('echo:hi');

    const failTool = exposed.find((tool) => tool.name.endsWith('__fail'));
    const failed = await callMcpExtensionTool(failTool.name, {});
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toBeUndefined();

    await removeMcpExtension(extension.id);
    expect(listMcpExtensions().extensions).toEqual([]);
    expect(getExposedMcpTools()).toEqual([]);
    await expect(callMcpExtensionTool(echo.name, {})).rejects.toThrow(/unknown/i);
  });

  it('rejects an oversized stdio message and keeps working after it', async () => {
    await setExtensionsEnabled(true);
    const extension = await installMcpExtension(localServer);
    const huge = getExposedMcpTools().find((tool) => tool.name.endsWith('__huge'));
    await expect(callMcpExtensionTool(huge.name, {})).rejects.toThrow(/oversized/i);
    // The overflow must not corrupt framing for later messages.
    const echo = getExposedMcpTools().find((tool) => tool.name.endsWith('__echo'));
    expect((await callMcpExtensionTool(echo.name, { text: 'after' })).content[0].text).toBe('echo:after');
    await removeMcpExtension(extension.id);
  });

  it('caps the number of installed extensions', async () => {
    await setExtensionsEnabled(true);
    for (let i = 0; i < 5; i++) {
      await installMcpExtension({ ...localServer, label: `Fake ${i}` });
    }
    await expect(installMcpExtension({ ...localServer, label: 'Fake 5' }))
      .rejects.toThrow(/at most 5/i);
  });

  it('survives a stdio child that closes stdin mid-write', async () => {
    await setExtensionsEnabled(true);
    const extension = await installMcpExtension(localServer);
    const closeStdin = getExposedMcpTools().find((tool) => tool.name.includes('close-stdin'));
    const echo = getExposedMcpTools().find((tool) => tool.name.endsWith('__echo'));

    const hanging = callMcpExtensionTool(closeStdin.name, {});
    hanging.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 200));

    // The child has closed its read end by now, so this write hits EPIPE.
    await expect(callMcpExtensionTool(echo.name, { text: 'after-close' })).rejects.toThrow();
    await expect(hanging).rejects.toThrow();
    expect(getExposedMcpTools()).toEqual([]);
    await removeMcpExtension(extension.id);
  });

  it('gives the child a minimal environment and rejects dangerous overrides', async () => {
    process.env.JWT_SECRET = 'should-never-reach-an-extension';
    process.env.SELAH_TEST_SECRET = 'also-private';
    try {
      await setExtensionsEnabled(true);
      const extension = await installMcpExtension(localServer);
      const exposed = getExposedMcpTools().find((tool) => tool.name.includes('env'));
      const result = await callMcpExtensionTool(exposed.name, {});
      const keys = result.structuredContent.keys;
      expect(keys).toContain('PATH');
      expect(keys).not.toContain('JWT_SECRET');
      expect(keys).not.toContain('SELAH_TEST_SECRET');
      await removeMcpExtension(extension.id);
    } finally {
      delete process.env.JWT_SECRET;
      delete process.env.SELAH_TEST_SECRET;
    }

    await expect(installMcpExtension({
      ...localServer,
      env: { LD_PRELOAD: '/tmp/evil.so' },
    })).rejects.toThrow(/not allowed/);
  });

  it('connects over HTTP, parses an SSE tool response, and deletes the session', async () => {
    let deletedSession = null;
    const app = express();
    app.use(express.json());
    app.post('/mcp', (req, res) => {
      const message = req.body;
      if (message.method === 'initialize') {
        res.setHeader('Mcp-Session-Id', 'test-session');
        return res.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-http-mcp', version: '1.0.0' },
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
        res.setHeader('Content-Type', 'text/event-stream');
        res.write(`event: message\r\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/progress',
        })}\r\n\r\n`);
        res.write(`data: ${JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: 'sse-ok' }] },
        })}\r\n\r\n`);
        return res.end();
      }
      return res.status(404).end();
    });
    app.delete('/mcp', (req, res) => {
      deletedSession = req.get('mcp-session-id');
      res.status(204).end();
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      await setExtensionsEnabled(true);
      const extension = await installMcpExtension({
        label: 'Fake Remote',
        transport: 'http',
        url: `http://127.0.0.1:${port}/mcp`,
      });
      expect(extension.tools.map((tool) => tool.name)).toEqual(['remote_echo']);

      const exposed = getExposedMcpTools()[0];
      const result = await callMcpExtensionTool(exposed.name, {});
      expect(result.content[0].text).toBe('sse-ok');

      await removeMcpExtension(extension.id);
      expect(deletedSession).toBe('test-session');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects metadata/link-local and non-http remote URLs before connecting', async () => {
    await setExtensionsEnabled(true);
    for (const url of [
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:169.254.169.254]/latest/meta-data',
      'http://[fe90::1]/',
      'http://[fd00:ec2::254]/',
      'http://[64:ff9b::a9fe:a9fe]/',
      'http://[2002:a9fe:a9fe::]/',
    ]) {
      await expect(installMcpExtension({ label: 'Metadata', transport: 'http', url }))
        .rejects.toThrow(/blocked/i);
    }

    await expect(installMcpExtension({
      label: 'File',
      transport: 'http',
      url: 'file:///etc/passwd',
    })).rejects.toThrow(/http/i);
  });

  it('does not block IPv6 loopback', async () => {
    await setExtensionsEnabled(true);
    const error = await installMcpExtension({
      label: 'V6 Loopback',
      transport: 'http',
      url: 'http://[::1]:1/mcp',
    }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toMatch(/blocked/i);
  });

  it('stops reading an oversized HTTP response instead of buffering it all', async () => {
    let finished = false;
    let sentBytes = 0;
    let resolveClosed;
    const closed = new Promise((resolve) => { resolveClosed = resolve; });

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
            serverInfo: { name: 'huge-http', version: '1.0.0' },
          },
        });
      }
      if (message.method === 'notifications/initialized') return res.status(202).end();
      if (message.method === 'tools/list') {
        return res.json({
          jsonrpc: '2.0',
          id: message.id,
          result: { tools: [{ name: 'huge', description: 'Huge.', inputSchema: { type: 'object' } }] },
        });
      }
      if (message.method === 'tools/call') {
        // Stream far past the cap and record whether the client hung up
        // before the stream was complete. The old buffer-then-check code
        // would read all of it.
        res.setHeader('Content-Type', 'application/json');
        res.on('close', () => resolveClosed(!finished));
        const chunk = 'x'.repeat(64 * 1024);
        const pump = () => {
          if (res.destroyed || res.writableEnded) return;
          if (sentBytes >= 8 * 1024 * 1024) {
            finished = true;
            res.end();
            return;
          }
          sentBytes += chunk.length;
          if (res.write(chunk)) setImmediate(pump);
          else res.once('drain', pump);
        };
        pump();
        return undefined;
      }
      return res.status(404).end();
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await setExtensionsEnabled(true);
      const extension = await installMcpExtension({
        label: 'Huge Remote',
        transport: 'http',
        url: `http://127.0.0.1:${server.address().port}/mcp`,
      });
      const exposed = getExposedMcpTools()[0];
      await expect(callMcpExtensionTool(exposed.name, {})).rejects.toThrow(/oversized/i);
      await expect(Promise.race([
        closed,
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
      ])).resolves.toBe(true);
      expect(sentBytes).toBeLessThan(8 * 1024 * 1024);
      await removeMcpExtension(extension.id);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('ignores server-initiated requests over HTTP instead of looping', async () => {
    let posts = 0;
    const app = express();
    app.use(express.json());
    app.post('/mcp', (req, res) => {
      posts += 1;
      const message = req.body;
      if (message.method === 'initialize') {
        // A server that answers initialize with a request of its own. Over
        // HTTP answering it means another POST, so it must be ignored.
        return res.json([
          {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'ping-loop', version: '1.0.0' },
            },
          },
          { jsonrpc: '2.0', id: 'srv-ping', method: 'ping' },
        ]);
      }
      if (message.method === 'notifications/initialized') return res.status(202).end();
      if (message.method === 'tools/list') {
        return res.json({ jsonrpc: '2.0', id: message.id, result: { tools: [] } });
      }
      return res.status(202).end();
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await setExtensionsEnabled(true);
      const extension = await installMcpExtension({
        label: 'Ping Loop',
        transport: 'http',
        url: `http://127.0.0.1:${server.address().port}/mcp`,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      // initialize, notifications/initialized, tools/list. A ping reply
      // would be a fourth POST.
      expect(posts).toBe(3);
      await removeMcpExtension(extension.id);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('refuses a redirect from a remote MCP server', async () => {
    let redirectTargetHits = 0;
    const app = express();
    app.use(express.json());
    app.post('/mcp', (req, res) => res.redirect(302, '/elsewhere'));
    app.post('/elsewhere', (req, res) => {
      redirectTargetHits += 1;
      res.json({ jsonrpc: '2.0', id: req.body?.id, result: {} });
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await setExtensionsEnabled(true);
      await expect(installMcpExtension({
        label: 'Redirecting',
        transport: 'http',
        url: `http://127.0.0.1:${server.address().port}/mcp`,
      })).rejects.toThrow();
      expect(redirectTargetHits).toBe(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('refuses a remote URL that points at Selah itself', async () => {
    setLocalServerPort(4567);
    await setExtensionsEnabled(true);
    await expect(installMcpExtension({
      label: 'Self',
      transport: 'http',
      url: 'http://127.0.0.1:4567/api/admin/secrets/rotate',
    })).rejects.toThrow(/Selah itself/i);

    // Another loopback port is still a legitimate local MCP server.
    const error = await installMcpExtension({
      label: 'Local Other',
      transport: 'http',
      url: 'http://127.0.0.1:4568/mcp',
    }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toMatch(/Selah itself/i);
  });

  it('rejects invalid input before spawning anything', async () => {
    await setExtensionsEnabled(true);
    await expect(installMcpExtension({ label: '', transport: 'stdio', command: 'node' }))
      .rejects.toThrow(/label is required/);
    await expect(installMcpExtension({ label: 'Bad transport', transport: 'pipe' }))
      .rejects.toThrow(/transport/);
    await expect(installMcpExtension({ label: 'No command', transport: 'stdio' }))
      .rejects.toThrow(/command is required/);
    await expect(installMcpExtension({ label: 'No url', transport: 'http' }))
      .rejects.toThrow(/url is required/);
  });
});
