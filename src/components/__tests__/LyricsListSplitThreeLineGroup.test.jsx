import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import useLyricsStore from '../../context/LyricsStore';
import LyricsList from '../LyricsList.jsx';

const emitSplitNormalGroup = vi.fn();

vi.mock('../../context/ControlSocketProvider', () => ({
  useControlSocket: () => ({
    emitLineUpdate: vi.fn(),
    emitLyricsLoad: vi.fn(),
    emitSplitNormalGroup: (...args) => emitSplitNormalGroup(...args),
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

const threeLineGroup = () => ({
  type: 'normal-group',
  id: 'normal_group_0_0',
  lines: ['Amazing grace', 'how sweet the sound', 'that saved a wretch like me'],
  line1: 'Amazing grace',
  line2: 'how sweet the sound',
  displayText: 'Amazing grace\nhow sweet the sound\nthat saved a wretch like me',
  searchText: 'Amazing grace how sweet the sound that saved a wretch like me',
  originalIndex: 0,
});

describe('splitting a three line group', () => {
  beforeEach(() => {
    emitSplitNormalGroup.mockClear();
    window.electronAPI = undefined;
    useLyricsStore.setState({
      lyrics: [threeLineGroup()],
      selectedLine: 0,
      lyricsTimestamps: [],
      lyricsHistory: [],
      isDesktopApp: true,
      previewMode: false,
      showSelectedLineHighlight: true,
      songMetadata: null,
    });
  });

  it('splits the group into its three individual lines', () => {
    render(<LyricsList onSelectLine={vi.fn()} />);

    const row = screen.getByText('Amazing grace').closest('[data-line-index]');
    expect(row).not.toBeNull();
    fireEvent.mouseEnter(row);

    fireEvent.click(screen.getByText('Ungroup'));

    expect(useLyricsStore.getState().lyrics).toEqual([
      'Amazing grace',
      'how sweet the sound',
      'that saved a wretch like me',
    ]);
    expect(emitSplitNormalGroup).toHaveBeenCalledWith(
      expect.objectContaining({ index: 0 })
    );
  });
});
