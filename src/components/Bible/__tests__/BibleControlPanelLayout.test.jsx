import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { act } from 'react';
import BibleControlPanel from '../BibleControlPanel';
import { dispatchBibleNavigate } from '../bibleNavigationEvents';

const mocks = vi.hoisted(() => ({
  linkedBibleId: null,
  parallelHidden: false,
  ui: { parallelControlCollapsed: false },
  linkParallelBible: vi.fn(),
  unlinkParallelBible: vi.fn(),
  setParallelHidden: vi.fn(),
  setUIState: vi.fn(),
  showToast: vi.fn(),
  // How many slides the splitter mock hands back. 1 keeps every verse on one
  // slide; a higher count is what makes the "split slides before the next
  // verse" branch reachable.
  slideSplitCount: 1,
  // Stable identity on purpose: the panel memoizes the slide geometry from
  // output settings and resets the current slide when it changes, so a fresh
  // object per render (which a naive mock returns) would pin slide 0.
  output1Settings: {},
  // Both stores are built inside vi.hoisted: the vi.mock factories run before
  // module-level declarations, so these cannot live at the top level.
  bibleStoreState: null,
  lyricsStoreState: null,
}));

const bibles = {
  kjv: {
    id: 'kjv',
    name: 'KJV',
    books: [
      {
        number: 19,
        name: 'Psalms',
        chapters: [{ number: 1, verses: [{ number: 1, text: 'Blessed is the man' }, { number: 2, text: 'For the LORD is my shepherd' }] }],
      },
    ],
  },
  es: {
    id: 'es',
    name: 'RVR1960',
    books: [
      {
        number: 19,
        name: 'Salmos',
        chapters: [{ number: 1, verses: [{ number: 1, text: 'Bienaventurado el hombre' }, { number: 2, text: 'Porque el SENOR es mi pastor' }] }],
      },
    ],
  },
};

mocks.bibleStoreState = () => ({
  bibles,
  bibleMetadata: {
    kjv: { id: 'kjv', name: 'KJV' },
    es: { id: 'es', name: 'RVR1960' },
  },
  activeBibleId: 'kjv',
  defaultBibleId: 'kjv',
  linkedBibleId: mocks.linkedBibleId,
  parallelHidden: mocks.parallelHidden,
  activeReference: null,
  selectedVerses: [[1]],
  bibleHistory: [],
  settings: {},
  ui: mocks.ui,
  setActiveBible: vi.fn(),
  loadAllBibles: vi.fn(),
  evictInactiveBibles: vi.fn(),
  setSearchAllOwner: vi.fn(),
  clearSearchAllOwner: vi.fn(),
  setReference: vi.fn(),
  setSelectedVerses: vi.fn(),
  getBibleById: (id) => bibles[id],
  getFormattedReference: () => '',
  getVerseText: () => '',
  linkParallelBible: mocks.linkParallelBible,
  unlinkParallelBible: mocks.unlinkParallelBible,
  setParallelHidden: mocks.setParallelHidden,
  setUIState: mocks.setUIState,
});

mocks.lyricsStoreState = () => ({
  output1Settings: mocks.output1Settings,
  bibleVerseEditorEnabled: false,
  isOutputOn: true,
  setIsOutputOn: vi.fn(),
});

vi.mock('shared/bible', () => ({
  orderBibleMetadata: (metadata = {}) => Object.values(metadata).sort((a, b) => a.name.localeCompare(b.name)),
  searchBible: () => [],
  searchBibleExperimental: () => [],
  parsePassageScope: () => null,
  formatPassageScope: () => '',
}));

vi.mock('../../../utils/biblePreview', () => ({ buildAllVersionsPreview: vi.fn() }));
vi.mock('../../../utils/bibleSplitter', () => ({
  // Honours the user's split toggle, like the real splitter: a mock that always
  // splits would let an implementation that ignores `settings.splitLongVerses`
  // pass the split-slide test.
  splitBibleTextIntoSlides: (text, options = {}) => (mocks.slideSplitCount > 1 && options.splitLongVerses
    ? Array.from({ length: mocks.slideSplitCount }, (_, i) => `${text} [${i + 1}/${mocks.slideSplitCount}]`)
    : [text]),
  resolveBibleGeometry: () => ({ fontSize: 40 }),
}));
vi.mock('../BibleChapterEditorModal', () => ({ dispatchOpenBibleChapterEditor: vi.fn() }));

vi.mock('../../../hooks/useToast', () => ({
  default: () => ({ showToast: mocks.showToast }),
}));

vi.mock('../../../context/ControlSocketProvider', () => ({
  useControlSocket: () => ({}),
}));

