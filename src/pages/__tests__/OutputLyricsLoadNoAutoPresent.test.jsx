import React from 'react';
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import useLyricsStore from '../../context/LyricsStore';
import RegularOutput from '../RegularOutput.jsx';
import StageOutput from '../StageOutput.jsx';

const handlers = {};

vi.mock('../../hooks/useSocket', () => ({
  default: () => ({
    socket: {
      connected: true,
      on: (event, fn) => {
        (handlers[event] = handlers[event] || []).push(fn);
      },
      off: (event, fn) => {
        if (handlers[event]) {
          handlers[event] = handlers[event].filter((cb) => cb !== fn);
        }
      },
      emit: vi.fn(),
    },
    isConnected: true,
    connectionStatus: 'connected',
    isAuthenticated: true,
    emitStyleUpdate: vi.fn(),
    emitOutputMetrics: vi.fn(),
  }),
}));

vi.mock('../../utils/fontLoader', () => ({
  ensureFontLoaded: () => Promise.resolve(),
}));

vi.mock('../../utils/maxLinesCalculator', () => ({
  calculateOptimalFontSize: vi.fn(() => ({ adjustedSize: 48, isTruncated: false })),
}));

function fire(event, payload) {
  (handlers[event] || []).forEach((fn) => fn(payload));
}

describe('Output pages do not auto-present on lyricsLoad', () => {
  beforeEach(() => {
    if (!document.getElementById('root')) {
      const root = document.createElement('div');
      root.id = 'root';
      document.body.appendChild(root);
    }
    Object.keys(handlers).forEach((k) => delete handlers[k]);
    useLyricsStore.setState({
      lyrics: ['Old line 1', 'Old line 2'],
      selectedLine: 1,
      lyricsFileName: 'Old Song',
      bibleVersion: '',
      contentMode: 'song',
      isOutputOn: true,
      showState: 'LIVE',
      streamEnabled: false,
      tickerQueue: [],
      tickerActiveId: null,
    });
  });

  it('RegularOutput clears selectedLine on lyricsLoad and only selects on explicit lineUpdate', () => {
    render(<RegularOutput outputKey="output1" displayName="Output 1" />);

    act(() => {
      fire('lyricsLoad', ['New line 1', 'New line 2']);
    });
    expect(useLyricsStore.getState().lyrics).toEqual(['New line 1', 'New line 2']);
    expect(useLyricsStore.getState().selectedLine).toBeNull();

    act(() => {
      fire('lineUpdate', { index: 0 });
    });
    expect(useLyricsStore.getState().selectedLine).toBe(0);
  });

  it('StageOutput clears selectedLine on lyricsLoad and only selects on explicit lineUpdate', () => {
    render(<StageOutput outputKey="stage" displayName="Stage" />);

    act(() => {
      fire('lyricsLoad', ['Stage line 1', 'Stage line 2']);
    });
    expect(useLyricsStore.getState().lyrics).toEqual(['Stage line 1', 'Stage line 2']);
    expect(useLyricsStore.getState().selectedLine).toBeNull();

    act(() => {
      fire('lineUpdate', { index: 0 });
    });
    expect(useLyricsStore.getState().selectedLine).toBe(0);
  });
});
