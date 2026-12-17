// parseBible can skip its eager search-index build for callers that already
// have an index (the server's on-disk cache). Everything else the parser
// produces must stay the same.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseBible } from '../shared/bible/index.js';

const fixtureXml = readFileSync(
  path.join(process.cwd(), 'src/utils/__tests__/fixtures/duplicated-verse-bible.xml'),
  'utf8'
);

describe('parseBible search index option', () => {
  it('builds the index by default', () => {
    const bible = parseBible(fixtureXml, 'default-index');
    expect(bible.searchIndex).toBeTruthy();
    expect(Object.keys(bible.searchIndex).length).toBeGreaterThan(0);
  });

  it('skips only the index when buildSearchIndex is false', () => {
    const bible = parseBible(fixtureXml, 'skipped-index', { buildSearchIndex: false });

    expect(bible.searchIndex).toBeUndefined();
    expect(bible.books).toHaveLength(2);
    expect(bible.bookMap[1]).toBe(bible.books[0]);
    expect(bible.books[0].chapterMap[1]).toBe(bible.books[0].chapters[0]);
    expect(bible.books[0].chapters[0].verseMap[1]).toBe(bible.books[0].chapters[0].verses[0]);
  });
});
