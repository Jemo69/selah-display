import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useLyricsHotReload } from '../useLyricsHotReload';
import { useLyricsLoader } from '../LyricDisplayApp/useLyricsLoader';
import useLyricsStore from '../../context/LyricsStore';

function setupElectronMock() {
  const changedHandlers = new Set();
  const removedHandlers = new Set();
  window.electronAPI = {
    lyrics: {
      watchFile: vi.fn(async () => ({ success: true })),
      unwatchFile: vi.fn(async () => ({ success: true })),
      onFileChanged: vi.fn((cb) => {
        changedHandlers.add(cb);
        return () => changedHandlers.delete(cb);
      }),
      onFileRemoved: vi.fn((cb) => {
        removedHandlers.add(cb);
        return () => removedHandlers.delete(cb);
      }),
    },
  };
  return { changedHandlers, removedHandlers };
}

function fireChanged(handlers, payload) {
  return Promise.all([...handlers].map((cb) => cb(payload)));
}

describe('useLyricsHotReload on/off', () => {
  beforeEach(() => {
    useLyricsStore.setState({
      lyrics: ['line one', 'line two'],
      rawLyricsContent: 'line one\nline two',
      selectedLine: 1,
      contentMode: 'song',
      hotReloadEnabled: true,
      songMetadata: { title: 'Test', filePath: '/tmp/test.txt' },
    });
    delete window.electronAPI;
  });

  it('defaults hotReloadEnabled to on and watches the loaded file', () => {
    const { changedHandlers } = setupElectronMock();
    expect(useLyricsStore.getState().hotReloadEnabled).toBe(true);

    const processLoadedLyrics = vi.fn(async () => true);
    renderHook(() => useLyricsHotReload({ processLoadedLyrics }));

    expect(window.electronAPI.lyrics.watchFile).toHaveBeenCalledWith('/tmp/test.txt');
    expect(changedHandlers.size).toBe(1);
  });

  it('reloads on disk change without re-presenting the selected line', async () => {
    setupElectronMock();
    const emitLyricsLoad = vi.fn();
    const socket = { connected: true, emit: vi.fn() };
    const store = useLyricsStore.getState();
    const { result: loaderResult } = renderHook(() => useLyricsLoader({
      setLyrics: store.setLyrics,
      setLyricsSections: store.setLyricsSections,
      setLineToSection: store.setLineToSection,
      setRawLyricsContent: store.setRawLyricsContent,
      setChordChart: store.setChordChart,
      setLyricsTimestamps: store.setLyricsTimestamps,
      selectLine: store.selectLine,
      setLyricsFileName: store.setLyricsFileName,
      setSongMetadata: store.setSongMetadata,
      emitLyricsLoad,
      emitFileNameUpdate: vi.fn(),
      emitContentLoaded: vi.fn(),
      socket,
      showToast: vi.fn(),
    }));

    useLyricsStore.setState({ selectedLine: 1 });
    renderHook(() => useLyricsHotReload({ processLoadedLyrics: loaderResult.current.processLoadedLyrics }));

    await act(async () => {
      await fireChanged(
        window.electronAPI.lyrics.onFileChanged.mock.calls.map(([cb]) => cb),
        {
          filePath: '/tmp/test.txt',
          fileName: 'test.txt',
          fileType: 'txt',
          content: 'line one CHANGED\nline two',
        },
      );
    });

    // Real processLoadedLyrics reloads content, emits lyricsLoad, and leaves selection cleared.
    expect(emitLyricsLoad).toHaveBeenCalledTimes(1);
    expect(useLyricsStore.getState().lyrics[0]).toMatchObject({
      line1: 'line one CHANGED',
      line2: 'line two',
    });
    expect(useLyricsStore.getState().selectedLine).toBeNull();
    expect(socket.emit.mock.calls.some(([event]) => event === 'lineUpdate')).toBe(false);
  });

  it('ignores disk changes when toggled off', async () => {
    setupElectronMock();
    const processLoadedLyrics = vi.fn(async () => true);
    useLyricsStore.setState({ hotReloadEnabled: false });

    renderHook(() => useLyricsHotReload({ processLoadedLyrics }));

    expect(window.electronAPI.lyrics.watchFile).not.toHaveBeenCalled();

    await act(async () => {
      await fireChanged(
        window.electronAPI.lyrics.onFileChanged.mock.calls.map(([cb]) => cb),
        {
          filePath: '/tmp/test.txt',
          fileName: 'test.txt',
          fileType: 'txt',
          content: 'something entirely new',
        },
      );
    });

    expect(processLoadedLyrics).not.toHaveBeenCalled();
  });

  it('skips reload when content is identical (own save echo)', async () => {
    setupElectronMock();
    const processLoadedLyrics = vi.fn(async () => true);
    renderHook(() => useLyricsHotReload({ processLoadedLyrics }));

    await act(async () => {
      await fireChanged(
        window.electronAPI.lyrics.onFileChanged.mock.calls.map(([cb]) => cb),
        {
          filePath: '/tmp/test.txt',
          fileName: 'test.txt',
          fileType: 'txt',
          content: 'line one\nline two',
        },
      );
    });

    expect(processLoadedLyrics).not.toHaveBeenCalled();
  });
});
