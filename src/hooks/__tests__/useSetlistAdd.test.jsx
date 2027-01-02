import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useSetlistAdd, buildSetlistEntry, normalizeSetlistName } from '../useSetlistAdd';
import useLyricsStore from '../../context/LyricsStore';

const mocks = vi.hoisted(() => ({
  emit: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../../context/ControlSocketProvider', () => ({
  useControlSocket: () => ({ emitSetlistAdd: mocks.emit }),
}));

vi.mock('../useToast', () => ({
  // Deliberately stricter than src/hooks/useToast.js, which memoizes: this
  // returns a fresh function per render so the identity test below fails if
  // addToSetlist starts depending on toast identity — even if the hook itself
  // ever stops memoizing.
  default: () => ({ showToast: (options) => mocks.toast(options) }),
}));

const ENTRY = buildSetlistEntry({
  content: 'Amazing grace how sweet the sound',
  fileName: 'Amazing Grace.txt',
  filePath: '/lyrics/Amazing Grace.txt',
  fileType: 'txt',
});

const renderAdd = () => renderHook(() => useSetlistAdd());

const toastOf = (title) => mocks.toast.mock.calls.map(([arg]) => arg).find((arg) => arg.title === title);

beforeEach(() => {
  vi.clearAllMocks();
  useLyricsStore.setState({ setlistFiles: [] });
  mocks.emit.mockReturnValue(true);
  delete window.electronAPI;
});

const fillSetlist = (count) => useLyricsStore.setState({
  setlistFiles: Array.from({ length: count }, (_, i) => ({ id: `s${i}`, displayName: `Song ${i}` })),
});

describe('buildSetlistEntry', () => {
  it('keeps a name that already carries its extension and derives the rest from it', () => {
    expect(ENTRY.name).toBe('Amazing Grace.txt');
    expect(ENTRY.content).toContain('Amazing grace');
    expect(ENTRY.metadata.title).toBe('Amazing Grace');
    expect(ENTRY.metadata.origin).toBe('Local (.txt)');
    expect(ENTRY.metadata.filePath).toBe('/lyrics/Amazing Grace.txt');
  });

  it('appends the extension the file type names when the payload has none', () => {
    const entry = buildSetlistEntry({ content: 'line', fileName: 'Wonderful', fileType: 'lrc' });
    expect(entry.name).toBe('Wonderful.lrc');
    expect(entry.metadata.origin).toBe('Local (.lrc)');
  });

  // main's load-lyrics-file answers with no fileType, so an .lrc picked there
  // must not come back labelled as a text file.
  it('reads the format off the file name when the payload carries no fileType', () => {
    const entry = buildSetlistEntry({ content: '[00:01.00]Amazing grace', fileName: 'Amazing Grace.lrc' });
    expect(entry.name).toBe('Amazing Grace.lrc');
    expect(entry.metadata.origin).toBe('Local (.lrc)');
  });

  // The file navigator opens .docx/.md/.rtf too; the server strips only
  // .txt/.lrc, so a foreign extension must survive untouched.
  it('keeps a name that already carries its own extension', () => {
    const entry = buildSetlistEntry({ content: '# Amazing Grace', fileName: 'Grace.docx' });
    expect(entry.name).toBe('Grace.docx');
    expect(entry.metadata.title).toBe('Grace.docx');
    expect(entry.metadata.origin).toBe('Local (.txt)');

    const padded = buildSetlistEntry({ content: '# Grace', fileName: 'Grace.docx ' });
    expect(padded.name).toBe('Grace.docx');
  });
});

