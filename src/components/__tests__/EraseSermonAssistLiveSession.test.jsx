/**
 * End-to-end renderer half of a confirmed erase: a live microphone and a
 * remote WebSocket must be torn down BEFORE the erase reports success, and a
 * cancelled confirmation must leave the live session untouched.
 *
 * Main's `speech:uninstall` deletes files; it cannot reach the renderer's
 * MediaStreamTracks, its WebSocket, or its stores. This test drives the real
 * useAudioCapture + engineTransport + EraseSermonAssistCard chain with fake
 * browser primitives, so a regression that leaves audio streaming after
 * "erase everything" fails here.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import EraseSermonAssistCard from '../Speech/EraseSermonAssistCard';
import { useAudioCapture } from '../../hooks/useAudioCapture';
import { getEngineTransport } from '../../speech/engineTransport';
import { getLastRuntimeUrl } from '../../hooks/useSpeechRuntime';
import useSpeechStore, { speechDefaults } from '../../context/SpeechStore';
import useSpeechRuntimeStore from '../../context/SpeechRuntimeStore';

const TOKEN = 'e'.repeat(64);
const REMOTE_ENGINE = {
  endpoint: 'http://192.168.1.20:4731',
  token: TOKEN,
  path: '/v1/stream',
  remote: true,
};

class FakeWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.sendCalls = [];
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    FakeWebSocket.instances.push(this);
  }

  send(data) {
    this.sendCalls.push(data);
  }

  close() {
    this.closed = true;
  }
}

function installMediaMocks() {
  const tracks = [];
  const contexts = [];
  const nodes = [];

  const getUserMedia = vi.fn(async () => {
    const track = {
      readyState: 'live',
      stop: vi.fn(function stop() {
        track.readyState = 'ended';
      }),
    };
    tracks.push(track);
    return { getTracks: () => [track] };
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value: {
      getUserMedia,
      enumerateDevices: vi.fn(async () => []),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });

  class MockAudioContext {
    constructor(options = {}) {
      this.sampleRate = options.sampleRate || 16000;
      this.state = 'running';
      this.audioWorklet = { addModule: vi.fn(async () => {}) };
      this.close = vi.fn(async () => { this.state = 'closed'; });
      this.createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      contexts.push(this);
    }
  }
  class MockAudioWorkletNode {
    constructor() {
      this.port = { onmessage: null, postMessage: vi.fn(), close: vi.fn() };
      this.connect = vi.fn();
      this.disconnect = vi.fn();
      nodes.push(this);
    }
  }
  window.AudioContext = MockAudioContext;
  globalThis.AudioWorkletNode = MockAudioWorkletNode;
  vi.stubGlobal('WebSocket', FakeWebSocket);

  return { tracks, contexts, nodes, getUserMedia };
}

const previewReply = () => ({
  ok: true,
  confirm: false,
  exists: true,
  bytesReclaimed: 3_100_000_000,
  message: 'This permanently deletes downloaded models from this computer — about 3.1 GB.',
});

function LiveEraseHarness({ onArm }) {
  const capture = useAudioCapture();
  return (
    <>
      <button
        type="button"
        data-testid="arm-capture"
        onClick={() => onArm?.(capture.arm())}
      >
        Arm
      </button>
      <span data-testid="live-tracks">{capture.getLiveTrackCount()}</span>
      <EraseSermonAssistCard />
    </>
  );
}

describe('EraseSermonAssistCard — live renderer session teardown', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    localStorage.clear();
    useSpeechStore.setState({
      ...speechDefaults(),
      enabled: true,
      where: 'network',
      engineMode: 'prod',
      status: 'listening',
      health: { remote: true, status: 'ok', backend: 'whispercpp' },
      lastError: 'The speech engine needs the Microsoft Visual C++ Runtime.',
      networkToken: 'session-secret',
      benchmarkResults: [{ modelId: 'large-v3', measured: true, wer: 0.1, rtf: 0.5 }],
    });
    useSpeechRuntimeStore.getState().reset();
    useSpeechRuntimeStore.getState().pushSegment({
      t: 'final',
      sessionId: 's1',
      text: 'For God so loved the world',
      tStartMs: 0,
      tEndMs: 1000,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.electronAPI;
    useSpeechRuntimeStore.getState().reset();
  });

  it('opens a live mic and remote WebSocket, tears both down on confirmation, and keeps them on cancel', async () => {
    const media = installMediaMocks();
    const stop = vi.fn(async () => ({ ok: true }));
    const uninstall = vi.fn(async (payload) =>
      payload?.confirm
        ? { ok: true, confirm: true, bytesReclaimed: 10, removed: [], errorCount: 0, message: 'Removed everything and freed 10 bytes.' }
        : previewReply()
    );
    window.electronAPI = {
      speech: {
        start: vi.fn(async () => ({ ok: true, engine: { ...REMOTE_ENGINE } })),
        stop,
        uninstall,
      },
    };
    // A prior failed start left an actionable remedy URL on screen.
    const { setLastRuntimeUrl } = await import('../../hooks/useSpeechRuntime');
    setLastRuntimeUrl('https://aka.ms/vs/17/release/vc_redist.x64.exe');

    let armPromise;
    render(<LiveEraseHarness onArm={(promise) => { armPromise = promise; }} />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('arm-capture'));
      await armPromise;
    });
    expect(await armPromise).toMatchObject({ ok: true });
    expect(FakeWebSocket.instances).toHaveLength(1);
    // requestPermission() opens and closes its own probe stream; the last
    // track is the live capture stream.
    const track = media.tracks.at(-1);
    expect(track.readyState).toBe('live');
    expect(useSpeechStore.getState().status).toBe('listening');
    const socket = FakeWebSocket.instances[0];
    act(() => socket.onopen());
    expect(media.contexts[0].state).toBe('running');

    // Preview → confirm → CANCEL: nothing may be torn down.
    fireEvent.click(screen.getByTestId('erase-preview'));
    await waitFor(() => expect(screen.getByTestId('erase-start')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('erase-start'));
    fireEvent.click(screen.getByTestId('erase-cancel'));

    expect(uninstall).not.toHaveBeenCalledWith({ confirm: true });
    expect(track.readyState).toBe('live');
    expect(socket.closed).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    expect(useSpeechStore.getState().status).toBe('listening');
    expect(useSpeechStore.getState().health?.remote).toBe(true);
    expect(getLastRuntimeUrl()).toMatch(/aka\.ms/);

    // Preview → confirm → CONFIRM: live mic + remote WS + session state all go.
    fireEvent.click(screen.getByTestId('erase-start'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('erase-confirm'));
      await waitFor(() => expect(screen.getByTestId('erase-result')).toBeInTheDocument());
    });

    expect(uninstall).toHaveBeenCalledWith({ confirm: true });
    expect(track.readyState).toBe('ended');
    expect(media.contexts[0].state).toBe('closed');
    expect(socket.closed).toBe(true);
    expect(socket.onopen).toBeNull();
    expect(socket.onmessage).toBeNull();
    expect(socket.onerror).toBeNull();
    expect(socket.onclose).toBeNull();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(getEngineTransport().getDiagnostics().state).toBe('idle');

    // Status, health, error, remedy link, remote token, transcript, and
    // benchmark rows cannot outlive a completed erase.
    expect(useSpeechStore.getState()).toMatchObject({
      status: 'idle',
      health: null,
      lastError: null,
      networkToken: null,
      benchmarkResults: [],
    });
    expect(getLastRuntimeUrl()).toBeNull();
    expect(useSpeechRuntimeStore.getState().segments).toHaveLength(0);

    // No PCM frames may be sent after confirmation.
    const sentBefore = socket.sendCalls.length;
    act(() => {
      media.nodes[0].port.onmessage?.({
        data: { pcm: new Int16Array(1600).fill(7) },
      });
    });
    expect(socket.sendCalls).toHaveLength(sentBefore);
  });
});
