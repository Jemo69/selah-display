import { app } from 'electron';
import updaterPkg from 'electron-updater';

const { autoUpdater } = updaterPkg;

// Answered from memory so MCP polling never hits the network twice while a
// download is running. Reset only by a fresh check.
const state = {
  available: false,
  version: null,
  downloaded: false,
  downloading: false,
  downloadError: null,
};

async function check() {
  autoUpdater.autoDownload = false;
  const result = await autoUpdater.checkForUpdates();
  const info = result?.updateInfo;
  const current = app.getVersion();
  const available = result
    ? (typeof result.isUpdateAvailable === 'boolean'
      ? result.isUpdateAvailable
      : Boolean(info?.version && info.version !== current))
    : false;
  state.available = available;
  state.version = available ? info?.version ?? null : null;
  return status(current);
}

function status(currentVersion = app.getVersion()) {
  return {
    currentVersion,
    updateAvailable: state.available,
    updateVersion: state.version,
    downloaded: state.downloaded,
    downloading: state.downloading,
    downloadError: state.downloadError,
    channel: autoUpdater.channel || 'latest',
  };
}

function startDownload() {
  if (state.downloading || state.downloaded) return;
  state.downloading = true;
  state.downloadError = null;
  autoUpdater.downloadUpdate()
    .then(() => { state.downloaded = true; })
    .catch((error) => { state.downloadError = error?.message || String(error); })
    .finally(() => { state.downloading = false; });
}

export async function handleUpdateRequest(action, payload = {}) {
  switch (action) {
    case 'check':
      // Polling during a download answers from memory instead of hitting
      // the release feed on every call.
      if (state.downloading || state.downloaded) return status();
      return check();
    case 'install': {
      if (payload.confirm !== true) {
        throw new Error('Pass confirm: true to install an update and restart Selah.');
      }
      if (!state.downloaded) {
        startDownload();
        return { status: 'downloading', updateVersion: state.version };
      }
      autoUpdater.quitAndInstall();
      return { status: 'installing' };
    }
    default:
      throw new Error(`Unknown update action: ${action}`);
  }
}

export function __resetUpdateStateForTest() {
  state.available = false;
  state.version = null;
  state.downloaded = false;
  state.downloading = false;
  state.downloadError = null;
}
