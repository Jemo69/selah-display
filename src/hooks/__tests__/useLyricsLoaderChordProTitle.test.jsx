import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useLyricsLoader } from '../LyricDisplayApp/useLyricsLoader';
import useLyricsStore from '../../context/LyricsStore';

const CHORDPRO = `{title: Amazing Grace}
{artist: John Newton}
{key: G}

{verse}
Amazing grace how sweet the sound
That saved a wretch like me`;

const renderLoader = () => {
  const store = useLyricsStore.getState();
  return renderHook(() => useLyricsLoader({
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
    showToast: vi.fn(),
  }));
};

describe('useLyricsLoader song title', () => {
  beforeEach(() => {
    useLyricsStore.setState({
      lyrics: [],
      lyricsFileName: '',
      songMetadata: { title: '', artists: [], album: '', year: null, origin: '', filePath: '' },
    });
  });

  it('takes the title from the ChordPro {title:} directive', async () => {
    const { result } = renderLoader();

    await act(async () => {
      await result.current.processLoadedLyrics({
        content: CHORDPRO,
        fileName: 'grace_file_name.txt',
        fileType: 'txt',
      });
    });

    expect(useLyricsStore.getState().songMetadata.title).toBe('Amazing Grace');
  });

  it('falls back to the file name when there is no ChordPro title', async () => {
    const { result } = renderLoader();

    await act(async () => {
      await result.current.processLoadedLyrics({
        content: 'Amazing grace how sweet the sound\nThat saved a wretch like me',
        fileName: 'amazing_grace.txt',
        fileType: 'txt',
      });
    });

    expect(useLyricsStore.getState().songMetadata.title).toBe('amazing_grace');
  });
});
