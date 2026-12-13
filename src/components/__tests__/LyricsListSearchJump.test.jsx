import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import useLyricsStore from '../../context/LyricsStore';
import LyricsList from '../LyricsList.jsx';

vi.mock('../../context/ControlSocketProvider', () => ({
  useControlSocket: () => ({
    emitLineUpdate: vi.fn(),
    emitLyricsLoad: vi.fn(),
    emitSplitNormalGroup: vi.fn(),
  }),
}));

vi.mock('../../hooks/useToast', () => ({
  default: () => ({ showToast: vi.fn() }),
}));

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const slides = () => [
  'Amazing grace how sweet the sound',
  'That saved a wretch like me',
  'Grace will lead me home',
];

const originalScrollIntoView = Element.prototype.scrollIntoView;

describe('LyricsList search jump', () => {
  beforeEach(() => {
    window.electronAPI = undefined;
    useLyricsStore.setState({
      lyrics: slides(),
      selectedLine: null,
      lyricsFileName: 'amazing_grace.txt',
      songMetadata: {
        title: 'Amazing Grace',
        artists: [],
        album: '',
        year: null,
        origin: 'Local (.txt)',
        filePath: null,
      },
      lyricsHistory: [],
      showSelectedLineHighlight: true,
    });
  });

  afterEach(() => {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  });

  it('scrolls the requested line into view', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(<LyricsList searchQuery="wretch" highlightedLineIndex={1} onSelectLine={vi.fn()} />);

    window.dispatchEvent(new CustomEvent('scroll-to-lyric-line', { detail: { lineIndex: 1 } }));

    await waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    });
    expect(scrollIntoView.mock.instances[0].getAttribute('data-line-index')).toBe('1');
  });

  it('marks the jumped line as the search result', () => {
    render(<LyricsList searchQuery="grace" highlightedLineIndex={2} onSelectLine={vi.fn()} />);

    const jumpedRow = document.querySelector('[data-line-index="2"]');
    expect(jumpedRow.className).toContain('lyric-line-search');
    // Line 0 also holds the query, so an unset index would ring the wrong row.
    expect(document.querySelector('[data-line-index="0"]').className).not.toContain('lyric-line-search');
    // The term itself is marked by the shared highlight path.
    expect(screen.getAllByText('grace')[0].className).toContain('bg-orange-200');
  });
});