describe('addToSetlist', () => {
  it('emits one entry and confirms a single add', async () => {
    const { result } = renderAdd();
    let added;
    await act(async () => {
      added = await result.current([ENTRY]);
    });

    expect(added).toBe(true);
    expect(mocks.emit).toHaveBeenCalledTimes(1);
    expect(mocks.emit.mock.calls[0][0]).toEqual([ENTRY]);
    expect(toastOf('Added to setlist')).toMatchObject({ message: 'Amazing Grace', variant: 'success' });
  });

  it('stays quiet for a multi-file add, which the shared listener already reports', async () => {
    const second = buildSetlistEntry({ content: 'verse', fileName: 'Guide Me.txt', fileType: 'txt' });
    const { result } = renderAdd();
    let added;
    await act(async () => {
      added = await result.current([ENTRY, second]);
    });

    expect(added).toBe(true);
    expect(mocks.emit).toHaveBeenCalledWith([ENTRY, second]);
    expect(toastOf('Added to setlist')).toBeUndefined();
  });

  it('refuses a name the setlist already holds instead of letting the server reject it', async () => {
    useLyricsStore.setState({
      setlistFiles: [{ displayName: 'amazing grace', originalName: 'amazing grace.txt' }],
    });
    const { result } = renderAdd();
    let added;
    await act(async () => {
      added = await result.current([ENTRY]);
    });

    expect(added).toBe(false);
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(toastOf('Already in setlist')).toMatchObject({ message: 'Amazing Grace', variant: 'info' });
  });

  it('refuses when the setlist has no room left', async () => {
    fillSetlist(50);
    const { result } = renderAdd();
    let added;
    await act(async () => {
      added = await result.current([ENTRY]);
    });

    expect(added).toBe(false);
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(toastOf('Setlist full')).toMatchObject({ variant: 'error' });
  });

  it('refuses content past the server byte limit before the round trip', async () => {
    const big = buildSetlistEntry({ content: 'x'.repeat(2 * 1024 * 1024 + 1), fileName: 'Huge.txt', fileType: 'txt' });
    const { result } = renderAdd();
    let added;
    await act(async () => {
      added = await result.current([big]);
    });

    expect(added).toBe(false);
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(toastOf('File too large')).toMatchObject({ variant: 'error' });
  });

  it('reports a failed emit instead of claiming the song landed', async () => {
    mocks.emit.mockReturnValue(false);
    const { result } = renderAdd();
    let added;
    await act(async () => {
      added = await result.current([ENTRY]);
    });

    expect(added).toBe(false);
    expect(toastOf('Failed to add to setlist')).toMatchObject({ variant: 'error' });
  });

  // The confirmation must not queue behind the recents IPC write: a fast server
  // rejection could otherwise land first and leave green as the last word.
  it('confirms the add while the recents write is still in flight', async () => {
    let settleRecents;
    window.electronAPI = {
      addRecentFile: vi.fn(() => new Promise((resolve) => { settleRecents = resolve; })),
    };
    const { result } = renderAdd();

    let finished = false;
    const pending = result.current([ENTRY]).then(() => { finished = true; });

    await waitFor(() => expect(toastOf('Added to setlist')).toBeTruthy());
    expect(window.electronAPI.addRecentFile).toHaveBeenCalled();
    expect(finished).toBe(false);

    settleRecents();
    await act(async () => { await pending; });
    expect(finished).toBe(true);
  });

  it('remembers the file it just added when the desktop app offers recents', async () => {
    const addRecentFile = vi.fn(async () => {});
    window.electronAPI = { addRecentFile };
    const { result } = renderAdd();
    await act(async () => {
      await result.current([ENTRY]);
    });

    expect(addRecentFile).toHaveBeenCalledWith('/lyrics/Amazing Grace.txt');
  });

  it('ignores an empty list rather than emitting nothing', async () => {
    const { result } = renderAdd();
    let added;
    await act(async () => {
      added = await result.current([]);
    });

    expect(added).toBe(false);
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  // useElectronListeners keys its IPC effects on this callback, and preload.js
  // clears the channel on both subscribe and cleanup: a rebuilt callback would
  // tear down and re-register the OS file-open listener on every setlist change.
  it('keeps its identity across setlist changes so listeners are not re-registered', () => {
    const { result, rerender } = renderAdd();
    const first = result.current;

    act(() => {
      useLyricsStore.setState({ setlistFiles: [{ id: 'x', displayName: 'Other Song' }] });
    });
    rerender();

    expect(result.current).toBe(first);
  });

  it('says how many slots a batch is short when the setlist is nearly full', async () => {
    fillSetlist(49);
    const second = buildSetlistEntry({ content: 'verse', fileName: 'Guide Me.txt', fileType: 'txt' });
    const { result } = renderAdd();
    let added;
    await act(async () => {
      added = await result.current([ENTRY, second]);
    });

    expect(added).toBe(false);
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(toastOf('Setlist full')).toMatchObject({
      message: 'Only 1 of the 2 songs fit — the limit is 50.',
    });
  });

  it('refuses a file with no content instead of letting the server reject it', async () => {
    const blank = buildSetlistEntry({ content: '', fileName: 'Blank.txt', fileType: 'txt' });
    const { result } = renderAdd();
    let added;
    await act(async () => {
      added = await result.current([blank]);
    });

    expect(added).toBe(false);
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(toastOf('Empty file')).toMatchObject({ message: 'Blank', variant: 'warn' });
  });

  it('refuses two files that would land under the same name', async () => {
    const txt = buildSetlistEntry({ content: 'verse', fileName: 'Song.txt', fileType: 'txt' });
    const lrc = buildSetlistEntry({ content: '[00:01.00]verse', fileName: 'Song.lrc', fileType: 'lrc' });
    const { result } = renderAdd();
    let added;
    await act(async () => {
      added = await result.current([txt, lrc]);
    });

    expect(added).toBe(false);
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(toastOf('Duplicate file in selection')).toMatchObject({ message: 'Song', variant: 'info' });
  });
});

describe('normalizeSetlistName', () => {
  it('matches the server rule: extension off, case folded', () => {
    expect(normalizeSetlistName('Amazing Grace.LRC')).toBe('amazing grace');
    expect(normalizeSetlistName('  Guide Me.txt ')).toBe('guide me');
  });
});
