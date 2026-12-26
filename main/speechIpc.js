/**
 * main/speechIpc.js — Live Sermon Assist Phase 2: the renderer-facing IPC
 * surface for Sermon Assist.
 *
 * Mirrors the structure and idioms of preload.js (namespaced object, plain
 * channel strings) and keeps every Electron touchpoint in one file so
 * main/speechEngine.js stays electron-free and unit-testable.
 *
 * The channel inventory below IS the contract with the renderer; it is
 * pinned deliberately by tests/speech/invariants.test.js (invariant 4), so
 * adding or renaming a channel is a visible, reviewed diff in BOTH files.
 *
 * LIVE vs STUB (Phase 2):
 *   live  speech:start (local fork OR trusted-LAN remote engine), speech:stop,
 *         speech:get-state, speech:test-network, speech:install (the
 *         resumable model downloader in main/speechDownloader.js — progress
 *         streams on speech:progress and install state republishes on
 *         speech:install-state), speech:select-model (digest-verifies the
 *         installed file before it becomes the active model), and every
 *         event broadcast below whose source exists today (status, health,
 *         transcript relay, error, install-state).
 *   live  speech:benchmark (Phase 3) and speech:uninstall (Phase 6).
 *   stub  none. Both stubs returned a real, documented shape — { ok:false,
 *         code:'not-implemented', ... } — with validated argument shapes, so
 *         the phases that filled them in filled in behaviour rather than
 *         inventing channels.
 *   queued speech:progress is emitted by the downloader and by the benchmark.
 *
 * HISTORY (Decision D9, Phase 4): the six speech:history:* invokes below
 * are the transcript-history surface — list/get/search/export/erase for the
 * renderer. The WRITE path is the supervisor itself: every speech:start
 * forwards the shared history store (see `start` below), so the
 * supervisor's session recorder (main/speechEngine.js) writes the same
 * directory these handlers read; `append` keeps the path reachable and
 * testable directly.
 * Every history reply is built by main/speechHistory.js, whose summaries
 * carry NO segment text except where the renderer asked for it (get,
 * search excerpts).
 *
 * Hygiene (plan): never log or broadcast tokens, audio, sample values, or
 * transcript text. Engine messages are relayed whole (the renderer needs
 * the text) but logged by TYPE only. Download results are logged by CODE
 * with the catalog file name only — never absolute paths. History
 * operations are logged by COUNT, session id, and BYTE total only.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { app, ipcMain } from 'electron';
import {
  startSpeechEngine,
  stopSpeechEngine,
  getSpeechEngineSnapshot,
  describeStartDecision,
  resolveEngineDiscovery,
  runEngineBenchmark,
  cancelEngineBenchmark,
  guardrailReport,
  settleTeardown,
  settleHistoryRecording,
  engineEndpointForRequest,
  hasWhisperBinary,
  getEngineLaunchToken,
  resolveSpeechLanguage,
} from './speechEngine.js';
import { redactText } from '../shared/speech/redaction.js';
import { isTrustedIpcSender } from './ipcSecurity.js';
import { createModelInstallManager, resolveModelsDir } from './speechDownloader.js';
import {
  installEngineBinary,
  hasEngineBinary,
  engineAssetFor,
  readEngineManifest,
  selectEngineAsset,
  ENGINE_RELEASE,
} from './speechEngineInstaller.js';
import {
  probeEngineBinary,
  probeEngineBinaryCached,
  clearProbeCache,
} from './speechEngineDiagnostics.js';
import { probeGpuCapabilities } from './speechGpuProbe.js';
import { planErase, removePathStep, describeErase, formatBytes } from './speechErase.js';
import { createSpeechHistoryStore, resolveHistoryDir } from './speechHistory.js';
import {
  validateNetworkEndpoint,
  validateNetworkToken,
  probeRemoteEngine,
} from './speechRemote.js';
import { runAutoModelSelection } from '../speech-engine/autoModel.js';
import { getModel } from '../shared/speech/index.js';
import createMainLogger from './logger.js';
import { diagMain } from './diagnosticsLog.js';
import { speechCloudKeyStore } from './speechCloudKeyStore.js';
import {
  CLOUD_PROVIDER as OPENAI_PROVIDER,
  DEFAULT_CLOUD_MODEL as OPENAI_DEFAULT_MODEL,
  CLOUD_MODELS as OPENAI_MODELS,
} from '../speech-engine/drivers/cloudOpenAI.js';
import {
  CLOUD_PROVIDER as OPENROUTER_PROVIDER,
  DEFAULT_CLOUD_MODEL as OPENROUTER_DEFAULT_MODEL,
  CLOUD_MODELS as OPENROUTER_MODELS,
} from '../speech-engine/drivers/cloudOpenRouter.js';

const log = createMainLogger('SpeechIpc');

/** The only cloud lanes this build can actually run. */
const CLOUD_PROVIDERS = Object.freeze({
  [OPENAI_PROVIDER]: {
    label: 'OpenAI',
    models: OPENAI_MODELS,
    defaultModel: OPENAI_DEFAULT_MODEL,
  },
  [OPENROUTER_PROVIDER]: {
    label: 'OpenRouter',
    models: OPENROUTER_MODELS,
    defaultModel: OPENROUTER_DEFAULT_MODEL,
  },
});
const DEFAULT_CLOUD_PROVIDER = OPENAI_PROVIDER;

/** The menu path that actually owns Sermon Assist in this build. */
const SETTINGS_PATH = 'User Preferences → Experimental → Speech & AI';

/**
 * The renderer's WebSocket stream path (plan section 3).
 * The engine declares the same constant (speech-engine/
 * wsTransport.js, WS_PATH) and reports it on its fork-IPC
 * ready message; main relays it here so the renderer and
 * the engine agree on ONE path without the renderer importing
 * the engine package (which is Node-only).
 */
export const SPEECH_ENGINE_WS_PATH = '/v1/stream';

/** main -> renderer events. Six channels, each with exactly one purpose. */
export const SPEECH_EVENT_CHANNELS = Object.freeze([
  'speech:health', // engine health snapshot: apiVersion, model, backend, rtf, memoryMb, pid, uptime
  'speech:transcript', // relayed engine partial/final segments (the only channel carrying text)
  'speech:vad', // engine voice-activity state: { state: 'speech'|'silence' } — feedback, never audio
  'speech:status', // supervisor lifecycle: { status: starting|idle|error, reason, at }
  'speech:error', // one clear engine error (crash loop, incompatible API, spawn failure, failed install)
  'speech:progress', // model download progress: { taskId, receivedBytes, totalBytes, mbps, modelId }
  'speech:install-state', // engine discovery + installed models + resumable partials
]);

/** renderer -> main invoke handles. Cloud key/consent are control-plane only. */
export const SPEECH_INVOKE_CHANNELS = Object.freeze([
  'speech:start', // LIVE: { enabled, modelId?, providerId?, where?, networkEndpoint?, networkToken? } -> { ok, started, reason, health, installState, engine }
  'speech:stop', // LIVE: -> { ok, stopped } (tears down remote sessions without killing a remote process)
  'speech:test-network', // LIVE: { networkEndpoint, networkToken } -> { ok, code, message, health }
  'speech:get-state', // LIVE: -> { status, health, lastError, running, mode, endpoint, pid, installState, guardrail }
  'speech:install', // LIVE: { modelId } -> download result; { modelId, cancel:true } -> cancel
  'speech:install-engine', // LIVE: -> download + verify + unpack the real whisper.cpp binary
  'speech:setup-lock', // LIVE: { locked:boolean } -> hold/release the whole setup window
  'speech:gpu-capabilities', // LIVE: -> probe result; evidence only, never a speed claim
  'speech:engine-selftest', // LIVE: -> actually spawn whisper-cli --help; reports loader failures
  'speech:uninstall', // LIVE: { confirm:false } -> preview; { confirm:true } -> erase + bytes reclaimed
  'speech:select-model', // LIVE: { modelId } -> digest-verified selection
  'speech:benchmark', // LIVE: { modelId, clip? } -> engine result row; { modelId, cancel:true } -> stop
  'speech:auto-select-model', // LIVE: { clip, providerId?, where?, engineMode? } -> measured matrix + verified choice
  // Decision D9 / Phase 4 — transcript history (summaries only except
  // get/search, which the renderer explicitly asked to see text from).
  'speech:history:list', // LIVE: -> { ok, sessions: summaries (no text), status }
  'speech:history:get', // LIVE: { sessionId } -> { ok, session: one record WITH segments }
  'speech:history:search', // LIVE: { query } -> { ok, matches: summaries + segment excerpts }
  'speech:history:export', // LIVE: { format:'json'|'text', sessionId? } -> { ok, path, bytes }
  'speech:history:erase', // LIVE: -> { ok, bytesReclaimed, sessionsRemoved, exportsRemoved }
  'speech:history:append', // LIVE: { op:'begin'|'segment'|'end', ... } -> the history write path
  // Real OpenAI cloud: the renderer can save/check/clear a key and grant the
  // explicit egress acknowledgement, but can never read the key back.
  'speech:cloud:key:get', // LIVE: -> { ok, configured, provider } — never the key text
  'speech:cloud:key:set', // LIVE: { provider, key } -> saves to the OS keychain
  'speech:cloud:key:clear', // LIVE: { provider } -> deletes the stored key
  'speech:cloud:consent', // LIVE: { granted } -> explicit 'audio leaves this machine' ack
]);

/**
 * Engine message type -> IPC channel. `ready` and `stats` are not relayed:
 * readiness reaches the renderer through speech:status/speech:health. `vad`
 * IS relayed now — it is the only signal that audio is actually arriving
 * before the first final, and without it an empty transcript was
 * indistinguishable from a dead microphone. It carries a state word, never
 * audio or text.
 */
const ENGINE_MESSAGE_CHANNELS = Object.freeze({
  partial: 'speech:transcript',
  final: 'speech:transcript',
  vad: 'speech:vad',
  progress: 'speech:progress',
  error: 'speech:error',
});

const notImplemented = (feature, phase) => ({
  ok: false,
  code: 'not-implemented',
  feature,
  phase,
  message: `${feature} is not implemented yet — ${phase}.`,
});

const invalidArgument = (field) => ({
  ok: false,
  code: 'invalid-argument',
  field,
  message: `${field} must be a non-empty string`,
});

let registered = null;

/**
 * Register every speech: IPC channel. Call once, before any window loads.
 *
 * @param {Object} options
 * @param {() => import('electron').BrowserWindow|null} options.getMainWindow
 * @param {string[]} [options.engineRoots] candidate engine directories
 *   (dev checkout and the Phase 3 install directory).
 * @param {string|null} [options.endpoint] explicit loopback engine endpoint.
 * @param {string|null} [options.engineToken] pre-shared token for endpoint mode.
 * @param {string|null} [options.networkEndpoint] default remote endpoint; the
 *   renderer's settings value is authoritative when supplied.
 * @param {string|null} [options.networkToken] session-only default token.
 * @param {Function} [options.probeRemote] injected health probe (tests).
 * @param {Function} [options.fetchImpl] injected fetch for the real probe.
 * @param {string|null} [options.modelsDir] model directory; defaults to
 *   `<userData>/speech-engine/models` — the documented offline drop-in
 *   directory. The repo's `speech-engine/` is NEVER written to.
 * @param {string|null} [options.historyDir] transcript-history directory;
 *   defaults to `<userData>/speech-engine/history` (Decision D9 — history
 *   on by default, stored under userData). The repo's `speech-engine/` is
 *   NEVER written to here either.
 * @param {object} [options.cloudKeyStore] keytar-backed store injected in
 *   tests; defaults to main/speechCloudKeyStore.js
 * @returns {{ start: Function, stop: Function, getState: Function,
 *             getInstallState: Function, publishInstallState: Function,
 *             publishProgress: Function, history: Object }}
 */
