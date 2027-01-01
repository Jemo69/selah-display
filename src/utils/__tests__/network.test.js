import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { resolveBackendOrigin, resolveBackendUrl } from '../network.js';

// Node environment: window exists only when a test installs it, which is
// exactly the branch under test (browser vs Electron bridge vs fallback).
beforeEach(() => {
  delete globalThis.window;
});

afterEach(() => {
  delete globalThis.window;
});

describe('resolveBackendOrigin', () => {
  it('uses the port the Electron bridge reports for this instance', () => {
    globalThis.window = {
      electronAPI: { backendPort: 4001 },
      location: { origin: 'http://localhost:5185' },
    };
    expect(resolveBackendOrigin()).toBe('http://127.0.0.1:4001');
    expect(resolveBackendUrl('/api/health')).toBe('http://127.0.0.1:4001/api/health');
  });

  it('falls back to the default when the bridge reports a junk port', () => {
    globalThis.window = {
      electronAPI: { backendPort: 'abc' },
      location: { origin: 'http://localhost:5185' },
    };
    expect(resolveBackendOrigin()).toBe('http://127.0.0.1:4000');
  });

  it('remaps a loopback browser on any dev-server port to the backend port', () => {
    // Regression: this used to match only port 5174, so a side-by-side
    // instance on VITE_PORT=5185 kept its socket on the dev server itself.
    globalThis.window = { location: { origin: 'http://localhost:5185' } };
    expect(resolveBackendOrigin()).toBe('http://localhost:4000');

    globalThis.window = { location: { origin: 'http://127.0.0.1:5174' } };
    expect(resolveBackendOrigin()).toBe('http://127.0.0.1:4000');
  });

  it('keeps a LAN page on its own origin, where Vite proxies /socket.io', () => {
    globalThis.window = { location: { origin: 'http://192.168.1.10:5185' } };
    expect(resolveBackendOrigin()).toBe('http://192.168.1.10:5185');
  });

  it('leaves a browser already on the backend port alone', () => {
    globalThis.window = { location: { origin: 'http://127.0.0.1:4000' } };
    expect(resolveBackendOrigin()).toBe('http://127.0.0.1:4000');
  });

  it('returns a loopback fallback when no window exists', () => {
    expect(resolveBackendOrigin()).toMatch(/^http:\/\/(localhost|127\.0\.0\.1):4000$/);
  });
});
