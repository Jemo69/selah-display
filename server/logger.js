import path from 'node:path';
import { BatchedLogWriter } from '../shared/batchedLogWriter.js';
import { LOG_FILE_NAMES, formatSinkLine } from '../shared/logFiles.js';

const LOG_LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
const currentLevel = process.env.LOG_LEVEL ? (LOG_LEVELS[process.env.LOG_LEVEL.toUpperCase()] ?? 1) : 1;

const formatTimestamp = () => new Date().toISOString();

// File sink: exactly the lines the console prints are also appended to
// <LD_LOG_DIR>/selah-server.log, batched and rotation-capped by the shared
// writer, so the /api/logs endpoints can stream and dump the backend's half
// of the app's logs next to the main process's files. The directory is read
// lazily from LD_LOG_DIR — dotenv.config() runs after this module is
// imported, and the endpoints read the same variable at request time — and
// with no variable set the behaviour is today's console-only output.
// Secrets are masked on the read path (server/logHub.js) instead of here,
// so every file /api/logs serves passes one choke point.
const SERVER_LOG_FILE_NAME = LOG_FILE_NAMES.server;
let fileWriter = null;

const ensureFileWriter = () => {
  if (fileWriter) return fileWriter;
  const dir = process.env.LD_LOG_DIR;
  if (!dir) return null;
  fileWriter = new BatchedLogWriter(path.join(dir, SERVER_LOG_FILE_NAME));
  return fileWriter;
};

/** Flush queued log lines to disk. Safe to call at any time. */
export const flushServerLogs = async () => {
  await fileWriter?.drain();
};

const persistToFile = (level, category, args, ts) => {
  try {
    const writer = ensureFileWriter();
    if (!writer) return;
    writer.write(formatSinkLine({ ts, level, category, args }));
  } catch {
    // File logging must never break the caller.
  }
};

const createServerLogger = (category) => ({
  debug: (...args) => {
    if (currentLevel <= 0) {
      const ts = formatTimestamp();
      console.debug(`[${ts}] [DEBUG] [${category}]`, ...args);
      persistToFile('DEBUG', category, args, ts);
    }
  },
  info: (...args) => {
    if (currentLevel <= 1) {
      const ts = formatTimestamp();
      console.log(`[${ts}] [INFO] [${category}]`, ...args);
      persistToFile('INFO', category, args, ts);
    }
  },
  warn: (...args) => {
    if (currentLevel <= 2) {
      const ts = formatTimestamp();
      console.warn(`[${ts}] [WARN] [${category}]`, ...args);
      persistToFile('WARN', category, args, ts);
    }
  },
  error: (...args) => {
    const ts = formatTimestamp();
    console.error(`[${ts}] [ERROR] [${category}]`, ...args);
    persistToFile('ERROR', category, args, ts);
  },
});

export default createServerLogger;
