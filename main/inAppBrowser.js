import { BrowserWindow, BrowserView, ipcMain, shell, nativeTheme } from 'electron';
import { isDev, resolveProductionPath } from './paths.js';
import createMainLogger from './logger.js';
import { isAllowedHttpUrl, isTrustedIpcSender } from './ipcSecurity.js';

const log = createMainLogger('InAppBrowser');

const DEFAULT_URL = 'https://www.google.com';
const TOOLBAR_URL_PREFIX = 'data:text/html;charset=utf-8,';
const REMOTE_SESSION_PARTITION = 'persist:selah-browser';

let inAppBrowserWindow = null;
let inAppBrowserView = null;

/**
 * Only the browser toolbar (or a trusted app window) may drive browser IPC.
 * The remote view's webContents is explicitly rejected even when it shares
 * an owning window with the toolbar.
 */
function isTrustedBrowserSender(event) {
  if (!event || typeof event !== 'object') return false;
  if (inAppBrowserView && event.sender === inAppBrowserView.webContents) return false;

  const win = inAppBrowserWindow;
  if (win && !win.isDestroyed() && event.sender === win.webContents) {
    const frameUrl = typeof event.senderFrame?.url === 'string'
      ? event.senderFrame.url
      : win.webContents.getURL?.();
    if (typeof frameUrl === 'string' && frameUrl.startsWith(TOOLBAR_URL_PREFIX)) return true;
  }
  return isTrustedIpcSender(event);
}

