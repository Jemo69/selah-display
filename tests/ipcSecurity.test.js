// @vitest-environment node
/**
 * tests/ipcSecurity.test.js — fail-closed IPC sender validation.
 *
 * A compromised remote frame in the in-app browser must never inherit the
 * owning window's trust, and a mid-navigation sender with no URL must not be
 * waved through.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { electronState } = vi.hoisted(() => ({
  electronState: { fromWebContents: null },
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: (sender) => electronState.fromWebContents?.(sender),
  },
}));

import { isAllowedAppUrl, isAllowedExternalUrl, isAllowedHttpUrl, isTrustedIpcSender } from '../main/ipcSecurity.js';

const makeEvent = ({ windowUrl = 'http://localhost:5174/', frameUrl, sender = { id: 1 }, destroyed = false } = {}) => {
  const win = {
    isDestroyed: () => destroyed,
    webContents: { getURL: () => windowUrl },
  };
  electronState.fromWebContents = (candidate) => (candidate === sender ? win : null);
  return frameUrl === undefined
    ? { sender }
    : { sender, senderFrame: { url: frameUrl } };
};

beforeEach(() => {
  electronState.fromWebContents = null;
});

afterEach(() => {
  electronState.fromWebContents = null;
});

describe('isAllowedAppUrl', () => {
  it('accepts packaged app and loopback dev/backend origins', () => {
    expect(isAllowedAppUrl('file:///opt/selah/resources/app.asar/dist/index.html')).toBe(true);
    expect(isAllowedAppUrl('app://selah/index.html')).toBe(true);
    expect(isAllowedAppUrl('http://localhost:5174/')).toBe(true);
    expect(isAllowedAppUrl('http://127.0.0.1:4123/#/output')).toBe(true);
    expect(isAllowedAppUrl('https://[::1]:8443/')).toBe(true);
  });

  it('rejects remote, data, and empty URLs', () => {
    for (const url of ['', null, undefined, 'https://evil.example/', 'file://evil.example/share', 'data:text/html,hi', 'javascript:alert(1)']) {
      expect(isAllowedAppUrl(url)).toBe(false);
    }
  });

  it('rejects userinfo bypasses that prefix a loopback host', () => {
    for (const url of [
      'http://127.0.0.1:4000@evil.com/',
      'http://localhost@evil.com/#/',
      'https://127.0.0.1:4000:secret@evil.com/',
      'http://user:pass@localhost:5174/',
      'file://user@evil.example/etc/passwd',
    ]) {
      expect(isAllowedAppUrl(url)).toBe(false);
    }
  });

  it('allows only packaged app/renderer file paths and the app scheme host', () => {
    expect(isAllowedAppUrl('file:///opt/selah/resources/app.asar/dist/index.html')).toBe(true);
    expect(isAllowedAppUrl('app://selah/index.html')).toBe(true);
    for (const url of [
      'file:///etc/passwd',
      'file:///app/../../etc/passwd',
      'file:///tmp/evil/index.html',
      'file://evil.example/index.html',
      'app://evil.example/index.html',
      'app://selah/%2e%2e/etc/passwd',
    ]) {
      expect(isAllowedAppUrl(url)).toBe(false);
    }
  });
});

describe('isAllowedExternalUrl', () => {
  it('opens supported links without admitting email URLs to the in-app browser', () => {
    const email = 'mailto:office@example.org';
    expect(isAllowedExternalUrl(email)).toBe(true);
    expect(isAllowedHttpUrl(email)).toBe(false);
    expect(isAllowedExternalUrl('https://example.org')).toBe(true);
    expect(isAllowedExternalUrl('file:///example.txt')).toBe(false);
  });
});

describe('isAllowedHttpUrl', () => {
  it('allows only http and https schemes', () => {
    expect(isAllowedHttpUrl('https://www.google.com/search?q=grace')).toBe(true);
    expect(isAllowedHttpUrl('http://127.0.0.1:4000/')).toBe(true);
    for (const url of ['', null, 'file:///etc/passwd', 'data:text/html,<script>', 'javascript:alert(1)', 'ftp://example.com', 'not a url']) {
      expect(isAllowedHttpUrl(url)).toBe(false);
    }
  });
});

describe('isTrustedIpcSender', () => {
  it('fails closed when the event has no sender', () => {
    expect(isTrustedIpcSender({})).toBe(false);
    expect(isTrustedIpcSender({ sender: null })).toBe(false);
    expect(isTrustedIpcSender({ sender: undefined })).toBe(false);
  });

  it('fails closed when fromWebContents is unavailable or finds no window', () => {
    const event = makeEvent();
    electronState.fromWebContents = null;
    expect(isTrustedIpcSender(event)).toBe(false);
    electronState.fromWebContents = () => null;
    expect(isTrustedIpcSender(event)).toBe(false);
    electronState.fromWebContents = () => { throw new Error('destroyed'); };
    expect(isTrustedIpcSender(event)).toBe(false);
  });

  it('fails closed on a destroyed window or an empty mid-navigation URL', () => {
    expect(isTrustedIpcSender(makeEvent({ destroyed: true }))).toBe(false);
    expect(isTrustedIpcSender(makeEvent({ windowUrl: '' }))).toBe(false);
    expect(isTrustedIpcSender(makeEvent({ windowUrl: 'https://evil.example/' }))).toBe(false);
  });

  it('fails closed when senderFrame is untrusted even if the owning window is trusted', () => {
    expect(isTrustedIpcSender(makeEvent({ frameUrl: 'https://evil.example/frame' }))).toBe(false);
    expect(isTrustedIpcSender(makeEvent({ frameUrl: '' }))).toBe(false);
    expect(isTrustedIpcSender(makeEvent({ frameUrl: 'data:text/html,<script>' }))).toBe(false);
    expect(isTrustedIpcSender(makeEvent({ windowUrl: 'http://127.0.0.1:4000@evil.com/' }))).toBe(false);
    expect(isTrustedIpcSender(makeEvent({ frameUrl: 'http://127.0.0.1:4000@evil.com/' }))).toBe(false);
  });

  it('fails closed when senderFrame.url is not a string', () => {
    const win = { isDestroyed: () => false, webContents: { getURL: () => 'http://localhost:5174/' } };
    const sender = { id: 1 };
    electronState.fromWebContents = () => win;
    for (const frameUrl of [null, undefined, 123, {}, ['http://localhost:5174/']]) {
      expect(isTrustedIpcSender({ sender, senderFrame: { url: frameUrl } })).toBe(false);
    }
  });

  it('accepts trusted app windows and trusted frames', () => {
    expect(isTrustedIpcSender(makeEvent())).toBe(true);
    expect(isTrustedIpcSender(makeEvent({ windowUrl: 'file:///app/index.html', frameUrl: 'file:///app/index.html' }))).toBe(true);
    expect(isTrustedIpcSender(makeEvent({ windowUrl: 'http://127.0.0.1:4000/#/', frameUrl: 'http://127.0.0.1:4000/#/' }))).toBe(true);
  });

  it('fails closed on a null event inside Electron, while allowing direct unit calls outside it', () => {
    expect(isTrustedIpcSender(null)).toBe(true);
    expect(isTrustedIpcSender(undefined)).toBe(true);
    const originalVersions = process.versions;
    Object.defineProperty(process, 'versions', {
      value: { ...originalVersions, electron: '37.2.5' },
      configurable: true,
    });
    try {
      expect(isTrustedIpcSender(null)).toBe(false);
      expect(isTrustedIpcSender(undefined)).toBe(false);
    } finally {
      Object.defineProperty(process, 'versions', { value: originalVersions, configurable: true });
    }
  });
});
