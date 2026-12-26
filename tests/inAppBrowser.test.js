// @vitest-environment node
/**
 * tests/inAppBrowser.test.js — security and lifecycle invariants for the
 * in-app browser window:
 *   - remote content cannot move the main frame to file://, data:, or other
 *     non-http(s) schemes via will-navigate / will-redirect;
 *   - recreating a view whose webContents died destroys the old window shell
 *     instead of leaking a BrowserWindow;
 *   - a stale 'closed' event from an old window cannot null out a newer
 *     window/view pair.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const { electronState } = vi.hoisted(() => {
  const electronState = {
    windows: [],
    views: [],
    ipcHandlers: {},
    openExternal: vi.fn(),
    fromWebContents: null,
  };

  const makeWebContents = (owner) => {
    const listeners = {};
    return {
      owner,
      listeners,
      isDestroyed: () => owner.destroyed,
      loadURL: vi.fn((url) => { owner.currentUrl = url; }),
      send: vi.fn(),
      openDevTools: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      getURL: () => owner.currentUrl || '',
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn(),
      reload: vi.fn(),
      on: (event, listener) => { (listeners[event] ||= []).push(listener); },
      emit: (event, ...args) => (listeners[event] || []).forEach((fn) => fn(...args)),
    };
  };

  class FakeWindow {
    constructor() {
      this.destroyed = false;
      this.listeners = {};
      this.currentUrl = '';
      this.eventHandlers = {};
      this.webContents = makeWebContents(this);
      this.webContents.isDestroyed = () => this.destroyed;
      electronState.windows.push(this);
    }
    setBrowserView(view) { this.view = view; }
    getSize() { return [1100, 800]; }
    focus() { this.focused = true; }
    loadURL(url) { this.currentUrl = url; this.webContents.currentUrl = url; }
    getURL() { return this.currentUrl; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
    on(event, listener) { (this.eventHandlers[event] ||= []).push(listener); }
    emit(event, ...args) { (this.eventHandlers[event] || []).forEach((fn) => fn(...args)); }
  }

  class FakeView {
    constructor() {
      this.destroyed = false;
      this.listeners = {};
      this.webContents = {
        destroyed: false,
        currentUrl: '',
        isDestroyed: () => this.destroyed || this.webContents.destroyed,
        loadURL: vi.fn((url) => { this.webContents.currentUrl = url; }),
        getURL: () => this.webContents.currentUrl,
        canGoBack: () => false,
        canGoForward: () => false,
        goBack: vi.fn(),
        goForward: vi.fn(),
        reload: vi.fn(),
        setWindowOpenHandler: vi.fn(),
        openDevTools: vi.fn(),
        on: (event, listener) => { (this.listeners[event] ||= []).push(listener); },
        emit: (event, ...args) => (this.listeners[event] || []).forEach((fn) => fn(...args)),
      };
      electronState.views.push(this);
    }
    setBounds() {}
    setAutoResize() {}
  }

  Object.assign(electronState, { FakeWindow, FakeView });
  return { electronState };
});

vi.mock('electron', () => ({
  BrowserWindow: Object.assign(electronState.FakeWindow, {
    fromWebContents: (sender) => electronState.fromWebContents?.(sender),
  }),
  BrowserView: electronState.FakeView,
  ipcMain: { on: (channel, handler) => { electronState.ipcHandlers[channel] = handler; } },
  shell: { openExternal: electronState.openExternal },
  nativeTheme: { darkMode: false },
}));

vi.mock('../main/paths.js', () => ({ isDev: false, resolveProductionPath: () => 'preload.js' }));
vi.mock('../main/logger.js', () => ({
  default: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { openInAppBrowser, registerInAppBrowserIpc } from '../main/inAppBrowser.js';

beforeEach(() => {
  // Electron fires 'closed' when a window is destroyed; let the module clear
  // its window/view refs before the next test starts.
  for (const win of electronState.windows) {
    if (!win.destroyed) win.destroy();
  }
  electronState.windows.length = 0;
  electronState.views.length = 0;
  electronState.openExternal.mockClear();
  electronState.fromWebContents = null;
});

const toolbarEvent = () => {
  const win = electronState.windows.at(-1);
  const sender = win.webContents;
  electronState.fromWebContents = (candidate) => (candidate === sender ? win : null);
  return { sender, senderFrame: { url: `data:text/html;charset=utf-8,toolbar` } };
};

describe('in-app browser main-frame navigation guard', () => {
  it('blocks non-http(s) main-frame navigation and redirects', () => {
    openInAppBrowser('https://www.hymnary.org/');
    const view = electronState.views.at(-1);
    const event = () => ({ preventDefault: vi.fn(), frame: { isMainFrame: true, parent: () => null } });

    for (const navEvent of ['will-navigate', 'will-redirect']) {
      const blocked = event();
      view.webContents.emit(navEvent, blocked, 'file:///etc/passwd');
      expect(blocked.preventDefault, navEvent).toHaveBeenCalledTimes(1);
      const blockedData = event();
      view.webContents.emit(navEvent, blockedData, 'data:text/html,<script>');
      expect(blockedData.preventDefault, navEvent).toHaveBeenCalledTimes(1);

      const allowed = event();
      view.webContents.emit(navEvent, allowed, 'https://example.org/lyrics');
      expect(allowed.preventDefault, navEvent).not.toHaveBeenCalled();

      const subframe = { preventDefault: vi.fn(), frame: { isMainFrame: false } };
      view.webContents.emit(navEvent, subframe, 'file:///etc/passwd');
      expect(subframe.preventDefault, navEvent).not.toHaveBeenCalled();
    }
  });
});

describe('in-app browser lifecycle', () => {
  it('destroys the old window before recreating a view whose webContents died', () => {
    openInAppBrowser('https://example.org/one');
    const firstWindow = electronState.windows[0];
    const firstView = electronState.views[0];
    expect(firstWindow.view).toBe(firstView);

    // Simulate a destroyed remote view while its toolbar window is alive.
    firstView.webContents.destroyed = true;
    openInAppBrowser('https://example.org/two');

    expect(firstWindow.destroyed).toBe(true);
    expect(electronState.windows).toHaveLength(2);
    expect(electronState.views).toHaveLength(2);
    const secondWindow = electronState.windows[1];
    expect(secondWindow.destroyed).toBe(false);
    expect(secondWindow.view).toBe(electronState.views[1]);
    expect(secondWindow.view.webContents.currentUrl).toBe('https://example.org/two');
    expect(electronState.windows.filter((win) => !win.isDestroyed())).toHaveLength(1);
  });

  it('ignores a stale closed event from a previous window when a new browser exists', () => {
    registerInAppBrowserIpc();
    openInAppBrowser('https://example.org/one');
    const firstWindow = electronState.windows[0];
    const firstClosed = firstWindow.eventHandlers.closed[0];
    // Trigger recreation by destroying the first view's webContents.
    electronState.views[0].webContents.destroyed = true;
    openInAppBrowser('https://example.org/two');
    const secondView = electronState.views[1];

    // Fire the stale listener directly after the new window is live.
    firstClosed();

    const event = toolbarEvent();
    electronState.ipcHandlers['browser-nav'](event, 'reload');
    expect(secondView.webContents.reload).toHaveBeenCalledTimes(1);
    electronState.ipcHandlers['browser-open-external'](event);
    expect(electronState.openExternal).toHaveBeenCalledWith('https://example.org/two');
  });
});
