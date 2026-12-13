import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useLyricsLoader, resolveSearchJumpLine } from '../LyricDisplayApp/useLyricsLoader';
import useLyricsStore from '../../context/LyricsStore';

// Blank line at index 1: the indexer counts file lines, the list counts parsed
// lyric lines, so the two only line up after the blank line is dropped.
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
  ];

  it('maps a file line index onto the parsed line that holds it', () => {
    expect(resolveSearchJumpLine(lyrics, CONTENT, { lineIndex: 2, query: 'wretch' })).toBe(1);
  });

  it('falls back to the first line containing the query when the index is stale', () => {
    expect(resolveSearchJumpLine(lyrics, CONTENT, { lineIndex: 0, query: 'wretch' })).toBe(1);
  });

  it('returns null when no line holds the query', () => {
    expect(resolveSearchJumpLine(lyrics, CONTENT, { lineIndex: 2, query: 'hallelujah' })).toBeNull();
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

    await load(result, { searchJump: { lineIndex: 2, query: 'wretch' } });

    expect(onSearchJump).toHaveBeenCalledWith({ lineIndex: 1, query: 'wretch' });
  });

  it('falls back to text matching when the stored line moved', async () => {
    const { result, onSearchJump } = renderLoader();

    // Index 0 no longer holds "wretch" after the file was edited.
    await load(result, { searchJump: { lineIndex: 0, query: 'wretch' } });

    expect(onSearchJump).toHaveBeenCalledWith({ lineIndex: 1, query: 'wretch' });
  });

  it('opens at the top and says so when the query is gone', async () => {
    const { result, onSearchJump, showToast } = renderLoader();

    await load(result, { searchJump: { lineIndex: 2, query: 'hallelujah' } });

    expect(onSearchJump).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('opened at the top'),
    }));
  });

  it('leaves a plain open without a jump target alone', async () => {
    const { result, onSearchJump, showToast } = renderLoader();

    await load(result, {});

    expect(onSearchJump).not.toHaveBeenCalled();
    const message = showToast.mock.calls.at(-1)[0].message;
    expect(message).not.toContain('top');
  });
});
