import { describe, it, expect } from 'vitest';
import { findShorthand, normalizeShorthands, tokenBeforeCaret } from '../shorthand.js';

describe('normalizeShorthands', () => {
  it('keeps valid rows and trims the trigger', () => {
    const rows = normalizeShorthands([{ id: 'a', trigger: '  fc ', expansion: 'first corrections' }]);
    expect(rows).toEqual([{ id: 'a', trigger: 'fc', expansion: 'first corrections' }]);
  });

  it('drops rows that cannot match: blank trigger, blank expansion, multi-word trigger', () => {
    const rows = normalizeShorthands([
      { id: '1', trigger: '', expansion: 'nothing to type' },
      { id: '2', trigger: 'fc', expansion: '   ' },
      { id: '3', trigger: 'f c', expansion: 'spaced trigger' },
      { id: '4', trigger: 'ok', expansion: 'kept' },
    ]);
    expect(rows.map((r) => r.id)).toEqual(['4']);
  });

  it('keeps the first row when two triggers collide, case-insensitively', () => {
    const rows = normalizeShorthands([
      { id: 'first', trigger: 'FC', expansion: 'first corrections' },
      { id: 'second', trigger: 'fc', expansion: 'duplicate' },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].expansion).toBe('first corrections');
  });

  it('returns an empty list for junk input', () => {
    expect(normalizeShorthands(null)).toEqual([]);
    expect(normalizeShorthands([null, 7, 'fc'])).toEqual([]);
  });
});

describe('tokenBeforeCaret', () => {
  it('reads the word right before the caret', () => {
    expect(tokenBeforeCaret('give me fc', 10)).toBe('fc');
    expect(tokenBeforeCaret('line one\nfc', 11)).toBe('fc');
  });

  it('returns the whole text when there is no whitespace yet', () => {
    expect(tokenBeforeCaret('fc', 2)).toBe('fc');
  });

  it('returns an empty token right after a space', () => {
    expect(tokenBeforeCaret('fc ', 3)).toBe('');
  });
});

describe('findShorthand', () => {
  const shorthands = normalizeShorthands([
    { id: 'fc', trigger: 'fc', expansion: 'first corrections' },
    { id: 'ty', trigger: 'ty', expansion: 'thank you' },
  ]);

  it('matches case-insensitively on both sides', () => {
    expect(findShorthand('FC', shorthands)?.id).toBe('fc');
    expect(findShorthand('Ty', shorthands)?.expansion).toBe('thank you');
    const upperStored = normalizeShorthands([{ id: 'u', trigger: 'FC', expansion: 'x' }]);
    expect(findShorthand('fc', upperStored)?.expansion).toBe('x');
  });

  it('does not match a partial word', () => {
    expect(findShorthand('afc', shorthands)).toBeNull();
    expect(findShorthand('f', shorthands)).toBeNull();
  });

  it('does not match an empty token', () => {
    expect(findShorthand('', shorthands)).toBeNull();
  });
});
