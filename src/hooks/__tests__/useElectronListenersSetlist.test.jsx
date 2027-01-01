import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useElectronListeners } from '../LyricDisplayApp/useElectronListeners';
import useLyricsStore from '../../context/LyricsStore';

const mocks = vi.hoisted(() => ({
  emit: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../../context/ControlSocketProvider', () => ({
  useControlSocket: () => ({ emitSetlistAdd: mocks.emit }),
}));

vi.mock('../useToast', () => ({
  default: () => ({ showToast: mocks.toast }),
}));

vi.mock('../SetlistModal/useSetlistLoader', () => ({
  default: () => vi.fn(),
}));

const PAYLOAD = {
  content: 'Amazing grace how sweet the sound',
  fileName: 'Amazing Grace.txt',
  filePath: '/lyrics/Amazing Grace.txt',
  fileType: 'txt',
};

const processLoadedLyrics = vi.fn(async () => true);

const renderListeners = () => {
  let openFromPath = null;
  window.electronAPI = {
    onOpenLyricsFromPath: (callback) => {
      openFromPath = callback;
      return () => {};
    },
  };

  const hook = renderHook(() => useElectronListeners({
    processLoadedLyrics,
    showToast: vi.fn(),
    setEasyWorshipModalOpen: vi.fn(),
    setPresentationModalOpen: vi.fn(),
    setlistFiles: [],
    setSetlistFiles: vi.fn(),
    emitSetlistAdd: vi.fn(),
    emitSetlistClear: vi.fn(),
  }));

  return { ...hook, openFromPath: () => openFromPath };
};

const dispatchLyricsOpened = async (detail) => {
  await act(async () => {
    window.dispatchEvent(new CustomEvent('lyrics-opened', { detail }));
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  useLyricsStore.setState({ setlistFiles: [] });
  mocks.emit.mockReturnValue(true);
  processLoadedLyrics.mockClear();
  delete window.electronAPI;
});

describe('useElectronListeners — where a loaded file goes', () => {
  it('adds a file opened from the OS to the setlist and leaves the stage alone', async () => {
    const hook = renderListeners();

    await act(async () => {
      await hook.openFromPath()(PAYLOAD);
    });

    expect(mocks.emit).toHaveBeenCalledTimes(1);
    const [entries] = mocks.emit.mock.calls[0];
    expect(entries[0]).toMatchObject({
      name: 'Amazing Grace.txt',
      content: PAYLOAD.content,
      metadata: { title: 'Amazing Grace', filePath: PAYLOAD.filePath },
    });
    expect(processLoadedLyrics).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Added to setlist' }));
  });

  it('adds a file opened through File ▸ Open to the setlist instead of staging it', async () => {
    renderListeners();

    await dispatchLyricsOpened(PAYLOAD);

    expect(mocks.emit).toHaveBeenCalledTimes(1);
    expect(mocks.emit.mock.calls[0][0][0]).toMatchObject({ name: 'Amazing Grace.txt' });
    expect(processLoadedLyrics).not.toHaveBeenCalled();
  });

  it('still opens a search hit on the control panel so the matched line can be shown', async () => {
    renderListeners();
    const searchHit = { ...PAYLOAD, searchJump: { lineIndex: 3, query: 'wretch' } };

    await dispatchLyricsOpened(searchHit);

    expect(processLoadedLyrics).toHaveBeenCalledTimes(1);
    expect(processLoadedLyrics).toHaveBeenCalledWith(searchHit);
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  // A title-only search hit carries no matched line, but it came from a search:
  // the operator asked to see that song, not to file it away.
  it('stages a search hit that matched no line', async () => {
    renderListeners();
    const searchHit = { ...PAYLOAD, fromSearch: true };

    await dispatchLyricsOpened(searchHit);

    expect(processLoadedLyrics).toHaveBeenCalledWith(searchHit);
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it('reports a duplicate load as a note and never emits it twice', async () => {
    useLyricsStore.setState({
      setlistFiles: [{ displayName: 'Amazing Grace', originalName: 'Amazing Grace.txt' }],
    });
    renderListeners();

    await dispatchLyricsOpened(PAYLOAD);

    expect(mocks.emit).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Already in setlist',
      variant: 'info',
    }));
    expect(processLoadedLyrics).not.toHaveBeenCalled();
  });
});
