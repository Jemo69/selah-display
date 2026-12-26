// @vitest-environment node
/**
 * tests/speech/posixTreeTeardown.test.js — POSIX forced stop must not orphan
 * whisper-server / whisper-cli descendants when the Node wrapper is killed
 * while awaiting a slow stream.close().
 *
 * Two proofs:
 *   1. deterministic fake /proc + injectable killImpl + fake timers proving
 *      descendants are snapshotted and signalled at both SIGTERM and SIGKILL;
 *   2. a real detached parent + grandchild on Linux where the parent ignores
 *      SIGTERM, proving neither survives forced teardown.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { terminateEngineTree, buildGuardrailSample, guardrailReport } from '../../main/speechEngine.js';

const tmpDirs = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const writeProcStat = (root, pid, ppid, comm) => {
  const dir = path.join(root, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  // Fields after ") ": state (field 0), ppid (field 1).
  fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${comm}) S ${ppid} 0 0 0 0 0 0 0 0 0 0\n`);
};

const makeFakeChild = (pid) => {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  // A wrapper stuck in a slow stream.close(): it ignores SIGTERM, so the
  // 2 s SIGKILL escalation must land with the whole descendant tree.
  child.kill = vi.fn(() => true);
  return child;
};

describe('POSIX forced teardown of the engine child tree', () => {
  it('snapshots /proc descendants and kills them with SIGTERM and escalated SIGKILL', () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selah-proc-kill-'));
    tmpDirs.push(root);
    const writeProcStatWithPgrp = (r, pid, ppid, pgrp, comm) => {
      const dir = path.join(r, String(pid));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${comm}) S ${ppid} ${pgrp} 0 0 0 0 0 0 0 0 0\n`);
    };
    writeProcStatWithPgrp(root, 9000, 1, 9000, 'node');
    writeProcStatWithPgrp(root, 9001, 9000, 9000, 'whisper-server');
    writeProcStatWithPgrp(root, 9002, 9001, 9000, 'whisper-cli');

    const calls = [];
    const killImpl = vi.fn((target, signal) => {
      calls.push([target, signal]);
      if (target === -9000) throw Object.assign(new Error('no such group'), { code: 'ESRCH' });
    });
    const child = makeFakeChild(9000);
    // No injected getPgid: exercises the real Linux /proc/<pid>/stat pgid reader
    // (Node/Electron have no process.getpgid).
    const cancel = terminateEngineTree(child, 'linux', spawn, {
      procRoot: root,
      killImpl,
    });

    expect(calls).toEqual([
      [-9000, 'SIGTERM'],
      [9001, 'SIGTERM'],
      [9002, 'SIGTERM'],
    ]);
    vi.advanceTimersByTime(2000);
    expect(calls).toEqual([
      [-9000, 'SIGTERM'], [9001, 'SIGTERM'], [9002, 'SIGTERM'],
      [-9000, 'SIGKILL'], [9001, 'SIGKILL'], [9002, 'SIGKILL'],
    ]);
    cancel();
  });

  it('signals snapshotted descendants before the wrapper when no process group is available', () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selah-proc-kill-'));
    tmpDirs.push(root);
    writeProcStat(root, 9100, 1, 'node');
    writeProcStat(root, 9101, 9100, 'whisper-server');

    const calls = [];
    const killImpl = vi.fn((target, signal) => calls.push([target, signal]));
    const child = makeFakeChild(9100);
    const cancel = terminateEngineTree(child, 'linux', spawn, {
      procRoot: root,
      killImpl,
      getPgid: () => 1, // not its own group leader
    });

    expect(calls).toEqual([[9101, 'SIGTERM']]);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    vi.advanceTimersByTime(2000);
    expect(calls).toEqual([[9101, 'SIGTERM'], [9101, 'SIGKILL']]);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    cancel();
  });

  it.runIf(process.platform === 'linux')(
    'leaves no real descendant alive after forced stop of a SIGTERM-ignoring wrapper',
    async () => {
      // Detached wrapper (its own process group) spawns a long-lived child
      // and ignores SIGTERM, forcing the 2 s SIGKILL escalation.
      const script = `
        const { spawn } = require('node:child_process');
        process.on('SIGTERM', () => {});
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        process.stdout.write(String(child.pid) + '\\n');
        setInterval(() => {}, 1000);
      `;
      const parent = spawn(process.execPath, ['-e', script], {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const grandchildPid = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('timed out waiting for grandchild pid')), 5000);
        parent.stdout.on('data', (chunk) => {
          out += String(chunk);
          const match = /^(\d+)/.exec(out.trim());
          if (match) { clearTimeout(timer); resolve(Number(match[1])); }
        });
        parent.once('error', (error) => { clearTimeout(timer); reject(error); });
      });
      const exited = new Promise((resolve) => parent.once('exit', resolve));

      try {
        terminateEngineTree(parent, 'linux', spawn);
        await Promise.race([
          exited,
          new Promise((resolve) => setTimeout(resolve, 4500)),
        ]);
        expect(() => process.kill(parent.pid, 0)).toThrow(/ESRCH/);
        expect(() => process.kill(grandchildPid, 0)).toThrow(/ESRCH/);
      } finally {
        try { process.kill(-parent.pid, 'SIGKILL'); } catch { /* already gone */ }
        try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already gone */ }
      }
    },
    10000
  );
});

describe('guardrail telemetry honesty', () => {
  it('records that live CPU/memory sampling is Linux-only without spawning pollers', () => {
    for (const platform of ['win32', 'darwin']) {
      const sample = buildGuardrailSample({ memoryMb: 128 }, 43210, { platform });
      expect(sample).toEqual({
        rssMb: 128,
        cpuPercent: null,
        telemetryScope: 'linux-only',
        reason: 'live-process-sampling-linux-only',
      });
    }
    const report = guardrailReport();
    expect(report.telemetryScope).toBe(process.platform === 'linux' ? 'linux-proc-tree' : 'linux-only');
    expect(report.telemetryNote).toMatch(/Linux-only|Linux \/proc/);
  });
});
