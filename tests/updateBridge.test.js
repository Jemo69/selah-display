// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestUpdate, handleUpdateReply } from '../server/updateBridge.js';

describe('backend update bridge', () => {
  const originalSend = process.send;
  const originalEnv = process.env.SELAH_BACKEND_IPC;

  beforeEach(() => {
    process.env.SELAH_BACKEND_IPC = '1';
  });

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.SELAH_BACKEND_IPC;
    else process.env.SELAH_BACKEND_IPC = originalEnv;
    process.send = originalSend;
  });

  it('refuses without the desktop app process instead of hanging', async () => {
    delete process.env.SELAH_BACKEND_IPC;
    await expect(requestUpdate('check')).rejects.toThrow(/running Selah desktop app/);
  });

  it('round-trips a request to the main process and resolves on reply', async () => {
    const sent = [];
    process.send = (message) => { sent.push(message); };

    const promise = requestUpdate('check');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ selah: 'update-request', action: 'check' });

    const handled = handleUpdateReply({ selah: 'update-reply', id: sent[0].id, ok: true, result: { updateAvailable: false } });
    expect(handled).toBe(true);
    await expect(promise).resolves.toEqual({ updateAvailable: false });
  });

  it('rejects with the error text and ignores replies for other requests', async () => {
    let sentId;
    process.send = (message) => { sentId = message.id; };

    const promise = requestUpdate('install', { confirm: true });
    expect(handleUpdateReply({ selah: 'update-reply', id: sentId + 999, ok: false, error: 'other' })).toBe(false);
    expect(handleUpdateReply({ unrelated: true })).toBe(false);
    handleUpdateReply({ selah: 'update-reply', id: sentId, ok: false, error: 'network down' });
    await expect(promise).rejects.toThrow('network down');
  });

  it('times out when the desktop app never answers', async () => {
    process.send = () => {};
    await expect(requestUpdate('check', {}, 5)).rejects.toThrow(/did not answer/);
  });
});