// BibleControlPanel subscribes both ways (bare destructure + selectors), so
// each mock store is callable and carries getState() for the worker-prune path.
vi.mock('../../../context/BibleStore', () => {
  const useStore = (selector) => (typeof selector === 'function'
    ? selector(mocks.bibleStoreState())
    : mocks.bibleStoreState());
  // Deferred lookup: this factory runs at import time, before the hoisted
  // mock object is populated below.
  useStore.getState = () => mocks.bibleStoreState();
  return { default: useStore };
});

vi.mock('../../../context/LyricsStore', () => {
  const useStore = (selector) => (typeof selector === 'function'
    ? selector(mocks.lyricsStoreState())
    : mocks.lyricsStoreState());
  useStore.getState = () => mocks.lyricsStoreState();
  return { default: useStore };
});

describe('BibleControlPanel parallel display placement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.linkedBibleId = null;
    mocks.parallelHidden = false;
    mocks.ui = { parallelControlCollapsed: false };
    mocks.slideSplitCount = 1;
    // jsdom has no Worker; the search worker is irrelevant to placement.
    globalThis.Worker = class {
      postMessage() {}
      terminate() {}
    };
  });

  afterEach(() => {
    delete globalThis.Worker;
  });

  it('parks the parallel control inside the live tray, under the verse-step row', () => {
    render(<BibleControlPanel darkMode={false} />);

    const tray = screen.getByTestId('bible-live-tray');
    const control = screen.getByTestId('parallel-bible-link');

    // Regression guard: the control belongs to the verse tray, not the
    // search section above it.
    expect(tray.contains(control)).toBe(true);
    expect(screen.getByTestId('bible-search-section').contains(control)).toBe(false);
  });

  it('keeps the control reachable with no verse selected yet', () => {
    render(<BibleControlPanel darkMode={false} />);

    // Shell renders with no selection so linking stays possible before a
    // verse is picked.
    expect(screen.getByTestId('bible-live-tray')).toBeTruthy();
    expect(screen.getByTestId('parallel-bible-link')).toBeTruthy();
    expect(screen.getByLabelText('Link a second translation for parallel display')).toBeTruthy();
  });

  it('hides a linked translation from the tray', () => {
    mocks.linkedBibleId = 'es';
    render(<BibleControlPanel darkMode={false} />);

    fireEvent.click(screen.getByLabelText('Hide parallel translation'));
    expect(mocks.setParallelHidden).toHaveBeenCalledWith(true);
  });

  it('folds the parallel control away from inside the tray', () => {
    render(<BibleControlPanel darkMode={false} />);

    fireEvent.click(screen.getByTestId('parallel-bible-link-toggle'));
    expect(mocks.setUIState).toHaveBeenCalledWith({ parallelControlCollapsed: true });
  });

  it('gives the folded block no body, so the tray keeps the space', () => {
    mocks.ui = { parallelControlCollapsed: true };
    render(<BibleControlPanel darkMode={false} />);

    // Tray stays mounted when folded, so the control is never stranded.
    expect(screen.getByTestId('bible-live-tray')).toBeTruthy();
    expect(screen.getByTestId('parallel-bible-link')).toBeTruthy();
    expect(screen.queryByTestId('parallel-bible-link-body')).toBeNull();
  });
});

