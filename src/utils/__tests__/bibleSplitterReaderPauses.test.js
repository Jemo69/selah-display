import { describe, it, expect } from 'vitest';
import {
  splitByReaderPauses,
  splitBibleTextIntoSlides,
  estimateLines,
  BIBLE_SPLIT_METHODS,
  BIBLE_SPLIT_METHOD_OPTIONS,
} from '../bibleSplitter';

const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const endsAtPause = (slide) => /[.!?…]["'”’)\]]*$|[;:—–]["'”’)\]]*$|[,]["'”’)\]]*$/.test(slide.trimEnd());

describe('splitByReaderPauses', () => {
  it('is exposed as a user-selectable split method', () => {
    expect(BIBLE_SPLIT_METHODS.READER_PAUSES).toBe('reader-pauses');
    expect(BIBLE_SPLIT_METHOD_OPTIONS.map((option) => option.id)).toContain('reader-pauses');
  });

  it('preserves content and never exceeds the character budget', () => {
    const text = 'For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life. For God sent not his Son into the world to condemn the world; but that the world through him might be saved.';
    const slides = splitByReaderPauses(text, 100, 0);
    expect(slides.length).toBeGreaterThan(1);
    expect(normalize(slides.join(' '))).toBe(normalize(text));
    for (const slide of slides) expect(slide.length).toBeLessThanOrEqual(100);
  });

  it('prefers punctuation pauses over bare word gaps', () => {
    const text = 'And God said, Let there be light: and there was light. And God saw the light, that it was good: and God divided the light from the darkness.';
    const slides = splitByReaderPauses(text, 100, 0);
    expect(slides.length).toBeGreaterThan(1);
    for (const slide of slides.slice(0, -1)) expect(endsAtPause(slide)).toBe(true);
  });

  it('keeps a closing quote with the punctuation that closes the clause', () => {
    const text = 'And God said, “Let there be light,” and there was light. And God saw the light, that it was good.';
    const slides = splitByReaderPauses(text, 42, 0);
    expect(slides.length).toBeGreaterThan(1);
    expect(slides.some((slide) => /^[”’")\]]/.test(slide))).toBe(false);
    expect(normalize(slides.join(' '))).toBe(normalize(text));
  });

  it('fits both the character budget and the output line budget', () => {
    const text = 'In the beginning God created the heaven and the earth.';
    const geometry = { charsPerLine: 24, linesCount: 2 };
    const slides = splitByReaderPauses(text, 100, 0, geometry);
    expect(normalize(slides.join(' '))).toBe(normalize(text));
    for (const slide of slides) expect(estimateLines(slide, 24)).toBeLessThanOrEqual(2);
    // The geometry splitter's known failure at this budget is "the" / "earth.".
    expect(slides.some((slide) => /\bthe$/i.test(slide))).toBe(false);
  });

  it('keeps quotes with the clause when geometry is supplied', () => {
    const text = 'God called the light “day,” and the darkness he called “night.” And there was evening, and there was morning—the first day.';
    const slides = splitByReaderPauses(text, 100, 0, { charsPerLine: 24, linesCount: 2 });
    expect(slides.some((slide) => /^[”’")\]]/.test(slide))).toBe(false);
    expect(normalize(slides.join(' '))).toBe(normalize(text));
  });

  it('does not split a short translator bracket', () => {
    const text = 'But your wives, and your little ones, and your cattle, [for I know that ye have much cattle,] shall abide in your cities which I have given you;';
    const slides = splitByReaderPauses(text, 60, 0);
    const joined = slides.join(' ');
    expect(joined).toContain('[for I know that ye have much cattle,]');
    for (const slide of slides) {
      const opens = (slide.match(/\[/g) || []).length;
      const closes = (slide.match(/\]/g) || []).length;
      expect(opens).toBe(closes);
    }
  });

  it('falls back safely for one unbroken token wider than the budget', () => {
    const text = 'a'.repeat(250);
    const slides = splitByReaderPauses(text, 100, 0);
    expect(slides.length).toBeGreaterThan(1);
    // The fallback hard-cuts the unbroken token; no characters may be lost.
    expect(slides.join('').replace(/\s+/g, '')).toBe(text);
  });

  it('delegates inline markup to the tag-safe splitter', () => {
    const html = 'And <span class="wj">Jesus</span> said unto him, I am the way, the truth, and the life: no man cometh unto the Father, but by me. And ye know the way that I go, and ye know it well.';
    const slides = splitBibleTextIntoSlides(html, {
      splitLongVerses: true,
      method: BIBLE_SPLIT_METHODS.READER_PAUSES,
      maxChars: 80,
    });
    expect(slides.length).toBeGreaterThan(1);
    for (const slide of slides) {
      const opens = (slide.match(/<span\b/g) || []).length;
      const closes = (slide.match(/<\/span>/g) || []).length;
      expect(opens).toBe(closes);
    }
  });

  it('applies the shared "saying" boundary through the dispatcher', () => {
    const text = 'And the LORD said unto Moses, saying, Go unto Pharaoh, and say unto him, Thus saith the LORD, Let my people go, that they may serve me.';
    const slides = splitBibleTextIntoSlides(text, {
      splitLongVerses: true,
      method: BIBLE_SPLIT_METHODS.READER_PAUSES,
      maxChars: 80,
    });
    const sayingSlide = slides.find((slide) => /\bsaying\b/i.test(slide));
    expect(sayingSlide).toBeDefined();
    expect(sayingSlide.trim().split(/\s+/).pop().replace(/[,.;:!?]+$/, '').toLowerCase()).toBe('saying');
  });
});
