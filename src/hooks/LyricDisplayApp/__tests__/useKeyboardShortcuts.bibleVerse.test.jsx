import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';
import { BIBLE_NAVIGATE_EVENT } from '../../../components/Bible/bibleNavigationEvents';
import { DEFAULT_BINDINGS } from '../../../constants/hotkeyBindings';
import useHotkeysStore from '../../../context/HotkeysStore';

// The hotkey manager listens on `document`, so presses are dispatched there.
// Wrapped in act() because the hook reads store state on every render. The
// event is returned so a test can assert whether the handler cancelled it.
const press = (key, { ctrlKey = false, shiftKey = false, repeat = false } = {}) => {
  const event = new KeyboardEvent('keydown', { key, ctrlKey, shiftKey, repeat, bubbles: true, cancelable: true });
  act(() => {
    document.dispatchEvent(event);
  });
  return event;
};

const mountFor = (contentType) => renderHook(() => useKeyboardShortcuts({
  hasLyrics: false,
  lyrics: [],
  lyricsTimestamps: null,
  selectedLine: null,
  contentType,
}));

describe('useKeyboardShortcuts — Bible verse stepping', () => {
  let navigations;
  const onNavigate = (e) => navigations.push(e.detail.direction);

  beforeEach(() => {
    // Reset before mounting, never after: a reset with a hook still mounted
    // re-registers every shortcut and leaks handlers into the next test.
    useHotkeysStore.getState().resetBindings();
    navigations = [];
    window.addEventListener(BIBLE_NAVIGATE_EVENT, onNavigate);
  });

  afterEach(() => {
    window.removeEventListener(BIBLE_NAVIGATE_EVENT, onNavigate);
  });

  afterAll(() => {
    useHotkeysStore.getState().resetBindings();
  });

  it('is bound to Mod+Shift+ArrowDown and Mod+Shift+ArrowUp by default', () => {
    expect(DEFAULT_BINDINGS.nextBibleVerse).toBe('Mod+Shift+ArrowDown');
    expect(DEFAULT_BINDINGS.prevBibleVerse).toBe('Mod+Shift+ArrowUp');
  });

  it('walks verses forward and back while the Bible tab is active', () => {
    mountFor('bible');

    const down = press('ArrowDown', { ctrlKey: true, shiftKey: true });
    press('ArrowUp', { ctrlKey: true, shiftKey: true });

    expect(navigations).toEqual(['next', 'previous']);
    expect(down.defaultPrevented).toBe(true);
  });

  it('stays out of the way on other tabs, where the arrows drive lyrics', () => {
    mountFor('lyrics');

    const down = press('ArrowDown', { ctrlKey: true, shiftKey: true });
    const up = press('ArrowUp', { ctrlKey: true, shiftKey: true });

    expect(navigations).toEqual([]);
    // Not ours to cancel: the browser keeps Ctrl/Cmd+Shift word selection.
    expect(down.defaultPrevented).toBe(false);
    expect(up.defaultPrevented).toBe(false);
  });

  it('does not fire from a plain arrow press', () => {
    mountFor('bible');

    press('ArrowDown');
    press('ArrowUp');

    expect(navigations).toEqual([]);
  });

  it('leaves the keystroke alone while a dialog is open over the panel', () => {
    mountFor('bible');
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);

    const down = press('ArrowDown', { ctrlKey: true, shiftKey: true });

    // Nothing sent behind the dialog, and the event is not swallowed either.
    expect(navigations).toEqual([]);
    expect(down.defaultPrevented).toBe(false);
    dialog.remove();
  });

  it('follows a remapped binding, and the default goes dead', () => {
    useHotkeysStore.getState().setBinding('nextBibleVerse', 'Mod+Shift+J');
    mountFor('bible');

    press('j', { ctrlKey: true, shiftKey: true });
    // Asserted per press: a registration that ignored `bindings` and used the
    // default would still produce one 'next' from the second press alone.
    expect(navigations).toEqual(['next']);

    press('ArrowDown', { ctrlKey: true, shiftKey: true });
    expect(navigations).toEqual(['next']);
  });

  it('steps once per press, not once per OS key-repeat', () => {
    mountFor('bible');

    press('ArrowDown', { ctrlKey: true, shiftKey: true });
    press('ArrowDown', { ctrlKey: true, shiftKey: true, repeat: true });
    press('ArrowDown', { ctrlKey: true, shiftKey: true, repeat: true });

    expect(navigations).toEqual(['next']);
  });

  it('ignores the shortcut while a text field has focus', () => {
    mountFor('bible');
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();

    const down = press('ArrowDown', { ctrlKey: true, shiftKey: true });

    expect(navigations).toEqual([]);
    // The field keeps its own Ctrl/Cmd+Shift+Arrow word selection.
    expect(down.defaultPrevented).toBe(false);
    input.remove();
  });
});
