import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useLyricsLoader, resolveSearchJumpLine } from '../LyricDisplayApp/useLyricsLoader';
import useLyricsStore from '../../context/LyricsStore';

// Blank line after the first stanza: the indexer counts file lines, the list
// counts parsed lyric lines, so the two offsets do not line up by default.
const CONTENT = 'Amazing grace how sweet the sound\n\nThat saved a wretch like me';

const renderLoader = (onSearchJump = vi.fn()) => {
  const store = useLyricsStore.getState();
  const showToast = vi.fn();
  const hook = renderHook(() => useLyricsLoader({
    setLyrics: store.setLyrics,
    setLyricsSections: store.setLyricsSections,
    setLineToSection: store.setLineToSection,
    setRawLyricsContent: store.setRawLyricsContent,
    setChordChart: store.setChordChart,
    setLyricsTimestamps: store.setLyricsTimestamps,
    selectLine: store.selectLine,
    setLyricsFileName: store.setLyricsFileName,
    setSongMetadata: store.setSongMetadata,
    emitLyricsLoad: vi.fn(),
    emitFileNameUpdate: vi.fn(),
    emitContentLoaded: vi.fn(),
    socket: { connected: false, emit: vi.fn() },
    showToast,
    onSearchJump,
  }));
  return { ...hook, onSearchJump, showToast };
};

const load = async (result, payload) => {
  await act(async () => {
    await result.current.processLoadedLyrics({
      content: CONTENT,
      fileName: 'Amazing Grace.txt',
      fileType: 'txt',
      ...payload,
    });
  });
};

describe('resolveSearchJumpLine', () => {
  const lyrics = [
    'Amazing grace how sweet the sound',
    'That saved a wretch like me',
    'I once was lost but now am found',
    'Grace will lead me home',
  ];

  it('keeps the stored line when it still holds the query', () => {
    // "grace" appears on lines 0 and 3. Only the stored index can pick 3.
    expect(resolveSearchJumpLine(lyrics, { lineIndex: 3, query: 'grace' })).toBe(3);
  });

  it('falls back to the first matching line when the stored index is stale', () => {
    expect(resolveSearchJumpLine(lyrics, { lineIndex: 99, query: 'grace' })).toBe(0);
  });

  it('matches every term of a multi-word query', () => {
    expect(resolveSearchJumpLine(lyrics, { lineIndex: 0, query: 'lost found' })).toBe(2);
  });

  it('ignores file-type filters in the query', () => {
    expect(resolveSearchJumpLine(lyrics, { lineIndex: 0, query: 'wretch ext:txt' })).toBe(1);
  });

  it('returns null when no line holds the query', () => {
    expect(resolveSearchJumpLine(lyrics, { lineIndex: 2, query: 'hallelujah' })).toBeNull();
  });
});

describe('useLyricsLoader search jump', () => {
  beforeEach(() => {
    useLyricsStore.setState({
      lyrics: [],
      lyricsFileName: '',
      autoGroupLines: false,
      enableLyricSplitting: false,
      songMetadata: { title: '', artists: [], album: '', year: null, origin: '', filePath: '' },
    });
  });

  it('sets the jump target to the matched line', async () => {
    const { result, onSearchJump } = renderLoader();

    await load(result, { searchJump: { lineIndex: 1, query: 'wretch' } });

    expect(onSearchJump).toHaveBeenCalledWith({ lineIndex: 1, query: 'wretch' });
  });

  it('falls back to text matching when the stored line moved', async () => {
    const { result, onSearchJump } = renderLoader();

    // The indexer saw the blank line, so it reported line 2 for "wretch".
    await load(result, { searchJump: { lineIndex: 2, query: 'wretch' } });

    expect(onSearchJump).toHaveBeenCalledWith({ lineIndex: 1, query: 'wretch' });
  });

  it('opens at the top and says so when the query is gone', async () => {
    const { result, onSearchJump, showToast } = renderLoader();

    await load(result, { searchJump: { lineIndex: 2, query: 'hallelujah' } });

    expect(onSearchJump).toHaveBeenCalledWith(null);
    expect(showToast).toHaveBeenCalledWith({
      title: 'Lyrics loaded',
      message: 'Text: Amazing Grace. Match not found, opened at the top.',
      variant: 'success',
    });
  });

  it('clears the previous search when a load has no jump target', async () => {
    const { result, onSearchJump, showToast } = renderLoader();

    await load(result, {});

    expect(onSearchJump).toHaveBeenCalledWith(null);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Text: Amazing Grace' }));
  });
});
