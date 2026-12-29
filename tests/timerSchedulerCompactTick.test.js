import { describe, expect, it, vi, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, act } from '@testing-library/react';

import { TimerScheduler, scheduler, startScheduleTickLoop } from '../server/realtime/timerScheduler.js';

const socketMock = vi.hoisted(() => {
  const emit = vi.fn();
  return {
    emit,
    socket: { connected: true, emit },
  };
});

vi.mock('../src/hooks/useSocket', () => ({
  default: () => ({
    socket: socketMock.socket,
    isConnected: true,
    connectionStatus: 'connected',
  }),
}));

import Time from '../src/pages/Time.jsx';

const BASE = Date.UTC(2026, 11, 29, 9, 0, 0);

const makeSchedule = () => ({
  name: 'Sunday Service',
  plannedStartEpochMs: BASE,
  items: Array.from({ length: 12 }, (_, i) => ({
    id: `seg-${i}`,
    name: [
      'Prelude', 'Welcome', 'Praise Set 1', 'Announcements',
      'Praise Set 2', 'Scripture Reading', 'Sermon', 'Response',
      'Communion', 'Closing Hymn', 'Benediction', 'Postlude',
    ][i],
    minutes: i === 0 ? 1 : 5,
    timed: true,
  })),
});

const byteSize = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

