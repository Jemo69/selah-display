import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ObsDock from '../ObsDock.jsx';

const handlers = {};
const mockSocket = {
  connected: true,
  on: (event, fn) => {
    (handlers[event] = handlers[event] || []).push(fn);
  },
  off: vi.fn(),
  emit: vi.fn(),
  disconnect: vi.fn(),
};

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => mockSocket),
}));

function fire(event, payload) {
  (handlers[event] || []).forEach((fn) => fn(payload));
}

describe('ObsDock does not auto-present on lyricsLoad', () => {
  beforeEach(() => {
    Object.keys(handlers).forEach((k) => delete handlers[k]);
    sessionStorage.setItem('lyricdisplay:obs-dock:token', 'test-dock-token');
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
  });

  it('clears selectedLine on lyricsLoad and only selects on explicit lineUpdate', () => {
    render(<ObsDock />);

    act(() => {
      fire('currentState', {
        lyrics: ['Old 1', 'Old 2'],
        selectedLine: 1,
        lyricsFileName: 'Old Song',
        isOutputOn: true,
      });
    });
    expect(screen.getAllByText('Old 2').length).toBeGreaterThan(0);

    act(() => {
      fire('lyricsLoad', ['New 1', 'New 2']);
    });
    expect(screen.getByText('Lyrics loaded — select a line to present.')).toBeTruthy();

    act(() => {
      fire('lineUpdate', { index: 0 });
    });
    expect(screen.getAllByText('New 1').length).toBeGreaterThan(0);
    expect(screen.queryByText('Lyrics loaded — select a line to present.')).toBeNull();
  });
});
