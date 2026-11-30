import { describe, expect, it } from 'vitest';
import {
  BREAK_KIND_LABELS,
  boundariesFromSlides,
  classifyBoundary,
  idealLineSplit,
  previewSplits,
  runBibleSplittingBenchmark,
  solveDp,
} from '../splittingBenchmark';
import { DEMO_SOURCE, versesFromBible } from '../corpus';

describe('splitting benchmark reader model', () => {
  it('calls a sentence end clean and a dangling conjunction a fight', () => {
    const text = 'I shall not want. He maketh me to lie down.';
    const sentenceBreak = text.indexOf(' He maketh');
    expect(classifyBoundary(text, sentenceBreak).kind).toBe('sentence');

    const clauseText = 'The LORD is my shepherd; I shall not want.';
    expect(classifyBoundary(clauseText, clauseText.indexOf(' I shall')).kind).toBe('clause');

    const dangling = 'according to the power that worketh in us, according to the';
    expect(classifyBoundary(dangling, dangling.length).kind).toBe('functionGap');
    expect(BREAK_KIND_LABELS.functionGap).toBe('Dangling word');
  });

  it('flags an orphaned closing quote and a mid-word cut', () => {
    const quoted = 'And he said, "Let there be light';
    expect(classifyBoundary(`${quoted} ', and it was so`, quoted.length + 1).kind).toBe('orphan');
    const midWord = 'beginning';
    expect(classifyBoundary(midWord, 4).kind).toBe('midWord');
  });

  it('maps slide boundaries back onto the source text', () => {
    const text = 'For God so loved the world, that he gave his only begotten Son.';
    const slides = ['For God so loved the world,', 'that he gave his only begotten Son.'];
    const positions = boundariesFromSlides(text, slides);
    expect(positions).toHaveLength(1);
    expect(text.slice(0, positions[0]).trim()).toBe('For God so loved the world,');
  });

  it('refuses an impossible fit instead of inventing one', () => {
    expect(solveDp('unbreakable', [9], () => false)).toBeNull();
  });
});

describe('runBibleSplittingBenchmark', () => {
  it('measures every method and reports per-config stats', async () => {
    const data = await runBibleSplittingBenchmark({
      translations: [{ label: 'Demo', rows: DEMO_SOURCE.rows }],
      sampleSize: 16,
      idealSample: 8,
      configIds: ['default-output'],
    });

    expect(data.totalVerses).toBe(DEMO_SOURCE.rows.length);
    const result = data.translations.Demo;
    expect(result.verses).toBe(16);
    const config = result.configs['default-output'];
    expect(config.methodIds.length).toBeGreaterThan(3);
    for (const method of config.methodIds) {
      const stats = config.methods[method];
      expect(stats.verses).toBe(16);
      expect(stats.slides).toBeGreaterThanOrEqual(16);
      expect(Number.isFinite(stats.fightingPct)).toBe(true);
      expect(Number.isFinite(stats.msPer1k)).toBe(true);
    }
  });

  it('stops when cancelled', async () => {
    await expect(runBibleSplittingBenchmark({
      translations: [{ label: 'Demo', rows: DEMO_SOURCE.rows }],
      sampleSize: 16,
      configIds: ['default-output'],
      isCancelled: () => true,
    })).rejects.toThrow(/cancelled/);
  });

  it('does not let two corpora with the same name overwrite each other', async () => {
    const data = await runBibleSplittingBenchmark({
      translations: [
        { id: 'a', label: 'KJV', rows: DEMO_SOURCE.rows.slice(0, 4) },
        { id: 'b', label: 'KJV', rows: DEMO_SOURCE.rows.slice(4, 8) },
      ],
      sampleSize: 4,
      idealSample: 2,
      configIds: ['default-output'],
    });
    expect(Object.keys(data.translations)).toEqual(['a', 'b']);
    expect(data.translations.a.label).toBe('KJV');
    expect(data.translations.a.verses).toBe(4);
  });

  it('reports 0 ms/1k for an empty sample instead of NaN', async () => {
    const data = await runBibleSplittingBenchmark({
      translations: [{ label: 'Demo', rows: DEMO_SOURCE.rows.slice(0, 1) }],
      sampleSize: 0,
      idealSample: 1,
      configIds: ['char100'],
      methods: ['nearest-punctuation'],
    });
    const stats = data.translations.Demo.configs.char100.methods['nearest-punctuation'];
    expect(Number.isNaN(stats.msPer1k)).toBe(false);
  });
});

describe('ideal targets', () => {
  it('still finds a target when a single word cannot fit the slide', () => {
    const ideal = idealLineSplit(`a ${'x'.repeat(200)} b`, 10, 2);
    expect(ideal).not.toBeNull();
    expect(ideal.slides.join('').replace(/\s/g, '')).toBe(`a${'x'.repeat(200)}b`);
  });
});

describe('previewSplits', () => {
  it('returns the slides the reader will see, with break reasons', () => {
    const rows = DEMO_SOURCE.rows.slice(0, 3);
    const preview = previewSplits(rows, 'reader-pauses', {
      maxChars: 100,
      tolerance: 0,
      geometry: null,
    }, 3);
    expect(preview).toHaveLength(3);
    for (const entry of preview) {
      expect(entry.slides.join(' ').replace(/\s+/g, '')).toBe(entry.text.replace(/\s+/g, ''));
      expect(entry.breaks).toHaveLength(entry.slides.length - 1);
    }
  });
});

describe('versesFromBible', () => {
  it('reads verse text from a stored translation and skips empty rows', () => {
    const rows = versesFromBible({
      books: [{
        number: 43,
        name: 'John',
        chapters: [{
          number: 3,
          verses: [{ number: 16, text: 'For God so loved the world.' }, { number: 17, text: '   ' }],
        }],
      }],
    });
    expect(rows).toEqual([{ text: 'For God so loved the world.', reference: 'John 3:16' }]);
    expect(versesFromBible(null)).toEqual([]);
  });

  it('keeps verses in any script so non-Latin imports are measurable', () => {
    const rows = versesFromBible({
      books: [{
        name: 'Genesis',
        chapters: [{ number: 1, verses: [{ number: 1, text: '\u05d1\u05b0\u05bc\u05e8\u05b5\u05d0\u05e9\u05c1\u05d9\u05ea \u05d1\u05b8\u05bc\u05e8\u05b8\u05d0' }] }],
      }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].reference).toBe('Genesis 1:1');
  });

  it('strips inline markup and decodes entities, matching the CLI corpus', () => {
    const rows = versesFromBible({
      books: [{
        name: 'John',
        chapters: [{
          number: 1,
          verses: [{ number: 1, text: 'In the beginning <span class="wj">was</span> the Word &amp; more' }],
        }],
      }],
    });
    expect(rows[0].text).toBe('In the beginning was the Word & more');
  });
});
