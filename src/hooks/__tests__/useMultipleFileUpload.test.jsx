import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import useMultipleFileUpload from '../useMultipleFileUpload';
import useLyricsStore from '../../context/LyricsStore';

const mocks = vi.hoisted(() => ({
  emit: vi.fn(),
  toast: vi.fn(),
  parse: vi.fn(),
}));

vi.mock('../../context/ControlSocketProvider', () => ({
  useControlSocket: () => ({ emitSetlistAdd: mocks.emit }),
}));

vi.mock('../useToast', () => ({
  default: () => ({ showToast: mocks.toast }),
}));

vi.mock('../../utils/asyncLyricsParser', () => ({
  parseLyricsFileAsync: (...args) => mocks.parse(...args),
}));

const PARSED = {
  processedLines: ['Amazing grace how sweet the sound', 'That saved a wretch like me'],
  rawText: 'Amazing grace how sweet the sound\nThat saved a wretch like me',
  sections: [],
  lineToSection: {},
  timestamps: null,
};

const txtFile = (name, content = 'Amazing grace') => ({
  name,
  size: content.length,
  lastModified: 1700000000000,
  text: async () => content,
});

const toastOf = (title) => mocks.toast.mock.calls.map(([arg]) => arg).find((arg) => arg.title === title);

beforeEach(() => {
  vi.clearAllMocks();
  useLyricsStore.setState({ setlistFiles: [] });
  mocks.emit.mockReturnValue(true);
  mocks.parse.mockResolvedValue(PARSED);
  delete window.electronAPI;
});

describe('useMultipleFileUpload', () => {
  it('puts a single file on the setlist with its parsed metadata', async () => {
    const { result } = renderHook(() => useMultipleFileUpload());
    const file = txtFile('Amazing Grace.txt');

    let added;
    await act(async () => {
      added = await result.current([file]);
    });

    expect(added).toBe(true);
    expect(mocks.parse).toHaveBeenCalledTimes(1);
    expect(mocks.emit).toHaveBeenCalledTimes(1);

    const [entries] = mocks.emit.mock.calls[0];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      name: 'Amazing Grace.txt',
      metadata: { title: 'Amazing Grace', origin: 'Local (.txt)' },
    });
    expect(toastOf('Added to setlist')).toMatchObject({ message: 'Amazing Grace', variant: 'success' });
  });

  it('never emits a file the setlist already holds', async () => {
    useLyricsStore.setState({
      setlistFiles: [{ displayName: 'Amazing Grace', originalName: 'Amazing Grace.txt' }],
    });
    const { result } = renderHook(() => useMultipleFileUpload());

    let added;
    await act(async () => {
      added = await result.current([txtFile('Amazing Grace.txt')]);
    });

    expect(added).toBe(false);
    // The file is parsed first, then the add is refused at the setlist seam.
    expect(mocks.parse).toHaveBeenCalledTimes(1);
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(toastOf('Already in setlist')).toMatchObject({ variant: 'info' });
  });

  it('stops before parsing when the setlist is full', async () => {
    useLyricsStore.setState({
      setlistFiles: Array.from({ length: 50 }, (_, i) => ({ id: `s${i}`, displayName: `Song ${i}` })),
    });
    const { result } = renderHook(() => useMultipleFileUpload());

    let added;
    await act(async () => {
      added = await result.current([txtFile('Guide Me.txt')]);
    });

    expect(added).toBe(false);
    expect(mocks.parse).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(toastOf('Setlist full')).toMatchObject({ variant: 'error' });
  });

  it('rejects unsupported files without touching the setlist', async () => {
    const { result } = renderHook(() => useMultipleFileUpload());

    let added;
    await act(async () => {
      added = await result.current([{ name: 'notes.pdf', size: 10, text: async () => 'x' }]);
    });

    expect(added).toBe(false);
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(toastOf('Unsupported files')).toMatchObject({ variant: 'warn' });
  });

  it('rejects files over the size limit without reading them', async () => {
    const { result } = renderHook(() => useMultipleFileUpload());
    const oversized = { name: 'Huge.txt', size: 3 * 1024 * 1024, text: async () => 'x' };

    let added;
    await act(async () => {
      added = await result.current([oversized]);
    });

    expect(added).toBe(false);
    expect(mocks.parse).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(toastOf('Files too large')).toMatchObject({ variant: 'error' });
  });
});
