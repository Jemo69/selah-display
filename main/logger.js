import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { BatchedLogWriter } from '../shared/batchedLogWriter.js';
import { LOG_FILE_NAMES, formatSinkLine } from '../shared/logFiles.js';

const LOG_LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
const currentLevel = process.env.LOG_LEVEL ? (LOG_LEVELS[process.env.LOG_LEVEL.toUpperCase()] ?? 1) : 1;

const formatTimestamp = () => new Date().toISOString();

// Batched file sink (missing-feature #05, piece 2 of 3). Console behaviour
// below is unchanged; warn/error lines are additionally appended to a
// size/retention-capped log file so long services cannot grow logs without
// bound. Everything here is best-effort: file logging never throws and
// stays disabled outside the Electron main process unless LD_LOG_DIR is set
// (tests, plain node) or LD_FILE_LOGS=1 forces it on.
const MAIN_LOG_FILE_NAME = LOG_FILE_NAMES.main;
let fileWriter = null;
let fileWriterDisabled = false;
let configuredLogDir = process.env.LD_LOG_DIR || null;

const resolveElectronLogDir = () => {
  try {
    if (!globalThis.process?.versions?.electron) return null;
    const req = createRequire(import.meta.url);
    const electron = req('electron');
    const app = electron?.app;
    if (app && typeof app.getPath === 'function') {
      return app.getPath('logs');
    }
  } catch {
    // Electron unavailable (tests / plain node) — file sink stays off.
  }
  return null;
};

const ensureFileWriter = () => {
  if (fileWriter || fileWriterDisabled) return fileWriter;
  try {
    if (process.env.LD_FILE_LOGS === '0') {
      fileWriterDisabled = true;
      return null;
    }
    const dir = configuredLogDir
      || resolveElectronLogDir()
      || (process.env.LD_FILE_LOGS === '1' ? path.join(os.tmpdir(), 'selah-logs') : null);
    if (!dir) {
      // Not under Electron and no explicit opt-in: console-only.
      // Cache nothing — a later configureMainLogFile() call can enable.
      return null;
    }
    fileWriter = new BatchedLogWriter(path.join(dir, MAIN_LOG_FILE_NAME));
  } catch {
    fileWriter = null;
    fileWriterDisabled = true;
  }
  return fileWriter;
};

/** Override the log directory (tests, portable setups). Pass null to clear. */
export const configureMainLogFile = (dir) => {
  configuredLogDir = dir || null;
  if (fileWriter) {
    void fileWriter.close();
    fileWriter = null;
  }
  fileWriterDisabled = false;
};

/** Flush queued log lines to disk. Safe to call at any time; drain waits
 * out an in-flight auto-flush so the last batch is not missed (see
 * BatchedLogWriter.drain). */
export const flushMainLogs = async () => {
  await fileWriter?.drain();
};

/** Flush and stop the file sink (e.g. app before-quit wiring — follow-up).
 * close() clears a timer and awaits drain(), which swallows internally — it
 * can neither throw nor reject, so there is nothing to catch here. */
export const closeMainLogs = async () => {
  await fileWriter?.close();
  fileWriter = null;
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

const createMainLogger = (category) => ({
  debug: (...args) => {
    if (currentLevel <= 0) {
      console.debug(`[${formatTimestamp()}] [DEBUG] [${category}]`, ...args);
    }
  },
  info: (...args) => {
    if (currentLevel <= 1) {
      console.log(`[${formatTimestamp()}] [INFO] [${category}]`, ...args);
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

export default createMainLogger;
