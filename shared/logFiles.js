// shared/logFiles.js — the file contract every log writer and reader shares.
//
// Writers (main, server, diagnostics) name and format their lines here;
// server/logHub.js reads back exactly these names and the same line shape.
// One definition, so a rename or format change cannot silently strand the
// /api/logs endpoints on files nobody writes (or lines nobody parses) —
// tests/logRoutes.test.js round-trips writer output through the reader.
import { DEFAULT_LOG_WRITER_OPTIONS } from './batchedLogWriter.js';

export const LOG_FILE_NAMES = {
  main: 'selah-main.log',
  server: 'selah-server.log',
  diagnostics: 'selah-diagnostics.log',
};

/** Rotated siblings per file: .1 (freshest) … .N (oldest), from the writer. */
export const RETAINED_ROTATIONS = DEFAULT_LOG_WRITER_OPTIONS.maxRetainedFiles;

/**
 * One physical line per entry: readers split on \n, so an Error stack or a
 * multi-line message must never leak raw newlines into the file.
 */
export const formatLogLine = ({ ts, level, category, message }) =>
  `[${ts}] [${String(level).toUpperCase()}] [${category}] ${String(message).replace(/\r?\n/g, ' | ')}`;

const formatArg = (arg) => {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return arg.stack || arg.message;
  try {
    return JSON.stringify(arg) ?? String(arg);
  } catch {
    return '[unserializable]';
  }
};

/** One log line from console-style args: Error details survive, always one line. */
export const formatSinkLine = ({ ts, level, category, args }) =>
  formatLogLine({ ts, level, category, message: args.map(formatArg).join(' ') });
