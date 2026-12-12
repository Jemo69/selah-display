import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import useLyricsStore, { defaultOutput1Settings } from '../../context/LyricsStore';
import RegularOutput from '../RegularOutput.jsx';

vi.mock('../../hooks/useSocket', () => ({
  default: () => ({
    socket: { connected: false, on: vi.fn(), off: vi.fn(), emit: vi.fn() },
    isConnected: false,
    connectionStatus: 'disconnected',
    isAuthenticated: false,
    emitStyleUpdate: vi.fn(),
    emitOutputMetrics: vi.fn(),
  }),
}));

vi.mock('../../utils/fontLoader', () => ({
  ensureFontLoaded: () => Promise.resolve(),
}));

vi.mock('../../utils/maxLinesCalculator', () => ({
  calculateOptimalFontSize: vi.fn(() => ({ adjustedSize: 64, isTruncated: false })),
}));

const LINE = 'Amazing grace how sweet the sound';

const renderWith = (settings, metadataTitle = 'Amazing Grace') => {
  useLyricsStore.setState({
    lyrics: [LINE],
    selectedLine: 0,
    lyricsFileName: 'amazing_grace.txt',
    bibleVersion: '',
    songMetadata: { title: metadataTitle, artists: [], album: '', year: null, origin: '', filePath: '' },
    isOutputOn: true,
    showState: 'LIVE',
    output1Enabled: true,
    output1Settings: { ...defaultOutput1Settings, ...settings },
    tickerQueue: [],
    tickerActiveId: null,
  });
  return render(<RegularOutput outputKey="output1" displayName="Output 1" />);
};

describe('audience display song title', () => {
  beforeEach(() => {
    useLyricsStore.setState({
      output1Enabled: true,
      output1Settings: { ...defaultOutput1Settings },
    });
  });

  it('shows the song metadata title at the top of the display', () => {
    renderWith({ songTitlePosition: 'top-center' });

    const title = screen.getByTestId('song-title');
    expect(title.textContent).toBe('Amazing Grace');
    expect(title.style.top).toBe('2rem');
    expect(title.style.textAlign).toBe('center');
    // The title must never repeat the lyric body.
    expect(screen.getByText(LINE)).toBeTruthy();
  });

  it('uses the configured title size', () => {
    renderWith({ songTitlePosition: 'top-center', songTitleSize: 54 });
    expect(screen.getByTestId('song-title').style.fontSize).toBe('54px');
  });

  it('renders nothing when the title position is hidden', () => {
    renderWith({ songTitlePosition: 'hidden' });
    expect(screen.queryByTestId('song-title')).toBeNull();
    expect(screen.getByText(LINE)).toBeTruthy();
  });

  it('renders nothing when no song metadata title is loaded', () => {
    renderWith({ songTitlePosition: 'top-center' }, '');
    expect(screen.queryByTestId('song-title')).toBeNull();
  });
});
