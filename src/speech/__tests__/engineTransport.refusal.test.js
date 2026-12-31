/**
 * A re-arm refusal while a transport is already dialing must tear down the
 * existing socket — whether main throws or answers {ok:false}. Otherwise a
 * zombie WebSocket keeps accepting PCM frames and `startedEngine` stays true
 * so a later stop() calls speech:stop for an engine main no longer owns.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createEngineTransport } from '../engineTransport';
import useSpeechStore, { speechDefaults } from '../../context/SpeechStore';

class FakeWebSocket {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.closed = false;
    this.sendCalls = [];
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

const TOKEN = 'r'.repeat(64);
const okReply = () => ({
  ok: true,
  engine: { endpoint: 'http://127.0.0.1:4731', token: TOKEN, path: '/v1/stream' },
});

const installBridge = () => {
  const speech = {
    start: vi.fn(async () => okReply()),
    stop: vi.fn(async () => ({ ok: true })),
  };
  window.electronAPI = { speech };
  return speech;
};

const open = async (transport) => {
  expect(await transport.start({ enabled: true })).toMatchObject({ ok: true });
  const socket = FakeWebSocket.instances.at(-1);
  socket.onopen();
  return socket;
};

const frame = () => new Int16Array(1600).fill(3);

describe('engineTransport — re-arm refusal teardown', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    localStorage.clear();
    useSpeechStore.setState({ ...speechDefaults(), enabled: true, status: 'listening' });
  });

  afterEach(() => {
    delete window.electronAPI;
    vi.restoreAllMocks();
  });

  it('a throwing speech.start closes and detaches the socket and clears startedEngine', async () => {
    const speech = installBridge();
    const transport = createEngineTransport({ WebSocketImpl: FakeWebSocket });
    const socket = await open(transport);
    expect(transport.send(frame())).toBe(true);

    speech.start.mockRejectedValueOnce(new Error('start exploded'));
    expect(await transport.start({ enabled: true })).toEqual({
      ok: false,
      reason: 'speech-start-failed',
    });

    expect(socket.closed).toBe(true);
    expect(socket.onopen).toBeNull();
    expect(socket.onmessage).toBeNull();
    expect(socket.onerror).toBeNull();
    expect(socket.onclose).toBeNull();
    expect(transport.getDiagnostics()).toMatchObject({ state: 'idle' });
    expect(transport.send(frame())).toBe(false);
    expect(socket.sendCalls).toHaveLength(1);

    // startedEngine === false: stop() must not invoke speech:stop.
    await transport.stop();
    expect(speech.stop).not.toHaveBeenCalled();
  });

  it('a non-throwing {ok:false} refusal closes and detaches the socket and clears startedEngine', async () => {
    const speech = installBridge();
    const transport = createEngineTransport({ WebSocketImpl: FakeWebSocket });
    const socket = await open(transport);
    expect(transport.send(frame())).toBe(true);

    speech.start.mockResolvedValueOnce({
      ok: false,
      reason: 'engine-broken',
      error: { code: 'missing-vc-runtime', message: 'Install the Visual C++ Runtime.' },
    });
    const outcome = await transport.start({ enabled: true });
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'engine-broken',
      error: { code: 'missing-vc-runtime' },
    });

    expect(socket.closed).toBe(true);
    expect(socket.onopen).toBeNull();
    expect(socket.onmessage).toBeNull();
    expect(socket.onerror).toBeNull();
    expect(socket.onclose).toBeNull();
    expect(transport.getDiagnostics()).toMatchObject({ state: 'idle' });
    expect(transport.send(frame())).toBe(false);
    expect(socket.sendCalls).toHaveLength(1);

    // The refusal path must match the thrown branch's stop guard.
    await transport.stop();
    expect(speech.stop).not.toHaveBeenCalled();
  });

  it('a null reply on re-arm also detaches the socket and clears startedEngine', async () => {
    const speech = installBridge();
    const transport = createEngineTransport({ WebSocketImpl: FakeWebSocket });
    const socket = await open(transport);

    speech.start.mockResolvedValueOnce(null);
    expect(await transport.start({ enabled: true })).toEqual({
      ok: false,
      reason: 'engine-not-started',
    });
    expect(socket.closed).toBe(true);
    expect(socket.onmessage).toBeNull();
    await transport.stop();
    expect(speech.stop).not.toHaveBeenCalled();
  });
});
