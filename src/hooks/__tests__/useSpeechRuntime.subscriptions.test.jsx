// src/hooks/__tests__/useSpeechRuntime.subscriptions.test.jsx
//
// The engine can refuse a segment without ending the service: a
// low-confidence OS recognition is a non-fatal error, and the next confident
// final should clear it. This pins both halves of that cycle through the real
// subscription hook, not a mocked store.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';

import {
  useSpeechRuntime,
  errorSentenceFromStatus,
  getLastRuntimeUrl,
  safeRuntimeUrl,
  subscribeRuntimeUrl,
  setLastRuntimeUrl,
} from '../useSpeechRuntime';
import useSpeechStore from '../../context/SpeechStore';
import useSpeechRuntimeStore from '../../context/SpeechRuntimeStore';

let transcriptListener = null;
let errorListener = null;
let statusListener = null;
let originalBridge;

beforeEach(() => {
  originalBridge = window.electronAPI;
  transcriptListener = null;
  errorListener = null;
  statusListener = null;
  window.electronAPI = {
    speech: {
      onTranscript: (listener) => {
        transcriptListener = listener;
        return () => { transcriptListener = null; };
      },
      onError: (listener) => {
        errorListener = listener;
        return () => { errorListener = null; };
      },
      onStatus: (listener) => {
        statusListener = listener;
        return () => { statusListener = null; };
      },
    },
  };
  setLastRuntimeUrl(null);
  useSpeechStore.setState({ lastError: null, status: 'listening' });
  useSpeechRuntimeStore.getState().reset();
});

afterEach(() => {
  window.electronAPI = originalBridge;
  setLastRuntimeUrl(null);
  useSpeechRuntimeStore.getState().reset();
});

