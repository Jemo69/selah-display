import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import useSocketEvents from '../useSocketEvents';
import useLyricsStore from '../../context/LyricsStore';

function makeSocket() {
  const handlers = {};
  return {
    handlers,
    on: (event, fn) => {
      (handlers[event] = handlers[event] || []).push(fn);
    },
    off: () => {},
    emit: vi.fn(),
    connected: true,
  };
}

function fire(socket, event, payload) {
  (socket.handlers[event] || []).forEach((fn) => fn(payload));
}

describe('lyricsLoad does not auto-present', () => {
  beforeEach(() => {
    useLyricsStore.setState({
      lyrics: ['Old line 1', 'Old line 2'],
      selectedLine: 1,
      lyricsFileName: 'Old Song',
      contentMode: 'song',
    });
  });

  it('clears selectedLine to null when lyricsLoad arrives on control', () => {
    const { result } = renderHook(() => useSocketEvents('control'));
    const socket = makeSocket();
    act(() => {
      result.current.setupApplicationEventHandlers(socket, 'desktop', true);
    });
    act(() => {
      fire(socket, 'lyricsLoad', ['New line 1', 'New line 2']);
    });

    const st = useLyricsStore.getState();
    expect(st.lyrics).toEqual(['New line 1', 'New line 2']);
    expect(st.selectedLine).toBeNull();
  });

  it('only selects a line when an explicit lineUpdate arrives after lyricsLoad', () => {
    const { result } = renderHook(() => useSocketEvents('output1'));
    const socket = makeSocket();
    act(() => {
      result.current.setupApplicationEventHandlers(socket, 'output1', false);
    });
    act(() => {
      fire(socket, 'lyricsLoad', ['New line 1', 'New line 2']);
    });
    expect(useLyricsStore.getState().selectedLine).toBeNull();

    act(() => {
      fire(socket, 'lineUpdate', { index: 0 });
    });
    expect(useLyricsStore.getState().selectedLine).toBe(0);
  });
});
