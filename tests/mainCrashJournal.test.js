// @vitest-environment node
/**
 * tests/mainCrashJournal.test.js — real on-disk proof that fatal main-process
 * faults and shutdown actually flush the diagnostics journal and main log,
 * rather than losing queued lines to an unref'd 1 s batch timer.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { appEvents, defaultSession, browserSession, app } = vi.hoisted(() => {
  const appEvents = {};
  const app = {
    isQuitting: false,
    on: (event, listener) => { (appEvents[event] ||= []).push(listener); },
    exit: vi.fn(),
    quit: vi.fn(),
    disableHardwareAcceleration: vi.fn(),
    commandLine: { appendSwitch: vi.fn() },
    getPath: () => globalThis.__MAIN_JOURNAL_USER_DATA__,
    whenReady: () => Promise.resolve(),
  };
  return {
    appEvents,
    app,
    defaultSession: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
    browserSession: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
  };
});

vi.mock('electron', () => ({
  app,
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBox: vi.fn() },
  Menu: { setApplicationMenu: vi.fn() },
  session: {
    defaultSession,
    fromPartition: vi.fn((name) => (name === 'persist:selah-browser' ? browserSession : null)),
  },
}));

vi.mock('electron-store', () => ({ default: class { get() { return false; } } }));
vi.mock('../main/userDataPin.js', () => ({}));
vi.mock('../main/modalBridge.js', () => ({ initModalBridge: vi.fn(), requestRendererModal: vi.fn() }));
vi.mock('../main/permissionPolicy.js', () => ({
  decidePermission: vi.fn(() => ({ allowed: false, reason: 'policy-denied' })),
  resolveControlWindowMatch: vi.fn(() => false),
}));
vi.mock('../main/paths.js', () => ({ isDev: false, resolveProductionPath: (p) => p }));
vi.mock('../main/windows.js', () => ({ createWindow: vi.fn(() => null) }));
vi.mock('../main/updater.js', () => ({ checkForUpdates: vi.fn() }));
vi.mock('../main/ipc.js', () => ({ registerIpcHandlers: vi.fn() }));
vi.mock('../main/inAppBrowser.js', () => ({ openInAppBrowser: vi.fn(), registerInAppBrowserIpc: vi.fn() }));
vi.mock('../main/menuBridge.js', () => ({ makeMenuAPI: vi.fn(() => ({})) }));
vi.mock('../main/singleInstance.js', () => ({ setupSingleInstanceLock: vi.fn(() => true) }));
vi.mock('../main/fileHandler.js', () => ({
  handleFileOpen: vi.fn(),
  extractFilePathFromArgs: vi.fn(() => null),
  setPendingFile: vi.fn(),
}));
vi.mock('../main/displayDetection.js', () => ({ handleDisplayChange: vi.fn() }));
vi.mock('../main/startup.js', () => ({ performStartupSequence: vi.fn(async () => null) }));
vi.mock('../main/cleanup.js', () => ({ performCleanup: vi.fn() }));
vi.mock('../main/loadingWindow.js', () => ({ createLoadingWindow: vi.fn() }));
vi.mock('../main/speechIpc.js', () => ({ registerSpeechIpc: vi.fn(() => null) }));
vi.mock('../main/speechEngine.js', () => ({ settleHistoryRecording: vi.fn(async () => {}) }));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'selah-main-journal-'));
const diagPath = () => path.join(TMP, 'selah-diagnostics.log');
const mainLogPath = () => path.join(TMP, 'selah-main.log');

let registeredUncaught = null;
let registeredRejection = null;
let diagnosticsModule = null;
let loggerModule = null;
let consoleSpies = [];

beforeAll(async () => {
  // The real logger echoes messages to console; silence the RPC log stream so
  // worker teardown cannot race a pending onUserConsoleLog message.
  consoleSpies = ['log', 'info', 'warn', 'error', 'debug'].map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {})
  );
  globalThis.__MAIN_JOURNAL_USER_DATA__ = TMP;
  diagnosticsModule = await import('../main/diagnosticsLog.js');
  loggerModule = (await import('../main/logger.js')).default;
  diagnosticsModule.configureMainDiagnosticsDir(TMP);
  (await import('../main/logger.js')).configureMainLogFile(TMP);
  await import('../main.js');
  await vi.waitFor(() => expect(defaultSession.setPermissionRequestHandler).toHaveBeenCalled());
  registeredUncaught = process.listeners('uncaughtException').at(-1);
  registeredRejection = process.listeners('unhandledRejection').at(-1);
});

afterAll(async () => {
  if (registeredUncaught) process.off('uncaughtException', registeredUncaught);
  if (registeredRejection) process.off('unhandledRejection', registeredRejection);
  // Keep console spies installed through worker teardown: any late async
  // logger line must not leave a pending RPC message on the worker channel.
  void consoleSpies;
  fs.rmSync(TMP, { recursive: true, force: true });
  // Drain any in-flight worker console RPC from earlier files in this worker.
  await new Promise((resolve) => setTimeout(resolve, 200));
});

describe('main.js real log-file flushing', () => {
  it('flushes the crash journal to disk synchronously before app.exit(1)', () => {
    app.exit.mockClear();
    registeredUncaught(new Error('real crash from main'));
    // No wait: the 1 s unref'd writer timer has not fired.
    expect(app.exit).toHaveBeenCalledWith(1);
    expect(fs.existsSync(diagPath())).toBe(true);
    const contents = fs.readFileSync(diagPath(), 'utf8');
    expect(contents).toContain('uncaught exception');
    expect(contents).toContain('real crash from main');
  });

  it('journals and exits non-zero on unhandledRejection too', () => {
    app.exit.mockClear();
    registeredRejection(new Error('real rejected promise'));
    expect(app.exit).toHaveBeenCalledWith(1);
    expect(fs.readFileSync(diagPath(), 'utf8')).toContain('unhandled rejection');
    expect(fs.readFileSync(diagPath(), 'utf8')).toContain('real rejected promise');
  });

  it('flushes and closes both journals on before-quit / will-quit', async () => {
    const log = loggerModule('CrashJournal');
    log.error('real main error line');
    diagnosticsModule.diagMain('info', 'main', 'real shutdown diag line');
    expect(fs.existsSync(mainLogPath())).toBe(false);

    appEvents['before-quit'][0]({ preventDefault: vi.fn() });
    expect(fs.readFileSync(mainLogPath(), 'utf8')).toContain('real main error line');
    expect(fs.readFileSync(diagPath(), 'utf8')).toContain('real shutdown diag line');

    app.isQuitting = false;
    // Re-queue after before-quit: will-quit must flush + close that tail too.
    log.error('final shutdown main line');
    appEvents['will-quit'][0]();
    expect(fs.readFileSync(mainLogPath(), 'utf8')).toContain('final shutdown main line');
    // Let the before-quit Promise.race settle before environment teardown.
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('drains an in-flight BatchedLogWriter batch during flushSync', async () => {
    const { BatchedLogWriter } = await import('../main/batchedLogWriter.js');
    const logFile = path.join(TMP, 'inflight-writer.log');
    const writer = new BatchedLogWriter(logFile, { flushIntervalMs: 5000 });
    writer.write('inflight-line-1');
    // Start async flush so the batch leaves `queue` and sits in `inFlightBatch`.
    const flushing = writer.flush();
    writer.flushSync();
    await flushing;
    const contents = fs.readFileSync(logFile, 'utf8');
    expect(contents).toContain('inflight-line-1');
    // Must not duplicate the line.
    expect(contents.match(/inflight-line-1/g)).toHaveLength(1);
    await writer.close();
  });
});
