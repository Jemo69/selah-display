import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLiveChanges } from '../server/realtime/liveChanges.js';

function connect(changes, clientType) {
  const socket = new EventEmitter();
  socket.userData = { clientType };
  changes.register(socket, { canRead: true, isOperator: clientType === 'desktop' });
  return socket;
}

describe('temporary live display changes', () => {
  let display;
  let changes;
  let operator;
  let stream;
  let otherOutput;
  const view = (target) => ({ target, width: 1280, height: 720 });

  beforeEach(() => {
    vi.useFakeTimers();
    display = {
      enabled: true, isOutputOn: true, showState: 'LIVE',
      settings: { fontSize: 88, streamBandEnabled: true }, line: 'Current verse',
    };
    changes = createLiveChanges(() => structuredClone(display));
    operator = connect(changes, 'desktop');
    stream = connect(changes, 'output1');
    otherOutput = connect(changes, 'output1');
    operator.emit('liveChangeSubscribe');
    stream.emit('liveChangeRenderer', view('stream'));
    otherOutput.emit('liveChangeRenderer', view('output1'));
  });
  afterEach(() => vi.useRealTimers());

  function propose(change = { kind: 'stream_font_size', fontSize: 32 }) {
    return changes.preview({ target: 'stream', name: 'Service portal', goal: 'Keep the stream readable', change }).id;
  }

  function approval(id, desktop = operator) {
    desktop.emit('liveChangePreviewResult', { id, before: false, after: true, clear: true, blackout: true });
    desktop.emit('liveChangeApprove', { id });
  }

  it('requires operator approval, scopes the change, and keeps base settings across rollback', () => {
    const id = propose();
    const primary = vi.fn();
    const unrelated = vi.fn();
    stream.on('liveChangeUpdate', primary);
    otherOutput.on('liveChangeUpdate', unrelated);
    approval(id, otherOutput);
    expect(() => changes.apply(id)).toThrow('approved');
    expect(primary).not.toHaveBeenCalled();
    approval(id);
    expect(changes.apply(id).state).toBe('applying');
    expect(primary).toHaveBeenCalledWith(expect.objectContaining({ id, patch: { kind: 'stream_font_size', fontSize: 32 } }));
    expect(unrelated).not.toHaveBeenCalled();
    otherOutput.emit('liveChangeRendered', { id, ok: true });
    expect(changes.status(id).state).toBe('applying');
    stream.emit('liveChangeRendered', { id, ok: true });
    expect(changes.status(id)).toMatchObject({ state: 'confirmed', name: 'Service portal' });

    display.settings.fontSize = 96;
    expect(changes.rollback(id).state).toBe('rolled_back');
    expect(primary).toHaveBeenLastCalledWith(null);
    expect(changes.context('stream').fontSize).toBe(96);
  });

  it('rejects a stale font preview without updating the renderer', () => {
    const id = propose();
    approval(id);
    display.line = 'A different verse';
    const handler = vi.fn();
    stream.on('liveChangeUpdate', handler);
    expect(changes.apply(id).state).toBe('stale');
    expect(handler).not.toHaveBeenCalled();
  });

  it('clears an unconfirmed change and never changes the show state', () => {
    const id = propose({ kind: 'countdown', label: 'Service starts in', seconds: 180 });
    approval(id);
    display.showState = 'BLACKOUT';
    expect(() => changes.apply(id)).toThrow('LIVE');
    display.showState = 'LIVE';
    const handler = vi.fn();
    stream.on('liveChangeUpdate', handler);
    changes.apply(id);
    vi.advanceTimersByTime(8001);
    expect(changes.status(id).state).toBe('failed');
    expect(handler).toHaveBeenLastCalledWith(null);
    expect(display.showState).toBe('LIVE');
  });
});
