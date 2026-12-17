// On-disk Bible search index cache: a round-trip works, and every kind of
// bad cache (missing, corrupt, stale, wrong content, failed atomic write)
// degrades to a miss so the caller can rebuild instead of failing startup.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import {
  createBibleSearchIndexCache,
  hashBibleContent,
} from '../server/bibleSearchIndexCache.js';
import { BIBLE_SEARCH_INDEX_VERSION } from '../shared/bible/index.js';

const CONTENT = '<bible><book number="1">In the beginning</book></bible>';
const HASH = hashBibleContent(CONTENT);
const OTHER_CONTENT = `${CONTENT}<!-- edited -->`;
const OTHER_HASH = hashBibleContent(OTHER_CONTENT);
const INDEX = {
  beginning: [{ b: 1, c: 1, v: 1 }],
  god: [{ b: 1, c: 1, v: 1 }, { b: 1, c: 2, v: 3 }],
};

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bible-index-cache-'));
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

const cache = (options = {}) => createBibleSearchIndexCache({ cacheDir: dir, ...options });

describe('bible search index cache', () => {
  it('round-trips the index through a versioned file', async () => {
    const store = cache();
    await expect(store.write(HASH, INDEX)).resolves.toBe(true);

    const file = store.filePathFor(HASH);
    expect(path.basename(file)).toContain(`v${BIBLE_SEARCH_INDEX_VERSION}-${HASH}`);
    expect(fs.existsSync(file)).toBe(true);
    await expect(store.read(HASH)).resolves.toEqual(INDEX);
  });

  it('misses when nothing has been cached', async () => {
    await expect(cache().read(HASH)).resolves.toBeNull();
  });

  it('misses for different Bible content', async () => {
    const store = cache();
    await store.write(HASH, INDEX);
    await expect(store.read(OTHER_HASH)).resolves.toBeNull();
  });

  it('misses on a corrupt file instead of throwing', async () => {
    const store = cache();
    await store.write(HASH, INDEX);
    await fsp.writeFile(store.filePathFor(HASH), Buffer.from('not v8 data'));

    await expect(store.read(HASH)).resolves.toBeNull();
  });

  it('misses when the cached payload is for another content hash', async () => {
    const store = cache();
    await store.write(HASH, INDEX);
    // A valid payload renamed under another Bible's key must not be adopted:
    // the envelope hash is checked, not just the file name.
    await fsp.rename(store.filePathFor(HASH), store.filePathFor(OTHER_HASH));

    await expect(store.read(OTHER_HASH)).resolves.toBeNull();
  });

  it('misses when the index version changes', async () => {
    const oldStore = cache({ version: BIBLE_SEARCH_INDEX_VERSION });
    await oldStore.write(HASH, INDEX);

    const newStore = cache({ version: BIBLE_SEARCH_INDEX_VERSION + 1 });
    await expect(newStore.read(HASH)).resolves.toBeNull();
  });

  it('misses when a valid payload has the wrong envelope format or version', async () => {
    const store = cache();
    await store.write(HASH, INDEX);
    const file = store.filePathFor(HASH);
    const payload = v8.deserialize(fs.readFileSync(file));

    fs.writeFileSync(file, v8.serialize({ ...payload, format: payload.format + 1 }));
    await expect(store.read(HASH)).resolves.toBeNull();

    fs.writeFileSync(file, v8.serialize({ ...payload, version: payload.version + 1 }));
    await expect(store.read(HASH)).resolves.toBeNull();
  });

  it('prunes inactive and old temp entries but keeps active ones', async () => {
    const store = cache();
    await store.write(HASH, INDEX);
    await store.write(OTHER_HASH, INDEX);

    const foreign = path.join(dir, 'notes.txt');
    fs.writeFileSync(foreign, 'leave me alone');
    const freshTemp = `${store.filePathFor(HASH)}.123.abc.tmp`;
    fs.writeFileSync(freshTemp, 'in-flight write');
    const oldTemp = `${store.filePathFor(OTHER_HASH)}.123.def.tmp`;
    fs.writeFileSync(oldTemp, 'crashed write');
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(oldTemp, old, old);

    const removed = await store.prune([HASH]);

    expect(removed).toBe(2);
    expect(fs.existsSync(store.filePathFor(HASH))).toBe(true);
    expect(fs.existsSync(store.filePathFor(OTHER_HASH))).toBe(false);
    expect(fs.existsSync(freshTemp)).toBe(true);
    expect(fs.existsSync(oldTemp)).toBe(false);
    expect(fs.existsSync(foreign)).toBe(true);
  });

  it('keeps the previous cache intact when an atomic write fails', async () => {
    const good = cache();
    await good.write(HASH, INDEX);

    const failingFs = {
      readFile: (...args) => fsp.readFile(...args),
      mkdir: (...args) => fsp.mkdir(...args),
      writeFile: (...args) => fsp.writeFile(...args),
      rename: async () => { throw new Error('disk full'); },
      unlink: (...args) => fsp.unlink(...args),
    };
    const failing = cache({ fsPromises: failingFs, logger: { warn: vi.fn() } });

    await expect(failing.write(HASH, { replaced: [{ b: 9, c: 9, v: 9 }] })).resolves.toBe(false);
    await expect(good.read(HASH)).resolves.toEqual(INDEX);
    expect((await fsp.readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
