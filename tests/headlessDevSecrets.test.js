// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { app, getPassword, setPassword } = vi.hoisted(() => ({
  app: { isPackaged: false, getPath: vi.fn(), setPath: vi.fn() },
  getPassword: vi.fn(() => new Promise(() => {})),
  setPassword: vi.fn(() => new Promise(() => {})),
}));

vi.mock('electron', () => ({ app }));
vi.mock('keytar', () => ({ default: { getPassword, setPassword } }));
vi.mock('../main/logger.js', () => ({
  default: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../server/logger.js', () => ({
  default: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

describe('headless dev credentials', () => {
  let appData;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    appData = fs.mkdtempSync(path.join(os.tmpdir(), 'selah-headless-test-'));
    app.isPackaged = false;
    app.getPath.mockReturnValue(appData);
    vi.stubEnv('SELAH_HEADLESS_DEV', '1');
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('CONFIG_PATH', path.join(appData, 'regular-config'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(appData, { recursive: true, force: true });
  });

  it('uses one isolated credential file for the backend and Electron with a stalled keyring', async () => {
    await import('../main/userDataPin.js');
    const profile = path.join(appData, 'Selah-headless-dev');
    expect(app.setPath).toHaveBeenCalledWith('userData', profile);

    const { default: SecretManager } = await import('../server/secretManager.js');
    const secrets = await new SecretManager().loadSecrets();
    expect(fs.existsSync(path.join(profile, 'config', 'secrets.json'))).toBe(true);
    expect(await new SecretManager().loadSecrets()).toEqual(secrets);

    const { getAdminKey } = await import('../main/adminKey.js');
    expect(await getAdminKey()).toBe(secrets.ADMIN_ACCESS_KEY);
    expect(getPassword).not.toHaveBeenCalled();
    expect(setPassword).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(appData, 'regular-config'))).toBe(false);
  }, 2000);

  it('keeps the packaged app on its regular profile and keyring', async () => {
    app.isPackaged = true;
    vi.stubEnv('NODE_ENV', 'production');
    getPassword.mockResolvedValueOnce(JSON.stringify({ ADMIN_ACCESS_KEY: 'packaged-test-key' }));
    await import('../main/userDataPin.js');
    expect(app.setPath).toHaveBeenCalledWith('userData', path.join(appData, 'Selah'));

    const { getAdminKey } = await import('../main/adminKey.js');
    expect(await getAdminKey()).toBe('packaged-test-key');
    expect(getPassword).toHaveBeenCalledWith('Selah', 'server-secrets');
  });
});
