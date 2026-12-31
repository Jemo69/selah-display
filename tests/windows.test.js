// @vitest-environment node
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  shell: { openExternal: vi.fn(async () => {}) },
  BrowserWindow: class extends EventEmitter {
    constructor() {
      super();
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler: (handler) => { this.handleWindowOpen = handler; },
      });
    }

    loadURL() {}
  },
}));

import { shell } from 'electron';
import { createWindow } from '../main/windows.js';

it('opens supported external links without navigating the control window', () => {
  const window = createWindow();
  const email = 'mailto:office@example.org';
  expect(window.handleWindowOpen({ url: email })).toEqual({ action: 'deny' });
  expect(shell.openExternal).toHaveBeenCalledWith(email);

  const navigation = { preventDefault: vi.fn() };
  window.webContents.emit('will-navigate', navigation, 'https://example.org/');
  expect(navigation.preventDefault).toHaveBeenCalledOnce();
  expect(shell.openExternal).toHaveBeenLastCalledWith('https://example.org/');

  const redirect = { preventDefault: vi.fn() };
  window.webContents.emit('will-redirect', redirect, 'https://example.org/');
  expect(redirect.preventDefault).toHaveBeenCalledOnce();
  expect(shell.openExternal).toHaveBeenCalledTimes(2);
});
