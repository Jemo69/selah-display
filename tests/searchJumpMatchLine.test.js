/**
 * Search hits carry the line they matched so opening one lands on that line.
 * findNavigatorMatchLineIndex is the single source of that line: the snippet
 * builder and the file navigator's jump target both use it, so the line a
 * result previews is the line the file opens on.
 */
import { describe, it, expect } from 'vitest';
import {
  prepareNavigatorSearchRecord,
  createNavigatorSnippetFromLines,
  createNavigatorSnippetAtLine,
  findNavigatorMatchLineIndex,
} from 'shared/fileNavigatorSearch.js';

const buildRecord = (contentText, fileName = 'Amazing Grace.txt') => prepareNavigatorSearchRecord({
  filePath: `/lyrics/${fileName}`,
  rootPath: '/lyrics',
  fileName,
  fileType: 'txt',
  relativePath: fileName,
  contentText,
});

const LYRICS = [
  'Amazing grace how sweet the sound',
  'That saved a wretch like me',
  'I once was lost but now am found',
  'Was blind but now I see',
].join('\n');

describe('findNavigatorMatchLineIndex', () => {
  it('returns the 0-based line holding the queried lyric', () => {
    const record = buildRecord(LYRICS);

    expect(findNavigatorMatchLineIndex(record, 'wretch')).toBe(1);
    expect(findNavigatorMatchLineIndex(record, 'blind')).toBe(3);
  });

  it('prefers the line holding the most distinct query terms', () => {
    const record = buildRecord(LYRICS);

    // "lost" and "found" only share line 2; each alone is on a different line.
    expect(findNavigatorMatchLineIndex(record, 'lost found')).toBe(2);
  });

  it('agrees with the snippet the result shows', () => {
    const record = buildRecord(LYRICS);
    const lineIndex = findNavigatorMatchLineIndex(record, 'wretch');
    const snippet = createNavigatorSnippetFromLines(record, 'wretch');

    expect(lineIndex).toBe(1);
    // The snippet starts one line above the match, so the matched line is the
    // second snippet line whenever there is a line above it.
    expect(snippet.split('\n')[1]).toBe('That saved a wretch like me');
  });

  it('returns -1 when the body does not contain the query', () => {
    const record = buildRecord(LYRICS);

    expect(findNavigatorMatchLineIndex(record, 'hallelujah')).toBe(-1);
  });

  it('returns -1 for records without precomputed snippet lines', () => {
    expect(findNavigatorMatchLineIndex({ contentText: LYRICS }, 'wretch')).toBe(-1);
  });
});

describe('snippet behavior after the extraction', () => {
  it('still returns null when the query carries no searchable token', () => {
    const record = buildRecord(LYRICS);

    // A lone file-type filter has no terms, so callers take their own fallback
    // path instead of showing an unanchored first-lines snippet.
    expect(createNavigatorSnippetFromLines(record, 'ext:txt')).toBeNull();
  });

  it('returns the leading lines when no anchor was found', () => {
    const record = buildRecord(LYRICS);

    expect(createNavigatorSnippetAtLine(record, -1).split('\n')[0]).toBe('Amazing grace how sweet the sound');
  });
});
