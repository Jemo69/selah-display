// @vitest-environment node
/**
 * tests/speech/speechEngineRound2.test.js — Round 2 surgical IPC regressions.
 *
 * Main-owned `speechIpc.js` is exercised with a controllable supervisor seam so
 * the lifecycle decisions (token ownership, benchmark-only engine, consent
 * revocation, erase races, history privacy) are asserted directly, without a
 * fork, a model download, or a GPU.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { ipcHandles, state, calls, gates } = vi.hoisted(() => {
  const ipcHandles = {};
  const calls = [];
  const gates = {};
  const state = {
    endpoint: null,
    running: false,
    benchmarkOnly: false,
    launchToken: 'A'.repeat(64),
    guardStatus: 'ok',
    probeOk: true,
    probeCode: 'ok',
    hasEngineBinary: true,
    manifest: null,
    selection: { backend: 'cpu', assetKey: 'linux-x64' },
    installedModels: [],
    activeDownloads: [],
    cloudKeys: new Map(),
    failClear: false,
    startResult: null,
  };
  return { ipcHandles, state, calls, gates };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => globalThis.__ROUND2_USER_DATA__,
  },
  ipcMain: {
    handle: (channel, handler) => { ipcHandles[channel] = handler; },
  },
  BrowserWindow: { fromWebContents: () => null },
}));

vi.mock('../../main/speechEngine.js', () => ({
  startSpeechEngine: vi.fn(async (options) => {
    calls.push(['startSpeechEngine', options]);
    if (state.startResult) return state.startResult;
    state.endpoint = 'http://127.0.0.1:4731';
    state.running = true;
    state.benchmarkOnly = options.benchmarkOnly === true;
    state.launchToken = options.engineToken ?? 'B'.repeat(64);
    return { ok: true, reason: 'healthy', mode: 'package', engineToken: state.launchToken };
  }),
  stopSpeechEngine: vi.fn(() => {
    calls.push(['stopSpeechEngine']);
    state.endpoint = null;
    state.running = false;
    state.benchmarkOnly = false;
    return { stopped: true, settled: Promise.resolve() };
  }),
  getSpeechEngineSnapshot: vi.fn(() => ({
    status: state.running ? 'running' : 'idle',
    health: null,
    lastError: null,
    mode: state.endpoint ? 'endpoint' : null,
    endpoint: state.endpoint,
    pid: state.running ? 4321 : null,
    running: state.running,
    benchmarkOnly: state.benchmarkOnly,
  })),
  describeStartDecision: vi.fn(() => ({ start: true, reason: 'engine-available' })),
  resolveEngineDiscovery: vi.fn(({ configuredEndpoint = null } = {}) => ({
    mode: configuredEndpoint ? 'endpoint' : 'package',
    endpoint: configuredEndpoint,
    entry: null,
    reason: configuredEndpoint ? 'explicit-endpoint' : 'co-located-package',
  })),
  runEngineBenchmark: vi.fn(async ({ modelId }) => {
    calls.push(['runEngineBenchmark', { modelId, endpoint: state.endpoint }]);
    if (!state.endpoint) throw new Error('benchmark needs a running engine');
    return { measured: true, modelId, rtf: 0.42 };
  }),
  cancelEngineBenchmark: vi.fn(async (modelId) => ({ cancelled: true, stopped: false, modelId })),
  guardrailReport: vi.fn(() => ({ status: state.guardStatus, limits: {}, lastMessage: '' })),
  settleTeardown: vi.fn(async () => {}),
  settleHistoryRecording: vi.fn(async () => {}),
  engineEndpointForRequest: vi.fn(() => state.endpoint),
  hasWhisperBinary: vi.fn(() => true),
  getEngineLaunchToken: vi.fn(() => state.launchToken),
  resolveSpeechLanguage: vi.fn((value) => {
    if (typeof value !== 'string' || !value.trim() || /^auto$/i.test(value.trim())) return null;
    const raw = value.trim();
    return raw.length <= 35 && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(raw) ? raw : null;
  }),
}));

vi.mock('../../main/speechDownloader.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createModelInstallManager: vi.fn(() => ({
      modelsDir: globalThis.__ROUND2_USER_DATA__,
      install: vi.fn(async (model) => {
        calls.push(['installer.install', model.id]);
        return { ok: true, modelId: model.id };
      }),
      cancel: vi.fn(async (taskId) => {
        calls.push(['installer.cancel', taskId]);
        return { ok: true, cancelled: true, taskId };
      }),
      verify: vi.fn(async (model) => ({ ok: true, modelId: model.id, verified: true })),
      snapshot: vi.fn(() => ({
        modelsDir: globalThis.__ROUND2_USER_DATA__,
        installed: state.installedModels,
        partials: [],
        activeDownloads: state.activeDownloads,
      })),
    })),
  };
});

vi.mock('../../main/speechEngineInstaller.js', () => {
  const ENGINE_RELEASE = { version: 'b5454', assetKey: 'linux-x64' };
  return {
    ENGINE_RELEASE,
    engineAssetFor: vi.fn(() => ({ key: 'linux-x64' })),
    hasEngineBinary: vi.fn(() => state.hasEngineBinary),
    readEngineManifest: vi.fn(() => state.manifest),
    selectEngineAsset: vi.fn(() => state.selection),
    installEngineBinary: vi.fn(async () => {
      calls.push(['installEngineBinary']);
      return { ok: true, version: ENGINE_RELEASE.version, backend: 'cpu' };
    }),
  };
});

vi.mock('../../main/speechEngineDiagnostics.js', () => ({
  probeEngineBinary: vi.fn(async () => ({
    ok: state.probeOk,
    code: state.probeCode,
    message: state.probeOk ? 'ok' : 'broken engine binary',
  })),
  probeEngineBinaryCached: vi.fn(async () => ({ ok: state.probeOk, code: state.probeCode })),
  clearProbeCache: vi.fn(() => calls.push(['clearProbeCache'])),
}));

vi.mock('../../main/speechErase.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    removePathStep: vi.fn(async (step) => {
      calls.push(['removePathStep', step.id]);
      return { id: step.id, ok: true, removed: true, bytes: 0 };
    }),
  };
});

vi.mock('../../speech-engine/autoModel.js', () => ({
  runAutoModelSelection: vi.fn(() => {
    calls.push(['runAutoModelSelection']);
    if (!gates.autoSelect) return Promise.resolve({ ok: true, results: [], decision: null });
    return gates.autoSelect.promise;
  }),
}));

import { registerSpeechIpc } from '../../main/speechIpc.js';
import { installEngineBinary } from '../../main/speechEngineInstaller.js';
import { startSpeechEngine } from '../../main/speechEngine.js';

const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lyric-round2-'));
const CLIP = { pcm: Buffer.alloc(3200), transcript: 'a hand verified reference sentence', sampleRate: 16000 };
const CONFIGURED_TOKEN = 'e'.repeat(64);

let registered;
const cloudKeyStore = {
  async read(provider) { return state.cloudKeys.get(provider) ?? null; },
  async has(provider) { return Boolean(state.cloudKeys.get(provider)); },
  async save(key, provider) { state.cloudKeys.set(provider, key); },
  async clear(provider) {
    if (gates.erase) await gates.erase.promise;
    if (state.failClear) throw new Error('keychain locked');
    state.cloudKeys.delete(provider);
  },
};

const resetSupervisor = () => {
  state.endpoint = null;
  state.running = false;
  state.benchmarkOnly = false;
  state.launchToken = 'A'.repeat(64);
  state.startResult = null;
  state.guardStatus = 'ok';
  state.probeOk = true;
  state.probeCode = 'ok';
  state.hasEngineBinary = true;
  state.manifest = null;
  state.installedModels = [{ id: 'tiny.en' }];
  state.activeDownloads = [];
  state.failClear = false;
  calls.length = 0;
};

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

beforeAll(() => {
  globalThis.__ROUND2_USER_DATA__ = USER_DATA;
  registered = registerSpeechIpc({
    getMainWindow: () => null,
    endpoint: 'http://127.0.0.1:4731',
    engineToken: CONFIGURED_TOKEN,
    modelsDir: path.join(USER_DATA, 'models'),
    historyDir: path.join(USER_DATA, 'history'),
    cloudKeyStore,
  });
});

describe('Round 2 — token ownership', () => {
  it('endpoint mode preserves the configured engineToken', async () => {
    resetSupervisor();
    const reply = await ipcHandles['speech:start'](null, { enabled: true, where: 'local' });
    expect(reply.ok).toBe(true);
    expect(startSpeechEngine).toHaveBeenCalledWith(
      expect.objectContaining({ engineToken: CONFIGURED_TOKEN })
    );
    expect(reply.engine.token).toBe(state.launchToken);
    await ipcHandles['speech:stop'](null);
  });

  it('already-running returns the supervisor ACTIVE token, never a fresh mint', async () => {
    resetSupervisor();
    const ACTIVE = 'F'.repeat(64);
    state.startResult = { ok: true, reason: 'already-running', engineToken: ACTIVE };
    const reply = await ipcHandles['speech:start'](null, { enabled: true, where: 'local' });
    expect(reply.ok).toBe(true);
    expect(reply.reason).toBe('already-running');
    expect(reply.engine.token).toBe(ACTIVE);
    state.startResult = null;
  });
});

describe('Round 2 — manual benchmark lifecycle', () => {
  it('starts a benchmark-only engine, measures, and releases it in finally', async () => {
    resetSupervisor();
    const reply = await ipcHandles['speech:benchmark'](null, { modelId: 'tiny.en' });
    expect(reply).toMatchObject({ ok: true, measured: true, modelId: 'tiny.en' });
    expect(startSpeechEngine).toHaveBeenCalledWith(
      expect.objectContaining({ benchmarkOnly: true, historyless: true })
    );
    expect(calls.some(([name]) => name === 'runEngineBenchmark')).toBe(true);
    expect(calls.some(([name]) => name === 'stopSpeechEngine')).toBe(true);
    expect(state.running).toBe(false);
  });

  it('still refuses when a non-benchmark live sermon session owns the engine', async () => {
    resetSupervisor();
    state.endpoint = 'http://127.0.0.1:4731';
    state.running = true;
    state.benchmarkOnly = false;
    expect(await ipcHandles['speech:benchmark'](null, { modelId: 'tiny.en' })).toMatchObject({
      ok: false,
      code: 'session-active',
    });
    expect(calls.some(([name]) => name === 'startSpeechEngine')).toBe(false);
  });
});

describe('Round 2 — history privacy and live session', () => {
  it('Test Mode starts historyless so canned text never reaches the archive', async () => {
    resetSupervisor();
    const reply = await ipcHandles['speech:start'](null, {
      enabled: true,
      engineMode: 'test',
      modelId: 'tiny.en',
    });
    expect(reply.ok).toBe(true);
    expect(startSpeechEngine).toHaveBeenCalledWith(
      expect.objectContaining({ historyless: true, historyEnabled: false, engineKind: 'fake' })
    );
    await ipcHandles['speech:stop'](null);
  });

  it('allows op:event while live with redacted string fields, but blocks transcript writes and erase', async () => {
    resetSupervisor();
    // The prior Test Mode session left history explicitly disabled; only a
    // history-enabled start restores writes (stop never re-enables them).
    await ipcHandles['speech:start'](null, { enabled: true, engineMode: 'prod', historyEnabled: true });
    await ipcHandles['speech:stop'](null);
    resetSupervisor();
    const begun = await ipcHandles['speech:history:append'](null, {
      op: 'begin',
      session: { sessionId: 'round2-live', startedAt: 1000 },
    });
    expect(begun.ok).toBe(true);

    state.endpoint = 'http://127.0.0.1:4731';
    state.running = true;
    state.benchmarkOnly = false;

    const event = await ipcHandles['speech:history:append'](null, {
      op: 'event',
      sessionId: 'round2-live',
      event: {
        type: 'vad',
        reference: 'john.smith@church.org',
        action: 'call 555-123-4567',
        lane: 'local',
        detector: 'silero',
        code: 'ok',
      },
    });
    expect(event.ok).toBe(true);

    const one = await ipcHandles['speech:history:get'](null, { sessionId: 'round2-live' });
    const stored = one.session.events.at(-1);
    expect(stored.reference).toBe('[email removed]');
    expect(stored.action).toContain('[phone removed]');
    expect(stored.detector).toBe('silero');

    expect(await ipcHandles['speech:history:append'](null, {
      op: 'segment',
      sessionId: 'round2-live',
      segment: { text: 'fabricated' },
    })).toMatchObject({ ok: false, code: 'history-session-active' });
    expect(await ipcHandles['speech:history:append'](null, {
      op: 'end',
      sessionId: 'round2-live',
    })).toMatchObject({ ok: false, code: 'history-session-active' });
    expect(await ipcHandles['speech:history:erase'](null)).toMatchObject({
      ok: false,
      code: 'history-session-active',
    });

    state.endpoint = null;
    state.running = false;
    await ipcHandles['speech:history:erase'](null);
  });
});

describe('Round 2 — consent and install repair', () => {
  it('key:clear revokes consent and never claims configured:false on a keytar failure', async () => {
    resetSupervisor();
    state.cloudKeys.set('openai', 'sk-test-key');
    expect(await ipcHandles['speech:cloud:consent'](null, { provider: 'openai', granted: true }))
      .toMatchObject({ ok: true, granted: true });

    state.failClear = true;
    const failed = await ipcHandles['speech:cloud:key:clear'](null, { provider: 'openai' });
    expect(failed).toMatchObject({ ok: false, code: 'cloud-key-clear-failed', configured: true });

    const cloudStart = await ipcHandles['speech:start'](null, {
      enabled: true,
      where: 'cloud',
      cloudProviderId: 'openai',
      engineMode: 'prod',
    });
    expect(cloudStart).toMatchObject({ ok: false, reason: 'cloud-egress-required' });

    state.failClear = false;
    expect(await ipcHandles['speech:cloud:key:clear'](null, { provider: 'openai' }))
      .toMatchObject({ ok: true, configured: false });
  });

  it('install-engine forces a reinstall when the binary fails its self-test probe', async () => {
    resetSupervisor();
    state.probeOk = false;
    state.probeCode = 'missing-vc-runtime';
    state.manifest = {
      backend: 'cpu',
      version: 'b5454',
      assetKey: 'linux-x64',
    };
    const reply = await ipcHandles['speech:install-engine'](null, { replace: true });
    expect(reply.ok).toBe(true);
    expect(reply.alreadyInstalled).not.toBe(true);
    expect(installEngineBinary).toHaveBeenCalledTimes(1);
  });

  it('speech:install refuses during an erase while setupLocked is held and cancels active downloads', async () => {
    resetSupervisor();
    state.activeDownloads = [{ taskId: 'tiny.en', modelId: 'tiny.en' }];
    gates.erase = deferred();
    const erasing = ipcHandles['speech:uninstall'](null, { confirm: true });
    // Wait until the erase holds setupLocked and is inside cloud key clearing.
    await vi.waitFor(() => expect(calls.some(([name]) => name === 'installer.cancel')).toBe(true));
    expect(calls.some(([name, arg]) => name === 'installer.cancel' && arg === 'tiny.en')).toBe(true);

    expect(await ipcHandles['speech:install'](null, { modelId: 'tiny.en' })).toMatchObject({
      ok: false,
      code: 'setup-busy',
    });
    expect(calls.some(([name]) => name === 'installer.install')).toBe(false);

    gates.erase.resolve();
    const result = await erasing;
    expect(result.confirm).toBe(true);
    gates.erase = null;
  });
});

describe('Round 2 — quit during auto-selection', () => {
  it('allows stop("quit") while autoSelectRunning but refuses a renderer stop', async () => {
    resetSupervisor();
    state.installedModels = [{ id: 'tiny.en' }];
    gates.autoSelect = deferred();
    const matrix = ipcHandles['speech:auto-select-model'](null, { clip: CLIP, providerId: 'whispercpp' });
    await vi.waitFor(() => expect(calls.some(([name]) => name === 'runAutoModelSelection')).toBe(true));

    expect(await ipcHandles['speech:stop'](null)).toMatchObject({
      ok: false,
      reason: 'auto-select-in-progress',
    });
    expect(await registered.stop('quit')).toMatchObject({ ok: true });

    gates.autoSelect.resolve({ ok: true, results: [], decision: null });
    await matrix;
    gates.autoSelect = null;
  });
});
