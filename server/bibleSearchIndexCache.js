// On-disk cache for the Bible inverted index.
//
// Building the index for a 31k-verse translation takes hundreds of
// milliseconds (longer on a cold machine), and the index only depends on the
// Bible file's content plus BIBLE_SEARCH_INDEX_VERSION. So the server can pay
// that cost once and reuse the result on every later launch.
//
// The payload is v8-serialized: for the KJV index JSON is ~10.9 MB / ~150 ms
// to parse, while v8 is ~19.7 MB / ~77 ms on this branch's index shape (it
// shrinks a lot once postings share one record per verse). v8's format is
// runtime-version-tagged, so a file written by an incompatible runtime throws
// on read; every failure here is treated as a cache miss and the caller
// rebuilds. That is the whole contract: this cache may never break startup.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import v8 from 'v8';
import { BIBLE_SEARCH_INDEX_VERSION } from '../shared/bible/index.js';

// Storage envelope version, independent of the index shape. Bump this only if
// the payload layout below changes; index-content changes bump
// BIBLE_SEARCH_INDEX_VERSION in shared/bible/index.js.
const CACHE_FORMAT_VERSION = 1;
const CACHE_FILE_PREFIX = 'bible-search-index-v';
const TEMP_FILE_MAX_AGE_MS = 60 * 60 * 1000;

export function hashBibleContent(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * @param {object} options
 * @param {string} options.cacheDir directory holding the cached indexes
 * @param {number} [options.version] index version, defaults to the shipped one
 * @param {object} [options.fsPromises] injectable for tests
 * @param {{warn?: Function}} [options.logger]
 */
export function createBibleSearchIndexCache({
  cacheDir,
  version = BIBLE_SEARCH_INDEX_VERSION,
  fsPromises = fs.promises,
  logger = null,
} = {}) {
  if (!cacheDir) throw new Error('createBibleSearchIndexCache: cacheDir is required');

  const warn = (message, error) => {
    try {
      logger?.warn?.(message, error?.message || error);
    } catch {
      // Logging must not turn a cache miss into a startup failure.
    }
  };

  const fileNameFor = (hash) => `${CACHE_FILE_PREFIX}${version}-${hash}.bin`;
  const filePathFor = (hash) => path.join(cacheDir, fileNameFor(hash));

  async function read(hash) {
    try {
      const raw = await fsPromises.readFile(path.join(cacheDir, fileNameFor(hash)));
      const payload = v8.deserialize(raw);
      if (!payload || payload.format !== CACHE_FORMAT_VERSION) return null;
      if (payload.version !== version || payload.hash !== hash) return null;
      const index = payload.index;
      if (!index || typeof index !== 'object' || Array.isArray(index)) return null;
      return index;
    } catch {
      // Missing, unreadable, corrupt, or from an incompatible runtime.
      return null;
    }
  }

  async function write(hash, index) {
    if (!index || typeof index !== 'object' || Array.isArray(index)) return false;
    const filePath = path.join(cacheDir, fileNameFor(hash));
    const tempPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      await fsPromises.mkdir(cacheDir, { recursive: true });
      const payload = v8.serialize({
        format: CACHE_FORMAT_VERSION,
        version,
        hash,
        index,
      });
      await fsPromises.writeFile(tempPath, payload);
      // Rename is atomic on the same filesystem: readers see the old file or
      // the complete new one, never a half-written index.
      await fsPromises.rename(tempPath, filePath);
      return true;
    } catch (error) {
      warn('Bible search index cache write failed', error);
      await fsPromises.unlink(tempPath).catch(() => {});
      return false;
    }
  }

  // Drop cache entries for Bibles that are no longer installed (or for an
  // older index version). Stale entries are never read, but each one can be
  // tens of MB, so they are not left behind forever. Temp files younger than
  // the age limit may belong to a concurrent write and are left alone.
  async function prune(hashes = []) {
    const keep = new Set(hashes.map((hash) => fileNameFor(hash)));
    let entries;
    try {
      entries = await fsPromises.readdir(cacheDir);
    } catch {
      return 0;
    }
    let removed = 0;
    const now = Date.now();
    for (const name of entries) {
      if (keep.has(name)) continue;
      if (!name.startsWith(CACHE_FILE_PREFIX)) continue;
      if (!name.endsWith('.bin') && !name.endsWith('.tmp')) continue;
      const filePath = path.join(cacheDir, name);
      try {
        if (name.endsWith('.tmp')) {
          const stat = await fsPromises.stat(filePath);
          if (now - stat.mtimeMs < TEMP_FILE_MAX_AGE_MS) continue;
        }
        await fsPromises.unlink(filePath);
        removed++;
      } catch {
        // A file that vanished or is locked is not a startup failure.
      }
    }
    return removed;
  }

  return { read, write, prune, filePathFor };
}
