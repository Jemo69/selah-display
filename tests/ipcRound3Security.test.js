// @vitest-environment node
/**
 * tests/ipcRound3Security.test.js — regression coverage for Round 3 main/ipc.js
 * security fixes:
 *   - resolveBibleFilePath rejects traversal / absolute / unsafe ids;
 *   - parse-lyrics-file and easyworship:open-folder refuse untrusted senders;
 *   - mcp:get-info advertises `${backendBaseUrl()}/mcp`.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { ipcHandles, electronState } = vi.hoisted(() => {
  const ipcHandles = {};
  const electronState = {
    fromWebContents: null,
    openFolder: vi.fn(async () => {}),
  };
  return { ipcHandles, electronState };
});

vi.mock('electron', () => ({
  ipcMain: { handle: (channel, handler) => { ipcHandles[channel] = handler; }, on: vi.fn() },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
  nativeTheme: {},
  BrowserWindow: {
    fromWebContents: (sender) => electronState.fromWebContents?.(sender),
    getAllWindows: () => [],
  },
  app: {
    getPath: () => globalThis.__IPC_ROUND3_USER_DATA__,
    getVersion: () => '1.0.0',
    on: vi.fn(),
  },
}));

vi.mock('electron-store', () => ({ default: class { get() { return null; } set() {} } }));
vi.mock('electron-updater', () => ({ default: { autoUpdater: { on: vi.fn() } } }));
vi.mock('../main/recents.js', () => ({
  addRecent: vi.fn(), getRecents: vi.fn(() => []), clearRecents: vi.fn(), subscribe: vi.fn(),
}));
vi.mock('../main/paths.js', () => ({ resolveProductionPath: (...parts) => path.join(...parts) }));
vi.mock('../main/secureTokenStore.js', () => ({}));
vi.mock('../main/atomicFileSave.js', () => ({ saveTextFileAtomically: vi.fn() }));
vi.mock('../main/progressWindow.js', () => ({ createProgressWindow: vi.fn() }));
vi.mock('../main/adminKey.js', () => ({ getAdminKey: vi.fn(() => null), onAdminKeyAvailable: vi.fn() }));
vi.mock('../main/lyricsProviders/index.js', () => ({
  fetchLyricsByProvider: vi.fn(), getProviderDefinitions: vi.fn(() => []),
  getProviderKeyState: vi.fn(), removeProviderKey: vi.fn(), saveProviderKey: vi.fn(),
  searchAllProviders: vi.fn(),
}));
vi.mock('../main/easyWorship.js', () => ({
  openFolder: (...args) => electronState.openFolder(...args),
}));
vi.mock('../main/presentation.js', () => ({}));
vi.mock('../main/displayManager.js', () => ({}));
vi.mock('../main/systemFonts.js', () => ({ loadSystemFonts: vi.fn() }));
vi.mock('../main/themePreferences.js', () => ({ saveDarkModePreference: vi.fn() }));
vi.mock('../main/fileHandler.js', () => ({ handleFileOpen: vi.fn() }));
vi.mock('../main/setlistExport.js', () => ({ exportSetlistToPDF: vi.fn(), exportSetlistToTXT: vi.fn() }));
vi.mock('../main/userTemplates.js', () => ({}));
vi.mock('../shared/bible/index.js', () => ({ parseBible: vi.fn(), buildSearchIndex: vi.fn() }));
vi.mock('../main/logger.js', () => ({
  default: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../main/lyricWatcher.js', () => ({ registerLyricWatcherHandlers: vi.fn() }));

import { registerIpcHandlers } from '../main/ipc.js';
import { backendBaseUrl } from '../main/utils.js';
import { untrustedIpcResponse } from '../main/ipcSecurity.js';

const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lyric-ipc-round3-'));

const trustedEvent = () => {
  const win = { isDestroyed: () => false, webContents: { getURL: () => 'http://localhost:5174/' } };
  const sender = { __win: win };
  electronState.fromWebContents = (candidate) => (candidate === sender ? win : null);
  return { sender, senderFrame: { url: 'http://localhost:5174/' } };
};

const untrustedEvent = () => {
  const win = { isDestroyed: () => false, webContents: { getURL: () => 'http://localhost:5174/' } };
  const sender = { __win: win };
  electronState.fromWebContents = (candidate) => (candidate === sender ? win : null);
  return { sender, senderFrame: { url: 'https://evil.example/frame' } };
};

beforeAll(() => {
  globalThis.__IPC_ROUND3_USER_DATA__ = USER_DATA;
  registerIpcHandlers({ getMainWindow: () => null });
});

describe('main/ipc.js Round 3 security regressions', () => {
  it('validates bible ids before saving or deleting', async () => {
    const event = trustedEvent();
    const badIds = ['../escape', '..', '.', '/etc/passwd', 'a/b', 'sub\\file', '', 'bad%2e%2e', 'a.json/../b'];
    for (const id of badIds) {
      const saved = await ipcHandles['bible:save'](event, { id, data: { books: {} } });
      expect(saved.success, id).toBe(false);
      const deleted = await ipcHandles['bible:delete'](event, { id });
      expect(deleted.success, id).toBe(false);
    }
    const biblesDir = path.join(USER_DATA, 'bibles');
    expect(fs.existsSync(path.join(biblesDir, 'escape.json'))).toBe(false);
    expect(fs.existsSync(biblesDir) ? fs.readdirSync(biblesDir) : []).toEqual([]);

    const ok = await ipcHandles['bible:save'](event, { id: 'KJV', data: { books: ['Genesis'] } });
    expect(ok.success).toBe(true);
    expect(fs.readFileSync(path.join(biblesDir, 'KJV.json'), 'utf8')).toContain('Genesis');
    expect((await ipcHandles['bible:delete'](event, { id: 'KJV' })).success).toBe(true);
    expect(fs.existsSync(path.join(biblesDir, 'KJV.json'))).toBe(false);
  });

  it('gates parse-lyrics-file and easyworship:open-folder on trusted senders', async () => {
    const untrusted = untrustedEvent();
    expect(await ipcHandles['parse-lyrics-file'](untrusted, { rawText: 'Amazing Grace' }))
      .toEqual(untrustedIpcResponse('parse-lyrics-file'));
    expect(await ipcHandles['easyworship:open-folder'](untrusted, { path: '/tmp/church' }))
      .toEqual(untrustedIpcResponse('easyworship:open-folder'));
    expect(electronState.openFolder).not.toHaveBeenCalled();

    const event = trustedEvent();
    const parsed = await ipcHandles['parse-lyrics-file'](event, { rawText: 'Amazing Grace\nHow sweet the sound' });
    expect(parsed.success).toBe(true);
    expect(JSON.stringify(parsed.payload)).toContain('Amazing Grace');

    electronState.openFolder.mockClear();
    expect(await ipcHandles['easyworship:open-folder'](event, { path: '/tmp/church' }))
      .toEqual({ success: true });
    expect(electronState.openFolder).toHaveBeenCalledWith('/tmp/church');
  });

  it('advertises the real backend MCP endpoint', async () => {
    const info = await ipcHandles['mcp:get-info']();
    expect(info.success).toBe(true);
    expect(info.httpUrl).toBe(`${backendBaseUrl()}/mcp`);
    expect(info.httpUrl).toMatch(/\/mcp$/);
  });
});
