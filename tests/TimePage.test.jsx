import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';

vi.mock('../src/hooks/useSocket', () => ({
  default: () => ({
    socket: null,
    isConnected: false,
    connectionStatus: 'disconnected',
  }),
}));

import Time from '../src/pages/Time.jsx';

describe('Time stage clock', () => {
  it('shows the empty run-sheet state when nothing is loaded', () => {
    render(<Time />);
    expect(screen.getByText(/No run-sheet/)).toBeTruthy();
    expect(screen.getByText(/Selah · Stage clock/)).toBeTruthy();
  });

  it('renders the current segment and a countdown from a running snapshot', () => {
    render(<Time />);
    act(() => {
      window.dispatchEvent(new CustomEvent('schedule-state', {
        detail: {
          loaded: true,
          status: 'running',
          updatedAt: Date.now(),
          remainingMs: 5 * 60 * 1000,
          endEpochMs: Date.now() + 60 * 60 * 1000,
          itemIndex: 1,
          segments: [
            { id: 'a', name: 'Prelude', startEpochMs: 0, endEpochMs: 1, timed: true },
            { id: 'b', name: 'Sermon', startEpochMs: 1, endEpochMs: 2, timed: true },
          ],
          schedule: { name: 'Sunday' },
        },
      }));
    });

    expect(screen.getByText('Sermon')).toBeTruthy();
    expect(screen.getByText(/RUNNING/)).toBeTruthy();
    expect(screen.getByText(/Ends/)).toBeTruthy();
  });

  it('marks a finished run-sheet instead of showing a stale countdown', () => {
    render(<Time />);
    act(() => {
      window.dispatchEvent(new CustomEvent('schedule-state', {
        detail: {
          loaded: true,
          status: 'finished',
          endEpochMs: Date.now(),
          itemIndex: 0,
          segments: [{ id: 'a', name: 'Prelude', startEpochMs: 0, endEpochMs: 1 }],
          schedule: { name: 'Sunday' },
        },
      }));
    });
    expect(screen.getByText(/Service complete/)).toBeTruthy();
  });
});
