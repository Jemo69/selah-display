// @vitest-environment node
/**
 * tests/speech/mainRound3.test.js — Round 3 main.js lifecycle fixes:
 *   - a second before-quit while teardown is settling prevents default instead
 *     of letting the app exit before the speech/history flush;
 *   - uncaughtException journals and then exits non-zero (never swallowed);
 *   - permission handlers are installed on the default session AND on the
 *     `persist:selah-browser` in-app browser partition.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';

const { appEvents, defaultSession, browserSession, diagMain, stopSpeech, settleHistory } = vi.hoisted(() => {
  const appEvents = {};
  const defaultSession = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
  };
  const browserSession = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
  };
  return {
    appEvents,
    defaultSession,
    browserSession,
    diagMain: vi.fn(),
    stopSpeech: vi.fn(async () => {}),
    settleHistory: vi.fn(async () => {}),
  };
});

vi.mock('electron', () => ({
  app: globalThis.__MAIN_ROUND3_APP__,
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBox: vi.fn() },
  Menu: { setApplicationMenu: vi.fn() },
  session: {
    defaultSession,
    fromPartition: vi.fn((name) => (name === 'persist:selah-browser' ? browserSession : null)),
  },
}));

vi.mock('electron-store', () => ({
  default: class { get() { return false; } },
}));

vi.mock('../../main/userDataPin.js', () => ({}));
vi.mock('../../main/modalBridge.js', () => ({ initModalBridge: vi.fn(), requestRendererModal: vi.fn() }));
vi.mock('../../main/permissionPolicy.js', () => ({
  decidePermission: vi.fn(() => ({ allowed: false, reason: 'policy-denied' })),
  resolveControlWindowMatch: vi.fn(() => false),
}));
vi.mock('../../main/paths.js', () => ({ isDev: false, resolveProductionPath: (p) => p }));
vi.mock('../../main/windows.js', () => ({ createWindow: vi.fn(() => null) }));
vi.mock('../../main/updater.js', () => ({ checkForUpdates: vi.fn() }));
vi.mock('../../main/ipc.js', () => ({ registerIpcHandlers: vi.fn() }));
vi.mock('../../main/inAppBrowser.js', () => ({ openInAppBrowser: vi.fn(), registerInAppBrowserIpc: vi.fn() }));
vi.mock('../../main/menuBridge.js', () => ({ makeMenuAPI: vi.fn(() => ({})) }));
vi.mock('../../main/singleInstance.js', () => ({ setupSingleInstanceLock: vi.fn(() => true) }));
vi.mock('../../main/fileHandler.js', () => ({
  handleFileOpen: vi.fn(),
  extractFilePathFromArgs: vi.fn(() => null),
  setPendingFile: vi.fn(),
}));
vi.mock('../../main/displayDetection.js', () => ({ handleDisplayChange: vi.fn() }));
vi.mock('../../main/startup.js', () => ({ performStartupSequence: vi.fn(async () => null) }));
vi.mock('../../main/cleanup.js', () => ({ performCleanup: vi.fn() }));
vi.mock('../../main/loadingWindow.js', () => ({ createLoadingWindow: vi.fn() }));
vi.mock('../../main/logger.js', () => ({
  default: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  flushMainLogsSync: vi.fn(),
  closeMainLogsSync: vi.fn(),
}));
vi.mock('../../main/speechIpc.js', () => ({
  registerSpeechIpc: vi.fn(() => ({ start: vi.fn(), stop: stopSpeech })),
}));
vi.mock('../../main/speechEngine.js', () => ({ settleHistoryRecording: settleHistory }));
vi.mock('../../main/diagnosticsLog.js', () => ({
  registerDiagnosticsIpc: vi.fn(),
  diagMain,
  flushDiagnosticsSync: vi.fn(),
  closeDiagnosticsSync: vi.fn(),
}));

beforeAll(async () => {
  globalThis.__MAIN_ROUND3_USER_DATA__ = '/tmp/selah-main-round3';
  globalThis.__MAIN_ROUND3_APP__ = {
    isQuitting: false,
    on: (event, listener) => { (appEvents[event] ||= []).push(listener); },
    exit: vi.fn(),
    quit: vi.fn(),
    disableHardwareAcceleration: vi.fn(),
    commandLine: { appendSwitch: vi.fn() },
    getPath: () => globalThis.__MAIN_ROUND3_USER_DATA__,
    whenReady: () => Promise.resolve(),
  };
  await import('../../main.js');
  // Let the app.whenReady().then(...) block install the permission handlers.
  await vi.waitFor(() => expect(defaultSession.setPermissionRequestHandler).toHaveBeenCalled());
});

describe('Round 3 — main.js crash and quit semantics', () => {
  it('a second before-quit while settling prevents default', async () => {
    const beforeQuit = appEvents['before-quit'][0];
    expect(typeof beforeQuit).toBe('function');
    const first = { preventDefault: vi.fn() };
    const second = { preventDefault: vi.fn() };
    beforeQuit(first);
    beforeQuit(second);
    expect(first.preventDefault).toHaveBeenCalled();
    expect(second.preventDefault).toHaveBeenCalled();
    await vi.waitFor(() => expect(stopSpeech).toHaveBeenCalledWith('quit'));
  });

  it('uncaughtException is journaled and exits non-zero', () => {
    const handler = process.listeners('uncaughtException').at(-1);
    expect(typeof handler).toBe('function');
    const app = globalThis.__MAIN_ROUND3_APP__;
    handler(new Error('unexpected main fault'));
    expect(diagMain).toHaveBeenCalledWith('error', 'main', 'uncaught exception', expect.objectContaining({
      error: 'unexpected main fault',
    }));
    expect(app.exit).toHaveBeenCalledWith(1);
  });

  it('installs permission handlers on the in-app browser partition too', () => {
    expect(defaultSession.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(defaultSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    expect(browserSession.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(browserSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
  });
});
