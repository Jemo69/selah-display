import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLiveChanges } from '../server/realtime/liveChanges.js';

function connect(changes, clientType, target) {
  const socket = new EventEmitter();
  socket.userData = { clientType };
  changes.register(socket, { canRead: true, isOperator: clientType === 'desktop', rendererTarget: () => target });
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
    stream = connect(changes, 'output1', 'stream');
    otherOutput = connect(changes, 'output1', 'output1');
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

  it('hides and shows a confirmed change for its renderers without rolling it back', () => {
    const id = propose();
    approval(id);
    changes.apply(id);
    stream.emit('liveChangeRendered', { id, ok: true });
    expect(changes.status(id).state).toBe('confirmed');

    const seen = vi.fn();
    stream.on('liveChangeUpdate', seen);
    expect(changes.toggle(id).hidden).toBe(true);
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ id, hidden: true }));
    expect(changes.status(id).state).toBe('confirmed');

    expect(changes.toggle(id).hidden).toBe(false);
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ id, hidden: false }));

    const previewId = propose({ kind: 'countdown', label: 'Later', seconds: 120 });
    expect(() => changes.toggle(previewId)).toThrow(/confirmed/);

    operator.emit('liveChangeToggle', { id });
    expect(changes.status(id).hidden).toBe(true);
  });

  it('ignores a registration for another output and unregisters on leave', () => {
    otherOutput.emit('liveChangeRenderer', view('stream'));
    expect(changes.context('stream').connectedRenderers).toHaveLength(1);
    stream.emit('liveChangeRendererLeave', 'stream');
    expect(changes.context('stream').connectedRenderers).toHaveLength(0);
  });

  it('waits for a renderer that joins during apply and rolls back if it fails', () => {
    const id = propose();
    approval(id);
    changes.apply(id);
    const late = connect(changes, 'output1', 'stream');
    late.emit('liveChangeRenderer', view('stream'));
    stream.emit('liveChangeRendered', { id, ok: true });
    expect(changes.status(id).state).toBe('applying');
    late.emit('liveChangeRendered', { id, ok: false });
    expect(changes.status(id).state).toBe('failed');
  });

  it('rechecks an already confirmed portal on a new renderer', () => {
    const id = propose();
    approval(id);
    changes.apply(id);
    stream.emit('liveChangeRendered', { id, ok: true });
    expect(changes.status(id).confirmation.renderers).toBe(1);

    const late = connect(changes, 'output1', 'stream');
    late.emit('liveChangeRenderer', view('stream'));
    expect(changes.status(id).state).toBe('applying');
    late.emit('liveChangeRendered', { id, ok: true });
    expect(changes.status(id).confirmation.renderers).toBe(2);
    late.emit('disconnect');
    expect(changes.status(id).confirmation.renderers).toBe(1);

    const rejected = connect(changes, 'output1', 'stream');
    rejected.emit('liveChangeRenderer', view('stream'));
    rejected.emit('liveChangeRendered', { id, ok: false });
    expect(changes.status(id).state).toBe('failed');
  });

  it('sets a lease long enough to display a countdown', () => {
    const patch = { kind: 'countdown', label: 'Service starts in', seconds: 1800 };
    expect(() => changes.preview({ target: 'stream', goal: 'Show countdown', change: patch, minutes: 15 })).toThrow('last at least');
    const id = propose(patch);
    const receive = vi.fn();
    stream.on('liveChangeUpdate', receive);
    approval(id);
    changes.apply(id);
    const [{ endsAt, expiresAt }] = receive.mock.calls[0];
    expect(expiresAt).toBe(endsAt);
    stream.emit('liveChangeRendered', { id, ok: true });
    vi.advanceTimersByTime(1800 * 1000);
    expect(changes.status(id).state).toBe('expired');
    expect(receive).toHaveBeenLastCalledWith(null);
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
    const notice = vi.fn();
    stream.on('liveChangeUpdate', handler);
    operator.on('liveChangeEnded', notice);
    changes.apply(id);
    vi.advanceTimersByTime(8001);
    expect(changes.status(id).state).toBe('failed');
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ id, name: 'Service portal' }));
    expect(handler).toHaveBeenLastCalledWith(null);
    expect(display.showState).toBe('LIVE');
  });

  it('carries a countdown size through preview and apply, and rejects bad sizes', () => {
    const id = changes.preview({
      target: 'stream',
      goal: 'Large countdown for the lobby',
      change: { kind: 'countdown', label: 'Service starts in', seconds: 300, size: 120 },
    }).id;
    approval(id);
    const receive = vi.fn();
    stream.on('liveChangeUpdate', receive);
    changes.apply(id);
    expect(receive.mock.calls[0][0].patch).toMatchObject({
      kind: 'countdown', label: 'Service starts in', seconds: 300, size: 120,
    });
    expect(() => changes.preview({
      target: 'stream', goal: 'Too small',
      change: { kind: 'countdown', label: 'x', seconds: 60, size: 10 },
    })).toThrow(/size between 32 and 240/);
    expect(() => changes.preview({
      target: 'stream', goal: 'Too big',
      change: { kind: 'countdown', label: 'x', seconds: 60, size: 999 },
    })).toThrow(/size between 32 and 240/);
  });

  it('derives countdown seconds from an endsAt epoch on the server clock', () => {
    const id = changes.preview({
      target: 'stream',
      goal: 'Countdown to midnight',
      change: { kind: 'countdown', label: 'Midnight', endsAt: Date.now() + 7200 * 1000 },
    }).id;
    approval(id);
    const receive = vi.fn();
    stream.on('liveChangeUpdate', receive);
    changes.apply(id);
    expect(receive.mock.calls[0][0].patch.seconds).toBe(7200);
    expect(() => changes.preview({
      target: 'stream', goal: 'Already past',
      change: { kind: 'countdown', label: 'Late', endsAt: Date.now() - 1000 },
    })).toThrow(/seconds or endsAt between 5 and 43200/);
    expect(() => changes.preview({
      target: 'stream', goal: 'Too long',
      change: { kind: 'countdown', label: 'All day', seconds: 50000 },
    })).toThrow(/43200/);
  });

  it('allows a 12-hour overlay lease and rejects longer ones', () => {
    const id = changes.preview({
      target: 'stream', goal: 'NYE overlay', minutes: 720,
      change: { kind: 'overlay', html: '<div>HAPPY NEW YEAR</div>' },
    }).id;
    expect(changes.status(id).state).toBe('preview');
    expect(() => changes.preview({
      target: 'stream', goal: 'Forever', minutes: 999,
      change: { kind: 'overlay', html: '<div>x</div>' },
    })).toThrow(/between 1 and 720/);
  });

  it('approves a verified preview programmatically and refuses unverified ones', () => {
    const id = propose();
    expect(() => changes.approve(id)).toThrow(/verified/);
    operator.emit('liveChangePreviewResult', { id, before: false, after: true, clear: true, blackout: true });
    expect(changes.approve(id).state).toBe('approved');
    expect(changes.status(id).state).toBe('approved');
  });

  it('drives a full change from sloppy weak-model input to confirmed', () => {
    const id = changes.preview({
      target: ' Stream ',
      name: '  Weak model portal  ',
      goal: 'Count down to service start. '.repeat(20),
      change: { kind: 'Countdown', label: '  Service starts soon  ', seconds: '180' },
      minutes: '15',
    }).id;
    const snap = changes.status(id);
    expect(snap).toMatchObject({ target: 'stream', kind: 'countdown', state: 'preview' });
    expect(snap.goal.length).toBeLessThanOrEqual(240);
    expect(snap.name).toBe('Weak model portal');

    approval(id);
    const seen = vi.fn();
    stream.on('liveChangeUpdate', seen);
    expect(changes.apply(id).state).toBe('applying');
    expect(seen.mock.calls[0][0].patch).toMatchObject({
      kind: 'countdown', label: 'Service starts soon', seconds: 180,
    });
    stream.emit('liveChangeRendered', { id, ok: true });
    expect(changes.status(id).state).toBe('confirmed');
    expect(changes.rollback(id).state).toBe('rolled_back');
  });

  it('rejects a missing target with a list of valid keys and guides early apply', () => {
    expect(() => changes.context()).toThrow(/stream, output1, output2, stage/);
    expect(() => changes.preview({ goal: 'x', change: { kind: 'overlay', html: '<b>x</b>' } }))
      .toThrow(/stream, output1, output2, stage/);
    const id = propose();
    expect(() => changes.apply(id)).toThrow(/get_live_change_status/);
    expect(changes.context('OUTPUT1').target).toBe('output1');
  });
});
