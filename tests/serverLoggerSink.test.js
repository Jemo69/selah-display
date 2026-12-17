// The server's logger must persist exactly what it prints once LD_LOG_DIR is
// set — that file is one of the three /api/logs serves — and stay
// console-only when the directory is unset.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dir = null;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-logger-sink-'));
  process.env.LD_LOG_DIR = dir;
  vi.resetModules(); // fresh module state: the writer cache is module-level
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.LD_LOG_DIR;
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  dir = null;
});

const freshLogger = async () => import('../server/logger.js');

describe('server logger file sink', () => {
  it('appends the printed lines to <LD_LOG_DIR>/selah-server.log', async () => {
    const { default: createServerLogger, flushServerLogs } = await freshLogger();
    const log = createServerLogger('SinkTest');

    log.info('hello', { a: 1 });
    log.error('boom');
    await flushServerLogs();

    const content = fs.readFileSync(path.join(dir, 'selah-server.log'), 'utf8');
    expect(content).toContain('[INFO] [SinkTest] hello {"a":1}');
    expect(content).toContain('[ERROR] [SinkTest] boom');
  });

  it('stays console-only when no log directory is configured', async () => {
    delete process.env.LD_LOG_DIR;
    vi.resetModules();
    const { default: createServerLogger, flushServerLogs } = await freshLogger();

    createServerLogger('SinkTest').error('nope');
    await flushServerLogs();

    expect(fs.existsSync(path.join(dir, 'selah-server.log'))).toBe(false);
  });

  it('writes error stacks folded onto a single line', async () => {
    const { default: createServerLogger, flushServerLogs } = await freshLogger();

    createServerLogger('SinkTest').error('failed', new Error('disk on fire'));
    await flushServerLogs();

    const content = fs.readFileSync(path.join(dir, 'selah-server.log'), 'utf8');
    expect(content).toContain('Error: disk on fire');
    expect(content).not.toContain('{}');
    expect(content.split('\n').filter(Boolean)).toHaveLength(1);
  });
});
