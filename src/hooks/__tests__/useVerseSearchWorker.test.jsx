import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useVerseSearchWorker } from '../useVerseSearchWorker';
import useBibleStore from '../../context/BibleStore';

const KJV = {
  id: 'kjv',
  name: 'KJV',
  books: [{ number: 43, name: 'John', chapters: [{ number: 3, verses: [] }] }],
};

beforeEach(() => {
  useBibleStore.setState({ bibles: { kjv: KJV }, activeBibleId: 'kjv' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useVerseSearchWorker', () => {
  it('re-searches the same transcript after results were cleared by an empty transcript', () => {
    const posted = [];
    class RecordingWorker {
      postMessage(data) {
        posted.push(data);
        this.onmessage?.({ data: { requestId: data.requestId, results: null } });
      }
      terminate() {}
    }
    vi.stubGlobal('Worker', RecordingWorker);
    vi.useFakeTimers();

    const transcript = 'For God so loved the world';
    const { rerender, unmount } = renderHook(
      (props) => useVerseSearchWorker(props),
      { initialProps: { enabled: true, transcript, currentReference: null } }
    );

    act(() => vi.advanceTimersByTime(400));
    expect(posted).toHaveLength(1);

    rerender({ enabled: true, transcript: '', currentReference: null });
    expect(posted).toHaveLength(1);

    // The dedupe key must have been cleared with results; otherwise the
    // identical transcript after the empty one would be silently skipped.
    rerender({ enabled: true, transcript, currentReference: null });
    act(() => vi.advanceTimersByTime(400));
    expect(posted).toHaveLength(2);
    unmount();
  });

  it('never flashes a previous verse result on a second unrelated final', () => {
    const posted = [];
    let workerInstance = null;
    class ControlledWorker {
      constructor() {
        this.onmessage = null;
        this.onerror = null;
        workerInstance = this;
      }
      postMessage(data) {
        posted.push(data);
      }
      terminate() {}
    }
    vi.stubGlobal('Worker', ControlledWorker);
    vi.useFakeTimers();

    const first = 'For God so loved the world he gave his only Son';
    const second = 'The coffee is warm this morning';
    const johnHit = [
      { reference: 'John 3:16', score: 0.99, bookName: 'John', chapter: 3, verse: 16 },
    ];

    const { rerender, result, unmount } = renderHook(
      (props) => useVerseSearchWorker(props),
      { initialProps: { enabled: true, transcript: first, currentReference: null } }
    );

    act(() => vi.advanceTimersByTime(400));
    expect(posted).toHaveLength(1);
    const firstId = posted[0].requestId;
    expect(firstId).toBeGreaterThan(0);
    act(() => workerInstance.onmessage({ data: { requestId: firstId, results: johnHit } }));
    expect(result.current.results).toEqual(johnHit);

    // New final arrives: the old score must be gone on this very render,
    // before the debounce fires and before any worker reply arrives.
    rerender({ enabled: true, transcript: second, currentReference: null });
    expect(result.current.results).toEqual([]);

    // A delayed reply to the first query must not resurrect John 3:16.
    act(() => workerInstance.onmessage({ data: { requestId: firstId, results: johnHit } }));
    expect(result.current.results).toEqual([]);

    act(() => vi.advanceTimersByTime(400));
    expect(posted).toHaveLength(2);
    expect(posted[1].requestId).toBeGreaterThan(firstId);
    expect(posted[1].query).toBe(second);

    // Even if query 1's reply arrives AFTER query 2 was posted (interleaved),
    // the echoed requestId prevents pairing John 3:16 with query 2.
    act(() => workerInstance.onmessage({ data: { requestId: firstId, results: johnHit } }));
    expect(result.current.results).toEqual([]);

    const psalmHit = [
      { reference: 'Psalm 23:1', score: 0.9, bookName: 'Psalm', chapter: 23, verse: 1 },
    ];
    act(() => workerInstance.onmessage({ data: { requestId: posted[1].requestId, results: psalmHit } }));
    expect(result.current.results).toEqual(psalmHit);
    // An extra late reply cannot replace the current query's results.
    act(() => workerInstance.onmessage({ data: { requestId: firstId, results: johnHit } }));
    expect(result.current.results).toEqual(psalmHit);
    unmount();
  });

  it('degrades quietly when the platform has no Worker constructor', () => {
    vi.stubGlobal('Worker', undefined);
    vi.useFakeTimers();

    const { result, unmount } = renderHook(() =>
      useVerseSearchWorker({ enabled: true, transcript: 'John 3:16' })
    );
    expect(() => act(() => vi.advanceTimersByTime(400))).not.toThrow();
    expect(result.current.results).toEqual([]);
    expect(result.current.searching).toBe(false);
    unmount();
  });
});
