import { describe, expect, it, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import useSearch from '../useSearch';

vi.mock('../../utils/searchAnalytics', () => ({ logSearchEvent: vi.fn() }));

const lyrics = [
  'Amazing grace how sweet the sound',
  'That saved a wretch like me',
  'Grace will lead me home',
  'Grace grace grace',
];

// The list scrolls when it hears this event; the jump hook must fire it for the
// matched line, not for the first line holding the word.
const scrollEvents = [];
const recordScroll = (event) => scrollEvents.push(event.detail.lineIndex);

describe('useSearch highlightKnownMatch', () => {
  afterEach(() => {
    scrollEvents.length = 0;
    window.removeEventListener('scroll-to-lyric-line', recordScroll);
  });

  it('highlights the matched line and scrolls the list to it', async () => {
    window.addEventListener('scroll-to-lyric-line', recordScroll);
    const { result } = renderHook(() => useSearch(lyrics));

    act(() => {
      result.current.highlightKnownMatch('grace', 2);
    });

    expect(result.current.searchQuery).toBe('grace');
    expect(result.current.highlightedLineIndex).toBe(2);
    await waitFor(() => {
      expect(scrollEvents).toEqual([2]);
    });
  });

  it('replaces the fake single hit with the real match list', async () => {
    const { result } = renderHook(() => useSearch(lyrics));

    act(() => {
      result.current.highlightKnownMatch('grace', 2);
    });

    // Lines 0, 2 and 3 contain "grace"; the jumped line is the second hit.
    await waitFor(() => {
      expect(result.current.totalMatches).toBe(3);
    });
    expect(result.current.allMatchIndices).toEqual([0, 2, 3]);
    expect(result.current.currentMatchIndex).toBe(1);
  });

  it('drops a pending jump when the search is cleared', async () => {
    window.addEventListener('scroll-to-lyric-line', recordScroll);
    const { result } = renderHook(() => useSearch(lyrics));

    act(() => {
      result.current.highlightKnownMatch('grace', 2);
      result.current.clearSearch();
    });

    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(scrollEvents).toEqual([]);
    expect(result.current.searchQuery).toBe('');
    expect(result.current.highlightedLineIndex).toBeNull();
  });
});