export function openInAppBrowser(initialUrl) {
  try {
    const targetUrl = isAllowedHttpUrl(initialUrl) ? initialUrl.trim() : DEFAULT_URL;
    if (inAppBrowserWindow && !inAppBrowserWindow.isDestroyed()) {
      if (inAppBrowserView && !inAppBrowserView.webContents.isDestroyed()) {
        inAppBrowserWindow.focus();
        inAppBrowserView.webContents.loadURL(targetUrl);
        return;
      }
      // The view's webContents died while its window shell was still alive.
      // Destroy that shell first: recreating a view without closing the old
      // window leaks a BrowserWindow on every retry.
      const staleWindow = inAppBrowserWindow;
      inAppBrowserWindow = null;
      inAppBrowserView = null;
      try { staleWindow.destroy(); } catch { /* already gone */ }
    } else if (inAppBrowserWindow) {
      inAppBrowserWindow = null;
      inAppBrowserView = null;
    }

    const win = new BrowserWindow({
      width: 1100,
      height: 800,
      show: true,
      title: 'Lyrics Browser',
      webPreferences: { nodeIntegration: false, contextIsolation: true, preload: resolveProductionPath('preload.js') },
    });

    const view = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: REMOTE_SESSION_PARTITION,
      },
    });
    inAppBrowserWindow = win;
    inAppBrowserView = view;
    win.setBrowserView(view);
    const TOOLBAR_HEIGHT = 48;
    const [winW, winH] = win.getSize();
    view.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width: winW, height: winH - TOOLBAR_HEIGHT });
    view.setAutoResize({ width: true, height: true });
    view.webContents.setWindowOpenHandler(({ url }) => {
      try {
        if (isAllowedHttpUrl(url) && !view.webContents.isDestroyed()) view.webContents.loadURL(url);
      } catch (e) { log.error(e); }
      return { action: 'deny' };
    });
    // Remote content must never move the main frame to file://, data:, or
    // other non-http(s) schemes (e.g. via redirects or forced navigation).
    const denyNonHttpMainFrameNavigation = (event, url) => {
      if (isAllowedHttpUrl(url)) return;
      const frame = event?.frame;
      if (frame?.isMainFrame === false || (typeof frame?.parent === 'function' && frame.parent() !== null)) return;
      event?.preventDefault?.();
      log.warn('Blocked non-http(s) navigation in in-app browser');
    };
    view.webContents.on('will-navigate', denyNonHttpMainFrameNavigation);
    view.webContents.on('will-redirect', denyNonHttpMainFrameNavigation);
    view.webContents.loadURL(targetUrl);

    win.webContents.on('before-input-event', (event, input) => {
      try {
        if (input.control && input.shift && (input.key?.toLowerCase?.() === 'i')) {
          win.webContents.openDevTools({ mode: 'detach' });
          if (!view.webContents.isDestroyed()) {
            view.webContents.openDevTools({ mode: 'detach' });
          }
          event.preventDefault();
        }
      } catch { }
    });

    const sendLocation = () => {
      if (win.isDestroyed()) return;
      const current = view.webContents.isDestroyed() ? '' : (view.webContents.getURL() || '');
      win.webContents.send('browser-location', current);
    };
    ['did-navigate', 'did-navigate-in-page', 'did-finish-load'].forEach((ev) => {
      view.webContents.on(ev, sendLocation);
    });

    const { darkMode } = nativeTheme;

    const bgColor = darkMode ? '#111827' : '#ffffff';
    const textColor = darkMode ? '#f9fafb' : '#111827';
    const textColorMuted = darkMode ? '#9ca3af' : '#6b7280';
    const btnBg = darkMode ? '#1f2937' : '#f3f4f6';
    const btnBgHover = darkMode ? '#374151' : '#e5e7eb';
    const inputBg = darkMode ? '#1f2937' : '#ffffff';
    const inputBorder = darkMode ? '#374151' : '#e5e7eb';
    const inputBorderFocus = darkMode ? '#3b82f6' : '#3b82f6';
    const borderColor = darkMode ? '#1f2937' : '#e5e7eb';

    const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Lyrics Browser</title>
  <style>
    * { box-sizing: border-box; }
    html, body { 
      height: 100%; 
      margin: 0; 
      padding: 0; 
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Helvetica Neue', sans-serif;
      background: ${bgColor};
    }
    .toolbar { 
      position: fixed; 
      top: 0; 
      left: 0; 
      right: 0; 
      height: ${TOOLBAR_HEIGHT}px; 
      display: flex; 
      gap: 8px; 
      align-items: center; 
      padding: 8px 12px; 
      background: ${bgColor}; 
      border-bottom: 1px solid ${borderColor}; 
      z-index: 1000;
    }
    .btn { 
      background: ${btnBg}; 
      border: none; 
      color: ${textColor}; 
      padding: 8px 12px; 
      border-radius: 6px; 
      cursor: pointer; 
      font-size: 16px; 
      font-weight: 500;
      transition: all 0.15s ease;
      display: flex;
      align-items: center;
      justify-content: center;
      min-width: 36px;
      height: 36px;
    }
    .btn:hover { 
      background: ${btnBgHover}; 
    }
    .btn:active {
      transform: scale(0.97);
    }
    .addr { 
      flex: 1; 
      height: 36px; 
      border-radius: 6px; 
      border: 1px solid ${inputBorder}; 
      background: ${inputBg}; 
      color: ${textColor}; 
      padding: 0 12px; 
      font-size: 13px;
      transition: all 0.15s ease;
    }
    .addr::placeholder {
      color: ${textColorMuted};
    }
    .addr:focus { 
      outline: none; 
      border-color: ${inputBorderFocus}; 
      box-shadow: 0 0 0 3px ${darkMode ? 'rgba(59, 130, 246, 0.1)' : 'rgba(59, 130, 246, 0.1)'};
    }
    .wrap { 
      height: 100%; 
      padding-top: ${TOOLBAR_HEIGHT}px;
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <button id="back" class="btn" title="Back">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="15 18 9 12 15 6"></polyline>
      </svg>
    </button>
    <button id="fwd" class="btn" title="Forward">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="9 18 15 12 9 6"></polyline>
      </svg>
    </button>
    <button id="reload" class="btn" title="Reload">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="23 4 23 10 17 10"></polyline>
        <polyline points="1 20 1 14 7 14"></polyline>
        <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
      </svg>
    </button>
    <input id="addr" class="addr" type="text" placeholder="Enter URL or search..." />
    <button id="openExt" class="btn" title="Open in external browser">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
        <polyline points="15 3 21 3 21 9"></polyline>
        <line x1="10" y1="14" x2="21" y2="3"></line>
      </svg>
    </button>
  </div>
  <div class="wrap"></div>
  <script>
    const addr = document.getElementById('addr');
    const back = document.getElementById('back');
    const fwd = document.getElementById('fwd');
    const reload = document.getElementById('reload');
    const openExt = document.getElementById('openExt');
    back.addEventListener('click', function(){ try { window.electronAPI.browserBack(); } catch(_){} });
    fwd.addEventListener('click', function(){ try { window.electronAPI.browserForward(); } catch(_){} });
    reload.addEventListener('click', function(){ try { window.electronAPI.browserReload(); } catch(_){} });
    openExt.addEventListener('click', function(){ try { window.electronAPI.browserOpenExternal(); } catch(_){} });
    addr.addEventListener('keydown', function(e){
      if (e.key === 'Enter') {
        var val = (addr.value || '').trim();
        if (!(val.startsWith('http://') || val.startsWith('https://'))) {
          val = 'https://www.google.com/search?q=' + encodeURIComponent(val);
        }
        try { window.electronAPI.browserNavigate(val); } catch(_){ }
      }
    });
    if (window.electronAPI && window.electronAPI.onBrowserLocation) {
      window.electronAPI.onBrowserLocation(function(u){ addr.value = u || ''; });
    }
  </script>
</body>
</html>`;

    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));

    // A 'closed' event from an older window must never null out the refs of a
    // newer browser instance: identity-check both before clearing.
    win.on('closed', () => {
      if (inAppBrowserWindow === win) inAppBrowserWindow = null;
      if (inAppBrowserView === view) inAppBrowserView = null;
    });
  } catch (e) {
    log.error('Failed to open in-app browser:', e);
  }
}

export function registerInAppBrowserIpc() {
  ipcMain.on('browser-nav', (event, action, value) => {
    if (!isTrustedBrowserSender(event)) {
      log.warn('Blocked untrusted browser-nav sender');
      return;
    }
    if (!inAppBrowserView || !inAppBrowserView.webContents) return;
    try {
      switch (action) {
        case 'back':
          if (inAppBrowserView.webContents.canGoBack()) inAppBrowserView.webContents.goBack();
          break;
        case 'forward':
          if (inAppBrowserView.webContents.canGoForward()) inAppBrowserView.webContents.goForward();
          break;
        case 'reload':
          inAppBrowserView.webContents.reload();
          break;
        case 'navigate':
          if (isAllowedHttpUrl(value)) inAppBrowserView.webContents.loadURL(value.trim());
          break;
        default:
          break;
      }
    } catch (e) {
      log.error('browser-nav error:', e);
    }
  });

  ipcMain.on('browser-open-external', (event) => {
    if (!isTrustedBrowserSender(event)) {
      log.warn('Blocked untrusted browser-open-external sender');
      return;
    }
    if (!inAppBrowserView || !inAppBrowserView.webContents) return;
    try {
      const url = inAppBrowserView.webContents.getURL();
      if (isAllowedHttpUrl(url)) shell.openExternal(url);
    } catch (e) {
      log.error('browser-open-external error:', e);
    }
  });
}
