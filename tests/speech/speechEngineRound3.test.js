// @vitest-environment node
/**
 * tests/speech/speechEngineRound3.test.js — Round 3 supervisor regressions:
 *
 *   - deliberate engine-kind A→B restart is not self-aborted by its own
 *     teardown, while an external stop during the wait still aborts it;
 *   - a disabled start never touches or gets a token from a live engine, and
 *     teardown clears the launch token;
 *   - Linux guardrail telemetry walks the whole /proc descendant tree (wrapper
 *     + whisper-cli child + grandchild) and refuses a partial wrapper-only
 *     sample; shipped default cpuFraction is reachable;
 *   - a live engine WebSocket session id is aliased to the supervisor-opened
 *     history record so recordTuningEvent(op:'event') persists.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { SPEECH_PROTOCOL_VERSION } from '../../shared/speech/protocol.js';

const { forkMock } = vi.hoisted(() => ({ forkMock: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fork: forkMock,
    default: { ...(actual.default ?? actual), fork: forkMock },
  };
});

import {
  startSpeechEngine,
  stopSpeechEngine,
  settleTeardown,
  relayEngineMessage,
  getSpeechEngineSnapshot,
  getEngineLaunchToken,
  listProcessTree,
  sampleProcessTree,
  buildGuardrailSample,
} from '../../main/speechEngine.js';
import { createSpeechHistoryStore } from '../../main/speechHistory.js';
import {
  DEFAULT_LIMITS,
  STRIKE_LIMIT,
  cpuLimitPercent,
  createGuardrail,
  resolveLimits,
} from '../../main/speechGuardrails.js';

const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'selah-round3-engine-'));
const ENGINE_ROOT = path.join(USER_DATA, 'engine');
const servers = [];

const makeFakeChild = (pid) => {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => {
    child.exitCode = 1;
    child.signalCode = 'SIGTERM';
    child.emit('exit', 1, 'SIGTERM');
    return true;
  });
  return child;
};

const startHealthServer = async (overrides = {}) => {
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        status: 'ok',
        apiVersion: SPEECH_PROTOCOL_VERSION,
        model: 'tiny.en',
        backend: 'whispercpp',
        rtf: 0.2,
        memoryMb: 64,
        ...overrides,
      })
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return { server, port, endpoint: `http://127.0.0.1:${port}` };
};

/** Write a synthetic /proc/<pid>/stat with utime/stime at fields 14/15. */
const procStat = (pid, comm, ppid, utime = 100, stime = 50) =>
  `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 10 0 2 0 ${utime} ${stime} 0 0\n`;

