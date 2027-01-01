import { BrowserWindow, nativeTheme, dialog, app } from 'electron';
import { prewarmCredentials } from './providerCredentials.js';
import { isDev } from './paths.js';
import { startBackend } from './backend.js';
import { createWindow } from './windows.js';
import { resolveStartupRoute, getObsDockWindowOptions, logObsDockMode } from './obsDockStartup.js';
import { checkForUpdates } from './updater.js';
import { getAdminKeyWithRetry } from './adminKey.js';
import { initDisplayManager } from './displayManager.js';
import { performStartupDisplayCheck } from './displayDetection.js';
import { processPendingFile } from './fileHandler.js';
import { updateLoadingStatus, closeLoadingWindow } from './loadingWindow.js';
import { preloadSystemFonts } from './systemFonts.js';
import { getSavedDarkMode } from './themePreferences.js';
import createMainLogger from './logger.js';

const log = createMainLogger('Startup');

export async function handleMissingAdminKey() {
  const message = 'Selah requires the administrative key to unlock local access.';
  log.error('Admin key unavailable after retries; keeping renderer hidden.');

  try {
    dialog.showErrorBox('Admin Key Required', `${message}\n\nRestore the secure secrets store and restart the application.`);
  } catch (error) {
    log.error('Failed to present admin key error dialog:', error);
  }

  try {
    if (typeof app.hide === 'function') {
      app.hide();
    }
    app.exitCode = 1;
    app.quit();
  } catch (error) {
    log.error('Error during quit:', error);
  }
}

export function prewarmResources() {
  Promise.all([
    import('./lyricsProviders/providers/openHymnal.js').then(mod => mod.loadDataset()),
    prewarmCredentials(),
    preloadSystemFonts()
  ]).then(() => {
    log.info('Lyrics provider resources pre-warmed');
  }).catch(error => {
    log.warn('Failed to pre-warm lyrics resources:', error);
  });
}

/**
 * Setup main window close handler to close output windows
 * @param {BrowserWindow} mainWindow - The main window instance
 */
export function setupMainWindowCloseHandler(mainWindow) {
  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      return;
    }

    log.info('Main window closing, shutting down output windows...');
    try {
      const windows = BrowserWindow.getAllWindows();
      const outputRoutes = ['/stage', '/output1', '/output2'];

      windows.forEach(win => {
        if (!win || win.isDestroyed() || win.id === mainWindow.id) return;

        try {
          const url = win.webContents.getURL();
          const isOutputWindow = outputRoutes.some(route => url.includes(route));
          if (isOutputWindow) {
            log.info('Closing output window:', url);
            win.close();
          }
        } catch (err) {
          log.warn('Error closing output window on main close:', err);
        }
      });
    } catch (error) {
      log.error('Error closing output windows on main close:', error);
    }
  });
}

/**
 * Setup native theme handling
 * @param {BrowserWindow} mainWindow - The main window instance
 * @param {Object} menuAPI - Menu API object
 */
export function setupNativeTheme(mainWindow, menuAPI) {
  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      menuAPI.updateDarkModeMenu();
    }
  });
}

/**
 * Handle backend startup error
 * @param {Error} error - The error that occurred
 * @param {Function} requestRendererModal - Modal request function
 * @returns {Promise<BrowserWindow|null>} - The created main window or null
 */
export async function handleBackendStartupError(error, requestRendererModal) {
  log.error('Failed to start backend:', error);

  if (error.message.startsWith('PORT_IN_USE')) {
    const rawPort = error.message.slice('PORT_IN_USE:'.length);
    const port = /^\d+$/.test(rawPort) ? rawPort : '4000';
    const suggestion = Number(port) < 65535 ? Number(port) + 1 : 4001;
    dialog.showErrorBox(
      'Port Already In Use',
      `Another Selah instance (or another program) is already using port ${port}.\n\nClose it, or start this instance with a different PORT, for example PORT=${suggestion}.`
    );
    app.quit();
    return null;
  }

  const mainWindow = createWindow('/');

  await requestRendererModal({
    title: 'Startup Error',
    description: 'There was an issue starting the backend server. Some features may not work properly.',
    variant: 'error',
    dismissible: true,
    actions: [
      { label: 'OK', value: { response: 0 }, variant: 'destructive' },
    ],
  }, {
    fallback: () => {
      dialog.showErrorBox('Startup Error', 'There was an issue starting the backend server. Some features may not work properly.');
      return { response: 0 };
    },
    timeout: 12000,
  }).catch(() => {
    dialog.showErrorBox('Startup Error', 'There was an issue starting the backend server. Some features may not work properly.');
  });

  return mainWindow;
}

/**
 * Main startup sequence
 * @param {Object} options - Startup options
 * @param {Object} options.menuAPI - Menu API object
 * @param {Function} options.requestRendererModal - Modal request function
 * @param {Function} options.handleDisplayChange - Display change handler
 * @returns {Promise<BrowserWindow>} - The main window instance
 */
export async function performStartupSequence({ menuAPI, requestRendererModal, handleDisplayChange }) {
  try {
    updateLoadingStatus('Starting backend server');
    await startBackend();
    log.info('Backend started successfully');
    await new Promise(resolve => setTimeout(resolve, 1000));

    updateLoadingStatus('Loading security credentials');
    const adminKey = await getAdminKeyWithRetry();
    if (!adminKey) {
      closeLoadingWindow();
      await handleMissingAdminKey();
      return null;
    }
    log.info('Admin key loaded and cached');

    updateLoadingStatus('Loading lyrics providers');
    prewarmResources();
    await new Promise(resolve => setTimeout(resolve, 800));

    updateLoadingStatus('Preparing control panel');

    const savedDarkMode = getSavedDarkMode();
    if (typeof savedDarkMode === 'boolean') {
      nativeTheme.themeSource = savedDarkMode ? 'dark' : 'light';
    }

    const startupRoute = resolveStartupRoute();
    const startupOptions = startupRoute === '/obs-dock' ? getObsDockWindowOptions() : {};
    if (startupRoute === '/obs-dock') {
      logObsDockMode();
    }
    const mainWindow = createWindow(startupRoute, startupOptions);

    setupMainWindowCloseHandler(mainWindow);

    updateLoadingStatus('Detecting displays');
    initDisplayManager(handleDisplayChange);
    await new Promise(resolve => setTimeout(resolve, 600));

    setupNativeTheme(mainWindow, menuAPI);

    updateLoadingStatus('Finalizing');
    await new Promise(resolve => setTimeout(resolve, 500));

    closeLoadingWindow();

    setTimeout(() => {
      if (!isDev) checkForUpdates(false);
    }, 2000);

    setTimeout(() => {
      performStartupDisplayCheck(requestRendererModal);
    }, 3000);

    processPendingFile(mainWindow);

    return mainWindow;

  } catch (error) {
    closeLoadingWindow();
    return await handleBackendStartupError(error, requestRendererModal);
  }
}