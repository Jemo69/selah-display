import test from 'node:test';
import assert from 'node:assert/strict';
import { splitByPauseFit, findPauseFitBreaks } from '../src/utils/pauseFitSplitter.js';
import {
  BIBLE_SPLIT_METHOD_OPTIONS,
  splitBibleTextIntoSlides,
  splitByPauseFit as splitBiblePauseFit,
} from '../src/utils/bibleSplitter.js';
import { VALID_BIBLE_SPLIT_METHODS } from '../shared/appConfig.js';
import { tagBalanceError } from '../scripts/benchmark-bible-splitting.js';

const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const stripTags = (value) => normalize(String(value ?? '').replace(/<[^>]*>/g, ''));

test('PauseFit is registered in the picker and shared config schema', () => {
  assert.ok(BIBLE_SPLIT_METHOD_OPTIONS.some((option) => option.id === 'pause-fit'));
  assert.ok(VALID_BIBLE_SPLIT_METHODS.includes('pause-fit'));
});

test('PauseFit never divides a verse that already fits', () => {
  const text = 'And the LORD said unto Moses, saying, Go unto Pharaoh.';
  assert.deepEqual(splitByPauseFit(text, { maxChars: 200 }), [text]);
  assert.deepEqual(findPauseFitBreaks(text, { maxChars: 200 }), []);
});

test('PauseFit works without geometry and honors the character budget', () => {
  const text = 'And when the children of Ammon saw that they had made themselves odious to David, Hanun and the children of Ammon sent a thousand talents of silver to hire them chariots and horsemen out of Mesopotamia, and out of Syriamaachah, and out of Zobah.';
  const slides = splitByPauseFit(text, { maxChars: 100, geometry: null });
  assert.ok(slides.length > 1);
  assert.ok(slides.length < 10);
  assert.ok(slides.every((slide) => slide.length <= 100));
  assert.equal(normalize(slides.join(' ')), text);
});

test('PauseFit avoids tiny tails and mid-word cuts on real scripture', () => {
  const text = 'And it came to pass that when Jesus had finished these parables he departed thence [and went] into his own country and taught them in their synagogue insomuch that they were astonished at his doctrine and wisdom and the mighty works which proceeded out of his mouth.';
  const slides = splitByPauseFit(text, { maxChars: 80, geometry: { charsPerLine: 30, linesCount: 3 } });
  assert.ok(slides.length > 1);
  assert.equal(normalize(slides.join(' ')), text);
  assert.ok(slides.every((slide) => slide.length <= 80));
  assert.ok(slides.every((slide) => slide.split(/\s+/).length >= 4));
  assert.ok(slides.some((slide) => slide.includes('[and went]')));
  assert.ok(slides.every((slide) => (slide.match(/\[/g) || []).length === (slide.match(/\]/g) || []).length));
});

test('PauseFit maps visible breaks through nested HTML without losing styling', () => {
  const text = 'Very truly I tell you, whoever hears my word and believes him. I promise that whoever believes in me already has eternal life and will not be condemned; they have crossed from death to life and will never perish.';
  const plain = splitByPauseFit(text, { maxChars: 100, geometry: { charsPerLine: 36, linesCount: 2 } });
  const html = `<span class="wj"><i>${text}</i></span>`;
  const slides = splitBiblePauseFit(html, { maxChars: 100, geometry: { charsPerLine: 36, linesCount: 2 } });
  assert.deepEqual(slides.map(stripTags), plain);
  assert.ok(slides.every((slide) => tagBalanceError(slide) === null));
  assert.ok(slides.every((slide) => slide.includes('<span class="wj">') && slide.includes('<i>')));
  assert.ok(slides.length > 1);
});

test('dispatcher does not reapply the greedy saying pass to PauseFit', () => {
  const text = 'And Abner sent messengers to David on his behalf, saying, Whose is the land? saying also, Make thy league with me, and, behold, my hand shall be with thee, to bring about all Israel unto thee.';
  const options = { maxChars: 100, geometry: { charsPerLine: 36, linesCount: 2 } };
  const direct = splitBiblePauseFit(text, options);
  const dispatched = splitBibleTextIntoSlides(text, { splitLongVerses: true, method: 'pause-fit', ...options });
  assert.deepEqual(dispatched, direct);
});

test('an unavoidable overlong word terminates without content loss', () => {
  const text = `start ${'a'.repeat(140)} end`;
  const slides = splitByPauseFit(text, { maxChars: 40, geometry: null });
  assert.equal(normalize(slides.join(' ')), text);
  assert.ok(slides.some((slide) => slide.includes('a'.repeat(140))));
});
