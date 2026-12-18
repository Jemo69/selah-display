import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  analyzeSplits,
  classifyPause,
  loadCorpus,
  minimumGeometrySlides,
  minimumSlidesForBudget,
  renderHtml,
  runBenchmark,
  tagBalanceError,
} from '../scripts/benchmark-bible-splitting.js';
import {
  estimateLines,
  resolveBibleGeometry,
  splitBibleTextIntoSlides,
} from '../src/utils/bibleSplitter.js';

const geometry = resolveBibleGeometry({});

test('pause classifier separates sentence, clause, comma, weak, and invalid cuts', () => {
  const text = 'Jesus wept. Then he said, truly: this is the way, and that, is enough';
  assert.equal(classifyPause(text, text.indexOf(' wept.') + 6).tier, 'P1');
  assert.equal(classifyPause(text, text.indexOf('truly:') + 6).tier, 'P2');
  assert.equal(classifyPause(text, text.indexOf('way,') + 4).tier, 'P3');
  assert.equal(classifyPause(text, text.indexOf('that,') + 5).tier, 'P4');
  assert.equal(classifyPause(' translator [and he said] unto them', 18).tier, 'X');
  assert.equal(classifyPause('abcdef', 3).midWord, true);
});

test('minimum slide counts are ordered physical lower bounds', () => {
  assert.equal(minimumSlidesForBudget('one two three four five', 13), 2);
  assert.equal(minimumSlidesForBudget('one two three four five', 100), 1);
  const text = 'word '.repeat(30).trim();
  assert.equal(minimumGeometrySlides(text, { charsPerLine: 10, linesCount: 2 }, true), 8);
  assert.equal(minimumGeometrySlides(text, { charsPerLine: 10, linesCount: 2 }, false), 8);
});

test('benchmark reproduces the nearest-punctuation 101-character leak', () => {
  const text = `${'a'.repeat(100)}, rest of the verse`;
  const slides = splitBibleTextIntoSlides(text, { splitLongVerses: true, maxChars: 100, method: 'nearest-punctuation' });
  assert.equal(slides[0].length, 101);
  const analysis = analyzeSplits(text, slides, 'nearest-punctuation', { maxChars: 100, tolerance: 0, geometry });
  assert.equal(analysis.capacityOverflows, 1);
  assert.equal(analysis.contentPreserved, true);
  assert.equal(analysis.sequencePreserved, true);
});

test('benchmark detects an oversized geometry punctuation unit', () => {
  const text = 'word '.repeat(19).trim();
  assert.ok(estimateLines(text, 36) > 2);
  const slides = splitBibleTextIntoSlides(text, {
    splitLongVerses: true,
    maxChars: 100,
    method: 'geometry-punctuation',
    geometry,
  });
  const analysis = analyzeSplits(text, slides, 'geometry-punctuation', { maxChars: 100, tolerance: 0, geometry });
  assert.equal(analysis.lineOverflows, 1);
});

test('tag balance checker accepts nested red-letter markup and rejects dangling tags', () => {
  assert.equal(tagBalanceError('<span class="wj"><i>Jesus wept.</i></span>'), null);
  assert.match(tagBalanceError('<span class="wj">Jesus wept.'), /unclosed tags/);
});

test('committed corpus is stable, unique, and stratified', () => {
  const corpus = loadCorpus();
  assert.equal(corpus.verses.length, 456);
  assert.equal(new Set(corpus.verses.map((verse) => verse.ref)).size, 456);
  assert.equal(corpus.verses.filter((verse) => verse.text.length > 100).length, 392);
  assert.equal(corpus.verses.filter((verse) => verse.text.length <= 100).length, 64);
  assert.equal(corpus.source.commit, 'a9aa4e55afbb3e095f57e4b14cd1f22c5ee8d7c9');
});

test('benchmark covers every method, raw saying behavior, lyrics, and all search surfaces', () => {
  const corpus = loadCorpus();
  const result = runBenchmark(corpus, { timed: false, sensitivity: false });
  // METHODS = "Splitting off" + every BIBLE_SPLIT_METHOD_OPTIONS entry
  // (nearest-punctuation, reader-pauses, pause-fit, geometry, legacy,
  // legacy-punctuation, geometry-punctuation, tag-safe) = 9.
  assert.equal(result.bible.summary.length, 9);
  assert.equal(result.rawBible.summary.length, 9);
  assert.equal(result.lyrics.summary.length, 2);
  for (const ref of Object.keys(result.bible.caseStudies)) {
    assert.equal(Object.keys(result.bible.caseStudies[ref]).length, 9);
  }
  assert.equal(result.tagSafe.validHtmlRate, 1);
  assert.equal(result.tagSafe.contentSequencePreservedRate, 1);
  assert.equal(result.tagSafe.visibleParityRate, 1);
  const nearest = result.bible.summary.find((row) => row.method === 'nearest-punctuation');
  const pauseFit = result.bible.summary.find((row) => row.method === 'pause-fit');
  const geometryPunctuation = result.bible.summary.find((row) => row.method === 'geometry-punctuation');
  assert.ok(pauseFit.excessDivisionRate < nearest.excessDivisionRate);
  assert.ok(pauseFit.fragmentBreakRate < nearest.fragmentBreakRate);
  assert.ok(pauseFit.pauseScore >= nearest.pauseScore - 1);
  assert.equal(pauseFit.capacityOverflowSlides, 0);
  assert.ok(pauseFit.lineOverflowSlides < geometryPunctuation.lineOverflowSlides);
  const html = renderHtml(result);
  assert.match(html, /npm run bench:splitting/);
  assert.match(html, /All search surfaces/);
  assert.match(html, /Native mobile Bible search/);
  assert.match(html, /Sermon Assist verse matcher/);
  assert.match(html, /Telemetry gap/);
  assert.doesNotMatch(html, /<script[^>]+src=/);
});

test('quality results are deterministic across runs', () => {
  const corpus = loadCorpus();
  const sample = { ...corpus, verses: corpus.verses.slice(0, 30) };
  const first = runBenchmark(sample, { timed: false, sensitivity: false });
  const second = runBenchmark(sample, { timed: false, sensitivity: false });
  assert.deepEqual(first.bible.summary, second.bible.summary);
  assert.deepEqual(first.rawBible.summary, second.rawBible.summary);
});

test('documented command writes HTML and JSON without installed dependencies', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selah-splitting-bench-'));
  try {
    const htmlPath = path.join(directory, 'report.html');
    const jsonPath = path.join(directory, 'results.json');
    const script = path.resolve('scripts/benchmark-bible-splitting.js');
    const stdout = execFileSync(process.execPath, [script, '--no-timing', '--no-sensitivity', '--html', htmlPath, '--json', jsonPath], { encoding: 'utf8' });
    assert.match(stdout, /HTML report:/);
    assert.match(fs.readFileSync(htmlPath, 'utf8'), /There is more than the mini search box/);
    const results = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(results.metadata.verseCount, 456);
    assert.equal(results.bible.summary.length, 9);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
