import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
  'I once was lost but now am found',
];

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

  it('scrolls the requested line into view', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(<LyricsList searchQuery="wretch" highlightedLineIndex={1} onSelectLine={vi.fn()} />);

    window.dispatchEvent(new CustomEvent('scroll-to-lyric-line', { detail: { lineIndex: 1 } }));

    await waitFor(() => {
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
    });
    const scrolledRow = scrollIntoView.mock.instances[0];
    expect(scrolledRow.getAttribute('data-line-index')).toBe('1');
  });

  it('highlights the jumped-to term with the search highlight', () => {
    render(<LyricsList searchQuery="wretch" highlightedLineIndex={1} onSelectLine={vi.fn()} />);

    const highlighted = screen.getByText('wretch');
    expect(highlighted.className).toContain('bg-orange-200');
  });

  it('does not move the list when nothing asks it to', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(<LyricsList onSelectLine={vi.fn()} />);

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