describe('useSpeechRuntime engine-error lifecycle', () => {
  it('surfaces a low-confidence error, then a later final clears it', () => {
    const { unmount } = renderHook(() => useSpeechRuntime(true));
    expect(transcriptListener).toBeTypeOf('function');
    expect(errorListener).toBeTypeOf('function');

    act(() => {
      errorListener({
        code: 'low-confidence',
        message: 'The OS recognizer was not confident enough to offer a transcript.',
        fatal: false,
      });
    });
    expect(useSpeechStore.getState().lastError).toMatch(/not confident/i);
    expect(useSpeechStore.getState().status).toBe('listening');

    act(() => {
      transcriptListener({
        t: 'final',
        sessionId: 's',
        text: 'amen',
        tStartMs: 0,
        tEndMs: 1000,
      });
    });
    expect(useSpeechStore.getState().lastError).toBeNull();
    expect(useSpeechRuntimeStore.getState().segments.at(-1)?.text).toBe('amen');

    unmount();
    expect(transcriptListener).toBeNull();
    expect(errorListener).toBeNull();
    expect(statusListener).toBeNull();
  });

  it('records a tuning event on an engine error without throwing', () => {
    const event = vi.fn();
    window.electronAPI.speech.history = { event };
    const { unmount } = renderHook(() => useSpeechRuntime(true));

    expect(() => {
      act(() => {
        errorListener({
          sessionId: 'session-1',
          code: 'engine-crashed',
          message: 'The engine stopped.',
          fatal: true,
        });
      });
    }).not.toThrow();

    expect(event).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ type: 'engine_error', code: 'engine-crashed' })
    );
    expect(useSpeechStore.getState().status).toBe('error');
    unmount();
  });

  it('surfaces a supervisor stop instead of leaving the rail stuck Listening', () => {
    const { unmount } = renderHook(() => useSpeechRuntime(true));
    expect(statusListener).toBeTypeOf('function');

    act(() => {
      statusListener({ status: 'idle', reason: 'remote-stopped' });
    });
    expect(useSpeechStore.getState().status).toBe('idle');
    expect(useSpeechStore.getState().lastError).toMatch(/stopped/i);
    expect(useSpeechRuntimeStore.getState().segments).toHaveLength(0);
    unmount();
  });

  it('discards the transcript tail when switching engine mode or turning the feature off', () => {
    const { unmount } = renderHook(() => useSpeechRuntime(true));
    act(() => {
      transcriptListener({
        t: 'final',
        sessionId: 's',
        text: 'canned practice text',
        tStartMs: 0,
        tEndMs: 1000,
      });
    });
    expect(useSpeechRuntimeStore.getState().segments).toHaveLength(1);

    act(() => {
      useSpeechStore.getState().setEngineMode('test');
    });
    expect(useSpeechRuntimeStore.getState().segments).toHaveLength(0);

    act(() => {
      transcriptListener({
        t: 'final',
        sessionId: 's',
        text: 'another line',
        tStartMs: 1000,
        tEndMs: 2000,
      });
    });
    expect(useSpeechRuntimeStore.getState().segments).toHaveLength(1);

    unmount();
    expect(useSpeechRuntimeStore.getState().segments).toHaveLength(0);
  });

  it('maps raw status tokens to sentences and never overwrites a human engine error', () => {
    const human = 'The speech engine needs the Microsoft Visual C++ Runtime on Windows.';
    expect(errorSentenceFromStatus('resource-limit', human)).toBe(human);
    expect(errorSentenceFromStatus('crash-loop', human)).toBe(human);
    expect(errorSentenceFromStatus('health-lost', null)).toMatch(/stopped responding/i);
    expect(errorSentenceFromStatus('resource-limit', null)).toMatch(/resource limits/i);

    const { unmount } = renderHook(() => useSpeechRuntime(true));
    act(() => {
      errorListener({
        code: 'missing-vc-runtime',
        message: human,
        fatal: false,
        runtimeUrl: 'https://aka.ms/vs/17/release/vc_redist.x64.exe',
      });
    });
    expect(useSpeechStore.getState().lastError).toBe(human);
    expect(getLastRuntimeUrl()).toBe('https://aka.ms/vs/17/release/vc_redist.x64.exe');

    act(() => {
      statusListener({ status: 'error', reason: 'resource-limit' });
    });
    expect(useSpeechStore.getState().lastError).toBe(human);
    expect(useSpeechStore.getState().status).toBe('error');
    unmount();
  });

  it('exposes only safe https:// remedy links and clears them on a final', () => {
    expect(safeRuntimeUrl('https://aka.ms/vs/17/release/vc_redist.x64.exe')).toBe(
      'https://aka.ms/vs/17/release/vc_redist.x64.exe'
    );
    expect(safeRuntimeUrl('http://example.invalid/vc_redist.exe')).toBeNull();
    expect(safeRuntimeUrl('javascript:alert(1)')).toBeNull();
    expect(safeRuntimeUrl('https://aka.ms@evil.invalid/install')).toBeNull();

    const { unmount } = renderHook(() => useSpeechRuntime(true));
    act(() => {
      errorListener({
        code: 'missing-vc-runtime',
        message: 'Install the Visual C++ Runtime.',
        fatal: false,
        runtimeUrl: 'https://aka.ms/vs/17/release/vc_redist.x64.exe',
      });
    });
    expect(getLastRuntimeUrl()).toMatch(/aka\.ms/);

    act(() => {
      transcriptListener({
        t: 'final',
        sessionId: 's',
        text: 'amen',
        tStartMs: 0,
        tEndMs: 1000,
      });
    });
    expect(getLastRuntimeUrl()).toBeNull();
    unmount();
  });

  it('clears a stale error and remedy link on idle / remote-connected after a failed start', () => {
    const remedy = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';
    const { unmount } = renderHook(() => useSpeechRuntime(true));

    act(() => {
      errorListener({
        code: 'missing-vc-runtime',
        message: 'The speech engine needs the Microsoft Visual C++ Runtime on Windows.',
        fatal: true,
        runtimeUrl: remedy,
      });
    });
    expect(useSpeechStore.getState().status).toBe('error');
    expect(useSpeechStore.getState().lastError).toMatch(/Visual C\+\+ Runtime/);
    expect(getLastRuntimeUrl()).toBe(remedy);

    act(() => {
      statusListener({ status: 'idle', reason: 'remote-connected' });
    });
    expect(useSpeechStore.getState().status).toBe('idle');
    expect(useSpeechStore.getState().lastError).toBeNull();
    expect(getLastRuntimeUrl()).toBeNull();
    unmount();
  });

  it('keeps the remedy link with a preserved human VC++ sentence on an idle stop, and clears both for machine tokens', () => {
    const remedy = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';
    const human = 'The speech engine needs the Microsoft Visual C++ Runtime on Windows.';
    const { unmount } = renderHook(() => useSpeechRuntime(true));

    act(() => {
      errorListener({ code: 'missing-vc-runtime', message: human, fatal: false, runtimeUrl: remedy });
    });
    act(() => {
      statusListener({ status: 'idle', reason: 'remote-stopped' });
    });
    // The human sentence survives the status token — its link must survive
    // with it instead of leaving an actionable sentence with no download link.
    expect(useSpeechStore.getState().lastError).toBe(human);
    expect(getLastRuntimeUrl()).toBe(remedy);

    // A token-only stop leaves no human sentence to pair a link with.
    act(() => {
      useSpeechStore.getState().setLastError(null);
      setLastRuntimeUrl(remedy);
      statusListener({ status: 'idle', reason: 'remote-stopped' });
    });
    expect(useSpeechStore.getState().lastError).toMatch(/stopped/i);
    expect(getLastRuntimeUrl()).toBeNull();
    unmount();
  });
});
