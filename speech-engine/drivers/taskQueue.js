/**
 * speech-engine/drivers/taskQueue.js — bounded FIFO serialisation for drivers.
 *
 * Real drivers can only run one inference at a time, and when RTF > 1 segments
 * arrive faster than they can be processed. An unbounded promise chain turns
 * that into unbounded memory and growing latency until the service dies mid-
 * sermon. This queue keeps at most `maxPending` queued tasks and drops the
 * OLDEST when full, reporting every drop so the caller can emit an overload
 * error rather than silently losing audio.
 */

/**
 * @param {object} [options]
 * @param {number} [options.maxPending=4] queued (not running) tasks allowed
 * @returns {{enqueue: (run: () => any) => Promise<any>, close: () => void,
 *            pending: () => number, dropped: () => number}}
 */
export function createBoundedQueue({ maxPending = 4 } = {}) {
  const limit = Math.max(1, Math.floor(maxPending));
  /** @type {Array<{run: Function, resolve: Function, reject: Function}>} */
  const tasks = [];
  let running = false;
  let closed = false;
  let drops = 0;

  async function drain() {
    if (running) return;
    running = true;
    while (tasks.length > 0 && !closed) {
      const item = tasks.shift();
      try {
        item.resolve(await item.run());
      } catch (error) {
        item.reject(error);
      }
    }
    running = false;
  }

  return {
    /**
     * Enqueue one task. Resolves to `null` when the task was dropped (overload)
     * or the queue was closed — the caller turns that into an overload error.
     */
    enqueue(run) {
      if (closed) return Promise.resolve(null);
      if (tasks.length >= limit) {
        const oldest = tasks.shift();
        drops += 1;
        oldest.resolve(null);
      }
      return new Promise((resolve, reject) => {
        tasks.push({ run, resolve, reject });
        void drain();
      });
    },

    /** Drop all waiting tasks and refuse new ones. */
    close() {
      closed = true;
      while (tasks.length > 0) tasks.shift().resolve(null);
    },

    pending: () => tasks.length + (running ? 1 : 0),
    dropped: () => drops,
  };
}

/** Uniform `unknown-session` rejection for sessions closed before a queued task ran. */
export function unknownSessionError(sessionId) {
  const error = new Error(`unknown session: ${String(sessionId).slice(0, 64)}`);
  error.code = 'unknown-session';
  return error;
}

export default createBoundedQueue;
