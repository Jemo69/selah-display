/**
 * Request/response bridge from the backend (this process) to the Electron
 * main process over the fork IPC channel set up in main/backend.js.
 *
 * The backend runs as a child process and must never import ../main
 * (packaging boundary: unpacked server vs asar main), so it talks by
 * message only. The SELAH_BACKEND_IPC marker is set in the fork env by
 * main/backend.js; without it (tests, standalone runs) requests refuse
 * immediately instead of hanging.
 */

let seq = 0;
const pending = new Map();

function bridgeEnabled() {
  return process.env.SELAH_BACKEND_IPC === '1' && typeof process.send === 'function';
}

export function requestUpdate(action, payload = {}, timeoutMs = 20000) {
  if (!bridgeEnabled()) {
    return Promise.reject(new Error('Update control requires the running Selah desktop app.'));
  }
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('The desktop app did not answer the update request.'));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      process.send({ selah: 'update-request', id, action, payload });
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

export function handleUpdateReply(message) {
  if (message?.selah !== 'update-reply') return false;
  const entry = pending.get(message.id);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pending.delete(message.id);
  if (message.ok === true) entry.resolve(message.result);
  else entry.reject(new Error(message.error || 'Update request failed.'));
  return true;
}

process.on('message', handleUpdateReply);
