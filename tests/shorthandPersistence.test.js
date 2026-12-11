import { describe, it, expect } from 'vitest';
import useLyricsStore from '@/context/LyricsStore';
import { migratePersistedState } from '@/context/sessionModel.js';
import { normalizeShorthands } from '@/utils/shorthand.js';

const rows = [
  { id: 'fc', trigger: 'fc', expansion: 'first corrections' },
  { id: 'ty', trigger: 'ty', expansion: 'thank you' },
];

describe('shorthand persistence', () => {
  it('writes the shorthands and the switch into the persisted payload', () => {
    useLyricsStore.setState({ shorthandsEnabled: true, shorthands: rows });

    const { partialize } = useLyricsStore.persist.getOptions();
    const saved = partialize(useLyricsStore.getState());

    expect(saved.shorthandsEnabled).toBe(true);
    expect(saved.shorthands).toEqual(rows);
  });

  it('fills the defaults when the saved payload predates this feature', async () => {
    // A payload written before this feature has neither key. Start from an
    // undefined state so the rehydrate defaults are what puts them back.
    useLyricsStore.setState({ shorthandsEnabled: undefined, shorthands: undefined });
    localStorage.setItem('lyrics-store', JSON.stringify({
      state: { contentMode: 'song', session: { contentMode: 'song', revision: 1 } },
      version: 1,
    }));

    await useLyricsStore.persist.rehydrate();

    expect(useLyricsStore.getState().shorthandsEnabled).toBe(false);
    expect(useLyricsStore.getState().shorthands).toEqual([]);
  });

  it('repairs a saved payload whose shorthand list is not an array', async () => {
    localStorage.setItem('lyrics-store', JSON.stringify({
      state: { contentMode: 'song', shorthands: 'nope', shorthandsEnabled: 'yes' },
      version: 1,
    }));

    await useLyricsStore.persist.rehydrate();

    expect(useLyricsStore.getState().shorthands).toEqual([]);
    expect(useLyricsStore.getState().shorthandsEnabled).toBe(false);
  });

  it('keeps saved shorthands through the persist migration', () => {
    const migrated = migratePersistedState({
      contentMode: 'song',
      shorthandsEnabled: true,
      shorthands: rows,
    });

    expect(migrated.shorthandsEnabled).toBe(true);
    expect(migrated.shorthands).toEqual(rows);
  });

  it('drops rows that cannot match when the saved list is read back', () => {
    const saved = [
      { id: 'blank', trigger: 'x', expansion: '   ' },
      { id: 'spaced', trigger: 'a b', expansion: 'never' },
      { id: 'trimmed', trigger: 'fc', expansion: '  first corrections  ' },
    ];
    expect(normalizeShorthands(saved)).toEqual([
      { id: 'trimmed', trigger: 'fc', expansion: 'first corrections' },
    ]);
  });
});
