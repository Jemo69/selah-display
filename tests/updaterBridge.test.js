// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  autoUpdater: {
    autoDownload: true,
    channel: null,
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  },
}));

vi.mock('electron', () => ({ app: { getVersion: () => '7.4.0' } }));
vi.mock('electron-updater', () => ({ default: { autoUpdater: mocks.autoUpdater } }));

import { handleUpdateRequest, __resetUpdateStateForTest } from '../main/updaterBridge.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('updater bridge actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetUpdateStateForTest();
    mocks.autoUpdater.channel = null;
  });

  it('reports the current version and a newer available build', async () => {
    mocks.autoUpdater.checkForUpdates.mockResolvedValue({
      updateInfo: { version: '7.5.0' },
      isUpdateAvailable: true,
    });
    const result = await handleUpdateRequest('check');
    expect(result).toMatchObject({
      currentVersion: '7.4.0',
      updateAvailable: true,
      updateVersion: '7.5.0',
      downloaded: false,
      downloading: false,
      channel: 'latest',
    });
    expect(mocks.autoUpdater.autoDownload).toBe(false);
  });

  it('refuses to install without confirm', async () => {
    await expect(handleUpdateRequest('install', {})).rejects.toThrow(/confirm: true/);
    expect(mocks.autoUpdater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('downloads first, answers polling from memory, then installs', async () => {
    mocks.autoUpdater.checkForUpdates.mockResolvedValue({
      updateInfo: { version: '7.5.0' },
      isUpdateAvailable: true,
    });
    await handleUpdateRequest('check');
    mocks.autoUpdater.downloadUpdate.mockResolvedValue(undefined);

    const first = await handleUpdateRequest('install', { confirm: true });
    expect(first).toEqual({ status: 'downloading', updateVersion: '7.5.0' });
    expect(mocks.autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.autoUpdater.quitAndInstall).not.toHaveBeenCalled();

    await flush();
    const poll = await handleUpdateRequest('check');
    expect(poll).toMatchObject({ downloaded: true, downloading: false });
    expect(mocks.autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    const second = await handleUpdateRequest('install', { confirm: true });
    expect(second).toEqual({ status: 'installing' });
    expect(mocks.autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown actions', async () => {
    await expect(handleUpdateRequest('self-destruct')).rejects.toThrow(/Unknown update action/);
  });
});
