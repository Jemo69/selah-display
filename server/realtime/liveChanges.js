import { randomUUID } from 'node:crypto';

const REVIEW_MS = 5 * 60_000;
const CONFIRM_MS = 8_000;

function parseChange(target, patch) {
  switch (patch?.kind) {
    case 'overlay':
      if (typeof patch.html === 'string' && patch.html.trim() && patch.html.length <= 64_000) {
        return { kind: patch.kind, html: patch.html };
      }
      throw new Error('Supply non-empty overlay HTML of at most 64000 characters.');
    case 'countdown': {
      const size = patch.size ?? 48;
      const label = typeof patch.label === 'string' ? patch.label.trim() : '';
      let seconds = patch.seconds;
      if (patch.endsAt !== undefined) {
        if (!Number.isFinite(patch.endsAt)) {
          throw new Error('endsAt must be an epoch timestamp in milliseconds.');
        }
        // The server clock converts the absolute target to a duration, so
        // client/server clock drift cannot skew the countdown.
        seconds = Math.ceil((patch.endsAt - Date.now()) / 1000);
      }
      if (label && label.length <= 100
        && Number.isInteger(seconds) && seconds >= 5 && seconds <= 43200
        && Number.isInteger(size) && size >= 32 && size <= 240) {
        return { kind: patch.kind, label, seconds, size };
      }
      throw new Error('Supply a countdown label up to 100 characters, seconds or endsAt between 5 and 43200, and an optional size between 32 and 240.');
    }
    case 'stream_font_size':
      if (target === 'stream' && Number.isInteger(patch.fontSize) && patch.fontSize >= 12 && patch.fontSize <= 200) {
        return { kind: patch.kind, fontSize: patch.fontSize };
      }
      throw new Error('Supply a stream font size between 12 and 200.');
    default:
      throw new Error('Choose overlay, countdown, or stream_font_size.');
  }
}

