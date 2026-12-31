// @vitest-environment node
/**
 * tests/speech/speechIpcRound3.test.js — Round 3 IPC regressions with a
 * controllable supervisor seam (no fork, no downloads, no GPU):
 *
 *   - renderer `benchmarkOnly` cannot bypass the setup lock during auto-select;
 *   - `stop('quit')` cancels the matrix and no later startModel forks;
 *   - erase gates install, install-engine, setup-lock release and start
 *     unconditionally, and cancels an in-flight matrix before deleting files;
 *   - op:'event' redacts every allowed string field;
 *   - the non-Windows OS on-device refusal points to cloud/network/Practice.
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
    guardStatus: 'ok',
    probeOk: true,
    hasEngineBinary: false,
    installedModels: [],
    activeDownloads: [],
    cloudKeys: new Map(),
  };
  return { ipcHandles, state, calls, gates };
});

vi.mock('electron', () => ({
  app: { getPath: () => globalThis.__ROUND3_USER_DATA__ },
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
  hasWhisperBinary: vi.fn(() => true),
  getEngineLaunchToken: vi.fn(() => 'd'.repeat(64)),
  resolveSpeechLanguage: vi.fn(() => null),
}));

vi.mock('../../main/speechDownloader.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createModelInstallManager: vi.fn(() => ({
      modelsDir: globalThis.__ROUND3_USER_DATA__,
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
        modelsDir: globalThis.__ROUND3_USER_DATA__,
        installed: state.installedModels,
        partials: [],
        activeDownloads: state.activeDownloads,
      })),
    })),
  };
});

vi.mock('../../main/speechEngineInstaller.js', () => ({
  ENGINE_RELEASE: { version: 'b5454', assetKey: 'linux-x64' },
  engineAssetFor: vi.fn(() => ({ key: 'linux-x64' })),
  hasEngineBinary: vi.fn(() => state.hasEngineBinary),
  readEngineManifest: vi.fn(() => null),
  selectEngineAsset: vi.fn(() => ({ backend: 'cpu', assetKey: 'linux-x64' })),
  installEngineBinary: vi.fn(async () => {
    calls.push(['installEngineBinary']);
    return { ok: true, version: 'b5454', backend: 'cpu' };
  }),
}));

vi.mock('../../main/speechEngineDiagnostics.js', () => ({
  probeEngineBinary: vi.fn(async () => ({ ok: true, code: 'ok', message: 'ok' })),
  probeEngineBinaryCached: vi.fn(async () => ({ ok: true, code: 'ok' })),
  clearProbeCache: vi.fn(),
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
  runAutoModelSelection: vi.fn(async (args) => {
    calls.push(['runAutoModelSelection']);
    if (gates.matrix) return gates.matrix.promise;
    const { verifyModel, startModel, benchmarkModel, stopModel } = args;
    const results = [];
    for (const model of state.installedModels) {
      await verifyModel(model.id);
      await stopModel();
      const started = await startModel(model.id);
      if (!started.ok) continue;
      const row = await benchmarkModel(model.id);
      results.push({ ...row, modelId: model.id });
      await stopModel();
    }
    await stopModel();
    return { ok: true, results, decision: { modelId: results[0]?.modelId ?? null }, verified: [], rejected: [] };
  }),
}));

import { registerSpeechIpc } from '../../main/speechIpc.js';
import { installEngineBinary } from '../../main/speechEngineInstaller.js';
import { startSpeechEngine } from '../../main/speechEngine.js';

const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lyric-round3-ipc-'));
const CLIP = { pcm: Buffer.alloc(3200), transcript: 'a hand verified reference sentence', sampleRate: 16000 };

let registered;
const cloudKeyStore = {
  async read(provider) { return state.cloudKeys.get(provider) ?? null; },
  async has(provider) { return Boolean(state.cloudKeys.get(provider)); },
  async save(key, provider) { state.cloudKeys.set(provider, key); },
  async clear(provider) {
    if (gates.erase) await gates.erase.promise;
    state.cloudKeys.delete(provider);
  },
};

const resetState = () => {
  vi.clearAllMocks();
  state.endpoint = null;
  state.running = false;
  state.benchmarkOnly = false;
  state.guardStatus = 'ok';
  state.probeOk = true;
  state.hasEngineBinary = false;
  state.installedModels = [{ id: 'tiny.en' }];
  state.activeDownloads = [];
  calls.length = 0;
  gates.matrix = null;
  gates.erase = null;
};

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

beforeAll(() => {
  globalThis.__ROUND3_USER_DATA__ = USER_DATA;
  registered = registerSpeechIpc({
    getMainWindow: () => null,
    modelsDir: path.join(USER_DATA, 'models'),
    historyDir: path.join(USER_DATA, 'history'),
    cloudKeyStore,
  });
});

describe('Round 3 — renderer cannot hijack the setup-lock benchmark boundary', () => {
  it('refuses renderer benchmarkOnly during auto-select while internal startModel passes', async () => {
    resetState();
    await ipcHandles['speech:setup-lock'](null, { locked: true });
    const matrixGate = deferred();
    gates.matrix = matrixGate;
    const matrix = ipcHandles['speech:auto-select-model'](null, { clip: CLIP, fromSetup: true });
    await vi.waitFor(() => expect(calls.some(([name]) => name === 'runAutoModelSelection')).toBe(true));

    const hijack = await ipcHandles['speech:start'](null, {
      enabled: true,
      modelId: 'tiny.en',
      benchmarkOnly: true,
    });
    expect(hijack).toMatchObject({ ok: false, reason: 'setup-busy' });
    expect(startSpeechEngine).not.toHaveBeenCalled();

    // Release the gate with a real main-owned matrix callback sequence.
    matrixGate.resolve({
      ok: true,
      results: [],
      decision: null,
      verified: [],
      rejected: [],
    });
    await matrix;
    await ipcHandles['speech:setup-lock'](null, { locked: false });
  });

  it('passes internalBenchmark:true into the matrix startModel fork', async () => {
    resetState();
    const matrix = await ipcHandles['speech:auto-select-model'](null, { clip: CLIP });
    expect(matrix.ok).toBe(true);
    const startCall = calls.find(([name, options]) => name === 'startSpeechEngine');
    expect(startCall).toBeDefined();
    expect(startCall[1]).toMatchObject({ benchmarkOnly: true, historyless: true, modelId: 'tiny.en' });
  });
});

describe('Round 3 — quit cancels the matrix with zero later starts', () => {
  it('aborts before any startModel fork and awaits final cleanup', async () => {
    resetState();
    const matrixGate = deferred();
    gates.matrix = matrixGate;
    const matrix = ipcHandles['speech:auto-select-model'](null, { clip: CLIP });
    await vi.waitFor(() => expect(calls.some(([name]) => name === 'runAutoModelSelection')).toBe(true));

    expect(await registered.stop('quit')).toMatchObject({ ok: true });
    const matrixArgs = vi.mocked(await import('../../speech-engine/autoModel.js')).runAutoModelSelection.mock.calls.at(-1)[0];
    // Simulate the orchestrator resuming its loop after quit.
    matrixGate.resolve(
      (async () => {
        await expect(matrixArgs.verifyModel('tiny.en')).rejects.toMatchObject({ code: 'auto-select-aborted' });
        await expect(matrixArgs.startModel('tiny.en')).rejects.toMatchObject({ code: 'auto-select-aborted' });
        await matrixArgs.stopModel();
        return { ok: true, results: [], decision: null, verified: [], rejected: [] };
      })()
    );
    expect(await matrix).toMatchObject({ ok: false, code: 'auto-select-aborted' });
    expect(startSpeechEngine).not.toHaveBeenCalled();
    expect(calls.filter(([name]) => name === 'stopSpeechEngine').length).toBeGreaterThanOrEqual(2);
  });
});

describe('Round 3 — erase is absolute', () => {
  it('blocks install, install-engine, setup-lock release and start during erase', async () => {
    resetState();
    state.activeDownloads = [{ taskId: 'tiny.en', modelId: 'tiny.en' }];
    gates.erase = deferred();
    const erasing = ipcHandles['speech:uninstall'](null, { confirm: true });
    await vi.waitFor(() => expect(calls.some(([name]) => name === 'installer.cancel')).toBe(true));

    expect(await ipcHandles['speech:install'](null, { modelId: 'tiny.en' })).toMatchObject({
      ok: false,
      code: 'setup-busy',
    });
    expect(await ipcHandles['speech:install-engine'](null, {})).toMatchObject({
      ok: false,
      code: 'setup-busy',
    });
    expect(await ipcHandles['speech:setup-lock'](null, { locked: false })).toMatchObject({
      ok: false,
      code: 'setup-busy',
    });
    expect(await ipcHandles['speech:start'](null, { enabled: true })).toMatchObject({
      ok: false,
      reason: 'setup-busy',
    });
    expect(installEngineBinary).not.toHaveBeenCalled();
    expect(startSpeechEngine).not.toHaveBeenCalled();

    gates.erase.resolve();
    expect((await erasing).confirm).toBe(true);
  });

  it('cancels an in-flight matrix before confirmed uninstall deletes files', async () => {
    resetState();
    state.activeDownloads = [{ taskId: 'tiny.en', modelId: 'tiny.en' }];
    const matrixGate = deferred();
    gates.matrix = matrixGate;
    const matrix = ipcHandles['speech:auto-select-model'](null, { clip: CLIP });
    await vi.waitFor(() => expect(calls.some(([name]) => name === 'runAutoModelSelection')).toBe(true));

    const erasing = ipcHandles['speech:uninstall'](null, { confirm: true });
    await vi.waitFor(async () => {
      expect(await ipcHandles['speech:setup-lock'](null, { locked: false })).toMatchObject({
        ok: false,
        code: 'setup-busy',
      });
    });
    const matrixArgs = vi.mocked(await import('../../speech-engine/autoModel.js')).runAutoModelSelection.mock.calls.at(-1)[0];
    // The erase aborts the matrix synchronously; when it resumes, no
    // startModel callback may fork a benchmark engine.
    let abortedCode = null;
    matrixGate.resolve(
      (async () => {
        try {
          await matrixArgs.startModel('tiny.en');
        } catch (error) {
          abortedCode = error?.code;
        }
        return { ok: true, results: [], decision: null, verified: [], rejected: [] };
      })()
    );
    expect(await matrix).toMatchObject({ ok: false, code: 'auto-select-aborted' });
    expect(abortedCode).toBe('auto-select-aborted');
    expect(startSpeechEngine).not.toHaveBeenCalled();
    expect(await erasing).toMatchObject({ ok: true, confirm: true });
    expect(calls.some(([name]) => name === 'installer.cancel')).toBe(true);
  });
});

describe('Round 3 — history event redaction and refusal copy', () => {
  it('redacts every allowed string field of op:event, including type/modelId/providerId', async () => {
    resetState();
    const begun = await ipcHandles['speech:history:append'](null, {
      op: 'begin',
      session: { sessionId: 'round3-redaction', startedAt: 1000 },
    });
    expect(begun.ok).toBe(true);

    const event = await ipcHandles['speech:history:append'](null, {
      op: 'event',
      sessionId: 'round3-redaction',
      event: {
        type: 'call 555-123-4567',
        modelId: 'john.smith@church.org',
        providerId: '123-45-6789',
        reference: '42 Maple Street',
        atMs: 5000,
      },
    });
    expect(event.ok).toBe(true);
    const stored = (await ipcHandles['speech:history:get'](null, { sessionId: 'round3-redaction' })).session.events.at(-1);
    expect(stored.type).toBe('call [phone removed]');
    expect(stored.modelId).toBe('[email removed]');
    expect(stored.providerId).toBe('[id removed]');
    expect(stored.reference).toBe('[address removed]');
    expect(stored.atMs).toBe(5000);
    await ipcHandles['speech:history:erase'](null);
  });

  it.runIf(process.platform !== 'win32')('macOS/Linux OS on-device refusal points to cloud, network, or Practice', async () => {
    resetState();
    const reply = await ipcHandles['speech:start'](null, {
      enabled: true,
      engineMode: 'prod',
      providerId: 'osondevice',
      where: 'local',
    });
    expect(reply).toMatchObject({ ok: false, reason: 'os-device-unavailable' });
    expect(reply.error.message).toMatch(/cloud/i);
    expect(reply.error.message).toMatch(/network/i);
    expect(reply.error.message).toMatch(/Practice/i);
    expect(reply.error.message).not.toMatch(/whisper\.cpp/i);
  });
});
