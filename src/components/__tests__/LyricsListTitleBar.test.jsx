import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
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

// react-window measures rows with ResizeObserver, which jsdom does not ship.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const slides = () => [
  'You are God from beginning to the end',
  "There's no place for argument",
];

describe('control panel title bar', () => {
  beforeEach(() => {
    window.electronAPI = undefined;
    useLyricsStore.setState({
      lyrics: slides(),
      selectedLine: 0,
      lyricsFileName: 'you_are_god.txt',
      songMetadata: {
        title: 'You Are God',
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

  it('pins the song title above the slides', () => {
    render(<LyricsList onSelectLine={vi.fn()} />);

    const bar = screen.getByTestId('lyrics-list-title');
    expect(bar.textContent).toContain('You Are God');
    // The bar must sit above the first slide, not after it.
    const firstSlide = screen.getByText('You are God from beginning to the end');
    expect(bar.compareDocumentPosition(firstSlide) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders no bar when the song has no title', () => {
    useLyricsStore.setState({
      songMetadata: { title: '', artists: [], album: '', year: null, origin: '', filePath: '' },
    });

    render(<LyricsList onSelectLine={vi.fn()} />);
    expect(screen.queryByTestId('lyrics-list-title')).toBeNull();
  });
});
