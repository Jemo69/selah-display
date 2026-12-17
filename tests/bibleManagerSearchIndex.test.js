// Regression proof for the startup double-build: parseBible builds an index,
// then addBible used to drop it and build the same index again. The stored
// index must be the exact object parseBible produced, not a rebuild.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createBibleSearchIndexCache,
  hashBibleContent,
} from '../server/bibleSearchIndexCache.js';

const { buildSpy, parseSpy } = vi.hoisted(() => ({
  buildSpy: vi.fn(),
  parseSpy: vi.fn(),
}));

vi.mock('../shared/bible/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    parseBible: (...args) => {
      parseSpy(...args);
      return actual.parseBible(...args);
    },
    buildSearchIndex: (...args) => {
      buildSpy(...args);
      return actual.buildSearchIndex(...args);
    },
  };
});

const fixtureXml = fs.readFileSync(
  path.join(process.cwd(), 'src/utils/__tests__/fixtures/duplicated-verse-bible.xml'),
  'utf8'
);
const fixtureHash = hashBibleContent(fixtureXml);

const makeBible = (id, searchIndex) => ({
  id,
  name: id,
  books: [{
    number: 1,
    name: 'Genesis',
    chapters: [{ number: 1, verses: [{ number: 1, text: 'In the beginning God' }] }],
  }],
  searchIndex,
});

let dir;
let manager;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bible-manager-index-'));
  process.env.SELAH_DATA_DIR = dir;
  manager = await import('../server/bibleManager.js');
  // Import-time load may still be running; this second call is idempotent
  // against the empty temp bibles dir and lets the test start from a settled
  // manager.
  await manager.loadBiblesFromDisk();
  buildSpy.mockClear();
  parseSpy.mockClear();
});

afterAll(async () => {
  delete process.env.SELAH_DATA_DIR;
  await fsp.rm(dir, { recursive: true, force: true });
});

const writeBibleFile = (folder) => {
  const biblesDirectory = path.join(dir, folder, 'uploads', 'bibles');
  fs.mkdirSync(biblesDirectory, { recursive: true });
  fs.writeFileSync(path.join(biblesDirectory, 'tiny.xml'), fixtureXml);
  return biblesDirectory;
};

describe('server bible manager search index', () => {
  it('adopts the eager index instead of rebuilding it when a bible is added', () => {
    const eager = { beginning: [{ b: 1, c: 1, v: 1 }] };
    manager.addBible(makeBible('eager-index-bible', eager));

    expect(buildSpy).not.toHaveBeenCalled();
    expect(manager.getBibleById('eager-index-bible').searchIndex).toBe(eager);
  });

  it('uses a persisted index on load and does not write it back', async () => {
    const biblesDirectory = writeBibleFile('cache-hit');
    const persisted = { beginning: [{ b: 1, c: 1, v: 1 }] };
    const indexCache = {
      read: vi.fn(async () => persisted),
      write: vi.fn(async () => true),
    };

    buildSpy.mockClear();
    const loaded = await manager.loadBiblesFromDisk({ biblesDirectory, indexCache });

    expect(loaded).toHaveLength(1);
    expect(indexCache.read).toHaveBeenCalledWith(fixtureHash);
    expect(indexCache.write).not.toHaveBeenCalled();
    expect(buildSpy).not.toHaveBeenCalled();
    expect(loaded[0].searchIndex).toBe(persisted);
  });

  it('does not rebuild the index a second time while loading from disk', async () => {
    const biblesDirectory = writeBibleFile('no-double-build');
    const indexCache = { read: vi.fn(async () => null), write: vi.fn(async () => true) };

    buildSpy.mockClear();
    await manager.loadBiblesFromDisk({ biblesDirectory, indexCache });

    // buildSpy only sees the manager's imported buildSearchIndex. On the old
    // addBible path attachSearchIndex called it once after parseBible's eager
    // build; the fix must leave it at zero.
    expect(buildSpy).not.toHaveBeenCalled();
  });

  it('writes the index once after a cold load', async () => {
    const biblesDirectory = writeBibleFile('cache-miss');
    const indexCache = {
      read: vi.fn(async () => null),
      write: vi.fn(async () => true),
      prune: vi.fn(async () => 0),
    };

    const loaded = await manager.loadBiblesFromDisk({ biblesDirectory, indexCache });

    expect(loaded).toHaveLength(1);
    expect(indexCache.write).toHaveBeenCalledTimes(1);
    const [hash, index] = indexCache.write.mock.calls[0];
    expect(hash).toBe(fixtureHash);
    expect(index).toBe(loaded[0].searchIndex);
    expect(Object.keys(index).length).toBeGreaterThan(0);
    expect(indexCache.prune).toHaveBeenCalledWith([fixtureHash]);
  });

  it('persists across two loads with the real on-disk cache', async () => {
    const biblesDirectory = writeBibleFile('persist-twice');
    const indexCache = createBibleSearchIndexCache({ cacheDir: path.join(dir, 'persist-cache') });

    parseSpy.mockClear();
    buildSpy.mockClear();
    const first = await manager.loadBiblesFromDisk({ biblesDirectory, indexCache });
    expect(first).toHaveLength(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy.mock.calls[0][2]).toEqual({ buildSearchIndex: true });
    // loadBiblesFromDisk awaited its cache write, so the next launch can hit it.
    expect(fs.existsSync(indexCache.filePathFor(fixtureHash))).toBe(true);

    parseSpy.mockClear();
    buildSpy.mockClear();
    const second = await manager.loadBiblesFromDisk({ biblesDirectory, indexCache });
    expect(second).toHaveLength(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy.mock.calls[0][2]).toEqual({ buildSearchIndex: false });
    expect(buildSpy).not.toHaveBeenCalled();
    expect(second[0].searchIndex).toEqual(first[0].searchIndex);
    expect(fs.existsSync(indexCache.filePathFor(fixtureHash))).toBe(true);
  });
});
