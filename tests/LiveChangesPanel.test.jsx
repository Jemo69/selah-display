import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  listeners: {},
  socket: {
    connected: true,
    on: vi.fn(),
    off: vi.fn(),
    emit: vi.fn(),
  },
}));

vi.mock('../src/hooks/useToast', () => ({ default: () => ({ showToast: vi.fn() }) }));
vi.mock('../src/context/ControlSocketProvider', () => ({
  useControlSocket: () => ({ socket: h.socket, isConnected: true }),
}));

import LiveChangesPanel from '../src/components/LiveChangesPanel';

const entry = (overrides) => ({
  id: 'change-1',
  name: 'New Year Countdown',
  state: 'confirmed',
  kind: 'countdown',
  goal: 'Count down to midnight',
  target: 'stage',
  patch: { kind: 'countdown', label: 'Midnight', seconds: 60, size: 48 },
  viewport: { width: 1280, height: 720 },
  preview: null,
  ...overrides,
});

describe('LiveChangesPanel auto-dismiss', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.listeners = {};
    h.socket.on.mockImplementation((event, fn) => { h.listeners[event] = fn; });
    h.socket.off.mockImplementation((event) => { delete h.listeners[event]; });
    h.socket.emit.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('steps aside 8 seconds after every entry is confirmed, and returns on hover', () => {
    render(<LiveChangesPanel />);
    act(() => h.listeners.liveChangeList([entry()]));

    const pill = screen.getByRole('button', { name: 'Live · New Year Countdown' });
    expect(pill).toBeTruthy();

    act(() => { vi.advanceTimersByTime(8000); });
    expect(screen.queryByRole('button', { name: 'Live · New Year Countdown' })).toBeNull();

    fireEvent.mouseEnter(screen.getByLabelText('Show live changes'));
    expect(screen.getByRole("button", { name: "Live · New Year Countdown" })).toBeTruthy();
  });

  it('stays visible while a preview waits for the operator', () => {
    render(<LiveChangesPanel />);
    act(() => h.listeners.liveChangeList([entry({ state: 'preview' })]));

    act(() => { vi.advanceTimersByTime(30000); });
    expect(screen.getByRole("button", { name: "Review · New Year Countdown" })).toBeTruthy();
  });

  it('returns as soon as a new entry needs attention', () => {
    render(<LiveChangesPanel />);
    act(() => h.listeners.liveChangeList([entry()]));
    act(() => { vi.advanceTimersByTime(8000); });
    expect(screen.queryByRole('button', { name: 'Live · New Year Countdown' })).toBeNull();

    act(() => h.listeners.liveChangeList([entry(), entry({ id: 'change-2', state: 'preview' })]));
    expect(screen.getByRole("button", { name: "Review · New Year Countdown" })).toBeTruthy();
  });
});
