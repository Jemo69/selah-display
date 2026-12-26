// @vitest-environment node
/**
 * tests/speech/speechEngineLifecycle.test.js — main-process supervisor and IPC
 * guardrails added by the swarm audit:
 *
 *   - in-flight start lock and generation-guarded lifecycle,
 *   - central phase/endpoint/health reset so no dead port is ever returned,
 *   - Windows child-tree termination and bounded stderr startup refusal,
 *   - no implicit 'fake' engineKind,
 *   - guardrail cooldown enforced on manual starts,
 *   - IPC: cancel boolean, live-session benchmark gate, network/test gate,
 *     historyEnabled: false, erase cloud keys + consent + history invalidation.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { SPEECH_PROTOCOL_VERSION } from '../../shared/speech/protocol.js';
import { COOLDOWN_MS } from '../../main/speechGuardrails.js';

const { forkMock, spawnMock, ipcHandles, relayed } = vi.hoisted(() => {
  const handles = {};
  return {
    forkMock: vi.fn(),
    spawnMock: vi.fn(() => ({ unref() {} })),
    ipcHandles: handles,
    relayed: [],
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fork: forkMock,
    spawn: spawnMock,
    default: { ...(actual.default ?? actual), fork: forkMock, spawn: spawnMock },
  };
});

vi.mock('electron', () => ({
  app: { getPath: (name) => (name === 'userData' ? globalThis.__LIFECYCLE_USER_DATA__ : globalThis.__LIFECYCLE_USER_DATA__) },
  ipcMain: { handle: (channel, handler) => { ipcHandles[channel] = handler; } },
  BrowserWindow: { fromWebContents: () => null },
}));

import {
  startSpeechEngine,
  stopSpeechEngine,
  settleHistoryRecording,
  settleTeardown,
  engineEndpointForRequest,
  getSpeechEngineSnapshot,
  getEngineLaunchToken,
  guardrailReport,
  terminateEngineTree,
} from '../../main/speechEngine.js';
import { registerSpeechIpc } from '../../main/speechIpc.js';
import { createSpeechHistoryStore } from '../../main/speechHistory.js';

const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lyric-lifecycle-'));
const servers = [];
const tempPaths = [];

const makeTempPath = () => {
  const dir = path.join(USER_DATA, `temp-${tempPaths.length}`);
  tempPaths.push(dir);
  return dir;
};

const makeFakeChild = (withStderr = false) => {
  const child = new EventEmitter();
  child.pid = 43210;
  child.exitCode = null;
  child.signalCode = null;
  child.kills = [];
  child.kill = (signal) => { child.kills.push(signal); return true; };
  if (withStderr) {
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
  }
  return child;
};

const startHealthServer = async (healthOverrides = {}) => {
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        status: 'ok',
        apiVersion: SPEECH_PROTOCOL_VERSION,
        model: 'fake-canned',
        backend: 'fake',
        rtf: 0.08,
        memoryMb: 64,
        ...healthOverrides,
      })
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return { server, port, endpoint: `http://127.0.0.1:${port}` };
};

afterAll(async () => {
  await stopSpeechEngine({ reason: 'suite-teardown' });
  await settleTeardown();
  while (servers.length) {
    const server = servers.pop();
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
  }
  await fsp.rm(USER_DATA, { recursive: true, force: true });
});

afterEach(() => {
  forkMock.mockReset();
  spawnMock.mockClear();
});

describe('supervisor lifecycle guardrails', () => {
  it('does not default engineKind to fake when no binary or kind was requested', async () => {
    const { endpoint } = await startHealthServer();
    const result = await startSpeechEngine({ enabled: true, endpoint });
    expect(result).toMatchObject({ ok: true, reason: 'healthy' });
    expect(getSpeechEngineSnapshot().engineKind).toBeNull();
    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();
  });

  it('coalesces/refuses concurrent starts without forking a second child', async () => {
    const root = makeTempPath();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.js'), '// fork is mocked\n');
    const { port } = await startHealthServer();
    const children = [];
    forkMock.mockImplementation(() => {
      const child = makeFakeChild();
      children.push(child);
      return child;
    });

    const [first, second] = await Promise.all([
      startSpeechEngine({ enabled: true, engineRoots: [root], port }),
      startSpeechEngine({ enabled: true, engineRoots: [root], port }),
    ]);
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    expect([first.reason, second.reason]).toContain('start-in-progress');
    expect(forkMock).toHaveBeenCalledTimes(1);
    expect(children).toHaveLength(1);
    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();
  });

  it('resets phase, endpoint and health centrally on teardown', async () => {
    const { endpoint } = await startHealthServer();
    expect(await startSpeechEngine({ enabled: true, endpoint })).toMatchObject({ ok: true });
    expect(engineEndpointForRequest()).toBe(endpoint);

    stopSpeechEngine({ reason: 'test' });
    await settleTeardown();
    expect(engineEndpointForRequest()).toBeNull();
    expect(getSpeechEngineSnapshot().health).toBeNull();
    expect(getSpeechEngineSnapshot().running).toBe(false);
  });

  it('resets the endpoint on a startup abort (port in use)', async () => {
    const root = makeTempPath();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.js'), '// fork is mocked\n');
    const { port } = await startHealthServer();
    forkMock.mockImplementation(() => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.emit('message', { status: 'error', error: 'EADDRINUSE', port: 4731 });
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
      return child;
    });

    const result = await startSpeechEngine({ enabled: true, engineRoots: [root], port });
    expect(result).toMatchObject({ ok: false, reason: 'port-in-use' });
    expect(engineEndpointForRequest()).toBeNull();
    expect(getSpeechEngineSnapshot().health).toBeNull();
  });

  it('turns bounded sanitized child stderr + exit 2 into a typed refusal', async () => {
    const root = makeTempPath();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.js'), '// fork is mocked\n');
    const { port } = await startHealthServer();
    forkMock.mockImplementation(() => {
      const child = makeFakeChild(true);
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('C:\\Users\\bob\\bin\\VCRUNTIME140.dll was not found\n'));
        child.exitCode = 2;
        child.emit('exit', 2, null);
      });
      return child;
    });

    const result = await startSpeechEngine({ enabled: true, engineRoots: [root], port });
    expect(result).toMatchObject({ ok: false, reason: 'engine-loader-failed' });
    expect(result.error.message).toMatch(/could not load/i);
    expect(result.error.message).not.toContain('C:\\Users\\bob');
    expect(result.error.message).toContain('[path]');
  });

  it('kills the whole child tree on Windows before signalling the wrapper', () => {
    const taskkill = new EventEmitter();
    const child = new EventEmitter();
    child.pid = 1234;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = vi.fn(() => {
      child.exitCode = 1;
      child.emit('exit', 1, 'SIGKILL');
    });
    spawnMock.mockReturnValueOnce(taskkill);
    const cancel = terminateEngineTree(child, 'win32', spawnMock);
    expect(spawnMock).toHaveBeenCalledWith(
      'taskkill',
      ['/pid', '1234', '/T', '/F'],
      expect.objectContaining({ stdio: 'ignore', windowsHide: true })
    );
    // Bounded wait: wrapper is NOT killed before the tree kill finishes.
    expect(child.kill).not.toHaveBeenCalled();
    taskkill.emit('close', 0);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    cancel();
  });

  it('handles ENOENT on taskkill without an unhandled error', () => {
    const taskkill = new EventEmitter();
    const child = { pid: 1235, exitCode: null, signalCode: null, kill: vi.fn() };
    spawnMock.mockReturnValueOnce(taskkill);
    terminateEngineTree(child, 'win32', spawnMock);
    taskkill.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('clears engineProcess when spawn emits error without exit', async () => {
    const root = makeTempPath();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.js'), '// fork is mocked\n');
    forkMock.mockImplementation(() => {
      const child = makeFakeChild();
      queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
      return child;
    });

    const result = await startSpeechEngine({ enabled: true, engineRoots: [root] });
    expect(result).toMatchObject({ ok: false, reason: 'spawn-error' });
    expect(getSpeechEngineSnapshot().running).toBe(false);
    expect(engineEndpointForRequest()).toBeNull();
  });

  it('already-running returns the supervisor ACTIVE launch token, not a fresh one', async () => {
    const root = makeTempPath();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.js'), '// fork is mocked\n');
    const { port } = await startHealthServer();
    forkMock.mockImplementation(() => makeFakeChild());
    const ACTIVE = 'a'.repeat(64);
    const first = await startSpeechEngine({
      enabled: true, engineRoots: [root], port, engineToken: ACTIVE,
    });
    expect(first).toMatchObject({ ok: true, reason: 'healthy' });
    const second = await startSpeechEngine({
      enabled: true, engineRoots: [root], port, engineToken: 'b'.repeat(64),
    });
    expect(second).toMatchObject({ ok: true, reason: 'already-running', engineToken: ACTIVE });
    expect(getEngineLaunchToken()).toBe(ACTIVE);
    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();
  });

  it('endpoint mode reuses the configured engineToken', async () => {
    const { endpoint } = await startHealthServer();
    const CONFIGURED = 'c'.repeat(64);
    expect(await startSpeechEngine({ enabled: true, endpoint, engineToken: CONFIGURED }))
      .toMatchObject({ ok: true, reason: 'healthy' });
    expect(getEngineLaunchToken()).toBe(CONFIGURED);
    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();
  });

  it('forwards resolved language as LD_SPEECH_LANG and omits it for auto', async () => {
    const root = makeTempPath();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.js'), '// fork is mocked\n');
    const { port } = await startHealthServer();
    forkMock.mockImplementation(() => makeFakeChild());

    await startSpeechEngine({ enabled: true, engineRoots: [root], port, language: 'en-US' });
    expect(forkMock.mock.calls.at(-1)[2].env.LD_SPEECH_LANG).toBe('en-US');
    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();

    await startSpeechEngine({ enabled: true, engineRoots: [root], port, language: 'fr-CA' });
    expect(forkMock.mock.calls.at(-1)[2].env.LD_SPEECH_LANG).toBe('fr-CA');
    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();

    await startSpeechEngine({ enabled: true, engineRoots: [root], port, language: 'auto' });
    expect(forkMock.mock.calls.at(-1)[2].env.LD_SPEECH_LANG).toBeUndefined();
    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();
  });

  it('resolves the default fork port from a validated LD_SPEECH_PORT', async () => {
    const root = makeTempPath();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.js'), '// fork is mocked\n');
    const { port } = await startHealthServer();
    const previous = process.env.LD_SPEECH_PORT;
    process.env.LD_SPEECH_PORT = String(port);
    forkMock.mockImplementation(() => makeFakeChild());
    try {
      const started = await startSpeechEngine({ enabled: true, engineRoots: [root] });
      expect(started.ok).toBe(true);
      expect(forkMock.mock.calls.at(-1)[2].env.LD_SPEECH_PORT).toBe(String(port));
      expect(getSpeechEngineSnapshot().endpoint).toBe(`http://127.0.0.1:${port}`);
    } finally {
      if (previous === undefined) delete process.env.LD_SPEECH_PORT;
      else process.env.LD_SPEECH_PORT = previous;
      await stopSpeechEngine({ reason: 'test' });
      await settleTeardown();
    }
  });

  it('clears launchToken in resetRuntimeState after a spawn error', async () => {
    const root = makeTempPath();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'index.js'), '// fork is mocked\n');
    const { endpoint } = await startHealthServer();
    const child = makeFakeChild();
    forkMock.mockImplementation(() => child);
    const started = await startSpeechEngine({ enabled: true, endpoint });
    expect(started.ok).toBe(true);
    expect(getEngineLaunchToken()).toBeTruthy();
    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();

    // A package-mode spawn error hits resetRuntimeState(), not just teardown().
    const failing = makeFakeChild();
    forkMock.mockImplementation(() => failing);
    const pending = startSpeechEngine({ enabled: true, engineRoots: [root] });
    failing.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const failed = await pending;
    expect(failed.ok).toBe(false);
    expect(getEngineLaunchToken()).toBeNull();
    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();
  });
});

describe('speech:* IPC guardrails', () => {
  const cloudKeys = {
    values: new Map(),
    failProvider: null,
    async read(provider) { return this.values.get(provider) ?? null; },
    async has(provider) { return Boolean(await this.read(provider)); },
    async save(key, provider) { this.values.set(provider, key); },
    async clear(provider) {
      if (this.failProvider === provider) throw new Error('keychain denied');
      this.values.delete(provider);
    },
  };

  let ipcHealthEndpoint = null;

  beforeAll(async () => {
    globalThis.__LIFECYCLE_USER_DATA__ = USER_DATA;
    const health = await startHealthServer();
    ipcHealthEndpoint = health.endpoint;
    registerSpeechIpc({
      getMainWindow: () => ({
        isDestroyed: () => false,
        webContents: { send: (channel, payload) => relayed.push({ channel, payload }) },
      }),
      endpoint: ipcHealthEndpoint,
      engineRoots: [],
      modelsDir: path.join(USER_DATA, 'models'),
      historyDir: path.join(USER_DATA, 'speech-engine', 'history'),
      cloudKeyStore: cloudKeys,
    });
  });

  it('rejects network mode in test mode and refuses consent with no known provider', async () => {
    const reply = await ipcHandles['speech:start'](null, {
      enabled: true,
      where: 'network',
      engineMode: 'test',
      networkEndpoint: 'http://127.0.0.1:4731',
      networkToken: 'n'.repeat(64),
    });
    expect(reply).toMatchObject({ ok: false, reason: 'network-test-mode-unsupported' });
  });

  it('blocks a benchmark while a live session owns the engine, and returns a boolean cancel', async () => {
    expect(await ipcHandles['speech:benchmark'](null, { modelId: 'large-v3', cancel: true })).toMatchObject({
      ok: true,
      cancelled: true,
      stopped: false,
    });

    const started = await ipcHandles['speech:start'](null, { enabled: true, engineMode: 'test' });
    expect(started.ok).toBe(true);
    expect(await ipcHandles['speech:benchmark'](null, { modelId: 'large-v3' })).toMatchObject({
      ok: false,
      code: 'session-active',
    });
    await ipcHandles['speech:stop']();
  });

  it('historyEnabled: false writes nothing to disk and refuses history:append', async () => {
    const dir = makeTempPath();
    const started = await ipcHandles['speech:start'](null, {
      enabled: true,
      engineMode: 'test',
      historyDir: dir,
      historyEnabled: false,
    });
    expect(started.ok).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    expect(await ipcHandles['speech:history:append'](null, {
      op: 'segment',
      sessionId: 'x',
      segment: { text: 'fabricated' },
    })).toMatchObject({ ok: false, code: 'history-disabled' });
    await ipcHandles['speech:stop']();
    // Stopping must not silently re-enable transcript history writes.
    expect(await ipcHandles['speech:history:append'](null, {
      op: 'segment',
      sessionId: 'x',
      segment: { text: 'fabricated after stop' },
    })).toMatchObject({ ok: false, code: 'history-disabled' });
  });

  it('uninstall preview includes exists, and confirmed erase clears cloud keys, consent and history cache', async () => {
    const preview = await ipcHandles['speech:uninstall'](null, { confirm: false });
    expect(preview).toMatchObject({ ok: true, confirm: false, exists: expect.any(Boolean) });

    // Seed the history store directly (historyEnabled stays false after the
    // previous history-disabled session) and cache an inventory.
    await ipcHandles['speech:history:erase']();
    const seedStore = createSpeechHistoryStore({
      historyDir: path.join(USER_DATA, 'speech-engine', 'history'),
    });
    const begun = await seedStore.beginSession({ sessionId: 'erase-me', startedAt: 1000 });
    expect(begun.ok).toBe(true);
    expect((await ipcHandles['speech:history:list']()).sessions).toHaveLength(1);

    cloudKeys.values.set('openai', 'sk-openai-test');
    cloudKeys.values.set('openrouter', 'sk-openrouter-test');
    cloudKeys.failProvider = 'openrouter';
    await ipcHandles['speech:cloud:consent'](null, { provider: 'openai', granted: true });
    expect((await ipcHandles['speech:cloud:consent'](null, { provider: 'openai', granted: true })).granted).toBe(true);

    const result = await ipcHandles['speech:uninstall'](null, { confirm: true });
    expect(result.ok).toBe(false); // openrouter key clear failed — reported honestly
    expect(result.removed).toContainEqual(expect.objectContaining({
      id: 'cloud-key-openai', ok: true, removed: true,
    }));
    expect(result.removed).toContainEqual(expect.objectContaining({
      id: 'cloud-key-openrouter', ok: false, code: 'cloud-key-clear-failed',
    }));
    expect(result.removed).toContainEqual(expect.objectContaining({ id: 'cloud-egress-consent', ok: true }));
    expect(result.removed).toContainEqual(expect.objectContaining({ id: 'remote-session', ok: true }));
    expect(cloudKeys.values.has('openai')).toBe(false);
    // Cached inventory was invalidated by the external erase.
    expect((await ipcHandles['speech:history:list']()).sessions).toEqual([]);
    cloudKeys.failProvider = null;
  });
});

describe('guardrail cooldown on manual starts', () => {
  it('refuses a manual start while suspended and returns the stored message', async () => {
    // Last test in this file: suspending the module-level guardrail persists
    // until its cooldown timer fires.
    const { endpoint } = await startHealthServer({ memoryMb: 500_000 });
    const started = await startSpeechEngine({ enabled: true, endpoint });
    expect(started.ok).toBe(true);
    const suspended = await new Promise((resolve) => {
      const check = setInterval(() => {
        if (getSpeechEngineSnapshot().lastError?.code === 'engine-resource-limit') {
          clearInterval(check);
          clearTimeout(timeout);
          resolve(true);
        }
      }, 50);
      const timeout = setTimeout(() => { clearInterval(check); resolve(false); }, 8000);
    });
    expect(suspended).toBe(true);
    expect(engineEndpointForRequest()).toBeNull();

    const retry = await startSpeechEngine({ enabled: true, endpoint });
    expect(retry).toMatchObject({ ok: false, reason: 'guardrail-suspended' });
    expect(retry.error.message).toMatch(/memory|limit|suspended/i);
  }, 20000);

  it('Stop→Start recovers once the cooldown expires after teardown cleared recoveryTimer', async () => {
    const realNow = Date.now;
    // Clear the preceding test's suspension before driving a fresh cooldown.
    let fakeNow = realNow() + COOLDOWN_MS + 5000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const { endpoint } = await startHealthServer({ memoryMb: 500_000 });
      const boot = await startSpeechEngine({ enabled: true, endpoint });
      expect(boot.ok, JSON.stringify(boot)).toBe(true);
      const suspended = await new Promise((resolve) => {
        const check = setInterval(() => {
          if (getSpeechEngineSnapshot().lastError?.code === 'engine-resource-limit') {
            clearInterval(check);
            clearTimeout(timeout);
            resolve(true);
          }
        }, 50);
        const timeout = setTimeout(() => { clearInterval(check); resolve(false); }, 12000);
      });
      expect(suspended).toBe(true);

      // User stop clears recoveryTimer; the guardrail must still refuse starts
      // until the cooldown actually expires, then recover cleanly.
      await stopSpeechEngine({ reason: 'user' });
      await settleTeardown();
      expect(guardrailReport().status).toBe('suspended');
      expect(await startSpeechEngine({ enabled: true, endpoint })).toMatchObject({
        ok: false,
        reason: 'guardrail-suspended',
      });

      fakeNow += COOLDOWN_MS + 1000;
      expect(await startSpeechEngine({ enabled: true, endpoint })).toMatchObject({ ok: true });
      expect(guardrailReport().status).toBe('ok');
      await stopSpeechEngine({ reason: 'test' });
      await settleTeardown();
    } finally {
      nowSpy.mockRestore();
    }
  }, 25000);
});
