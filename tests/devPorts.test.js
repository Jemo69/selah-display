import { describe, it, expect, afterEach } from 'vitest';
import {
  DEFAULT_BACKEND_PORT,
  DEFAULT_VITE_PORT,
  resolveBackendPort,
  hasCustomBackendPort,
  resolveViteBackendPort,
  resolveVitePort,
} from '../shared/devPorts.js';
import { backendBaseUrl, devServerBaseUrl } from '../main/utils.js';

const savedEnv = { ...process.env };

afterEach(() => {
  for (const key of ['PORT', 'VITE_PORT', 'VITE_SERVER_PORT']) {
    if (key in savedEnv) process.env[key] = savedEnv[key];
    else delete process.env[key];
  }
});

describe('resolveBackendPort', () => {
  it('defaults to 4000 when PORT is unset or empty', () => {
    expect(resolveBackendPort({})).toBe(DEFAULT_BACKEND_PORT);
    expect(resolveBackendPort({ PORT: '' })).toBe(DEFAULT_BACKEND_PORT);
  });

  it('reads PORT as the binding authority', () => {
    expect(resolveBackendPort({ PORT: '4001' })).toBe(4001);
  });

  it('ignores VITE_SERVER_PORT, which never changes what binds', () => {
    expect(resolveBackendPort({ VITE_SERVER_PORT: '4001' })).toBe(DEFAULT_BACKEND_PORT);
  });

  it('rejects ports outside 1..65535 and non-integers', () => {
    expect(resolveBackendPort({ PORT: '0' })).toBe(DEFAULT_BACKEND_PORT);
    expect(resolveBackendPort({ PORT: '65536' })).toBe(DEFAULT_BACKEND_PORT);
    expect(resolveBackendPort({ PORT: '4001.5' })).toBe(DEFAULT_BACKEND_PORT);
    expect(resolveBackendPort({ PORT: 'abc' })).toBe(DEFAULT_BACKEND_PORT);
  });
});

describe('hasCustomBackendPort', () => {
  it('is true only for an explicit non-default PORT', () => {
    expect(hasCustomBackendPort({})).toBe(false);
    expect(hasCustomBackendPort({ PORT: '4000' })).toBe(false);
    expect(hasCustomBackendPort({ PORT: 'abc' })).toBe(false);
    expect(hasCustomBackendPort({ PORT: '4001' })).toBe(true);
  });
});

describe('resolveViteBackendPort', () => {
  it('defaults to 4000', () => {
    expect(resolveViteBackendPort({})).toBe(DEFAULT_BACKEND_PORT);
  });

  it('prefers VITE_SERVER_PORT for a browser workflow, then PORT', () => {
    expect(resolveViteBackendPort({ VITE_SERVER_PORT: '4001', PORT: '4002' })).toBe(4001);
    expect(resolveViteBackendPort({ PORT: '4002' })).toBe(4002);
  });

  it('falls back past invalid values', () => {
    expect(resolveViteBackendPort({ VITE_SERVER_PORT: 'nope', PORT: '4002' })).toBe(4002);
    expect(resolveViteBackendPort({ VITE_SERVER_PORT: 'nope' })).toBe(DEFAULT_BACKEND_PORT);
  });
});

describe('resolveVitePort', () => {
  it('defaults to 5174', () => {
    expect(resolveVitePort({})).toBe(DEFAULT_VITE_PORT);
  });

  it('reads VITE_PORT and rejects invalid values', () => {
    expect(resolveVitePort({ VITE_PORT: '5185' })).toBe(5185);
    expect(resolveVitePort({ VITE_PORT: 'nope' })).toBe(DEFAULT_VITE_PORT);
    expect(resolveVitePort({ VITE_PORT: '0' })).toBe(DEFAULT_VITE_PORT);
  });
});

describe('main/utils URL helpers', () => {
  it('backendBaseUrl follows PORT only', () => {
    process.env.PORT = '4001';
    expect(backendBaseUrl()).toBe('http://127.0.0.1:4001');
  });

  it('backendBaseUrl ignores VITE_SERVER_PORT', () => {
    process.env.VITE_SERVER_PORT = '4001';
    expect(backendBaseUrl()).toBe('http://127.0.0.1:4000');
  });

  it('backendBaseUrl falls back to 4000 for an invalid PORT', () => {
    process.env.PORT = 'not-a-port';
    expect(backendBaseUrl()).toBe('http://127.0.0.1:4000');
  });

  it('devServerBaseUrl follows VITE_PORT', () => {
    process.env.VITE_PORT = '5185';
    expect(devServerBaseUrl()).toBe('http://localhost:5185');
  });

  it('devServerBaseUrl defaults to 5174', () => {
    expect(devServerBaseUrl()).toBe('http://localhost:5174');
  });
});
