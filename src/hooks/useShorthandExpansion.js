import { useEffect, useMemo } from 'react';
import useLyricsStore from '../context/LyricsStore';
import { findShorthand, normalizeShorthands, tokenBeforeCaret } from '../utils/shorthand';

// Field types where a shorthand can appear. Password, number, date and the
// other picker inputs never get text expansion.
const EXPANDABLE_INPUT_TYPES = new Set(['text', 'search', 'url', 'email', 'tel']);

const expandableField = (element) => {
  if (element instanceof HTMLTextAreaElement) return element;
  if (element instanceof HTMLInputElement) {
    return EXPANDABLE_INPUT_TYPES.has((element.type || 'text').toLowerCase()) ? element : null;
  }
  return null;
};

// React tracks the last value it rendered, so assigning `field.value` directly
// is ignored by its change detection. Going through the native setter makes the
// dispatched `input` event look like a real keystroke and keeps controlled
// fields in sync with what the operator sees.
// Writing through the prototype setter keeps React in sync but takes the field
// out of the browser's native undo stack: Ctrl+Z after an expansion returns to
// the last value the user typed, not to the trigger. Accepted for this feature.
const setFieldValue = (field, value) => {
  const prototype = field instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(field, value);
};

const replaceTokenBeforeCaret = (field, token, expansion) => {
  const caret = field.selectionStart ?? field.value.length;
  const start = caret - token.length;
  const selectionEnd = field.selectionEnd ?? caret;
  // The space that triggered this is swallowed by preventDefault, so put one
  // back. Skip it when whitespace already follows the caret, otherwise every
  // expansion in mid-sentence leaves a double space.
  const following = field.value[selectionEnd] ?? '';
  const replacement = /\s/.test(following) ? expansion : `${expansion} `;
  const nextValue = field.value.slice(0, start) + replacement + field.value.slice(selectionEnd);
  setFieldValue(field, nextValue);
  field.dispatchEvent(new Event('input', { bubbles: true }));
  const nextCaret = start + replacement.length;
  field.setSelectionRange(nextCaret, nextCaret);
};

/**
 * Expands a saved shorthand when the operator types it and then a space.
 * One document-level listener, so every text field in the app gets it without
 * each component opting in. Fields marked `data-shorthand-skip` are ignored —
 * the shorthand editor itself must never expand while being edited.
 */
const useShorthandExpansion = () => {
  const enabled = useLyricsStore((state) => state.shorthandsEnabled ?? false);
  const stored = useLyricsStore((state) => state.shorthands);
  const shorthands = useMemo(() => normalizeShorthands(stored), [stored]);

  useEffect(() => {
    if (!enabled || shorthands.length === 0) return undefined;

    const onKeyDown = (event) => {
      if (event.key !== ' ' || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.isComposing) return;

      const field = expandableField(document.activeElement);
      if (!field || field.readOnly || field.disabled) return;
      if (field.selectionStart !== field.selectionEnd) return;
      if (field.closest('[data-shorthand-skip]')) return;

      const token = tokenBeforeCaret(field.value, field.selectionStart ?? field.value.length);
      const match = findShorthand(token, shorthands);
      if (!match) return;

      event.preventDefault();
      replaceTokenBeforeCaret(field, token, match.expansion);
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [enabled, shorthands]);
};

export default useShorthandExpansion;
