// @vitest-environment node
/**
 * tests/speech/speechIpcRound4.test.js — Round 4 IPC race, privacy, and error
 * payload regressions with controllable supervisor/installer seams:
 *
 *   - erase aborts and awaits an in-flight engine install before deleting;
 *   - confirmed erases are serialized (no priorLock restore race);
 *   - `fromSetup:true` auto-select is rejected during erase;
 *   - setup-lock {locked:true} is rejected during erase and the erase finally
 *     clears any setup-lock timer;
 *   - stop() preserves an explicit historyEnabled:false;
 *   - internal benchmark start explicitly disables history;
 *   - runtimeUrl survives probe failures on both start and selftest;
 *   - macOS engine-not-installed refusal points to Cloud/Network/Practice;
 *   - engine install progress carries a protocol-required taskId.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const { ipcHandles, relayed, state, calls, gates } = vi.hoisted(() => {
  const ipcHandles = {};
  const relayed = [];
  const calls = [];
  const gates = {};
  const state = {
    endpoint: null,
    running: false,
    benchmarkOnly: false,
    guardStatus: 'ok',
    hasEngineBinary: false,
    installedModels: [{ id: 'tiny.en' }],
    activeDownloads: [],
    cloudKeys: new Map(),
    probeOk: true,
    asset: { key: 'win32-x64' },
  };
  return { ipcHandles, relayed, state, calls, gates };
});

vi.mock('electron', () => ({
  app: { getPath: () => globalThis.__ROUND4_USER_DATA__ },
  ipcMain: { handle: (channel, handler) => { ipcHandles[channel] = handler; } },
  BrowserWindow: { fromWebContents: () => null },
}));

vi.mock('../../main/speechEngine.js', () => ({
  startSpeechEngine: vi.fn(async (options) => {
    calls.push(['startSpeechEngine', options]);
    state.endpoint = 'http://127.0.0.1:4731';
    state.running = true;
    state.benchmarkOnly = options.benchmarkOnly === true;
    return {
      ok: true,
      reason: 'healthy',
      mode: 'package',
      health: { model: options.modelId ?? 'tiny.en', backend: 'whispercpp' },
    };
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
  resolveEngineDiscovery: vi.fn(() => ({ mode: 'package', endpoint: null, entry: null, reason: 'co-located-package' })),
  runEngineBenchmark: vi.fn(async ({ modelId }) => {
    calls.push(['runEngineBenchmark', modelId]);
    return { measured: true, modelId, rtf: 0.4 };
  }),
  cancelEngineBenchmark: vi.fn(async (modelId) => ({ cancelled: true, stopped: false, modelId })),
  guardrailReport: vi.fn(() => ({ status: state.guardStatus, limits: {}, lastMessage: '' })),
  settleTeardown: vi.fn(async () => {}),
  settleHistoryRecording: vi.fn(async () => {}),
  engineEndpointForRequest: vi.fn(() => state.endpoint),
  hasWhisperBinary: vi.fn(() => state.hasEngineBinary),
  getEngineLaunchToken: vi.fn(() => 'd'.repeat(64)),
  resolveSpeechLanguage: vi.fn(() => null),
}));

vi.mock('../../main/speechDownloader.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createModelInstallManager: vi.fn(() => ({
      modelsDir: globalThis.__ROUND4_USER_DATA__,
      install: vi.fn(async (model) => ({ ok: true, modelId: model.id })),
      cancel: vi.fn(async (taskId) => {
        calls.push(['installer.cancel', taskId]);
        if (gates.onCancel) await gates.onCancel(taskId);
        return { ok: true, cancelled: true, taskId };
      }),
      verify: vi.fn(async (model) => {
        if (gates.verifyThrow) throw gates.verifyThrow;
        return { ok: true, modelId: model.id, verified: true };
      }),
      snapshot: vi.fn(() => ({
        modelsDir: globalThis.__ROUND4_USER_DATA__,
        installed: state.installedModels,
        partials: [],
        activeDownloads: state.activeDownloads,
      })),
    })),
  };
});

vi.mock('../../main/speechEngineInstaller.js', () => ({
  ENGINE_RELEASE: { version: 'b5454', assetKey: 'win32-x64' },
  engineAssetFor: vi.fn(() => state.asset),
  hasEngineBinary: vi.fn(() => state.hasEngineBinary),
  readEngineManifest: vi.fn(() => null),
  selectEngineAsset: vi.fn(() => ({ backend: 'cpu', assetKey: 'win32-x64' })),
  installEngineBinary: vi.fn(async (options) => {
    calls.push(['installEngineBinary', Boolean(options.signal)]);
    const signal = options.signal;
    if (signal?.aborted) return { ok: false, code: 'download-cancelled', message: 'cancelled' };
    signal?.addEventListener?.('abort', () => {
      calls.push(['installEngineBinary.aborted']);
    });
    if (gates.install) await gates.install.promise;
    options.onProgress?.({ receivedBytes: 100, totalBytes: 100, mbps: 1.0 });
    if (signal?.aborted) return { ok: false, code: 'download-cancelled', message: 'cancelled' };
    return { ok: true, version: 'b5454', backend: 'cpu' };
  }),
}));

vi.mock('../../main/speechEngineDiagnostics.js', () => ({
  probeEngineBinary: vi.fn(async () => (state.probeOk
    ? { ok: true, code: 'ok', message: 'ok' }
    : {
        ok: false,
        code: 'missing-vc-runtime',
        message: 'Missing VC runtime',
        runtimeUrl: 'https://aka.ms/vs/17/release/vc_redist.x64.exe',
      })),
  probeEngineBinaryCached: vi.fn(async () => (state.probeOk
    ? { ok: true, code: 'ok' }
    : {
        ok: false,
        code: 'missing-vc-runtime',
        message: 'Missing VC runtime',
        runtimeUrl: 'https://aka.ms/vs/17/release/vc_redist.x64.exe',
      })),
  clearProbeCache: vi.fn(),
}));

vi.mock('../../main/speechErase.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    removePathStep: vi.fn(async (step) => {
      calls.push(['removePathStep', step.id]);
      await fsp.rm(step.target, { recursive: true, force: true });
      return { id: step.id, ok: true, removed: true, bytes: 0 };
    }),
  };
});

vi.mock('../../speech-engine/autoModel.js', () => ({
  runAutoModelSelection: vi.fn(async () => ({ ok: true, results: [], decision: null, verified: [], rejected: [] })),
}));

vi.mock('../../main/diagnosticsLog.js', () => ({
  diagMain: vi.fn(),
}));

import { registerSpeechIpc } from '../../main/speechIpc.js';
import { installEngineBinary } from '../../main/speechEngineInstaller.js';
import { probeEngineBinaryCached } from '../../main/speechEngineDiagnostics.js';
import { createModelInstallManager } from '../../main/speechDownloader.js';

const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lyric-round4-ipc-'));
const CLIP = { pcm: Buffer.alloc(3200), transcript: 'a hand verified reference sentence', sampleRate: 16000 };

const cloudKeyStore = {
  async read(provider) { return state.cloudKeys.get(provider) ?? null; },
  async has(provider) { return Boolean(state.cloudKeys.get(provider)); },
  async save(key, provider) {
    calls.push(['cloudKeyStore.save', provider]);
    if (gates.saveKey) await gates.saveKey.promise;
    state.cloudKeys.set(provider, key);
  },
  async clear(provider) {
    calls.push(['cloudKeyStore.clear', provider]);
    if (gates.erase) await gates.erase.promise;
    state.cloudKeys.delete(provider);
  },
};

const seedEngineFiles = () => {
  const binDir = path.join(USER_DATA, 'speech-engine', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'whisper-cli'), 'stub engine');
};

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

const resetState = () => {
  vi.clearAllMocks();
  relayed.length = 0;
  calls.length = 0;
  gates.install = null;
  gates.erase = null;
  state.endpoint = null;
  state.running = false;
  state.benchmarkOnly = false;
  state.guardStatus = 'ok';
  state.probeOk = true;
  state.hasEngineBinary = false;
  state.asset = { key: 'win32-x64' };
  state.installedModels = [{ id: 'tiny.en' }];
  state.activeDownloads = [];
};

const broadcasts = (channel) =>
  relayed.filter((entry) => entry.channel === channel).map((entry) => entry.payload);

beforeAll(() => {
  globalThis.__ROUND4_USER_DATA__ = USER_DATA;
  registerSpeechIpc({
    getMainWindow: () => ({
      isDestroyed: () => false,
      webContents: { send: (channel, payload) => relayed.push({ channel, payload }) },
    }),
    modelsDir: path.join(USER_DATA, 'models'),
    historyDir: path.join(USER_DATA, 'history'),
    cloudKeyStore,
  });
});

describe('Round 4 — erase vs in-flight engine install', () => {
  it('aborts and awaits installEngineBinary before deleting files, and includes taskId on progress', async () => {
    resetState();
    seedEngineFiles();
    const installGate = deferred();
    gates.install = installGate;
    const installing = ipcHandles['speech:install-engine'](null, {});
    await vi.waitFor(() => expect(installEngineBinary).toHaveBeenCalledTimes(1));
    expect(installEngineBinary.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);

    const erasing = ipcHandles['speech:uninstall'](null, { confirm: true });
    await vi.waitFor(() => expect(calls.some(([name]) => name === 'installEngineBinary.aborted')).toBe(true));
    expect(calls.filter(([name]) => name === 'removePathStep').length).toBe(0);

    installGate.resolve();
    const installResult = await installing;
    expect(installResult).toMatchObject({ ok: false, code: 'download-cancelled' });
    expect(await erasing).toMatchObject({ ok: true, confirm: true });
    expect(calls.filter(([name]) => name === 'removePathStep').length).toBeGreaterThan(0);
    expect(broadcasts('speech:progress')).toEqual([
      expect.objectContaining({ kind: 'engine', taskId: 'engine-binary', receivedBytes: 100 }),
    ]);
  });

  it('removes engine files recreated by a cancelling install before reporting success', async () => {
    resetState();
    seedEngineFiles();
    const binaryPath = path.join(USER_DATA, 'speech-engine', 'bin', 'whisper-cli');
    const installGate = deferred();
    vi.mocked(installEngineBinary).mockImplementationOnce(async (options) => {
      calls.push(['installEngineBinary', Boolean(options.signal)]);
      options.signal?.addEventListener?.('abort', () => {
        calls.push(['installEngineBinary.aborted']);
        // A misbehaving installer writes a fresh binary even after abort.
        fs.writeFileSync(binaryPath, 'recreated after abort');
      });
      await installGate.promise;
      return { ok: false, code: 'download-cancelled', message: 'cancelled' };
    });

    const installing = ipcHandles['speech:install-engine'](null, {});
    await vi.waitFor(() => expect(installEngineBinary).toHaveBeenCalledTimes(1));
    const erasing = ipcHandles['speech:uninstall'](null, { confirm: true });
    await vi.waitFor(() => expect(calls.some(([name]) => name === 'installEngineBinary.aborted')).toBe(true));
    installGate.resolve();
    expect(await installing).toMatchObject({ ok: false, code: 'download-cancelled' });
    expect(await erasing).toMatchObject({ ok: true, confirm: true });
    expect(fs.existsSync(binaryPath)).toBe(false);
    expect(calls.filter(([name]) => name === 'removePathStep').length).toBeGreaterThan(0);
  });

  it('serializes concurrent confirmed erases without corrupting setupLocked', async () => {
    resetState();
    gates.erase = deferred();
    const first = ipcHandles['speech:uninstall'](null, { confirm: true });
    const second = ipcHandles['speech:uninstall'](null, { confirm: true });
    await vi.waitFor(() => expect(calls.filter(([name]) => name === 'cloudKeyStore.clear').length).toBe(1));
    // Both setup-lock directions are refused mid-erase.
    expect(await ipcHandles['speech:setup-lock'](null, { locked: true })).toMatchObject({
      ok: false, code: 'setup-busy',
    });
    expect(await ipcHandles['speech:setup-lock'](null, { locked: false })).toMatchObject({
      ok: false, code: 'setup-busy',
    });
    gates.erase.resolve();
    expect(await first).toMatchObject({ ok: true, confirm: true });
    await vi.waitFor(() => expect(calls.filter(([name]) => name === 'cloudKeyStore.clear').length).toBe(2));
    gates.erase = null;
    expect(await second).toMatchObject({ ok: true, confirm: true });
    // Lock is not left stuck: a fresh setup-lock acquisition succeeds.
    expect(await ipcHandles['speech:setup-lock'](null, { locked: true })).toEqual({ ok: true, locked: true });
    expect(await ipcHandles['speech:setup-lock'](null, { locked: false })).toEqual({ ok: true, locked: false });
  });

  it('rejects fromSetup:true auto-select during erase', async () => {
    resetState();
    gates.erase = deferred();
    const erasing = ipcHandles['speech:uninstall'](null, { confirm: true });
    await vi.waitFor(() => expect(calls.some(([name]) => name === 'cloudKeyStore.clear')).toBe(true));
    expect(await ipcHandles['speech:auto-select-model'](null, { clip: CLIP, fromSetup: true })).toMatchObject({
      ok: false, code: 'setup-busy',
    });
    gates.erase.resolve();
    expect(await erasing).toMatchObject({ ok: true });
  });

  it('re-arms setupLockTimer when restoring a held prior lock', async () => {
    resetState();
    vi.useFakeTimers();
    try {
      expect(await ipcHandles['speech:setup-lock'](null, { locked: true })).toEqual({ ok: true, locked: true });
      gates.erase = deferred();
      const erasing = ipcHandles['speech:uninstall'](null, { confirm: true });
      await vi.waitFor(() => expect(calls.filter(([name]) => name === 'cloudKeyStore.clear').length).toBe(1));
      gates.erase.resolve();
      await erasing;
      // Immediately after erase the prior lock is still held...
      expect(await ipcHandles['speech:start'](null, { enabled: true })).toMatchObject({
        ok: false, reason: 'setup-busy',
      });
      // ...and its renewed 2-minute crash-recovery belt still releases it.
      vi.advanceTimersByTime(2 * 60 * 1000 + 50);
      expect(await ipcHandles['speech:start'](null, { enabled: true })).not.toMatchObject({
        reason: 'setup-busy',
      });
    } finally {
      gates.erase = null;
      vi.useRealTimers();
    }
  });

  it('honors a deferred setup-lock release that arrived during erase', async () => {
    resetState();
    expect(await ipcHandles['speech:setup-lock'](null, { locked: true })).toEqual({ ok: true, locked: true });
    gates.erase = deferred();
    const erasing = ipcHandles['speech:uninstall'](null, { confirm: true });
    await vi.waitFor(() => expect(calls.filter(([name]) => name === 'cloudKeyStore.clear').length).toBe(1));
    expect(await ipcHandles['speech:setup-lock'](null, { locked: false })).toMatchObject({
      ok: false, code: 'setup-busy', deferred: true,
    });
    gates.erase.resolve();
    await erasing;
    gates.erase = null;
    expect(await ipcHandles['speech:start'](null, { enabled: true })).not.toMatchObject({
      reason: 'setup-busy',
    });
  });

  it('keeps erase waiting on the first install when a second overlapping install is rejected', async () => {
    resetState();
    gates.install = deferred();
    const first = ipcHandles['speech:install-engine'](null, {});
    await vi.waitFor(() => expect(calls.filter(([name]) => name === 'installEngineBinary').length).toBe(1));

    // Overlapping second install must be refused without clearing the first install's promise.
    const second = await ipcHandles['speech:install-engine'](null, {});
    expect(second).toMatchObject({ ok: false, code: 'setup-busy' });

    const erase = ipcHandles['speech:uninstall'](null, { confirm: true });
    let eraseDone = false;
    erase.then(() => { eraseDone = true; });
    await new Promise((r) => setTimeout(r, 25));
    expect(eraseDone).toBe(false);
    expect(calls.some(([name]) => name === 'cloudKeyStore.clear')).toBe(false);

    gates.install.resolve({ ok: false, code: 'download-cancelled', message: 'cancelled' });
    await first;
    expect(await erase).toMatchObject({ ok: true, confirm: true });
    gates.install = null;
  });

  it('fences an in-flight start when erase begins during binary probe', async () => {
    resetState();
    state.hasEngineBinary = true;
    const probeGate = deferred();
    vi.mocked(probeEngineBinaryCached).mockImplementationOnce(() => probeGate.promise);

    const startPromise = ipcHandles['speech:start'](null, { enabled: true, engineMode: 'prod' });
    await Promise.resolve();
    const erasePromise = ipcHandles['speech:uninstall'](null, { confirm: true });
    await new Promise((r) => setTimeout(r, 15));

    probeGate.resolve({ ok: true, code: 'ok', message: 'ok' });
    const startResult = await startPromise;
    expect(startResult).toMatchObject({ ok: false, reason: 'setup-busy' });
    expect(calls.some(([name]) => name === 'startSpeechEngine')).toBe(false);
    expect(await erasePromise).toMatchObject({ ok: true, confirm: true });
  });

  it('refuses history/select-model/selftest calls during erase', async () => {
    resetState();
    gates.erase = deferred();
    const erasing = ipcHandles['speech:uninstall'](null, { confirm: true });
    await vi.waitFor(() => expect(calls.filter(([name]) => name === 'cloudKeyStore.clear').length).toBe(1));

    expect(await ipcHandles['speech:history:export'](null, {})).toMatchObject({ ok: false, code: 'setup-busy' });
    expect(await ipcHandles['speech:history:append'](null, { op: 'event' })).toMatchObject({ ok: false, code: 'setup-busy' });
    expect(await ipcHandles['speech:history:erase'](null)).toMatchObject({ ok: false, code: 'setup-busy' });
    expect(await ipcHandles['speech:select-model'](null, { modelId: 'tiny.en' })).toMatchObject({ ok: false, code: 'setup-busy' });
    expect(await ipcHandles['speech:engine-selftest'](null)).toMatchObject({ ok: false, code: 'setup-busy' });
    expect(await ipcHandles['speech:cloud:key:set'](null, { provider: 'openai', key: 'sk-test' })).toMatchObject({ ok: false, code: 'setup-busy' });
    expect(await ipcHandles['speech:cloud:key:clear'](null, { provider: 'openai' })).toMatchObject({ ok: false, code: 'setup-busy' });
    expect(await ipcHandles['speech:cloud:consent'](null, { provider: 'openai', granted: true })).toMatchObject({ ok: false, code: 'setup-busy' });
    expect(await ipcHandles['speech:benchmark'](null, { modelId: 'tiny.en' })).toMatchObject({ ok: false, code: 'setup-busy' });

    gates.erase.resolve();
    await erasing;
    gates.erase = null;
  });

  it('awaits an in-flight cloud key save before erase clears keys', async () => {
    resetState();
    gates.saveKey = deferred();
    const savePromise = ipcHandles['speech:cloud:key:set'](null, { provider: 'openai', key: 'sk-race' });
    await vi.waitFor(() => expect(calls.filter(([name]) => name === 'cloudKeyStore.save').length).toBe(1));

    const erasePromise = ipcHandles['speech:uninstall'](null, { confirm: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some(([name]) => name === 'cloudKeyStore.clear')).toBe(false);

    gates.saveKey.resolve();
    expect(await savePromise).toMatchObject({ ok: true, configured: true });
    expect(await erasePromise).toMatchObject({ ok: true, confirm: true });
    expect(state.cloudKeys.has('openai')).toBe(false);
    gates.saveKey = null;
  });

  it('converts an unexpected verify throw during start() into a structured refusal without unhandledRejection', async () => {
    resetState();
    state.hasEngineBinary = true;
    state.installedModels = [{ id: 'tiny.en' }];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    gates.verifyThrow = new Error('boom');
    let result;
    try {
      result = await ipcHandles['speech:start'](null, { enabled: true, engineMode: 'prod', modelId: 'tiny.en' });
      await new Promise((r) => setImmediate(r));
    } finally {
      gates.verifyThrow = null;
      process.off('unhandledRejection', onUnhandled);
    }
    expect(result).toMatchObject({ ok: false, reason: 'model-verification-failed' });
    expect(unhandled).toEqual([]);
  });

  it('re-plans erase after quiescing so a model directory created late is still deleted', async () => {
    resetState();
    const modelsDir = path.join(globalThis.__ROUND4_USER_DATA__, 'speech-engine', 'models');
    fs.rmSync(modelsDir, { recursive: true, force: true });
    state.activeDownloads = [{ taskId: 'late-model' }];
    gates.onCancel = async () => {
      // Simulate a download flush writing into models/ while erase is quiescing.
      await fsp.mkdir(modelsDir, { recursive: true });
      await fsp.writeFile(path.join(modelsDir, 'late.bin.part'), 'partial');
    };
    const eraseRes = await ipcHandles['speech:uninstall'](null, { confirm: true });
    gates.onCancel = null;
    state.activeDownloads = [];
    expect(eraseRes).toMatchObject({ ok: true, confirm: true });
    expect(fs.existsSync(modelsDir)).toBe(false);
  });
});

describe('Round 4 — privacy and explicit error payloads', () => {
  it('preserves an explicit historyEnabled:false across stop()', async () => {
    resetState();
    state.hasEngineBinary = true;
    const started = await ipcHandles['speech:start'](null, { enabled: true, historyEnabled: false });
    expect(started.ok).toBe(true);
    expect(await ipcHandles['speech:stop']()).toMatchObject({ ok: true });
    expect(await ipcHandles['speech:history:export'](null, {})).toMatchObject({
      ok: false, code: 'history-disabled',
    });
    // A later start with history enabled restores it.
    await ipcHandles['speech:start'](null, { enabled: true, historyEnabled: true });
    expect(createModelInstallManager).toBeDefined();
    await ipcHandles['speech:stop']();
    expect(await ipcHandles['speech:history:export'](null, {})).toMatchObject({ ok: true });
  });

  it('keeps history explicitly disabled for an internal benchmark start without disabling user history', async () => {
    resetState();
    state.hasEngineBinary = true;
    state.installedModels = [{ id: 'tiny.en' }];
    const outcome = await ipcHandles['speech:benchmark'](null, { modelId: 'tiny.en' });
    expect(outcome.ok).toBe(true);
    const internal = calls.find(([name, options]) => name === 'startSpeechEngine' && options?.benchmarkOnly);
    expect(internal[1]).toMatchObject({ benchmarkOnly: true, historyless: true, historyEnabled: false });
    // Operator history remains usable after the internal benchmark cleans up.
    expect(await ipcHandles['speech:history:export'](null, {})).toMatchObject({ ok: true });
  });

  it('forwards runtimeUrl on both start probe failure and selftest failure', async () => {
    resetState();
    state.probeOk = false;
    state.hasEngineBinary = true;
    vi.mocked(probeEngineBinaryCached).mockResolvedValueOnce({
      ok: false,
      code: 'missing-vc-runtime',
      message: 'Missing VC runtime',
      runtimeUrl: 'https://aka.ms/vs/17/release/vc_redist.x64.exe',
    });
    const refused = await ipcHandles['speech:start'](null, { enabled: true, engineMode: 'prod' });
    expect(refused).toMatchObject({ ok: false, reason: 'engine-broken' });
    expect(refused.error.runtimeUrl).toBe('https://aka.ms/vs/17/release/vc_redist.x64.exe');
    expect(broadcasts('speech:error').at(-1)).toMatchObject({
      code: 'missing-vc-runtime',
      runtimeUrl: 'https://aka.ms/vs/17/release/vc_redist.x64.exe',
    });

    relayed.length = 0;
    const selftest = await ipcHandles['speech:engine-selftest'](null);
    expect(selftest.runtimeUrl).toBe('https://aka.ms/vs/17/release/vc_redist.x64.exe');
    expect(broadcasts('speech:error').at(-1)).toMatchObject({
      code: 'missing-vc-runtime',
      runtimeUrl: 'https://aka.ms/vs/17/release/vc_redist.x64.exe',
    });
  });

  it('points macOS operators to Cloud, Network, or Practice instead of a disabled install button', async () => {
    resetState();
    state.asset = null;
    const refused = await ipcHandles['speech:start'](null, {
      enabled: true,
      engineMode: 'prod',
      providerId: 'whispercpp',
      where: 'local',
    });
    expect(refused).toMatchObject({ ok: false, reason: 'engine-not-installed' });
    expect(refused.error.message).toMatch(/Cloud, Network, or Practice/i);
    expect(refused.error.message).toMatch(/disabled/i);
    expect(refused.error.message).not.toMatch(/click "Install speech engine"/i);

    // Windows/Linux with a published asset keeps the local-install copy.
    resetState();
    state.asset = { key: 'win32-x64' };
    const local = await ipcHandles['speech:start'](null, {
      enabled: true,
      engineMode: 'prod',
      providerId: 'whispercpp',
      where: 'local',
    });
    expect(local.error.message).toMatch(/Install speech engine/);
    expect(local.error.message).not.toMatch(/Cloud, Network, or Practice/i);
  });
});