export function createLiveChanges(readTarget) {
  const records = new Map();
  const operators = new Set();
  const renderers = new Map();

  function status(record) {
    const { id, name, target, goal, patch, state, reason, preview, expiresAt, confirmation, hidden } = record;
    return { id, name, target, goal, kind: patch.kind, state, reason, preview, expiresAt, confirmation, hidden };
  }

  const clients = (target) => [...renderers].filter(([, view]) => view.target === target);
  const active = (target) => [...records.values()].find((r) =>
    r.target === target && (r.state === 'applying' || r.state === 'confirmed'));
  const payload = (record) => record && ({
    id: record.id, target: record.target, patch: record.patch, endsAt: record.endsAt,
    expiresAt: record.expiresAt, serverTime: Date.now(), hidden: record.hidden === true,
  });

  function publish() {
    const visible = [...records.values()].filter((r) =>
      ['preview', 'verified', 'approved', 'applying', 'confirmed'].includes(r.state));
    const entries = visible.map((r) => ({
      ...status(r), patch: r.patch, snapshot: r.snapshot, viewport: r.viewport,
    }));
    for (const socket of operators) socket.emit('liveChangeList', entries);
  }

  function finish(record, state, reason) {
    const wasActive = active(record.target) === record;
    clearTimeout(record.timer);
    clearTimeout(record.confirmTimer);
    record.state = state;
    record.reason = reason;
    record.snapshot = null;
    delete record.acknowledged;
    delete record.awaiting;
    if (wasActive) {
      for (const [socket] of clients(record.target)) socket.emit('liveChangeUpdate', null);
    }
    if (['failed', 'stale'].includes(state)) {
      for (const socket of operators) socket.emit('liveChangeEnded', { id: record.id, name: record.name, reason });
    }
    publish();
  }

  function expire(record, ms) {
    clearTimeout(record.timer);
    record.expiresAt = Date.now() + ms;
    record.timer = setTimeout(() => finish(record, 'expired', 'The display change expired.'), ms);
    record.timer.unref?.();
  }

  function awaitConfirmation(record) {
    record.state = 'applying';
    record.confirmation = undefined;
    record.confirmTimer = setTimeout(() => {
      finish(record, 'failed', 'The target did not confirm the change. Selah removed it.');
    }, CONFIRM_MS);
    record.confirmTimer.unref?.();
  }

  function requireRecord(id) {
    const record = records.get(id);
    if (!record) throw new Error('Unknown live change ID.');
    return record;
  }

  return {
    context(target) {
      const snapshot = readTarget(target);
      return {
        target, name: snapshot.name, enabled: snapshot.enabled, showState: snapshot.showState,
        connectedRenderers: clients(target).map(([, { width, height }]) => ({ width, height })),
        currentLine: snapshot.line ?? null,
        ...(target === 'stream' && { fontSize: snapshot.settings.fontSize, streamBandEnabled: snapshot.settings.streamBandEnabled }),
        supportedChanges: ['overlay', 'countdown', ...(target === 'stream' ? ['stream_font_size'] : [])],
        activeChange: active(target)?.id ?? null,
        portals: [...records.values()].filter((r) => r.target === target).slice(-8)
          .map(({ id, name, state, expiresAt }) => ({ id, name, state, expiresAt })),
      };
    },

    preview({ target, name, goal, change, minutes } = {}) {
      const snapshot = readTarget(target);
      const patch = parseChange(target, change);
      if (typeof goal !== 'string' || !goal.trim() || goal.length > 240) {
        throw new Error('Describe the desired result in up to 240 characters.');
      }
      if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 80)) {
        throw new Error('The portal name must be 1–80 characters.');
      }
      const countdownMinutes = patch.kind === 'countdown' ? Math.ceil(patch.seconds / 60) : 0;
      minutes ??= Math.max(15, countdownMinutes);
      if (minutes < countdownMinutes) throw new Error('The portal must last at least as long as the countdown.');
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 720) {
        throw new Error('minutes must be an integer between 1 and 720.');
      }
      const lineText = typeof snapshot.line === 'string' ? snapshot.line : snapshot.line?.displayText;
      if (patch.kind === 'stream_font_size' && (!lineText?.trim() || !snapshot.settings.streamBandEnabled)) {
        throw new Error('Load a line on the stream with the lower third enabled before previewing a font change.');
      }
      const pending = [...records.values()].filter((r) => ['preview', 'verified', 'approved'].includes(r.state));
      if (pending.length >= 8) throw new Error('Clear an existing live change preview first.');
      const record = {
        id: randomUUID(), name: name?.trim() || goal.trim().slice(0, 80), target, goal: goal.trim(), patch, snapshot, minutes, state: 'preview',
        viewport: clients(target)[0]?.[1] ?? { width: 1280, height: 720 },
      };
      // Keep recent terminal statuses available without letting payloads accumulate.
      if (records.size >= 40) {
        const terminal = [...records].find(([, entry]) => entry.snapshot === null);
        if (terminal) records.delete(terminal[0]);
        else throw new Error('Live change history is full. Clear an existing live change first.');
      }
      records.set(record.id, record);
      expire(record, REVIEW_MS);
      publish();
      return status(record);
    },

    apply(id) {
      const record = requireRecord(id);
      if (['applying', 'confirmed'].includes(record.state)) return status(record);
      if (record.state !== 'approved') throw new Error('The exact preview must pass its checks and be approved in Selah.');
      const current = readTarget(record.target);
      if (current.showState !== 'LIVE' || !current.enabled || !current.isOutputOn) {
        throw new Error('The target must already be enabled and LIVE.');
      }
      const { snapshot, patch } = record;
      if (patch.kind === 'stream_font_size' &&
        (JSON.stringify([snapshot.line, snapshot.parallel, snapshot.fileName, snapshot.mode, snapshot.version, snapshot.settings])
          !== JSON.stringify([current.line, current.parallel, current.fileName, current.mode, current.version, current.settings]))) {
        finish(record, 'stale', 'The stream text or settings changed. Preview the edit again.');
        return status(record);
      }
      const targets = clients(record.target);
      if (!targets.length) throw new Error('No live renderer is connected for this output.');
      if (active(record.target)) throw new Error('Undo the active live change on this output first.');
      record.awaiting = new Set(targets.map(([socket]) => socket));
      record.acknowledged = new Set();
      expire(record, patch.kind === 'countdown' ? patch.seconds * 1000 : record.minutes * 60_000);
      record.endsAt = patch.kind === 'countdown' ? record.expiresAt : undefined;
      awaitConfirmation(record);
      for (const [socket] of targets) socket.emit('liveChangeUpdate', payload(record));
      publish();
      return status(record);
    },

    status(id) {
      return status(requireRecord(id));
    },

    toggle(id) {
      const record = requireRecord(id);
      if (record.state !== 'confirmed') throw new Error('Only a confirmed live change can be hidden or shown.');
      record.hidden = record.hidden !== true;
      for (const [socket] of clients(record.target)) socket.emit('liveChangeUpdate', payload(record));
      publish();
      return status(record);
    },

    approve(id) {
      const record = requireRecord(id);
      if (record.state !== 'verified') {
        throw new Error(`Only a verified preview can be approved (state "${record.state}").`);
      }
      record.state = 'approved';
      publish();
      return status(record);
    },

    rollback(id) {
      const record = requireRecord(id);
      if (record.snapshot !== null) finish(record, 'rolled_back', 'The change was removed.');
      return status(record);
    },

    disable() {
      for (const record of records.values()) {
        if (record.snapshot !== null) finish(record, 'rolled_back', 'Live Changes was turned off.');
      }
    },

    register(socket, { canRead, isOperator, rendererTarget }) {
      const unregisterRenderer = () => {
        const view = renderers.get(socket);
        renderers.delete(socket);
        const record = view && active(view.target);
        if (!record) return;
        if (record.state === 'applying' && (record.awaiting.has(socket) || record.acknowledged.has(socket))) {
          finish(record, 'failed', 'A target renderer disconnected before confirming.');
        } else if (record.state === 'confirmed' && record.acknowledged.delete(socket)) {
          if (!record.acknowledged.size) finish(record, 'failed', 'The target renderer disconnected.');
          else {
            record.confirmation.renderers = record.acknowledged.size;
            publish();
          }
        }
      };
      socket.on('liveChangeRenderer', (view) => {
        if (!canRead || !['output1', 'output2', 'stage'].includes(socket.userData.clientType)) return;
        if (!view || rendererTarget() !== view.target) return;
        if (!Number.isInteger(view.width) || !Number.isInteger(view.height)
          || view.width < 160 || view.height < 90 || view.width > 8192 || view.height > 4320) return;
        try { readTarget(view.target); } catch { return; }
        const previous = renderers.get(socket);
        if (previous && previous.target !== view.target) return;
        renderers.set(socket, { target: view.target, width: view.width, height: view.height });
        const record = active(view.target);
        if (record && !previous) {
          record.awaiting.add(socket);
          if (record.state === 'confirmed') {
            awaitConfirmation(record);
            publish();
          }
        }
        socket.emit('liveChangeUpdate', payload(record) ?? null);
      });
      socket.on('liveChangeRendererLeave', (target) => {
        if (renderers.get(socket)?.target === target) unregisterRenderer();
      });
      socket.on('liveChangeRendered', (message) => {
        const { id, ok } = message || {};
        const record = records.get(id);
        if (record?.state !== 'applying' || !record.awaiting.has(socket)) return;
        if (ok !== true) {
          finish(record, 'failed', 'The live renderer could not verify the change. Selah removed it.');
          return;
        }
        record.awaiting.delete(socket);
        record.acknowledged.add(socket);
        if (!record.awaiting.size) {
          clearTimeout(record.confirmTimer);
          record.state = 'confirmed';
          record.confirmation = { at: Date.now(), renderers: record.acknowledged.size };
          publish();
        }
      });
      if (isOperator) {
        socket.on('liveChangeSubscribe', () => {
          operators.add(socket);
          publish();
        });
        socket.on('liveChangeUnsubscribe', () => operators.delete(socket));
        socket.on('liveChangePreviewResult', (message) => {
          const { id, before, after, clear, blackout } = message || {};
          const record = records.get(id);
          if (!operators.has(socket) || record?.state !== 'preview') return;
          record.preview = { before: before === true, after: after === true, clear: clear === true, blackout: blackout === true };
          if (record.preview.after && record.preview.clear && record.preview.blackout) record.state = 'verified';
          publish();
        });
        socket.on('liveChangeApprove', (message) => {
          const { id } = message || {};
          const record = records.get(id);
          if (!operators.has(socket) || record?.state !== 'verified') return;
          record.state = 'approved';
          publish();
        });
        socket.on('liveChangeUndo', (message) => {
          const { id } = message || {};
          if (operators.has(socket) && records.has(id)) this.rollback(id);
        });
        socket.on('liveChangeToggle', (message) => {
          const { id } = message || {};
          const record = records.get(id);
          if (!operators.has(socket) || record?.state !== 'confirmed') return;
          this.toggle(id);
        });
      }
      socket.on('disconnect', () => {
        operators.delete(socket);
        unregisterRenderer();
      });
    },
  };
}