/**
 * Which engine kind a renderer-selected provider maps to.
 *
 * The provider picker used to be decorative for anything but whisper.cpp:
 * the value travelled as history metadata while the engine ran whisper
 * regardless. Null/undefined/'' means the default provider (whispercpp).
 * Anything with no driver in this build (sherpa-onnx, vosk,
 * faster-whisper, custom) maps to null so the start path refuses with a
 * sentence instead of forking the wrong engine.
 *
 * Pure: no Electron, no I/O — unit-tested in tests/speech/.
 *
 * @param {string|null|undefined} providerId catalog provider id
 * @returns {'whisper'|'osdevice'|null}
 */
export function engineKindForProviderId(providerId) {
  if (providerId === null || providerId === undefined || providerId === '') return 'whisper';
  if (providerId === 'whispercpp') return 'whisper';
  if (providerId === 'osondevice') return 'osdevice';
  return null;
}

export function registerSpeechIpc({
  getMainWindow,
  engineRoots = [],
  endpoint = null,
  engineToken = null,
  networkEndpoint = null,
  networkToken = null,
  probeRemote = probeRemoteEngine,
  fetchImpl = undefined,
  binDir = null,
  modelsDir = null,
  historyDir = null,
  cloudKeyStore = speechCloudKeyStore,
} = {}) {
  if (registered) return registered;

  // Discovery is a filesystem look-up only: no fork, no socket, no poll.
  // It runs once so speech:get-state can answer "is an engine installed?"
  // before the user has ever toggled anything.
  const discovery = resolveEngineDiscovery({ configuredEndpoint: endpoint, engineRoots });
  const engineInstallState = Object.freeze({
    available: discovery.mode !== 'none',
    mode: discovery.mode,
    endpoint: discovery.endpoint,
    entry: discovery.entry,
    reason: discovery.reason,
  });

  // Main-process setup lock. Quick Setup holds this across engine install,
  // model downloads, and the measured matrix; speech:start refuses while it
  // is held. `installInProgress` is the narrower installer lock so the
  // installer itself cannot overlap another installer call.
  let setupLocked = false;
  let setupLockTimer = null;
  let pendingSetupUnlock = false;
  let installInProgress = false;
  /** True only while `speech:uninstall` holds setupLocked for deletion. */
  let eraseInProgress = false;
  /** Incremented whenever a confirmed erase starts; fences in-flight starts. */
  let eraseGeneration = 0;
  /** Every in-flight start() call so erase waits for them before deleting. */
  const activeStarts = new Set();
  /** Every in-flight mutating IPC handler (keys, history, verify, selftest). */
  const activeMutations = new Set();
  const trackMutation = (promise) => {
    activeMutations.add(promise);
    const done = () => { activeMutations.delete(promise); };
    promise.then(done, done);
    return promise;
  };
  /** Serializes confirmed erases so two erases cannot race priorLock restore. */
  let eraseQueue = Promise.resolve();
  /** Abort controller for the in-flight engine install, if any. */
  let engineInstallAbort = null;
  /** Resolves when the whole install-engine handler has unwound. */
  let installEngineTaskDone = Promise.resolve();
  const armSetupLockTimer = () => {
    if (setupLockTimer) clearTimeout(setupLockTimer);
    setupLockTimer = setTimeout(() => {
      setupLocked = false;
      setupLockTimer = null;
    }, 2 * 60 * 1000); // refreshed by the renderer heartbeat; crash recovery only
    setupLockTimer.unref?.();
  };
  const refuseIfEraseBusy = () =>
    eraseInProgress
      ? {
          ok: false,
          code: 'setup-busy',
          message: 'Sermon Assist erase is running. Wait for it to finish.',
        }
      : null;

  const activeBinDir =
    typeof binDir === 'string' && binDir
      ? binDir
      : path.join(app.getPath('userData'), 'speech-engine', 'bin');

  const activeModelsDir =
    typeof modelsDir === 'string' && modelsDir ? modelsDir : resolveModelsDir(app.getPath('userData'));

  // Where the engine archive lands before it is verified and unpacked. Kept
  // out of `bin/` so a failed download can never leave a half-written
  // executable in the directory the supervisor spawns from.
  const activeDownloadsDir = path.join(app.getPath('userData'), 'speech-engine', 'downloads');

  // Transcript history (Decision D9): stored under userData, capped, and
  // cold — createSpeechHistoryStore performs no I/O until the first call.
  const activeHistoryDir =
    typeof historyDir === 'string' && historyDir ? historyDir : resolveHistoryDir(app.getPath('userData'));
  const history = createSpeechHistoryStore({ historyDir: activeHistoryDir });

  // Cloud egress consent is deliberately NOT persisted and NOT sent from the
  // renderer on every start. Checking the box in Settings is an explicit
  // session action; a restart or a stale localStorage blob cannot silently
  // re-authorise sending a sermon to a third party.
  // Consent is per destination, not one global yes. Switching provider must
  // be acknowledged again; a stale renderer cannot reuse another lane's yes.
  const cloudEgressConsent = new Set();
  /** Last cloud provider explicitly named by start/key handlers; never defaults to openai. */
  let lastCloudProvider = null;
  /** Privacy toggle from speech:start; false refuses every history write. */
  let historyEnabled = true;

  // The configured endpoint token (plan 7.1) wins in endpoint discovery mode;
  // in package/cloud mode the supervisor mints a FRESH per-launch secret.
  // Never mint one here: a start that hits 'already-running' must return the
  // supervisor's ACTIVE token, or the live engine rejects the renderer 403.
  const configuredEngineToken =
    typeof engineToken === 'string' && engineToken.length >= 16 ? engineToken : null;

  const broadcast = (channel, payload) => {
    try {
      const win = getMainWindow?.();
      if (!win || win.isDestroyed()) return;
      win.webContents.send(channel, payload);
    } catch {
      // Renderer may be mid-navigation; dropping an event is always safe.
    }
  };

  // Sender validation on every speech:* invoke. Unit tests invoke handlers
  // with no Electron event, in which case isTrustedIpcSender fails open; a
  // determinable untrusted window (e.g. the in-app browser) is fail-closed.
  const handle = (channel, listener) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!isTrustedIpcSender(event)) {
        return { ok: false, code: 'untrusted-sender', message: 'Untrusted IPC sender blocked.' };
      }
      return listener(event, ...args);
    });

  /**
   * The full install-state payload: engine discovery (frozen above) plus a
   * fresh filesystem snapshot of installed models and resumable `.part`
   * files. Built on every publish so a completed or failed download shows
   * up without a restart.
   */
  const buildInstallState = () => {
    let snapshot = { modelsDir: activeModelsDir, installed: [], partials: [], activeDownloads: [] };
    try {
      snapshot = installer.snapshot();
    } catch {
      // Unreadable models directory reads as "nothing installed".
    }
    // The engine half of the story: Production mode is only honest when the
    // real binary is actually on disk. The renderer needs this to offer the
    // install button instead of a toggle that silently runs the canned engine.
    const manifest = readEngineManifest(activeBinDir);
    const engine = {
      installed: hasEngineBinary(activeBinDir),
      binDir: activeBinDir,
      supported: Boolean(engineAssetFor()),
      release: ENGINE_RELEASE.version,
      // What was actually installed, not what the current probe wishes were
      // installed. `null` means an older engine with no manifest; the setup
      // card treats that as CPU rather than guessing GPU.
      backend: manifest?.backend ?? null,
      manifest,
    };
    return { ...engineInstallState, ...snapshot, engine };
  };

  const publishInstallState = () => broadcast('speech:install-state', buildInstallState());
  const publishProgress = (payload) => broadcast('speech:progress', payload);

  // The downloader: one task per model, progress on speech:progress,
  // install state republished whenever a task settles, failures surfaced
  // as one clear speech:error sentence. Nothing runs until speech:install.
  const installer = createModelInstallManager({
    modelsDir: activeModelsDir,
    onProgress: (payload) => publishProgress(payload),
    onStateChange: () => publishInstallState(),
    onError: (error) => broadcast('speech:error', error),
  });

  const snapshot = () => ({
    ...getSpeechEngineSnapshot(),
    installState: buildInstallState(),
  });

  // Supervisor teardowns (crash-loop, guardrail, health-lost, incompatible API)
  // end the session; cloud egress consent must die with it so a later start
  // cannot silently reuse an acknowledgement after the engine fell over.
  const TEARDOWN_REASONS = new Set([
    'crash-loop',
    'health-lost',
    'resource-limit',
    'incompatible-api',
    'respawn-failed',
    'startup-failed',
    'startup-timeout',
  ]);

  const callbacks = {
    onStatus: (status, reason) => {
      if (status === 'error' && TEARDOWN_REASONS.has(reason)) cloudEgressConsent.clear();
      broadcast('speech:status', { status, reason, at: Date.now() });
    },
    onHealth: (health) => broadcast('speech:health', health),
    onError: (error) => broadcast('speech:error', error),
    onEngineMessage: (message) => {
      const channel = ENGINE_MESSAGE_CHANNELS[message.t];
      if (!channel) {
        log.debug(`Speech engine message not relayed in Phase 2: ${message.t}`);
        return;
      }
      // Log the type only — never the transcript text.
      broadcast(channel, message);
    },
  };

  /** A non-empty string payload field, or null (history attribution). */
  const stringField = (value) =>
    typeof value === 'string' && value.trim() ? value : null;

  /** TRUE only while a health-checked remote engine is our active transport. */
  let remoteActive = false;

  /** Resolve the endpoint/token pair. The renderer's settings win over boot env. */
  const remoteConfig = (payload) => {
    const endpointVerdict = validateNetworkEndpoint(
      stringField(payload?.networkEndpoint) ?? networkEndpoint
    );
    const tokenVerdict = validateNetworkToken(
      stringField(payload?.networkToken) ?? networkToken
    );
    return { endpointVerdict, tokenVerdict };
  };

  /**
   * One refusal shape for every remote gate: a machine code, one sentence,
   * no local fork, and health cleared so the rail cannot claim a remote
   * engine that was never reached.
   */
  const refuseRemote = (error, startedAt, where = 'network') => {
    publishInstallState();
    log.info(`Remote engine not started: ${error.code}`);
    diagMain('info', 'engine', 'start refused by gate', {
      reason: error.code,
      where,
      durationMs: Date.now() - startedAt,
    });
    broadcast('speech:error', error);
    broadcast('speech:health', null);
    return {
      ok: false,
      started: false,
      reason: error.code,
      mode: 'network',
      installState: buildInstallState(),
      engine: null,
      health: null,
      error,
    };
  };

  /**
   * Network mode: health-check the configured remote engine, then hand the
   * renderer the SAME dial-in shape a local start returns. No fork, no local
   * fallback, no transcript relay via the supervisor — the renderer's
   * engineTransport opens the remote WebSocket itself.
   */
  const startRemote = async (payload, startedAt, isErasingNow = () => eraseInProgress, wantsHistory = true) => {
    const { endpointVerdict, tokenVerdict } = remoteConfig(payload);
    if (!endpointVerdict.ok) return refuseRemote(endpointVerdict, startedAt);
    if (!tokenVerdict.ok) return refuseRemote(tokenVerdict, startedAt);

    const verdict = await probeRemote({
      endpoint: endpointVerdict.endpoint,
      token: tokenVerdict.token,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    });
    if (isErasingNow()) {
      return refuseRemote({ ok: false, code: 'setup-busy', message: 'Sermon Assist erase is running. Wait for it to finish before starting.' }, startedAt);
    }
    if (!verdict.ok) return refuseRemote(verdict, startedAt);

    // A local engine from an earlier session must not keep running after we
    // switch to the remote transport. This is the ONLY local process touch
    // in the network path, and it is a stop — never a start or a fallback.
    if (engineEndpointForRequest()) {
      const { settled } = stopSpeechEngine({ reason: 'switch-to-network' });
      await settled;
      await settleTeardown();
    }
    if (isErasingNow()) {
      return refuseRemote({ ok: false, code: 'setup-busy', message: 'Sermon Assist erase is running. Wait for it to finish before starting.' }, startedAt);
    }

    remoteActive = true;
    historyEnabled = wantsHistory;
    broadcast('speech:health', verdict.health);
    broadcast('speech:status', { status: 'idle', reason: 'remote-connected', at: Date.now() });
    log.info('Remote engine connected (health ok; token never logged)');
    diagMain('info', 'engine', 'start settled', {
      ok: true,
      started: true,
      reason: 'remote-connected',
      engineKind: 'network',
      durationMs: Date.now() - startedAt,
    });
    return {
      ok: true,
      started: true,
      reason: 'remote-connected',
      mode: 'network',
      health: verdict.health,
      installState: buildInstallState(),
      // The renderer needs exactly { endpoint, token, path } to dial the
      // remote WebSocket. `remote` is evidence for the label, not a second
      // transport: the renderer validates it against where === 'network'.
      engine: {
        endpoint: endpointVerdict.endpoint,
        token: tokenVerdict.token,
        path: SPEECH_ENGINE_WS_PATH,
        remote: true,
      },
      ...(verdict.warning ? { warning: verdict.warning } : {}),
    };
  };

  // One in-flight matrix run at a time. It is also the fence between a
  // benchmark restart and a renderer/arming start: no live session may grab
  // the engine while models are being swapped underneath it.
  let autoSelectRunning = false;
  let autoSelectAbort = null;
  let autoSelectInFlight = null;
  /** Cancel an in-flight matrix immediately (quit / erase). */
  const abortAutoSelect = (reason) => {
    if (autoSelectRunning) autoSelectAbort?.abort(reason);
  };
  const assertMatrixActive = (signal) => {
    if (signal.aborted) {
      throw Object.assign(new Error('Auto-selection was cancelled.'), { code: 'auto-select-aborted' });
    }
  };
  // A renderer-supplied `benchmarkOnly` flag may never bypass the setup lock
  // on its own: only an internal main-owned benchmark start can use that gate.
  const isBenchmarkStart = (payload, internalBenchmark = false) =>
    internalBenchmark === true && payload?.benchmarkOnly === true;
  const start = (payload, options = {}) => {
    const myEraseGeneration = eraseGeneration;
    const promise = runStart(payload, options, myEraseGeneration);
    activeStarts.add(promise);
    // Attach both fulfillment and rejection handlers so tracking never
    // creates an unhandled derived promise if runStart unexpectedly rejects.
    const done = () => { activeStarts.delete(promise); };
    promise.then(done, done);
    return promise;
  };
  /** The one start path: renderer invoke AND app boot both land here. */
  const runStart = async (payload, { internalBenchmark = false } = {}, myEraseGeneration = eraseGeneration) => {
    const startStartedAt = Date.now();
    const isErasingNow = () => eraseInProgress || myEraseGeneration !== eraseGeneration;
    // Erase is absolute: no start may fork underneath a deletion, even if the
    // setup lock was somehow released. The measured matrix is allowed through
    // the setup lock only while main owns that run with internalBenchmark.
    if (
      isErasingNow() ||
      installInProgress ||
      (setupLocked && !(autoSelectRunning && isBenchmarkStart(payload, internalBenchmark)))
    ) {
      const error = {
        code: 'setup-busy',
        message: 'Sermon Assist setup is running. Wait for it to finish before starting.',
      };
      broadcast('speech:error', error);
      return {
        ok: false,
        started: false,
        reason: 'setup-busy',
        mode: engineInstallState.mode,
        installState: buildInstallState(),
        engine: null,
        error,
      };
    }
    if (autoSelectRunning && !isBenchmarkStart(payload, internalBenchmark)) {
      return {
        ok: false,
        started: false,
        reason: 'auto-select-in-progress',
        message: 'A model auto-selection run owns the engine right now. Try again when it finishes.',
      };
    }
    const enabled = payload?.enabled === true;
    const requestedWhere = stringField(payload?.where) ?? 'local';
    // Test/Practice Mode replays canned text: never open a sermon history
    // session for it, or canned sentences end up in the real transcript archive.
    const wantsTestEngine = payload?.engineMode === 'test' || payload?.engineKind === 'fake';
    const wantsHistory = payload?.historyEnabled !== false && !wantsTestEngine;
    const benchmarkOnly = isBenchmarkStart(payload, internalBenchmark);

    /** One honest refusal shape for every pre-fork gate. No key in payloads. */
    const refuse = (reason, error) => {
      publishInstallState();
      log.info(`Speech engine not started: ${reason}`);
      diagMain('info', 'engine', 'start refused by gate', {
        reason,
        where: requestedWhere,
        durationMs: Date.now() - startStartedAt,
      });
      broadcast('speech:error', error);
      broadcast('speech:health', null);
      return {
        ok: false,
        started: false,
        reason,
        mode: engineInstallState.mode,
        installState: buildInstallState(),
        engine: null,
        health: null,
        error,
      };
    };

    // Guardrail cooldown is enforced here too, so a manual start while the
    // engine is suspended returns the stored reason instead of silently doing
    // nothing or restarting before the cooldown.
    const guard = guardrailReport();
    if (guard.status === 'suspended') {
      return refuse('guardrail-suspended', {
        code: 'engine-resource-limit',
        message: guard.lastMessage || 'The speech guardrail has suspended the engine on this computer.',
        fatal: false,
      });
    }

    // Test Mode replays canned text; it must never claim a network engine.
    if (enabled && requestedWhere === 'network' && payload?.engineMode === 'test') {
      return refuse('network-test-mode-unsupported', {
        code: 'network-test-mode-unsupported',
        message:
          'Test Mode cannot connect to a Network Device: it would label canned text as a remote engine. Switch to Production Mode.',
      });
    }

    // Network has a real transport: health-check the other machine and return
    // its dial-in. It must never fall through to a local fork.
    if (enabled && requestedWhere === 'network') {
      return startRemote(payload, startStartedAt, isErasingNow, wantsHistory);
    }

    // Past the remote branch, any successful start is local or cloud, never a
    // lingering remote transport.
    remoteActive = false;

    // Cloud configuration gate — no filesystem probe, no model requirement,
    // no local engine. Anything missing refuses loudly with an actionable
    // code. The key is read from the secure store here and handed only to
    // the forked engine's environment (never logged or returned to IPC).
    let cloud = null;
    if (enabled && requestedWhere === 'cloud') {
      const provider = stringField(payload?.cloudProviderId);
      const config = CLOUD_PROVIDERS[provider];
      lastCloudProvider = provider;
      if (!config) {
        return refuse('cloud-provider-not-supported', {
          code: 'cloud-provider-not-supported',
          message:
            `Cloud provider "${provider ?? 'not configured'}" is not supported. ` +
            'Choose OpenAI or OpenRouter in Settings.',
        });
      }
      if (payload?.engineMode === 'test' || payload?.engineKind === 'fake') {
        return refuse('cloud-test-mode-unsupported', {
          code: 'cloud-test-mode-unsupported',
          message:
            'Test Mode cannot run in Cloud: it would label canned text as cloud ' +
            'transcription. Switch to Production Mode to send audio to the selected cloud provider.',
        });
      }
      const model = stringField(payload?.cloudModelId) ?? config.defaultModel;
      if (!config.models.includes(model)) {
        return refuse('cloud-model-not-supported', {
          code: 'cloud-model-not-supported',
          message:
            `Model "${model}" cannot be used with ${config.label}. ` +
            `Choose one of the models listed in ${SETTINGS_PATH} → Cloud.`,
        });
      }
      if (!cloudEgressConsent.has(provider)) {
        return refuse('cloud-egress-required', {
          code: 'cloud-egress-required',
          message:
            `Before the first cloud start, open ${SETTINGS_PATH} → Cloud and tick ` +
            'the acknowledgement that audio leaves this computer and is sent to the selected provider.',
        });
      }
      let apiKey = null;
      try {
        apiKey = await cloudKeyStore.read(provider);
      } catch {
        apiKey = null;
      }
      if (typeof apiKey !== 'string' || !apiKey) {
        return refuse('cloud-key-missing', {
          code: 'cloud-key-missing',
          message:
            `No ${config.label} API key is saved. Open ${SETTINGS_PATH} → Cloud, ` +
            'paste your key and click Save.',
        });
      }
      cloud = { provider, apiKey, model };
    }

    // A cloud fork does not need an installed whisper binary or weights, so
    // the local discovery decision is skipped entirely for cloud starts.
    const decision = cloud
      ? { start: true, reason: 'cloud-provider-ready' }
      : describeStartDecision({
          enabled,
          endpoint,
          engineAvailable: engineInstallState.available,
        });

    // The renderer needs the current install state either way — this is the
    // event that tells a settings panel WHY nothing started.
    publishInstallState();

    if (!decision.start) {
      log.info(`Speech engine not started: ${decision.reason}`);
      diagMain('info', 'engine', 'start refused by gate', {
        reason: decision.reason,
        engineMode: payload?.engineMode ?? null,
        modelId: payload?.modelId ?? null,
        durationMs: Date.now() - startStartedAt,
      });
      return {
        ok: false,
        started: false,
        reason: decision.reason,
        mode: engineInstallState.mode,
        installState: buildInstallState(),
        engine: null,
      };
    }

    const snap = buildInstallState();
    const installedList = snap.installed || [];
    const installedIds = new Set(installedList.map((m) => m.id));

    // Production means the REAL engine, or a clear refusal — never "quietly
    // run the canned one". This branch used to fall back to 'fake' whenever
    // whisper-cli was missing, so a normal install showed PROD in the header
    // and "TEST ENGINE" in the rail, with canned sentences in the transcript.
    // Refusing with a sentence the operator can act on is the only honest
    // answer; engineTruth.js can then never label canned text as production.
    // Null/undefined/'' means "the default provider" (whispercpp) — same as
    // before: the store defaults to whispercpp and old blobs may carry
    // anything, so only an explicit non-whisper provider id diverts.
    const providerEngineKind = engineKindForProviderId(payload?.providerId);
    // Test mode always wins, as before: the canned engine runs for rehearsal
    // regardless of provider, so an unwired provider id must not refuse a
    // test-mode start that used to work.
    if (!cloud && providerEngineKind === null && !wantsTestEngine) {
      const error = {
        code: 'provider-not-supported',
        message:
          'This speech provider has no runnable engine in this build yet. ' +
          'Use whisper.cpp, or OS on-device on Windows.',
      };
      log.info('Speech engine not started: provider-not-supported');
      broadcast('speech:error', error);
      broadcast('speech:health', null);
      return {
        ok: false,
        started: false,
        reason: 'provider-not-supported',
        mode: engineInstallState.mode,
        installState: buildInstallState(),
        engine: null,
        health: null,
        error,
      };
    }
    const targetEngineKind = cloud ? 'cloud' : (wantsTestEngine ? 'fake' : providerEngineKind);

    // OS on-device needs no binary and no model file, so the whisper gates
    // below do not apply. The one gate that does: the OS backend only exists
    // on Windows. Refuse early (no fork) anywhere else, naming the path that
    // works — forking just to exit 2 would read as a crash.
    if (!cloud && targetEngineKind === 'osdevice' && process.platform !== 'win32') {
      const error = {
        code: 'os-device-unavailable',
        message:
          'OS on-device speech is only available on Windows in this build. ' +
          'Use a cloud provider, a network engine, or Practice mode to rehearse ' +
          '(Practice replays canned text, not whisper transcription).',
      };
      log.info('Speech engine not started: os-device-unavailable');
      broadcast('speech:error', error);
      broadcast('speech:health', null);
      return {
        ok: false,
        started: false,
        reason: 'os-device-unavailable',
        mode: engineInstallState.mode,
        installState: buildInstallState(),
        engine: null,
        health: null,
        error,
      };
    }

    if (!cloud && targetEngineKind === 'whisper' && !hasWhisperBinary(activeBinDir)) {
      // macOS has no published CLI asset, so "Install speech engine" is
      // disabled there. Telling an operator to click a disabled button is a
      // dead end; name the lanes that actually work instead.
      const hasLocalAsset = Boolean(engineAssetFor());
      const error = {
        code: 'engine-not-installed',
        message: hasLocalAsset
          ? `The local speech engine is not installed yet. Open ${SETTINGS_PATH} ` +
            'and click "Install speech engine", or switch the mode toggle to TEST ' +
            'to rehearse without it.'
          : 'No local speech engine is available for this computer, so the ' +
            '"Install speech engine" button is disabled. Use Cloud, Network, or ' +
            'Practice mode instead.',
      };
      log.info('Speech engine not started: engine-not-installed');
      broadcast('speech:error', error);
      broadcast('speech:health', null);
      return {
        ok: false,
        started: false,
        reason: 'engine-not-installed',
        mode: engineInstallState.mode,
        installState: buildInstallState(),
        engine: null,
        health: null,
        error,
      };
    }

    // A file named whisper-cli.exe is not proof that the OS can load it. The
    // official Windows build imports MSVCP140/VCRUNTIME140, which the archive
    // does not carry; without the VC++ Redistributable every segment dies at
    // the loader and the rail used to show nothing. Probe once (successes are
    // cached), and refuse with the actual remedy instead of starting an
    // engine that cannot transcribe.
    if (!cloud && targetEngineKind === 'whisper') {
      const probeStartedAt = Date.now();
      const probe = await probeEngineBinaryCached({ binDir: activeBinDir });
      if (isErasingNow()) {
        return refuse('setup-busy', {
          code: 'setup-busy',
          message: 'Sermon Assist erase is running. Wait for it to finish before starting.',
        });
      }
      diagMain('info', 'engine', 'binary probe finished', {
        ok: probe.ok === true,
        code: probe.code ?? null,
        durationMs: Date.now() - probeStartedAt,
      });
      if (!probe.ok) {
        const error = {
          code: probe.code,
          message: probe.message,
          fatal: false,
          ...(probe.runtimeUrl ? { runtimeUrl: probe.runtimeUrl } : {}),
        };
        log.info(`Speech engine not started: ${probe.code}`);
        broadcast('speech:error', error);
        broadcast('speech:health', null);
        return {
          ok: false,
          started: false,
          reason: 'engine-broken',
          mode: engineInstallState.mode,
          installState: buildInstallState(),
          engine: null,
          health: null,
          error,
        };
      }
    }

    // Determine targetModelId. A configured model this machine does not have
    // must fail with a sentence, not an opaque engine exit code: the engine
    // refuses to start without weights, by design.
    let targetModelId = cloud ? cloud.model : stringField(payload?.modelId);
    if (!cloud && targetEngineKind === 'whisper') {
      if (targetModelId && !installedIds.has(targetModelId)) {
        // A named model that is missing must never be silently replaced by
        // installedList[0]: the operator asked for a specific model.
        const error = {
          code: 'model-not-installed',
          message:
            'The selected transcription model is not installed on this computer. ' +
            `Install it in ${SETTINGS_PATH}, or choose an installed model.`,
        };
        log.info('Speech engine not started: model-not-installed');
        broadcast('speech:error', error);
        broadcast('speech:health', null);
        return {
          ok: false,
          started: false,
          reason: 'model-not-installed',
          mode: engineInstallState.mode,
          installState: buildInstallState(),
          engine: null,
          health: null,
          error,
        };
      }
      if (!targetModelId) targetModelId = installedList[0]?.id ?? null;
      if (!targetModelId) {
        const error = {
          code: 'model-not-installed',
          message:
            `No transcription model is installed yet. Open ${SETTINGS_PATH} ` +
            'and install one — Tiny English is about 78 MB and is enough to ' +
            'check that live transcription works.',
        };
        log.info('Speech engine not started: model-not-installed');
        broadcast('speech:error', error);
        broadcast('speech:health', null);
        return {
          ok: false,
          started: false,
          reason: 'model-not-installed',
          mode: engineInstallState.mode,
          installState: buildInstallState(),
          engine: null,
          health: null,
          error,
        };
      }
      // Verify the digest of the exact model about to be used, before start.
      const verified = await verifySelection(targetModelId);
      if (isErasingNow()) {
        return refuse('setup-busy', {
          code: 'setup-busy',
          message: 'Sermon Assist erase is running. Wait for it to finish before starting.',
        });
      }
      if (!verified.ok) {
        const error = {
          code: verified.code ?? 'model-verification-failed',
          message: verified.message || 'The selected model could not be verified before starting.',
        };
        log.info(`Speech engine not started: ${error.code}`);
        broadcast('speech:error', error);
        broadcast('speech:health', null);
        return {
          ok: false,
          started: false,
          reason: error.code,
          mode: engineInstallState.mode,
          installState: buildInstallState(),
          engine: null,
          health: null,
          error,
        };
      }
    } else if (!cloud && !targetModelId && installedList.length > 0) {
      targetModelId = installedList[0].id;
    }
    // History attribution for the OS engine names the OS model, not a whisper
    // model id: targetModelId above can be a whisper id (store default or the
    // installed-list fallback), and OS-engine segments attributed to it would
    // read as transcribed by a model that never ran. Mirrors the driver's
    // OSDEVICE_MODEL ('os-device').
    const historyModelId = cloud
      ? cloud.model
      : (targetEngineKind === 'osdevice' ? 'os-device' : targetModelId);
    const startOutcome = (outcome) => {
      diagMain('info', 'engine', 'start settled', {
        ok: outcome?.ok === true,
        started: outcome?.started === true,
        reason: outcome?.reason ?? null,
        engineKind: targetEngineKind,
        modelId: targetModelId,
        durationMs: Date.now() - startStartedAt,
      });
      return outcome;
    };

    // Transcript history (Decision D9) and the session boundary
    // metadata ride the SAME start call: the shared
    // store instance (so the supervisor and the speech:history:*
    // handlers use ONE directory) plus the model context the
    // renderer sends with the start.
    //
    // benchmarkOnly is the sequential-benchmark boundary. An auto-selection
    // run starts/stops the engine several times with DIFFERENT weights; none
    // of those starts is a sermon session, so none may open a history session.
    // The supervisor mints a fresh token per launch, or reuses the configured
    // endpoint token; on 'already-running' it returns the ACTIVE token.
    // Final fence right before forking: an erase that began during any await
    // above must never have a fresh engine spawned underneath it.
    if (isErasingNow()) {
      return refuse('setup-busy', {
        code: 'setup-busy',
        message: 'Sermon Assist erase is running. Wait for it to finish before starting.',
      });
    }
    const result = await startSpeechEngine({
      enabled,
      endpoint,
      engineRoots,
      engineToken: configuredEngineToken,
      binDir: activeBinDir,
      modelsDir: activeModelsDir,
      historyDir: wantsHistory ? activeHistoryDir : null,
      historyStore: wantsHistory ? history : null,
      historyEnabled: wantsHistory,
      redactionEnabled: payload?.redactionEnabled !== false,
      historyless: benchmarkOnly || !wantsHistory,
      benchmarkOnly,
      language: resolveSpeechLanguage(payload?.speechLocale ?? payload?.language),
      engineKind: targetEngineKind,
      modelId: historyModelId,
      providerId: cloud ? `cloud-${cloud.provider}` : stringField(payload?.providerId),
      where: stringField(payload?.where),
      computeBackend: cloud ? null : (readEngineManifest(activeBinDir)?.backend ?? null),
      isErasing: isErasingNow,
      // The key exists only in this call and the child's environment. It is
      // never included in an IPC reply, a health snapshot, or a log line.
      ...(cloud ? { cloud } : {}),
      ...callbacks,
    });

    if (result.ok === true) {
      // Internal benchmark/auto-select starts pass historyEnabled:false so
      // they never write a session, but they must not flip the operator's
      // persisted history preference off for later manual exports/appends.
      if (!benchmarkOnly) {
        historyEnabled = wantsHistory;
      }
      if (cloud) {
        // Successful cloud start switched destination: revoke any other lane's
        // stale acknowledgement so it cannot be reused later.
        for (const granted of [...cloudEgressConsent]) {
          if (granted !== cloud.provider) cloudEgressConsent.delete(granted);
        }
      }
    }

    return startOutcome({
      ok: result.ok === true,
      started: result.ok === true,
      reason: result.reason,
      mode: result.mode ?? engineInstallState.mode,
      health: result.health ?? null,
      installState: buildInstallState(),
      // The renderer's dial-in (plan section 3): everything
      // the raw WebSocket transport needs to open the PCM
      // stream itself — present only when the engine actually
      // started. The token never leaves the app except over
      // the loopback engine socket and is never logged.
      engine:
        result.ok === true
          ? {
              endpoint: getSpeechEngineSnapshot().endpoint,
              token: result.engineToken ?? getEngineLaunchToken(),
              path: SPEECH_ENGINE_WS_PATH,
            }
          : null,
    });
  };

  const stop = async (reason = 'renderer-request') => {
    // Consent is a session action: stopping invalidates every provider's
    // acknowledgement so a later start cannot silently reuse it. The explicit
    // historyEnabled privacy decision from speech:start is NOT reset here —
    // a stop must never reopen transcript history writes for a session whose
    // operator turned them off.
    cloudEgressConsent.clear();
    // A remote engine is someone else's process: closing the renderer's
    // WebSocket (done by engineTransport) and dropping our health is the
    // whole teardown. NEVER send a kill to a local supervisor that never
    // forked anything in network mode.
    if (remoteActive) {
      remoteActive = false;
      broadcast('speech:health', null);
      broadcast('speech:status', { status: 'idle', reason: 'remote-stopped', at: Date.now() });
      log.info(`Remote engine session closed (${reason}; no local process killed)`);
      return { ok: true, stopped: false, remote: true, ...snapshot() };
    }
    // Quit and erase are lifecycle teardowns, never a session stop that can
    // be refused by a running matrix: the app must always be able to shut down.
    const teardownReason =
      String(reason).startsWith('auto-select') ||
      reason === 'quit' ||
      reason === 'erase' ||
      reason === 'benchmark-cleanup';
    if (autoSelectRunning && !teardownReason) {
      return { ok: false, stopped: false, reason: 'auto-select-in-progress' };
    }
    if (reason === 'quit' || reason === 'erase') abortAutoSelect(reason);

    const { stopped, settled } = stopSpeechEngine({ reason });
    await settled;
    await settleTeardown();
    // Health describes a RUNNING engine. Leaving the last engine's snapshot in
    // the renderer is how a stopped TEST session kept labelling the rail
    // "TEST ENGINE" after the operator switched to PROD.
    broadcast('speech:health', null);
    return { ok: true, stopped, remote: false, ...snapshot() };
  };

  // The Phase 6 guardrail rides along on get-state rather than getting its own
  // channel: the safety panel needs the limits and the current trip count on
  // open, and get-state is already the "what is true right now" answer.
  // A separate channel for two numbers would be a channel to keep in sync.
  const getState = () => ({
    ok: true,
    ...snapshot(),
    remote: remoteActive,
    guardrail: guardrailReport(),
  });

  // --- invoke handles ------------------------------------------------------

  handle('speech:start', (_event, payload) => start(payload));

  handle('speech:stop', () => stop());

  handle('speech:get-state', () => getState());

  // LIVE — the settings panel's "Test connection". Read-only: it neither
  // forks nor changes session state, and it never broadcasts health (only a
  // successful speech:start is allowed to claim a running engine).
  handle('speech:test-network', async (_event, payload) => {
    const { endpointVerdict, tokenVerdict } = remoteConfig(payload ?? {});
    if (!endpointVerdict.ok) return endpointVerdict;
    if (!tokenVerdict.ok) return tokenVerdict;
    const verdict = await probeRemote({
      endpoint: endpointVerdict.endpoint,
      token: tokenVerdict.token,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    });
    return {
      ok: verdict.ok === true,
      code: verdict.code ?? null,
      message: verdict.ok
        ? `Connected to ${endpointVerdict.endpoint}. Audio will cross this LAN when you start.`
        : verdict.message,
      health: verdict.health ?? null,
    };
  });

  // --- Cloud control plane -------------------------------------------------
  // The renderer never receives the key. These handlers answer with a
  // boolean status only, and the key travels from the secure store straight
  // into the forked engine's environment on a cloud start.
  handle('speech:cloud:key:get', async (_event, payload) => {
    const provider = typeof payload?.provider === 'string' && payload.provider.trim()
      ? payload.provider.trim()
      : DEFAULT_CLOUD_PROVIDER;
    if (!CLOUD_PROVIDERS[provider]) {
      return {
        ok: false,
        success: false,
        code: 'cloud-provider-not-supported',
        message: `Only ${Object.keys(CLOUD_PROVIDERS).join(' and ')} cloud keys are supported.`,
      };
    }
    try {
      return {
        ok: true,
        success: true,
        provider,
        configured: await cloudKeyStore.has(provider),
      };
    } catch {
      return {
        ok: false,
        success: false,
        code: 'cloud-key-read-failed',
        message: 'The saved cloud key could not be read. Try saving it again.',
      };
    }
  });

  handle('speech:cloud:key:set', async (_event, payload) => {
    const busy = refuseIfEraseBusy();
    if (busy) return busy;
    const provider = typeof payload?.provider === 'string' && payload.provider.trim()
      ? payload.provider.trim()
      : DEFAULT_CLOUD_PROVIDER;
    if (!CLOUD_PROVIDERS[provider]) {
      return {
        ok: false,
        success: false,
        code: 'cloud-provider-not-supported',
        message: `Only ${Object.keys(CLOUD_PROVIDERS).join(' and ')} cloud keys are supported.`,
      };
    }
    if (typeof payload?.key !== 'string' || !payload.key.trim()) {
      return { ok: false, success: false, code: 'invalid-argument', field: 'key', message: 'key must be a non-empty string' };
    }
    return trackMutation((async () => {
      try {
        await cloudKeyStore.save(payload.key, provider);
        lastCloudProvider = provider;
        return { ok: true, success: true, provider, configured: true };
      } catch {
        return {
          ok: false,
          success: false,
          code: 'cloud-key-save-failed',
          message: 'The cloud key could not be saved to secure storage.',
        };
      }
    })());
  });

  handle('speech:cloud:key:clear', async (_event, payload) => {
    const busy = refuseIfEraseBusy();
    if (busy) return busy;
    const provider = typeof payload?.provider === 'string' && payload.provider.trim()
      ? payload.provider.trim()
      : DEFAULT_CLOUD_PROVIDER;
    if (!CLOUD_PROVIDERS[provider]) {
      return {
        ok: false,
        success: false,
        code: 'cloud-provider-not-supported',
        message: `Only ${Object.keys(CLOUD_PROVIDERS).join(' and ')} cloud keys are supported.`,
      };
    }
    return trackMutation((async () => {
      try {
        await cloudKeyStore.clear(provider);
        cloudEgressConsent.delete(provider);
        return { ok: true, success: true, provider, configured: false };
      } catch {
        // Clearing the key revokes that provider's egress acknowledgement even
        // if the keychain refused the delete; never claim configured:false when
        // the key may still be stored.
        cloudEgressConsent.delete(provider);
        let configured = true;
        try {
          configured = await cloudKeyStore.has(provider);
        } catch {
          // Unreadable keychain: err on the side of still configured.
        }
        return {
          ok: false,
          success: false,
          provider,
          configured,
          code: 'cloud-key-clear-failed',
          message: 'The saved cloud key could not be cleared.',
        };
      }
    })());
  });

  handle('speech:cloud:consent', (_event, payload) => {
    const busy = refuseIfEraseBusy();
    if (busy) return busy;
    // Never default an unspecified provider to openai: consent belongs to a
    // specific destination chosen explicitly by start or key handlers.
    const provider = typeof payload?.provider === 'string' && payload.provider.trim()
      ? payload.provider.trim()
      : lastCloudProvider;
    if (!provider) {
      return {
        ok: false,
        code: 'invalid-argument',
        field: 'provider',
        message: 'Choose a cloud provider before granting consent.',
      };
    }
    if (!CLOUD_PROVIDERS[provider]) {
      return { ok: false, code: 'cloud-provider-not-supported', message: 'Unknown cloud provider.' };
    }
    if (payload?.granted === true) {
      // Switching provider revokes every other lane's acknowledgement.
      for (const granted of [...cloudEgressConsent]) {
        if (granted !== provider) cloudEgressConsent.delete(granted);
      }
      cloudEgressConsent.add(provider);
    } else {
      cloudEgressConsent.delete(provider);
    }
    lastCloudProvider = provider;
    return { ok: true, provider, granted: cloudEgressConsent.has(provider) };
  });

  // LIVE — the resumable, verified model downloader.
  // in:  { modelId: string }            -> start (or JOIN) the download
  //      { modelId: string, cancel:true } -> cancel it, partial removed
  // out: { ok:true, modelId, bytes, sha256, digestSource, alreadyPresent?, ... }
  //      { ok:false, code, message, bytesReclaimed? } — codes are documented
  //      in main/speechDownloader.js; every failure message names the
  //      offline drop-in directory.
  handle('speech:install', async (_event, payload) => {
    // Quick Setup holds setupLocked while legitimately calling speech:install;
    // erase is absolute — a stale renderer must never write under a running
    // deletion, even if the setup lock was released.
    if (eraseInProgress) {
      return {
        ok: false,
        code: 'setup-busy',
        message: 'Sermon Assist erase is running. Wait for it to finish before downloading.',
      };
    }
    if (payload && typeof payload === 'object' && payload.cancel === true) {
      if (typeof payload.modelId !== 'string' || !payload.modelId) {
        return invalidArgument('modelId');
      }
      const cancelled = await installer.cancel(payload.modelId);
      publishInstallState();
      if (cancelled.ok) {
        log.info(`Model download cancelled (reclaimed ${cancelled.bytesReclaimed} bytes)`);
      }
      return cancelled;
    }

    if (typeof payload?.modelId !== 'string' || !payload.modelId) {
      return invalidArgument('modelId');
    }
    const model = getModel(payload.modelId);
    if (!model) {
      return {
        ok: false,
        code: 'unknown-model',
        field: 'modelId',
        message: `${payload.modelId} is not in the model catalog.`,
      };
    }
    // Refuse catalog rows with no runnable engine in this build instead of
    // downloading a multi-hundred-MB encoder that can never be used.
    if (engineKindForProviderId(model.providerId) !== 'whisper') {
      return {
        ok: false,
        code: 'provider-not-supported',
        field: 'modelId',
        message:
          'This model belongs to a provider with no runnable engine in this build. ' +
          'Choose a whisper.cpp model instead.',
      };
    }

    // Kick off (or join) the task, then publish immediately so the renderer
    // sees `activeDownloads` flip without waiting for the first byte, and
    // again when it settles.
    const installStartedAt = Date.now();
    const pending = installer.install(model);
    publishInstallState();
    const result = await pending;
    publishInstallState();
    // Log the code and the catalog file name only — never absolute paths.
    log.info(`Model install ${result.ok ? 'ok' : `failed: ${result.code}`} (${model.fileName})`);
    diagMain('info', 'models', 'model install settled', {
      modelId: model.id,
      ok: result.ok === true,
      code: result.code ?? null,
      bytes: result.bytes ?? null,
      digestSource: result.digestSource ?? null,
      durationMs: Date.now() - installStartedAt,
    });
    return result;
  });

  // LIVE — the real engine binary. Downloads the pinned upstream whisper.cpp
  // archive for this platform, verifies its SHA-256, and unpacks the payload
  // into the directory the supervisor spawns from. Without this, Production
  // mode has nothing real to run on a normal install.
  //
  // in:  {} -> install result
  // out: { ok:true, version, binDir, bytes, sha256, files, backend,
  //        selection:{status,code,reason,gpuBackend} }
  //      { ok:false, code, message }
  handle('speech:install-engine', async (_event, payload) => {
    if (payload !== undefined && payload !== null && typeof payload !== 'object') {
      return { ok: false, code: 'invalid-argument', field: 'payload', message: 'The engine install request was invalid.' };
    }
    if (eraseInProgress) {
      return {
        ok: false,
        code: 'setup-busy',
        message: 'Sermon Assist erase is running. Wait for it to finish before installing.',
      };
    }
    if (installInProgress) {
      return {
        ok: false,
        code: 'setup-busy',
        message: 'Setup is already running. Wait for it to finish.',
      };
    }
    // Claim ownership synchronously before the first await so a rejected
    // overlapping call can never overwrite the active task promise or clear
    // the active call's abort controller / install lock.
    let markTaskDone = () => {};
    const controller = new AbortController();
    const myTaskDone = new Promise((resolve) => { markTaskDone = resolve; });
    installInProgress = true;
    engineInstallAbort = controller;
    installEngineTaskDone = myTaskDone;
    try {
      return await installEngineHandlerBody(payload, controller);
    } finally {
      if (engineInstallAbort === controller) {
        engineInstallAbort = null;
        installInProgress = false;
      }
      markTaskDone();
    }
  });

  const installEngineHandlerBody = async (payload, controller) => {
      if (getSpeechEngineSnapshot().running || remoteActive) {
        return {
          ok: false,
          code: 'setup-busy',
          message: 'Sermon Assist is live. Stop it before changing the speech engine.',
        };
      }
      let replace = payload?.replace === true;
      // Probe inside the lock: the archive selector may only use evidence
      // gathered here, and a concurrent start must see the lock first.
      const gpu = await probeGpuCapabilities();
      const selection = selectEngineAsset({ platform: process.platform, arch: process.arch, gpu });
      const manifest = readEngineManifest(activeBinDir);

      let forceRepair = false;
      if (hasEngineBinary(activeBinDir)) {
        // B9: a present binary that cannot actually load is a dead end unless
        // we force a reinstall, bypassing the matchesRelease no-op below.
        // A repair request re-probes fresh rather than trusting a cached pass.
        if (replace) clearProbeCache();
        const probe = await probeEngineBinary({ binDir: activeBinDir });
        if (!probe.ok) {
          replace = true;
          forceRepair = true;
          clearProbeCache();
        } else if (!replace) {
          // An existing binary is NOT necessarily the backend this machine
          // would select now. Say so instead of implying a GPU build was
          // installed, and never send the volunteer to delete files by hand.
          return {
            ok: true,
            alreadyInstalled: true,
            version: ENGINE_RELEASE.version,
            binDir: activeBinDir,
            backend: manifest?.backend ?? 'existing-binary',
            engineBackend: manifest?.backend ?? null,
            gpuBackend: gpu.backend,
            selection: {
              status: 'already-installed',
              code: null,
              gpuBackend: gpu.backend,
              reason: 'An engine is already installed. Selah can replace it automatically if this computer needs a different engine.',
            },
          };
        }
      }

      const matchesRelease =
        manifest &&
        manifest.backend === selection.backend &&
        manifest.version === ENGINE_RELEASE.version &&
        manifest.assetKey === (selection.assetKey ?? null);
      if (hasEngineBinary(activeBinDir) && replace && matchesRelease && !forceRepair) {
        // No-op repair: the installed backend already matches what this
        // machine's current probe selects. This is what prevents a repeated
        // 650 MB download on an unchanged CPU-fallback machine, while still
        // allowing a later driver upgrade (selection.backend becomes cuda).
        return {
          ok: true,
          alreadyInstalled: true,
          version: ENGINE_RELEASE.version,
          binDir: activeBinDir,
          backend: manifest.backend,
          engineBackend: manifest.backend,
          gpuBackend: gpu.backend,
          selection: {
            status: 'already-installed',
            code: selection.code,
            gpuBackend: gpu.backend,
            reason: 'The installed engine already matches what this computer selects now.',
          },
        };
      }

      if (controller.signal.aborted) {
        return { ok: false, code: 'download-cancelled', message: 'The engine setup was cancelled.' };
      }

      const engineInstallStartedAt = Date.now();
      const result = await installEngineBinary({
        binDir: activeBinDir,
        downloadsDir: activeDownloadsDir,
        gpu,
        signal: controller.signal,
        onProgress: (progress) =>
          broadcast('speech:progress', {
            kind: 'engine',
            taskId: 'engine-binary',
            ...progress,
          }),
      });
      // A fresh file invalidates any cached "this binary runs" answer.
      clearProbeCache();
      publishInstallState();
      log.info(`Engine install ${result.ok ? 'ok' : `failed: ${result.code}`} (${ENGINE_RELEASE.version})`);
      if (result.backupCleanupFailed) {
        log.warn(`Replaced engine backup could not be removed (${result.backupCleanupCode ?? 'unknown'})`);
      }
      diagMain('info', 'engine', 'engine install settled', {
        ok: result.ok === true,
        code: result.code ?? null,
        bytes: result.bytes ?? null,
        files: Array.isArray(result.files) ? result.files.length : null,
        probeBackend: gpu.backend,
        selectedBackend: result.backend ?? null,
        selectionCode: result.selection?.code ?? null,
        backupCleanupFailed: result.backupCleanupFailed === true,
        backupCleanupCode: result.backupCleanupCode ?? null,
        cancelledAfterSwap: result.cancelledAfterSwap === true,
        durationMs: Date.now() - engineInstallStartedAt,
      });
      return result;
  };

  // The renderer holds this for the WHOLE one-press setup: engine install,
  // model downloads, measured matrix, and final selection. A Start during
  // that window would steal the engine and make auto-select fail. The timer
  // is a crash recovery belt, not a normal path.
  handle('speech:setup-lock', (_event, payload) => {
    if (!payload || typeof payload.locked !== 'boolean') {
      return { ok: false, code: 'invalid-argument', field: 'locked' };
    }
    if (payload.locked) {
      if (eraseInProgress) {
        return {
          ok: false,
          code: 'setup-busy',
          message: 'Sermon Assist erase is running. The setup lock cannot be acquired yet.',
        };
      }
      // A heartbeat refreshes the lock already owned by this setup, even while
      // the internal benchmark engine is running. Only a NEW acquisition is
      // refused while live.
      if (!setupLocked && (getSpeechEngineSnapshot().running || remoteActive)) {
        return {
          ok: false,
          code: 'setup-busy',
          message: 'Sermon Assist is live. Stop it before running setup again.',
        };
      }
      setupLocked = true;
      pendingSetupUnlock = false;
      armSetupLockTimer();
      return { ok: true, locked: true };
    }
    if (eraseInProgress) {
      // Remember that the owning setup asked to release during erase so the
      // erase finally clears setupLocked instead of restoring a dead lock.
      pendingSetupUnlock = true;
      return {
        ok: false,
        code: 'setup-busy',
        deferred: true,
        message: 'Sermon Assist erase is running. The setup lock will be released when erase finishes.',
      };
    }
    pendingSetupUnlock = false;
    setupLocked = false;
    if (setupLockTimer) clearTimeout(setupLockTimer);
    setupLockTimer = null;
    return { ok: true, locked: false };
  });

  // LIVE — read-only GPU probe for the model guidance line. It reports what
  // was observed (and what was not), never a predicted RTF or speedup.
  //
  // in:  {} -> { platform, arch, backend, available, reason, checked, backends }
  handle('speech:gpu-capabilities', async () => probeGpuCapabilities());

  // LIVE — the explicit self-test behind "Test engine". Same probe the start
  // gate uses, but it always re-spawns (no cached success) and broadcasts the
  // failure so the rail and the settings card tell the same story.
  //
  // in:  {} -> { ok, code, message }
  handle('speech:engine-selftest', async () => {
    const busy = refuseIfEraseBusy();
    if (busy) return busy;
    return trackMutation((async () => {
      clearProbeCache();
      const selftestStartedAt = Date.now();
      const result = await probeEngineBinary({ binDir: activeBinDir });
      if (!result.ok) {
        broadcast('speech:error', {
          code: result.code,
          message: result.message,
          fatal: false,
          ...(result.runtimeUrl ? { runtimeUrl: result.runtimeUrl } : {}),
        });
      }
      publishInstallState();
      log.info(`Engine self-test ${result.ok ? 'ok' : `failed: ${result.code}`}`);
      diagMain('info', 'engine', 'self-test finished', {
        ok: result.ok === true,
        code: result.code ?? null,
        durationMs: Date.now() - selftestStartedAt,
      });
      return result;
    })());
  });

  // --- one-click full erase (Phase 6, invariant 6) -------------------------
  //
  // Two phases on purpose, and the split is load-bearing:
  //
  //   { confirm:false } -> a PREVIEW. What would go, how many bytes, and a
  //     sentence saying so. Nothing is touched. This is what the confirmation
  //     dialog renders, and it is why the dialog can show a real number
  //     ("about 3.1 GB of models") instead of a vague warning.
  //   { confirm:true }  -> the erase, after an explicit human decision.
  //
  // Nothing else triggers a delete. A destructive action reached by an
  // unexpected path — a stray invoke, a re-render, a retry — is how a user
  // loses a service's worth of work.
  //
  // in:  { confirm: boolean }
  // out: { ok, confirm, bytesReclaimed, removed:[{id,ok,bytes,code?}],
  //        message, errorCount, benchmarkResultsCleared }
  const runConfirmedErase = async (initialPlan) => {
    // Hold the setup lock across the whole destructive window so a start,
    // install, or another erase cannot race the deletion.
    const priorLock = setupLocked;
    setupLocked = true;
    eraseInProgress = true;
    eraseGeneration += 1;
    pendingSetupUnlock = false;
    if (setupLockTimer) clearTimeout(setupLockTimer);
    setupLockTimer = null;
    try {
      // Abort and AWAIT any in-flight engine install BEFORE deleting files,
      // so its downloader/unpacker cannot recreate bin/ or .part underneath us.
      engineInstallAbort?.abort();
      await installEngineTaskDone;
      // Wait for any in-flight start() that entered before eraseInProgress
      // flipped; the bumped eraseGeneration forces it to refuse before forking.
      if (activeStarts.size > 0) {
        await Promise.allSettled([...activeStarts]);
      }
      // Wait for any in-flight mutating handlers (cloud key writes, history
      // exports/appends, model verification, engine selftest) so none can
      // hold Windows handles or recreate files/keys after erase deletes them.
      if (activeMutations.size > 0) {
        await Promise.allSettled([...activeMutations]);
      }
      // Cancel the measured matrix and wait for it to unwind BEFORE any delete:
      // its startModel callback must never fork a benchmark engine over files
      // that are being removed.
      abortAutoSelect('erase');
      if (autoSelectInFlight) await autoSelectInFlight.catch(() => {});
      // Stop the engine FIRST and await child exit + history flush before any
      // file is deleted: a live process locks files on Windows and can write a
      // final history segment after the delete would have happened.
      const { stopped, settled } = stopSpeechEngine({ reason: 'erase' });
      await settled;
      const teardownOutcome = await settleTeardown();
      await settleHistoryRecording();
      if (teardownOutcome?.exited === false) {
        // Never delete files or report erase success while the engine process
        // may still be alive holding handles or writing history segments.
        log.warn('Erase aborted: speech engine did not exit within timeout');
        return {
          ok: false,
          confirm: true,
          exists: initialPlan.exists,
          bytesReclaimed: 0,
          removed: [{ id: 'engine-stop', ok: false, removed: false, bytes: 0, code: 'engine-still-running' }],
          errorCount: 1,
          rendererCleanup: [],
          engineStopped: false,
          message: 'The speech engine did not stop in time, so nothing was deleted. Close the app and try again.',
        };
      }
      if (stopped) log.info('Speech engine stopped before erase');

      // Cancel and AWAIT every active model download before deleting files,
      // so an in-flight .part cannot recreate a path after removePathStep.
      for (const task of installer.snapshot().activeDownloads || []) {
        await installer.cancel(task.taskId);
      }

      // Recompute the erase plan AFTER everything is quiesced so any model,
      // download, or history directory created while shutting down is deleted
      // instead of skipped via a stale `exists: false` snapshot.
      let plan = initialPlan;
      try {
        plan = await planErase({ userDataDir: app.getPath('userData') });
      } catch (error) {
        log.warn(`Erase re-plan failed: ${error?.code ?? error?.name ?? 'Error'}`);
      }

      const removed = [];
      for (const step of plan.steps) {
        if (!step.exists) continue;
        removed.push(await removePathStep({ id: step.id, target: step.path, bytes: step.bytes }));
      }
      // Verify no known erase directory/files were recreated (e.g. by an
      // installer or writer finishing late) before reporting success.
      const dirHasEntries = async (dir) => {
        try {
          return (await fs.readdir(dir)).length > 0;
        } catch {
          return false;
        }
      };
      const recreatedPlaces = [
        { id: 'engine-binary-recreated', dir: activeBinDir, extraCheck: () => hasEngineBinary(activeBinDir) },
        { id: 'engine-downloads-recreated', dir: activeDownloadsDir },
        { id: 'models-recreated', dir: activeModelsDir },
        { id: 'history-recreated', dir: activeHistoryDir },
      ];
      for (const place of recreatedPlaces) {
        const remains = (await dirHasEntries(place.dir)) || Boolean(place.extraCheck?.());
        if (!remains) continue;
        const retry = await removePathStep({ id: place.id, target: place.dir, bytes: 0 });
        removed.push(retry);
        if (await dirHasEntries(place.dir)) {
          removed.push({
            id: place.id,
            ok: false,
            removed: false,
            bytes: 0,
            code: 'erase-target-recreated',
          });
        }
      }
      // External erase just deleted the history directory behind the store's
      // back; clear its cached inventory so the very next read sees reality.
      history.invalidate();
      clearProbeCache();

      // Every configured cloud key is an explicit erase step with its own
      // failure report — a shared laptop must not keep an API key behind.
      for (const provider of Object.keys(CLOUD_PROVIDERS)) {
        try {
          await cloudKeyStore.clear(provider);
          removed.push({ id: `cloud-key-${provider}`, ok: true, removed: true, bytes: 0 });
        } catch {
          removed.push({
            id: `cloud-key-${provider}`,
            ok: false,
            removed: false,
            bytes: 0,
            code: 'cloud-key-clear-failed',
          });
        }
      }
      cloudEgressConsent.clear();
      remoteActive = false;
      removed.push({ id: 'cloud-egress-consent', ok: true, removed: true, bytes: 0 });
      removed.push({ id: 'remote-session', ok: true, removed: true, bytes: 0 });

      // Benchmark results live in localStorage, not on disk — the steps above
      // cannot reach them, and the store is a renderer module. So this handler
      // cannot clear them and does NOT claim to: it tells the caller what is
      // left, and the renderer clears its own store.
      const rendererCleanup = ['clearBenchmarkResults'];

      const errorCount = removed.filter((step) => !step.ok).length;
      // Count only what was ACTUALLY removed. A partial failure reporting an
      // optimistic total would leave a shared laptop looking clean when it is not.
      const bytesReclaimed = removed.reduce((sum, step) => sum + step.bytes, 0);

      publishInstallState(); // discovery state just changed underneath us
      broadcast('speech:status', { status: 'idle', reason: 'erased', at: Date.now() });

      log.info(
        `Erase complete: ${removed.length} step(s), ${bytesReclaimed} bytes, ${errorCount} failure(s)`
      );

      return {
        ok: errorCount === 0,
        confirm: true,
        exists: plan.exists,
        bytesReclaimed,
        removed,
        errorCount,
        rendererCleanup,
        engineStopped: stopped,
        message:
          errorCount === 0
            ? `Removed everything and freed ${formatBytes(bytesReclaimed)}.`
            : `Freed ${formatBytes(bytesReclaimed)}, but ${errorCount} item(s) could not be removed. Close the app and try again.`,
      };
    } finally {
      eraseInProgress = false;
      if (pendingSetupUnlock) {
        // The owning setup asked to release while erase was running; honor
        // that release now so no ownerless lock can wedge the app.
        pendingSetupUnlock = false;
        setupLocked = false;
        if (setupLockTimer) {
          clearTimeout(setupLockTimer);
          setupLockTimer = null;
        }
      } else {
        setupLocked = priorLock;
        if (priorLock) {
          // Re-arm the crash-recovery belt for a pre-existing held lock.
          armSetupLockTimer();
        } else if (setupLockTimer) {
          clearTimeout(setupLockTimer);
          setupLockTimer = null;
        }
      }
    }
  };

  handle('speech:uninstall', async (_event, payload) => {
    if (payload !== undefined && payload !== null && typeof payload !== 'object') {
      return invalidArgument('payload');
    }

    let plan;
    try {
      plan = await planErase({ userDataDir: app.getPath('userData') });
    } catch (error) {
      log.warn(`Erase plan failed: ${error?.code ?? error?.name ?? 'Error'}`);
      return { ok: false, code: 'erase-plan-failed', message: 'Could not work out what to remove.' };
    }

    if (payload?.confirm !== true) {
      return {
        ok: true,
        confirm: false,
        exists: plan.exists,
        bytesReclaimed: plan.totalBytes,
        removed: [],
        steps: plan.steps,
        message: describeErase(plan, { running: getSpeechEngineSnapshot().running || remoteActive }),
      };
    }

    // Mutex: confirmed erases run strictly one at a time so two concurrent
    // calls cannot interleave their `setupLocked = priorLock` restores.
    const turn = eraseQueue.then(() => runConfirmedErase(plan), () => runConfirmedErase(plan));
    eraseQueue = turn.catch(() => {});
    return turn;
  });

  // LIVE — verifies the installed file (catalog digest, or the sha256 pinned
  // on first fetch) before a model may become the active one. A drop-in
  // file gets pinned here, on first use, with no network call.
  // in:  { modelId: string }
  // out: { ok:true, modelId, bytes, sha256, digestSource, verified:true }
  //      { ok:false, code:'model-not-installed'|'digest-mismatch'|..., message }
  const verifySelection = async (modelId) => {
    if (typeof modelId !== 'string' || !modelId) return invalidArgument('modelId');
    const model = getModel(modelId);
    if (!model) {
      return {
        ok: false,
        code: 'unknown-model',
        field: 'modelId',
        message: `${modelId} is not in the model catalog.`,
      };
    }
    let verdict;
    try {
      verdict = await installer.verify(model);
    } catch (error) {
      log.warn(`Model verify threw: ${error?.code ?? error?.name ?? 'Error'} (${model.fileName})`);
      return {
        ok: false,
        code: 'model-verification-failed',
        message: 'The selected model could not be verified on disk.',
      };
    }
    publishInstallState(); // a first-use pin may have been recorded just now
    if (!verdict.ok) {
      log.info(`Model verify failed: ${verdict.code} (${model.fileName})`);
    }
    return verdict;
  };

  handle('speech:select-model', async (_event, payload) => {
    const busy = refuseIfEraseBusy();
    if (busy) return busy;
    return trackMutation(verifySelection(payload?.modelId));
  });

  // LIVE — Phase 3 benchmark. Forwards to the engine's POST /v1/benchmark.
  //
  // in:  { modelId, clip?, cancel? }
  //      clip  — { pcm: Buffer, transcript: string, sampleRate? }. Electron's
  //               structured clone carries a Buffer/ArrayBuffer across IPC, so
  //               the reference clip does not have to be re-encoded here.
  //      cancel — true means "stop the run that is already going", not "start
  //               a run that immediately stops".
  // out: { ok:true, measured, modelId, engineKind, reason, wer, werDetail, rtf,
  //        firstPartialMs, backend, loadTimeMs, gpuUtilMean, gpuUtilPeak,
  //        peakRssBytes, firstThirdRtf, lastThirdRtf }
  //      { ok:false, code, message }
  //
  // `measured:false` is a SUCCESS here, not a failure: it means the harness
  // ran and correctly declined to invent numbers. It is forwarded verbatim so
  // the panel can say why.
  handle('speech:benchmark', async (_event, payload) => {
    if (payload !== undefined && payload !== null && typeof payload !== 'object') {
      return invalidArgument('payload');
    }

    if (payload?.cancel === true) {
      const modelId = typeof payload.modelId === 'string' ? payload.modelId : null;
      if (!modelId) return invalidArgument('modelId');
      const stopped = await cancelEngineBenchmark(modelId);
      const didStop = stopped.stopped === true;
      log.info(`Benchmark cancel requested (${modelId}): ${didStop ? 'stopped' : 'nothing running'}`);
      // Report honestly rather than claiming a stop that did not happen.
      return { ok: true, cancelled: true, stopped: didStop, modelId };
    }
    const busy = refuseIfEraseBusy();
    if (busy) return busy;

    // No hot-swap on a LIVE SERMON session: the engine belongs to the sermon
    // right now. A benchmark-only engine (started by auto-select or by this
    // handler) is not a sermon session, and runEngineBenchmark needs a live
    // endpoint — so refusing whenever any endpoint existed deadlocked manual
    // benchmarking with no reachable state.
    const liveSession =
      remoteActive ||
      (Boolean(engineEndpointForRequest()) && !getSpeechEngineSnapshot().benchmarkOnly);
    if (liveSession) {
      return {
        ok: false,
        code: 'session-active',
        message:
          'A speech session is already running. Stop it before benchmarking a model.',
      };
    }
    if (autoSelectRunning) {
      return {
        ok: false,
        code: 'auto-select-in-progress',
        message: 'An auto-selection run owns the engine right now. Try again when it finishes.',
      };
    }

    if (typeof payload?.modelId !== 'string' || !payload.modelId) {
      return invalidArgument('modelId');
    }
    const model = getModel(payload.modelId);
    if (!model) {
      return {
        ok: false,
        code: 'unknown-model',
        field: 'modelId',
        message: `${payload.modelId} is not in the model catalog.`,
      };
    }

    let startedBenchmarkEngine = false;
    try {
      if (!engineEndpointForRequest()) {
        const boot = await start(
          {
            enabled: true,
            modelId: payload.modelId,
            providerId: model.providerId ?? 'whispercpp',
            where: 'local',
            engineMode: 'prod',
            benchmarkOnly: true,
            // An internal benchmark is never a sermon session: keep history
            // explicitly off even if a previous start disabled it.
            historyEnabled: false,
          },
          { internalBenchmark: true }
        );
        if (!boot?.ok) {
          return {
            ok: false,
            code: boot?.reason ?? 'benchmark-engine-start-failed',
            message:
              boot?.error?.message ??
              'The speech engine could not be started for this benchmark. Check the engine installation and model.',
          };
        }
        startedBenchmarkEngine = true;
      }
      const outcome = await runEngineBenchmark({
        modelId: payload.modelId,
        clip: payload.clip ?? null,
      });
      return { ok: true, ...outcome };
    } catch (error) {
      // A code only: a message could carry a filesystem path or clip content.
      log.warn(`Benchmark failed: ${error?.code ?? error?.name ?? 'Error'}`);
      return {
        ok: false,
        code: 'benchmark-failed',
        modelId: payload.modelId,
        message: 'The benchmark could not be run. See the engine log for the error code.',
      };
    } finally {
      // A benchmark-only engine is never a sermon session: always release it.
      if (startedBenchmarkEngine) {
        try {
          await stop('benchmark-cleanup');
        } catch {
          // Best effort — the supervisor also bounds engine teardown.
        }
      }
    }
  });

  // LIVE — sequential, measured auto-selection. This is the ONLY path that
  // may change the recommended model without a human picking a row by hand.
  //
  // in:  { clip:{pcm, transcript, sampleRate?}, providerId?, where?, engineMode? }
  // out: { ok, code, reason, results[], decision, selection, verified[],
  //        rejected[], installState }
  //
  // THE HONESTY CONTRACT: every result row came from actually starting the
  // engine with that model and running the committed reference clip. A model
  // that could not be verified, loaded, or measured gets `measured:false`
  // with the reason; no number is inferred from the catalog or the model's
  // name. Selection math lives in shared/speech/modelSelection.js and the
  // start/stop sequence in speech-engine/autoModel.js — both pure and tested
  // with fake engines, so no GPU is needed to prove the ordering.
  const runAutoSelect = async (payload) => {
    if (payload !== undefined && payload !== null && typeof payload !== 'object') {
      return invalidArgument('payload');
    }
    if (autoSelectRunning) {
      return {
        ok: false,
        code: 'auto-select-in-progress',
        message: 'An auto-selection run is already in progress.',
      };
    }
    if (eraseInProgress) {
      return {
        ok: false,
        code: 'setup-busy',
        message: 'Sermon Assist erase is running. Wait for it to finish before auto-selecting.',
      };
    }
    if (setupLocked && payload?.fromSetup === true) {
      // Tightened boundary: the flag is only honoured while the setup lock is
      // actually held and this handler owns the engine run (autoSelectRunning
      // is false above). A plain renderer invoke cannot use it to bypass.
      log.info('Auto-selection running under the active setup lock');
    } else if (setupLocked || installInProgress) {
      return {
        ok: false,
        code: 'setup-busy',
        message: 'Sermon Assist setup is running. Wait for it to finish before auto-selecting.',
      };
    }

    const clip = payload?.clip;
    if (!clip || !clip.pcm || typeof clip.transcript !== 'string' || !clip.transcript.trim()) {
      return invalidArgument('clip');
    }
    const providerId = typeof payload.providerId === 'string' && payload.providerId
      ? payload.providerId
      : 'whispercpp';
    const where = typeof payload.where === 'string' ? payload.where : 'local';
    const engineMode = typeof payload.engineMode === 'string' ? payload.engineMode : 'prod';

    if (where !== 'local' || engineMode !== 'prod') {
      return {
        ok: false,
        code: 'unsupported-mode',
        message:
          'Auto-selection measures models on this computer. It needs This Device and PROD mode — ' +
          'the TEST engine replays canned text and cannot measure anything.',
      };
    }
    if (engineKindForProviderId(providerId) !== 'whisper') {
      return {
        ok: false,
        code: 'provider-not-supported',
        message: 'This provider has no runnable local engine in this build, so no model can be measured.',
      };
    }

    // NO HOT-SWAP. A live session owns the engine; restarting it under a
    // different model mid-service would be the worst possible 'upgrade'.
    if (getSpeechEngineSnapshot().running || remoteActive) {
      return {
        ok: false,
        code: 'session-active',
        message:
          'A speech session is already running. Stop it before auto-selecting a model — ' +
          'weights cannot be hot-swapped while transcription is active, and a local matrix must not tear down a LAN session.',
      };
    }
    const guard = guardrailReport();
    if (guard.status === 'suspended') {
      return {
        ok: false,
        code: 'guardrail-suspended',
        message: guard.lastMessage || 'The speech guardrail has suspended the engine on this computer.',
      };
    }

    const installedIds = [...new Set((buildInstallState().installed || [])
      .map((model) => model?.id)
      .filter((id) => typeof id === 'string' && getModel(id)?.providerId === providerId))];
    if (installedIds.length === 0) {
      return {
        ok: false,
        code: 'no-installed-candidates',
        reason: 'No models for this provider are installed on this computer. Nothing was measured or selected.',
        results: [],
      };
    }
    // Biggest first: the operator wants the largest model that actually
    // keeps up, so start there and step down only when the numbers say so.
    const models = installedIds.map((id) => getModel(id));
    const candidates = [...installedIds].sort((a, b) => {
      const sizeA = Number(getModel(a)?.downloadBytes) || 0;
      const sizeB = Number(getModel(b)?.downloadBytes) || 0;
      return sizeB - sizeA || a.localeCompare(b);
    });

    autoSelectRunning = true;
    autoSelectAbort = new AbortController();
    const { signal } = autoSelectAbort;
    try {
      // Only an actually installed CUDA engine makes a CPU measurement a
      // fallback. A detected GPU with a CPU engine is a repair case, not a
      // reason to reject every CPU measurement.
      const expectedAccel = readEngineManifest(activeBinDir)?.backend === 'cuda';
      const outcome = await runAutoModelSelection({
        candidateIds: candidates,
        models,
        verifyModel: async (modelId) => {
          assertMatrixActive(signal);
          return verifySelection(modelId);
        },
        startModel: async (modelId) => {
          // A quit or erase that arrived during verification/stop must never
          // fork a benchmark engine afterwards.
          assertMatrixActive(signal);
          const reply = await start(
            {
              enabled: true,
              providerId,
              where: 'local',
              engineMode: 'prod',
              modelId,
              benchmarkOnly: true,
            },
            { internalBenchmark: true }
          );
          assertMatrixActive(signal);
          if (!reply?.ok) {
            return { ok: false, reason: reply?.reason || 'The engine refused to start with this model.' };
          }
          return { ok: true, health: reply.health ?? null };
        },
        benchmarkModel: async (modelId) => {
          assertMatrixActive(signal);
          return runEngineBenchmark({ modelId, clip });
        },
        stopModel: async () => stop('auto-select'),
        expectedAccel,
        onProgress: ({ stage, modelId, index, total }) => {
          if (!signal.aborted) {
            publishProgress({ taskId: 'auto-select', stage, modelId, index, total });
          }
        },
      });
      if (signal.aborted) {
        return {
          ok: false,
          code: 'auto-select-aborted',
          reason: 'Auto-selection was cancelled by a lifecycle shutdown or erase. No model was selected.',
          results: outcome.results,
          verified: outcome.verified,
          rejected: outcome.rejected,
          installState: buildInstallState(),
        };
      }

      let selection = null;
      if (outcome.ok && outcome.decision?.modelId) {
        // The final apply goes through the SAME digest check as a manual pick.
        selection = await verifySelection(outcome.decision.modelId);
        if (!selection.ok) {
          return {
            ...outcome,
            ok: false,
            code: 'selection-verification-failed',
            reason: `The winning model failed its final digest check (${selection.code}). Nothing was selected.`,
            selection,
          };
        }
      }

      return {
        ok: outcome.ok,
        code: outcome.code,
        reason: outcome.reason,
        results: outcome.results,
        decision: outcome.decision,
        selection,
        verified: outcome.verified,
        rejected: outcome.rejected,
        installState: buildInstallState(),
      };
    } catch (error) {
      log.warn(`Auto-selection failed: ${error?.code ?? error?.name ?? 'Error'}`);
      return {
        ok: false,
        code: 'auto-select-failed',
        reason: 'Auto-selection could not complete. No model was selected.',
      };
    } finally {
      try {
        await stop('auto-select-cleanup');
      } catch {
        /* the orchestrator already stops; this is the belt */
      }
      // Clear running/abort ONLY after the cleanup stop finishes so a new
      // matrix cannot start inside the cleanup window and get killed by it.
      autoSelectRunning = false;
      autoSelectAbort = null;
      publishInstallState();
    }
  };

  handle('speech:auto-select-model', async (_event, payload) => {
    // Do not let a refused duplicate call overwrite the active run's promise.
    if (autoSelectRunning && autoSelectInFlight) {
      return {
        ok: false,
        code: 'auto-select-in-progress',
        message: 'An auto-selection run is already in progress.',
      };
    }
    const inFlight = runAutoSelect(payload);
    autoSelectInFlight = inFlight;
    try {
      return await inFlight;
    } finally {
      if (autoSelectInFlight === inFlight) autoSelectInFlight = null;
    }
  });

  // --- transcript history (Decision D9 / Phase 4) ---------------------------
  // Argument shapes are documented on SPEECH_INVOKE_CHANNELS above. Every
  // handler validates BEFORE touching disk. Replies carry ids, counts, and
  // bytes — except get/search, whose whole purpose is the text the renderer
  // explicitly asked to read. Hygiene: nothing logged here includes payload
  // text; failures log an error CODE only.

  const historyFailure = (error) => {
    log.warn(`Transcript history operation failed: ${error?.code ?? error?.name ?? 'Error'}`);
    return {
      ok: false,
      code: 'history-error',
      message: error?.message ?? 'Transcript history is unavailable right now.',
    };
  };

  /** No history writes when the privacy toggle is off, or a live session owns the store. */
  const refuseHistoryWrite = () =>
    historyEnabled
      ? {
          ok: false,
          code: 'history-session-active',
          message: 'A live speech session owns transcript history. Segments come from the engine only.',
        }
      : {
          ok: false,
          code: 'history-disabled',
          message: 'Transcript history is turned off for this session.',
        };

  const hasOnlyKeys = (obj, allowed) =>
    Object.keys(obj).every((key) => allowed.includes(key));

  // Summaries only — no segment text crosses the list boundary.
  handle('speech:history:list', async () => {
    try {
      const [sessions, status] = await Promise.all([history.listSessions(), history.getStatus()]);
      return { ok: true, sessions, status };
    } catch (error) {
      return historyFailure(error);
    }
  });

  // in: { sessionId } -> one record WITH its segments (the only full read).
  handle('speech:history:get', async (_event, payload) => {
    if (typeof payload?.sessionId !== 'string' || !payload.sessionId) {
      return invalidArgument('sessionId');
    }
    try {
      return await history.getSession(payload.sessionId);
    } catch (error) {
      return historyFailure(error);
    }
  });

  // in: { query } -> matching summaries + segment excerpts (bounded).
  handle('speech:history:search', async (_event, payload) => {
    if (typeof payload?.query !== 'string') return invalidArgument('query');
    try {
      return await history.searchHistory(payload.query);
    } catch (error) {
      return historyFailure(error);
    }
  });

  // in: { format?: 'json'|'text', sessionId?: string }
  // out: { ok, path, bytes, format, sessionCount } | { ok:false, code }
  handle('speech:history:export', async (_event, payload) => {
    const busy = refuseIfEraseBusy();
    if (busy) return busy;
    if (!historyEnabled) return refuseHistoryWrite();
    if (payload !== undefined && payload !== null && typeof payload !== 'object') {
      return invalidArgument('payload');
    }
    if (payload?.format !== undefined && payload.format !== 'json' && payload.format !== 'text') {
      return {
        ok: false,
        code: 'invalid-argument',
        field: 'format',
        message: "format must be 'json' or 'text'",
      };
    }
    return trackMutation((async () => {
      try {
        return await history.exportHistory({
          format: payload?.format ?? 'json',
          sessionId: payload?.sessionId ?? null,
        });
      } catch (error) {
        return historyFailure(error);
      }
    })());
  });

  // Phase 0 invariant 6's transcript slice: erase everything, report bytes.
  // Never erase under a live session: the supervisor can still write a final
  // segment after the delete, leaving a partial archive with a false success.
  handle('speech:history:erase', async () => {
    const busy = refuseIfEraseBusy();
    if (busy) return busy;
    if (engineEndpointForRequest() || remoteActive) {
      return {
        ok: false,
        code: 'history-session-active',
        message: 'A live speech session owns transcript history. Stop it before erasing.',
      };
    }
    return trackMutation((async () => {
      try {
        return await history.eraseAll();
      } catch (error) {
        return historyFailure(error);
      }
    })());
  });

  // Restricted diagnostic write path: { op:'begin'|'segment'|'event'|'end', ... }.
  // The SUPERVISOR is the real writer (every speech:start forwards the shared
  // store — see `start` above). While a live session or a history-disabled
  // start is active, renderer fabrication of transcript segments is refused;
  // otherwise the whitelisted, bounded, redacted shape keeps the path testable.
  handle('speech:history:append', async (_event, payload) => {
    const busy = refuseIfEraseBusy();
    if (busy) return busy;
    if (!historyEnabled) return refuseHistoryWrite();
    if (payload === null || typeof payload !== 'object') return invalidArgument('op');
    const { op } = payload;
    // Diagnostic 'event' rows (VAD / lane / detector notes) are allowed while
    // a live session owns the store; transcript 'begin'/'segment'/'end' are
    // refused so the renderer cannot fabricate sermon words.
    if (op !== 'event' && (engineEndpointForRequest() || remoteActive)) {
      return refuseHistoryWrite();
    }
    return trackMutation((async () => {
      if (op === 'begin') {
        if (payload.session !== undefined && (payload.session === null || typeof payload.session !== 'object')) {
          return invalidArgument('session');
        }
        const meta = payload.session ?? {};
        if (!hasOnlyKeys(meta, ['sessionId', 'startedAt', 'modelId', 'providerId', 'where'])) {
          return invalidArgument('session');
        }
        try {
          return await history.beginSession(meta);
        } catch (error) {
          return historyFailure(error);
        }
      }
      if (op === 'segment') {
        if (typeof payload.sessionId !== 'string' || !payload.sessionId) {
          return invalidArgument('sessionId');
        }
        if (payload.segment === null || typeof payload.segment !== 'object') {
          return invalidArgument('segment');
        }
        const segment = payload.segment;
        if (
          !hasOnlyKeys(segment, ['segmentId', 'tStartMs', 'tEndMs', 'text', 'confidence', 'providerId', 'kind', 'noSpeechProb']) ||
          (typeof segment.text === 'string' && segment.text.length > 4000)
        ) {
          return invalidArgument('segment');
        }
        try {
          return await history.appendSegment(payload.sessionId, {
            ...segment,
            text: redactText(segment.text),
          });
        } catch (error) {
          return historyFailure(error);
        }
      }
      if (op === 'event') {
        if (typeof payload.sessionId !== 'string' || !payload.sessionId) {
          return invalidArgument('sessionId');
        }
        if (payload.event === null || typeof payload.event !== 'object') {
          return invalidArgument('event');
        }
        if (!hasOnlyKeys(payload.event, ['type', 'atMs', 'tStartMs', 'tEndMs', 'confidence', 'lane', 'action', 'reference', 'detector', 'code', 'modelId', 'providerId'])) {
          return invalidArgument('event');
        }
        // Every whitelisted string field is redacted, not just the prose ones:
        // metadata like type/modelId/providerId can carry a pasted address or
        // phone number just as easily as `reference` can.
        const event = {};
        for (const [field, value] of Object.entries(payload.event)) {
          event[field] = typeof value === 'string' ? redactText(value) : value;
        }
        try {
          return await history.appendEvent(payload.sessionId, event);
        } catch (error) {
          return historyFailure(error);
        }
      }
      if (op === 'end') {
        if (typeof payload.sessionId !== 'string' || !payload.sessionId) {
          return invalidArgument('sessionId');
        }
        const patch = payload.patch ?? {};
        if (!hasOnlyKeys(patch, ['endedAt', 'durationMs', 'werEstimate'])) {
          return invalidArgument('patch');
        }
        try {
          return await history.endSession(payload.sessionId, patch);
        } catch (error) {
          return historyFailure(error);
        }
      }
      return {
        ok: false,
        code: 'invalid-argument',
        field: 'op',
        message: 'op must be one of begin, segment, event, or end',
      };
    })());
  });

  registered = Object.freeze({
    start,
    stop,
    getState,
    getInstallState: () => buildInstallState(),
    publishInstallState,
    publishProgress,
    history,
  });

  log.info(
    `Speech IPC registered (engine discovery: ${engineInstallState.mode}${engineInstallState.available ? '' : ', nothing installed'})`
  );
  return registered;
}