// The keyboard shortcut (Mod+Shift+ArrowUp/Down by default) dispatches this
// window event from the app-wide hotkey hook; the panel owns what "next"
// means (split slides before the following verse) and whether it is allowed.
describe('BibleControlPanel verse stepping via keyboard', () => {
  // The builder the placement suite installed above. Reuse it rather than a
  // copy, so its dynamic mocks (linkedBibleId, ui, parallelHidden) keep flowing.
  const baseState = mocks.bibleStoreState;

  const verseText = (n) => bibles.kjv.books[0].chapters[0].verses.find((v) => v.number === n).text;

  // Psalm 1 has two verses, so verse 1 can advance and verse 2 can go back.
  // The reference and selected text are real here because the slide path
  // (unlike the verse path) refuses to send without them.
  const selectVerse = (verseNumbers, { splitLongVerses = mocks.slideSplitCount > 1 } = {}) => {
    mocks.bibleStoreState = () => ({
      ...baseState(),
      activeReference: { id: 'kjv', book: 19, chapters: ['1'], verses: [verseNumbers] },
      selectedVerses: [verseNumbers],
      // The split toggle is what makes several slides per verse real; the
      // splitter mock reads it too, so ignoring the preference fails.
      settings: { splitLongVerses },
      getFormattedReference: () => 'Psalms 1:1',
      getVerseText: () => verseText(verseNumbers[0]),
    });
  };

  const navigate = (direction) => {
    act(() => {
      dispatchBibleNavigate(direction);
    });
  };

  // jsdom does not fail a test for an uncaught error thrown inside an event
  // listener: it reports it and carries on. Without this, "onSelectVerse was
  // not called" also passes when the handler threw before reaching it.
  const navigateCollectingErrors = (direction) => {
    const errors = [];
    const onError = (event) => errors.push(String(event.error || event.message));
    window.addEventListener('error', onError);
    navigate(direction);
    window.removeEventListener('error', onError);
    return errors;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.linkedBibleId = null;
    mocks.parallelHidden = false;
    mocks.ui = { parallelControlCollapsed: false };
    mocks.slideSplitCount = 1;
    globalThis.Worker = class {
      postMessage() {}
      terminate() {}
    };
  });

  afterEach(() => {
    delete globalThis.Worker;
    mocks.bibleStoreState = baseState;
  });

  it('sends the next verse to display', () => {
    selectVerse([1]);
    const onSelectVerse = vi.fn();
    render(<BibleControlPanel darkMode={false} onSelectVerse={onSelectVerse} />);

    navigate('next');

    expect(onSelectVerse).toHaveBeenCalledTimes(1);
    expect(onSelectVerse.mock.calls[0][0]).toMatchObject({
      reference: 'Psalms 1:2',
      fullText: 'For the LORD is my shepherd',
    });
  });

  it('sends the previous verse to display', () => {
    selectVerse([2]);
    const onSelectVerse = vi.fn();
    render(<BibleControlPanel darkMode={false} onSelectVerse={onSelectVerse} />);

    navigate('previous');

    expect(onSelectVerse).toHaveBeenCalledTimes(1);
    expect(onSelectVerse.mock.calls[0][0]).toMatchObject({
      reference: 'Psalms 1:1',
      fullText: 'Blessed is the man',
    });
  });

  it('steps through the split slides of one verse before moving on', () => {
    // The whole point of routing the shortcut through the tray callbacks:
    // a verse cut into three slides takes three presses before the verse changes.
    mocks.slideSplitCount = 3;
    selectVerse([1]);
    const onSelectVerse = vi.fn();
    render(<BibleControlPanel darkMode={false} onSelectVerse={onSelectVerse} />);

    navigate('next');
    navigate('next');
    navigate('next');

    expect(onSelectVerse).toHaveBeenCalledTimes(3);
    // Same verse, second and third slide, then the next verse from slide one.
    expect(onSelectVerse.mock.calls[0][0]).toMatchObject({ reference: 'Psalms 1:1', slideIndex: 1 });
    expect(onSelectVerse.mock.calls[1][0]).toMatchObject({ reference: 'Psalms 1:1', slideIndex: 2 });
    expect(onSelectVerse.mock.calls[2][0]).toMatchObject({ reference: 'Psalms 1:2', slideIndex: 0 });
    // The slide index is only half the promise: the text that reached the
    // display has to be that slide's text, not the first one.
    expect(onSelectVerse.mock.calls[0][0].text).toBe('Blessed is the man [2/3]');
    expect(onSelectVerse.mock.calls[1][0].text).toBe('Blessed is the man [3/3]');
  });

  it('lands on the last slide when stepping back into a split verse', () => {
    // Read backwards means starting at the end of the previous verse, not at
    // its first slide.
    mocks.slideSplitCount = 3;
    selectVerse([2]);
    const onSelectVerse = vi.fn();
    render(<BibleControlPanel darkMode={false} onSelectVerse={onSelectVerse} />);

    navigate('previous');

    expect(onSelectVerse).toHaveBeenCalledTimes(1);
    expect(onSelectVerse.mock.calls[0][0]).toMatchObject({ reference: 'Psalms 1:1', slideIndex: 2 });
    expect(onSelectVerse.mock.calls[0][0].text).toBe('Blessed is the man [3/3]');
  });

  it('treats a verse as one slide when the operator has splitting off', () => {
    // The splitter mock would happily hand back three slides here; the panel
    // must not ask it to, because the preference is off.
    mocks.slideSplitCount = 3;
    selectVerse([1], { splitLongVerses: false });
    const onSelectVerse = vi.fn();
    render(<BibleControlPanel darkMode={false} onSelectVerse={onSelectVerse} />);

    navigate('next');

    expect(onSelectVerse).toHaveBeenCalledTimes(1);
    expect(onSelectVerse.mock.calls[0][0]).toMatchObject({ reference: 'Psalms 1:2' });
  });

  it('does nothing on the last verse, matching the disabled next button', () => {
    selectVerse([2]);
    const onSelectVerse = vi.fn();
    render(<BibleControlPanel darkMode={false} onSelectVerse={onSelectVerse} />);

    const errors = navigateCollectingErrors('next');

    expect(onSelectVerse).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it('does nothing on the first verse, matching the disabled previous button', () => {
    selectVerse([1]);
    const onSelectVerse = vi.fn();
    render(<BibleControlPanel darkMode={false} onSelectVerse={onSelectVerse} />);

    const errors = navigateCollectingErrors('previous');

    expect(onSelectVerse).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });
});
