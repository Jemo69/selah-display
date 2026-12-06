import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

vi.mock('electron', () => ({
  dialog: { showOpenDialog: vi.fn() },
  app: { getPath: () => os.tmpdir() },
}));

import { validateDatabasePath } from '../main/easyWorship.js';

describe('EasyWorship database validation', () => {
  let emptyDir;

  beforeAll(async () => {
    emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'selah-ew-'));
  });

  afterAll(async () => {
    await fs.rm(emptyDir, { recursive: true, force: true });
  });

  it('rejects a folder that is missing the EasyWorship databases', async () => {
    const result = await validateDatabasePath(emptyDir);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Songs.db');
    expect(result.error).toContain('SongWords.db');
  });

  it('rejects a path that does not exist', async () => {
    const result = await validateDatabasePath(path.join(emptyDir, 'nope'));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/does not exist/i);
  });
});