describe('compact schedule tick wire payload', () => {
  it('sends a small tick delta that omits segments and schedule', () => {
    const emit = vi.fn();
    const scheduler = new TimerScheduler({ emit, now: () => BASE });
    scheduler.load(makeSchedule());
    scheduler.start(BASE);

    const result = scheduler.tick(BASE + 1000);
    expect(result?.type).toBe('tick');
    expect(result.snapshot.loaded).toBe(true);
    expect(result.snapshot.segments.length).toBe(12);
    expect(result.snapshot.schedule.name).toBe('Sunday Service');

    const tick = result.tick;
    expect(tick.compact).toBe(true);
    expect(tick.loaded).toBe(true);
    expect(tick.status).toBe('running');
    expect(tick.itemIndex).toBe(0);
    expect(tick.remainingMs).toBe(59 * 1000);
    expect(tick.currentSegmentId).toBe('seg-0');
    expect(tick.nextSegmentId).toBe('seg-1');
    expect(tick.updatedAt).toBe(BASE + 1000);
    expect(tick).not.toHaveProperty('segments');
    expect(tick).not.toHaveProperty('schedule');
    expect(tick).not.toHaveProperty('startEpochMs');
    expect(tick).not.toHaveProperty('endEpochMs');

    const fullBytes = byteSize(result.snapshot);
    const compactBytes = byteSize(tick);
    console.log(`Compact tick wire bytes: full snapshot=${fullBytes} B, compact tick=${compactBytes} B (${(fullBytes / compactBytes).toFixed(1)}x smaller)`);
    expect(compactBytes * 4).toBeLessThan(fullBytes);
  });

  it('still emits full scheduleState on segment transitions and completion', () => {
    const emit = vi.fn();
    const scheduler = new TimerScheduler({ emit, now: () => BASE });
    scheduler.load(makeSchedule());
    scheduler.start(BASE);

    const transition = scheduler.tick(BASE + 60 * 1000);
    expect(transition?.type).toBe('transition');
    expect(transition.snapshot.itemIndex).toBe(1);
    expect(transition.tick).toBeUndefined();
    expect(emit).toHaveBeenCalledWith('scheduleState', expect.objectContaining({
      loaded: true,
      itemIndex: 1,
      segments: expect.any(Array),
      schedule: expect.objectContaining({ name: 'Sunday Service' }),
    }));
    expect(emit.mock.calls[0][1].segments).toHaveLength(12);
    expect(emit.mock.calls[0][1].compact).toBeUndefined();

    const oneItem = new TimerScheduler({ emit, now: () => BASE });
    oneItem.load({
      name: 'One segment',
      plannedStartEpochMs: BASE,
      items: [{ id: 'only', name: 'Sermon', minutes: 1, timed: true }],
    });
    oneItem.start(BASE);
    emit.mockClear();
    const finished = oneItem.tick(BASE + 60 * 1000);
    expect(finished?.type).toBe('transition');
    expect(finished.snapshot.status).toBe('finished');
    expect(emit).toHaveBeenCalledWith('scheduleState', expect.objectContaining({
      status: 'finished',
      segments: expect.any(Array),
      schedule: expect.objectContaining({ name: 'One segment' }),
    }));
  });
  it('emits the compact tick from startScheduleTickLoop', () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE);
    try {
      scheduler.load(makeSchedule());
      scheduler.start(BASE);
      const emit = vi.spyOn(scheduler, 'emit');
      const stop = startScheduleTickLoop({ intervalMs: 1000 });
      vi.advanceTimersByTime(1000);
      const tickCalls = emit.mock.calls.filter(([event]) => event === 'scheduleTick');
      expect(tickCalls).toHaveLength(1);
      expect(tickCalls[0][1].compact).toBe(true);
      expect(tickCalls[0][1]).not.toHaveProperty('segments');
      expect(tickCalls[0][1]).not.toHaveProperty('schedule');
      stop();
      emit.mockRestore();
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Time stage clock compact tick merging', () => {
  beforeEach(() => {
    socketMock.emit.mockClear();
  });

  it('merges a compact tick into a loaded snapshot without losing the segment name', () => {
    const now = Date.now();
    render(React.createElement(Time));
    act(() => {
      window.dispatchEvent(new CustomEvent('schedule-state', {
        detail: {
          loaded: true,
          status: 'running',
          updatedAt: now,
          remainingMs: 5 * 60 * 1000,
          endEpochMs: now + 60 * 60 * 1000,
          itemIndex: 1,
          currentSegmentId: 'b',
          nextSegmentId: 'c',
          segments: [
            { id: 'a', name: 'Prelude', startEpochMs: 0, endEpochMs: 1, timed: true },
            { id: 'b', name: 'Sermon', startEpochMs: 1, endEpochMs: 2, timed: true },
            { id: 'c', name: 'Closing', startEpochMs: 2, endEpochMs: 3, timed: true },
          ],
          schedule: { name: 'Sunday' },
        },
      }));
    });
    expect(screen.getByText('Sermon')).toBeTruthy();
    expect(screen.getByLabelText('Time left: 5:00')).toBeTruthy();

    act(() => {
      window.dispatchEvent(new CustomEvent('schedule-tick', {
        detail: {
          loaded: true,
          compact: true,
          status: 'running',
          updatedAt: Date.now(),
          remainingMs: 3 * 60 * 1000,
          itemIndex: 1,
          currentSegmentId: 'b',
          nextSegmentId: 'c',
        },
      }));
    });
    expect(screen.getByText('Sermon')).toBeTruthy();
    expect(screen.getByText(/Ends/)).toBeTruthy();
    expect(screen.getByLabelText('Time left: 3:00')).toBeTruthy();
    expect(screen.queryByText(/No run-sheet/)).toBeNull();
  });

  it('requests a full schedule once and keeps the empty state when a compact tick arrives first', () => {
    render(React.createElement(Time));
    // Mount already emits requestSchedule; start from a clean call log.
    socketMock.emit.mockClear();

    const now = Date.now();
    const compact = {
      loaded: true,
      compact: true,
      status: 'running',
      updatedAt: now,
      remainingMs: 3 * 60 * 1000,
      itemIndex: 0,
      currentSegmentId: 'a',
      nextSegmentId: null,
    };
    act(() => {
      window.dispatchEvent(new CustomEvent('schedule-tick', { detail: compact }));
      window.dispatchEvent(new CustomEvent('schedule-tick', { detail: compact }));
    });

    expect(socketMock.emit).toHaveBeenCalledTimes(1);
    expect(socketMock.emit).toHaveBeenCalledWith('requestSchedule');
    expect(screen.getByText(/No run-sheet/)).toBeTruthy();
    expect(screen.queryByLabelText('Time left: 3:00')).toBeNull();

    // A full state resets the guard for the next compact-first run.
    act(() => {
      window.dispatchEvent(new CustomEvent('schedule-state', {
        detail: {
          loaded: false,
          status: 'idle',
          itemIndex: 0,
          remainingMs: null,
          segments: [],
          schedule: null,
          updatedAt: now,
        },
      }));
    });
    act(() => {
      window.dispatchEvent(new CustomEvent('schedule-tick', { detail: compact }));
    });
    expect(socketMock.emit).toHaveBeenCalledTimes(2);
  });
});