const writeProcEntry = (root, pid, { comm, ppid, utime, stime, rssKb, children = null }) => {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(path.join(dir, 'task', String(pid)), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stat'), procStat(pid, comm, ppid, utime, stime));
  fs.writeFileSync(path.join(dir, 'status'), `Name:\t${comm}\nVmRSS:\t${rssKb} kB\n`);
  if (children !== null) {
    fs.writeFileSync(path.join(dir, 'task', String(pid), 'children'), `${children.join(' ')}\n`);
  }
};

beforeAll(() => {
  fs.mkdirSync(ENGINE_ROOT, { recursive: true });
  fs.writeFileSync(path.join(ENGINE_ROOT, 'index.js'), '// fork is mocked\n');
});

afterEach(() => {
  forkMock.mockReset();
});

afterAll(async () => {
  await stopSpeechEngine({ reason: 'suite-teardown' });
  await settleTeardown();
  while (servers.length) {
    const server = servers.pop();
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
  }
  await fsp.rm(USER_DATA, { recursive: true, force: true });
});

describe('Round 3 — deliberate engine-kind restart', () => {
  it('restarts from kind A to kind B and reaches a healthy new fork', async () => {
    const { port, endpoint } = await startHealthServer();
    const children = [makeFakeChild(45001), makeFakeChild(45002)];
    forkMock.mockImplementation(() => children.shift());
    const ACTIVE = 'a'.repeat(64);

    const first = await startSpeechEngine({
      enabled: true,
      engineRoots: [ENGINE_ROOT],
      port,
      engineToken: ACTIVE,
      engineKind: 'whisper',
    });
    expect(first).toMatchObject({ ok: true, reason: 'healthy' });
    expect(getSpeechEngineSnapshot().engineKind).toBe('whisper');

    const second = await startSpeechEngine({
      enabled: true,
      engineRoots: [ENGINE_ROOT],
      port,
      engineToken: ACTIVE,
      engineKind: 'fake',
    });
    expect(second).toMatchObject({ ok: true, reason: 'healthy' });
    expect(getSpeechEngineSnapshot().engineKind).toBe('fake');
    expect(getSpeechEngineSnapshot().running).toBe(true);
    expect(forkMock).toHaveBeenCalledTimes(2);
    expect(getEngineLaunchToken()).toBe(ACTIVE);

    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();
    expect(getEngineLaunchToken()).toBeNull();
    expect(endpoint).toBe(`http://127.0.0.1:${port}`);
  }, 30000);

  it('still aborts a kind-change restart when an external stop arrives during the wait', async () => {
    const { port } = await startHealthServer();
    const firstChild = makeFakeChild(45011);
    // A stuck child: kill() records the signal but does not exit immediately.
    firstChild.kill = vi.fn(() => true);
    forkMock.mockReturnValueOnce(firstChild);
    const ACTIVE = 'b'.repeat(64);
    expect(
      await startSpeechEngine({
        enabled: true,
        engineRoots: [ENGINE_ROOT],
        port,
        engineToken: ACTIVE,
        engineKind: 'whisper',
      })
    ).toMatchObject({ ok: true, reason: 'healthy' });

    const switching = startSpeechEngine({
      enabled: true,
      engineRoots: [ENGINE_ROOT],
      port,
      engineToken: ACTIVE,
      engineKind: 'fake',
    });
    await vi.waitFor(() => expect(firstChild.kill).toHaveBeenCalled());
    stopSpeechEngine({ reason: 'quit' });
    expect(await switching).toMatchObject({ ok: false, reason: 'startup-aborted' });
    expect(forkMock).toHaveBeenCalledTimes(1);
    firstChild.exitCode = 1;
    firstChild.emit('exit', 1, 'SIGTERM');
    await settleTeardown();
  }, 30000);

  it('enabled:false gets no token and never restarts or disturbs the live engine', async () => {
    const { port } = await startHealthServer();
    forkMock.mockReturnValueOnce(makeFakeChild(45021));
    const ACTIVE = 'c'.repeat(64);
    expect(
      await startSpeechEngine({
        enabled: true,
        engineRoots: [ENGINE_ROOT],
        port,
        engineToken: ACTIVE,
        engineKind: 'whisper',
      })
    ).toMatchObject({ ok: true, reason: 'healthy' });

    const disabled = await startSpeechEngine({
      enabled: false,
      engineRoots: [ENGINE_ROOT],
      port,
      engineKind: 'fake',
    });
    expect(disabled).toMatchObject({ ok: false, reason: 'disabled' });
    expect(disabled.engineToken).toBeUndefined();
    expect(getEngineLaunchToken()).toBe(ACTIVE);
    expect(getSpeechEngineSnapshot().engineKind).toBe('whisper');
    expect(forkMock).toHaveBeenCalledTimes(1);

    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();
    expect(getEngineLaunchToken()).toBeNull();
  }, 30000);
});

describe('Round 3 — Linux descendant tree telemetry and reachable defaults', () => {
  const PROC = path.join(USER_DATA, 'proc');
  const MACHINE = { totalMemMb: 8 * 1024, cpuCount: 8 };

  beforeAll(() => {
    fs.mkdirSync(PROC, { recursive: true });
    // Wrapper (100) -> whisper-cli (101) -> helper (102), discovered via
    // task/<tid>/children AND the PPID map.
    writeProcEntry(PROC, 100, {
      comm: 'node (speech)',
      ppid: 1,
      utime: 1000,
      stime: 500,
      rssKb: 102400,
      children: [101],
    });
    writeProcEntry(PROC, 101, { comm: 'whisper-cli', ppid: 100, utime: 2000, stime: 1000, rssKb: 512000 });
    writeProcEntry(PROC, 102, { comm: 'whisper-helper', ppid: 101, utime: 500, stime: 500, rssKb: 256000 });
  });

  it('ships a reachable default CPU ceiling and can suspend a maximally pinned engine', () => {
    const limits = resolveLimits({}, MACHINE);
    expect(DEFAULT_LIMITS.cpuFraction).toBeLessThanOrEqual(1);
    expect(limits.cpuFraction).toBeLessThanOrEqual(1);
    expect(cpuLimitPercent(limits)).toBeLessThanOrEqual(MACHINE.cpuCount * 100);

    const guardrail = createGuardrail({ limits, now: () => 1000 });
    const pinnedSample = { rssMb: 100, cpuPercent: MACHINE.cpuCount * 100 };
    const actions = [];
    for (let i = 0; i < STRIKE_LIMIT; i += 1) actions.push(guardrail.observe(pinnedSample).action);
    expect(actions.at(-1)).toBe('suspend');
    expect(guardrail.state.status).toBe('suspended');
  });

  it('walks the process tree and sums RSS and CPU across wrapper and descendants', () => {
    const tree = listProcessTree(100, PROC);
    expect(tree).not.toBeNull();
    expect([...tree.pids].sort((a, b) => a - b)).toEqual([100, 101, 102]);

    const samples = new Map();
    const now = () => 10_000;
    const first = buildGuardrailSample({ memoryMb: 1 }, 100, { procRoot: PROC, cpuSamplesMap: samples, now });
    // Health's tiny wrapper-only memoryMb must not override the real tree sum.
    expect(first.rssMb).toBe((102400 + 512000 + 256000) / 1024);
    expect(first.cpuPercent).toBeNull(); // baseline

    // Grandchild burns 3000 ticks (30 CPU-seconds) in one wall second.
    writeProcEntry(PROC, 102, {
      comm: 'whisper-helper',
      ppid: 101,
      utime: 3500,
      stime: 500,
      rssKb: 256000,
    });
    const second = buildGuardrailSample({ memoryMb: 1 }, 100, { procRoot: PROC, cpuSamplesMap: samples, now: () => 11_000 });
    expect(second.cpuPercent).toBeCloseTo(3000, 1);

    const limits = resolveLimits({}, MACHINE);
    expect(second.cpuPercent).toBeGreaterThan(cpuLimitPercent(limits));
  });

  it('refuses to report a partial wrapper-only sample when a descendant cannot be read', () => {
    const brokenProc = path.join(USER_DATA, 'proc-broken');
    fs.mkdirSync(brokenProc, { recursive: true });
    writeProcEntry(brokenProc, 200, { comm: 'node', ppid: 1, utime: 100, stime: 50, rssKb: 51200, children: [201] });
    // Child 201 is listed in task/children but has no stat/status directory.
    const sample = buildGuardrailSample({ memoryMb: 64 }, 200, {
      procRoot: brokenProc,
      cpuSamplesMap: new Map(),
      now: () => 10_000,
    });
    expect(sample).toEqual({ rssMb: null, cpuPercent: null, treeUnreadable: true });
    expect(sampleProcessTree(200, brokenProc, () => 10_000)).toBeNull();
  });
});

describe('Round 3 — live engine session id aliases to supervisor history session', () => {
  it('persists op:event sent with the engine WebSocket session id', async () => {
    const { endpoint } = await startHealthServer();
    const historyDir = path.join(USER_DATA, 'history');
    const store = createSpeechHistoryStore({ historyDir });

    // Real supervisor start (endpoint mode, no fork) opens a history session
    // with a supervisor-generated UUID that differs from the engine's id.
    const started = await startSpeechEngine({
      enabled: true,
      endpoint,
      historyStore: store,
      historyEnabled: true,
      modelId: 'tiny.en',
      providerId: 'whispercpp',
      where: 'local',
    });
    expect(started.ok).toBe(true);

    const sessions = await store.listSessions();
    expect(sessions).toHaveLength(1);
    const historySessionId = sessions[0].sessionId;
    const engineSessionId = 'engine-ws-session-999';
    expect(engineSessionId).not.toBe(historySessionId);

    // The engine announces its WebSocket session id on 'ready'.
    expect(
      relayEngineMessage({
        t: 'ready',
        sessionId: engineSessionId,
        model: 'tiny.en',
        sampleRate: 16000,
      })
    ).toMatchObject({ ok: true });

    // This is the exact id the renderer's recordTuningEvent() passes.
    const stored = await store.appendEvent(engineSessionId, {
      type: 'suggestion',
      lane: 'quote',
      atMs: 1234,
    });
    expect(stored).toMatchObject({ ok: true, stored: true });

    const record = await store.getSession(historySessionId);
    expect(record.ok).toBe(true);
    expect(record.session.events).toContainEqual(
      expect.objectContaining({ type: 'suggestion', lane: 'quote', atMs: 1234 })
    );

    await stopSpeechEngine({ reason: 'test' });
    await settleTeardown();
  }, 30000);
});
