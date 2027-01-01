import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// userDataPin reads the environment and the filesystem at import time, so
// each test gets a fresh module and a fresh temp appData directory.
const electronState = vi.hoisted(() => ({
  isPackaged: false,
  appData: '',
  userData: '',
}));

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return electronState.isPackaged;
    },
    getPath: (name) => (name === 'appData' ? electronState.appData : electronState.userData),
    setPath: (name, value) => {
      if (name === 'userData') electronState.userData = value;
    },
  },
}));

let tmp;
const savedPort = process.env.PORT;

beforeEach(() => {
  vi.resetModules();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'selah-userdata-'));
  electronState.isPackaged = false;
  electronState.appData = tmp;
  electronState.userData = '';
  delete process.env.PORT;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  if (savedPort === undefined) delete process.env.PORT;
  else process.env.PORT = savedPort;
});

const pinUserDataDirectory = async () => {
  const mod = await import('../main/userDataPin.js');
  return mod.pinUserDataDirectory();
};

describe('pinUserDataDirectory', () => {
  it('pins the default brand directory when PORT is unset', async () => {
    const target = await pinUserDataDirectory();
    expect(target).toBe(path.join(tmp, 'Selah'));
    expect(electronState.userData).toBe(path.join(tmp, 'Selah'));
  });

  it('scopes a dev instance on a custom PORT to its own directory', async () => {
    process.env.PORT = '4001';
    const target = await pinUserDataDirectory();
    expect(target).toBe(path.join(tmp, 'Selah-dev-4001'));
    expect(electronState.userData).toBe(path.join(tmp, 'Selah-dev-4001'));
  });

  it('keeps the default directory for the default PORT and for invalid values', async () => {
    process.env.PORT = '4000';
    expect(await pinUserDataDirectory()).toBe(path.join(tmp, 'Selah'));

    vi.resetModules();
    process.env.PORT = 'not-a-port';
    expect(await pinUserDataDirectory()).toBe(path.join(tmp, 'Selah'));
  });

  it('does not suffix packaged builds, where PORT is a custom-boot concern', async () => {
    electronState.isPackaged = true;
    process.env.PORT = '4001';
    expect(await pinUserDataDirectory()).toBe(path.join(tmp, 'Selah'));
  });

  it('migrates a legacy brand directory into the default directory', async () => {
    const legacy = path.join(tmp, 'LyricDisplay');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'preferences.json'), '{}');

    const target = await pinUserDataDirectory();

    expect(target).toBe(path.join(tmp, 'Selah'));
    expect(fs.existsSync(path.join(tmp, 'Selah', 'preferences.json'))).toBe(true);
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it('never adopts the legacy directory into a second instance', async () => {
    const legacy = path.join(tmp, 'LyricDisplay');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, 'preferences.json'), '{}');
    process.env.PORT = '4001';

    const target = await pinUserDataDirectory();

    expect(target).toBe(path.join(tmp, 'Selah-dev-4001'));
    // The default instance still owns its data.
    expect(fs.existsSync(path.join(legacy, 'preferences.json'))).toBe(true);
  });
});
