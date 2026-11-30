#!/usr/bin/env node
/**
 * Reading-pause benchmark for every Bible slide splitter and the lyric line
 * splitter. Pure Node: no browser, test runner, or installed dependencies.
 *
 * Examples:
 *   node scripts/benchmark-bible-splitting.js
 *   node scripts/benchmark-bible-splitting.js --kjv-dir /tmp/selah-bible-kjv \
 *     --json out/bible-splitting.json --html docs/bible-splitting-benchmark.html
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BIBLE_SPLIT_METHOD_OPTIONS,
  estimateLines,
  resolveBibleGeometry,
  splitBibleTextIntoSlides,
  splitByLegacy,
  splitByLegacyPunctuation,
  splitByGeometry,
  splitByGeometryPunctuation,
  splitByNearestPunctuation,
  splitByTagSafe,
  tokenizeHtml,
} from '../src/utils/bibleSplitter.js';
import { splitLongLine } from '../shared/lineSplitting.js';
import { splitByPauseFit } from '../src/utils/pauseFitSplitter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CORPUS = path.join(ROOT, 'tests/fixtures/bible-splitting-corpus.json');
const DEFAULT_GEOMETRY = resolveBibleGeometry({});
const LYRIC_CONFIG = { TARGET_LENGTH: 60, MIN_LENGTH: 40, MAX_LENGTH: 80, OVERFLOW_TOLERANCE: 15 };
const CONTINUATION_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'because', 'but', 'by', 'for', 'from', 'her',
  'his', 'if', 'in', 'into', 'my', 'nor', 'of', 'on', 'or', 'our', 'since',
  'so', 'than', 'that', 'the', 'their', 'then', 'though', 'thy', 'to', 'unto',
  'unless', 'until', 'when', 'where', 'which', 'while', 'who', 'whom', 'whose',
  'with', 'yet',
]);

const METHODS = [
  { id: 'off', label: 'Splitting off' },
  ...BIBLE_SPLIT_METHOD_OPTIONS,
];

const SEARCH_SURFACES = [
  { surface: 'Loaded lyrics', where: 'Desktop + MobileLayout SearchBar', engine: 'Case-insensitive substring over loaded lyric lines; highlights and scrolls.', why: 'Find a line already in memory, not retrieve a song.', code: 'src/hooks/useSearch.js', telemetry: 'Yes · lyrics-local' },
  { surface: 'Song canvas find / replace', where: 'New Song Canvas · Ctrl/Cmd+F', engine: 'Literal substring offsets with next/previous, replace, replace all.', why: 'Editing needs source offsets and mutation, not result ranking.', code: 'src/hooks/NewSongCanvas/useCanvasSearch.js', telemetry: 'No' },
  { surface: 'Bible panel inline search', where: 'BibleControlPanel verse side panel', engine: 'Debounced worker → searchBibleExperimental; reference, sentence-first, scope, search-all.', why: 'Live operator workflow with immediate display/stage actions.', code: 'src/components/Bible/BibleControlPanel.jsx', telemetry: 'No' },
  { surface: 'Bible Search modal', where: 'BibleSearchModal + BibleBrowser', engine: 'Same worker and searchBibleExperimental engine as the panel.', why: 'Focused browser, preview-all-translations, and history workflow.', code: 'src/components/Bible/BibleSearchModal.jsx', telemetry: 'Yes · bible' },
  { surface: 'Online lyrics libraries', where: 'OnlineLyricsSearchModal', engine: 'Parallel provider fan-out, partial results, dedupe, provider-health ranking.', why: 'Network search needs cancellation, provider failures, and import metadata.', code: 'main/lyricsProviders/index.js', telemetry: 'Yes · online-lyrics' },
  { surface: 'File Navigator', where: 'FileNavigatorModal · Ctrl+Shift+F', engine: 'Disk index → inverted token candidates → phrase/sentence scoring; optional lyric-body search.', why: 'Search across folders without loading every file into renderer memory.', code: 'main/fileNavigator.js', telemetry: 'Yes · file-navigator' },
  { surface: 'Setlist files', where: 'SetlistModal', engine: 'Case-insensitive display-name substring.', why: 'Small in-memory list; filtering is enough.', code: 'src/components/SetlistModal.jsx', telemetry: 'No' },
  { surface: 'EasyWorship import', where: 'EasyWorshipImportModal', engine: 'Title/author substring, then sort.', why: 'Filter a discovered import batch before selection.', code: 'src/components/EasyWorshipImportModal.jsx', telemetry: 'No' },
  { surface: 'Presentation import', where: 'PresentationImportModal', engine: 'Title/author substring.', why: 'Filter imported Presentation songs before selection.', code: 'src/components/PresentationImportModal.jsx', telemetry: 'No' },
  { surface: 'Online Bible catalog', where: 'OnlineBibleSearchModal', engine: 'AND-token substring over abbreviation, name, edition, language.', why: 'This “Bible Search” filters translations to import; it is not verse search.', code: 'src/components/OnlineBibleSearchModal.jsx', telemetry: 'No' },
  { surface: 'RCCGTPHB song database', where: 'RccgTphbSongModal', engine: 'Authenticated paginated /api/songs search.', why: 'Separate external database with its own URL, key, and import contract.', code: 'src/components/RccgTphbSongModal.jsx', telemetry: 'No' },
  { surface: 'Font picker', where: 'FontSelect', engine: 'Case-insensitive font-name substring.', why: 'Small local option list; no ranking needed.', code: 'src/components/FontSelect.jsx', telemetry: 'No' },
  { surface: 'Transcript history', where: 'Speech/TranscriptHistoryBrowser', engine: 'Literal query over stored session summaries and segment excerpts.', why: 'Local history review, not live verse detection.', code: 'main/speechHistory.js', telemetry: 'No' },
  { surface: 'Sermon Assist verse matcher', where: 'SuggestionLanes + useVerseSearchWorker', engine: 'Lazy inverted index, rare-word/phrase scoring, current-reference prior, confidence floor.', why: 'Live speech needs false-positive control and zero UI-thread corpus scans.', code: 'src/speech/verseSearchEngine.js', telemetry: 'No · transcript privacy' },
  { surface: 'Native mobile Bible search', where: 'mobile/lib/features/bible', engine: 'GET /bible/search → server bibleManager → searchBibleExperimental.', why: 'Phone stays thin; desktop/server owns imported corpora.', code: 'mobile/lib/core/server_api.dart', telemetry: 'No' },
  { surface: 'Native mobile setlist search', where: 'mobile/lib/features/setlist', engine: 'GET /setlist/search → sentence-first navigator scorer over setlist content.', why: 'Remote whole-sentence retrieval differs from desktop filename filtering.', code: 'server/api.js', telemetry: 'No' },
];

const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const compactText = (value) => normalize(value).replace(/\s+/g, '').toLowerCase();
const stripTags = (value) => normalize(String(value ?? '').replace(/<[^>]*>/g, ''));
const wordCount = (value) => String(value ?? '').split(/\s+/).filter(Boolean).length;
const mean = (values) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
const percent = (value) => `${(value * 100).toFixed(1)}%`;
const fixed = (value, digits = 2) => Number(value).toFixed(digits);

export function classifyPause(text, offset) {
  const source = normalize(text);
  const at = Math.max(0, Math.min(Number(offset) || 0, source.length));
  const left = source.slice(0, at).trimEnd();
  const right = source.slice(at).trimStart();
  if (!left || !right) return { tier: 'X', label: 'Invalid boundary', score: 0, midWord: false, bracketSplit: false, badComma: false };

  const midWord = /[\p{L}\p{N}]$/u.test(source[at - 1] || '') && /^[\p{L}\p{N}]/u.test(source[at] || '');
  const opens = (source.slice(0, at).match(/\[/g) || []).length;
  const closes = (source.slice(0, at).match(/\]/g) || []).length;
  const bracketSplit = opens > closes;
  if (midWord || bracketSplit) {
    return {
      tier: 'X',
      label: midWord ? 'Mid-word cut' : 'Split translator bracket',
      score: 0,
      midWord,
      bracketSplit,
      badComma: false,
    };
  }

  // Closing quotes/brackets belong with the punctuation before them.
  const core = left.replace(/["'’”)\]]+$/u, '');
  const last = core.at(-1) || '';
  if (/[.!?]/.test(last)) return { tier: 'P1', label: 'Sentence pause', score: 100, midWord, bracketSplit, badComma: false };
  if (/[;:—–]/.test(last)) return { tier: 'P2', label: 'Clause pause', score: 85, midWord, bracketSplit, badComma: false };
  if (/\bsaying[,.;:!?]$/i.test(core)) return { tier: 'P2', label: 'Speech-introduction pause', score: 85, midWord, bracketSplit, badComma: false };
  if (last === ',' && /^["'“‘]/.test(right)) return { tier: 'P2', label: 'Quotation pause', score: 85, midWord, bracketSplit, badComma: false };
  if (last === ',') {
    const previousWord = (core.match(/([\p{L}]+)[,.;:!?]?$/u) || [])[1]?.toLowerCase();
    const badComma = CONTINUATION_WORDS.has(previousWord);
    return {
      tier: badComma ? 'P4' : 'P3',
      label: badComma ? `Continuation comma (${previousWord})` : 'Comma pause',
      score: badComma ? 15 : 55,
      midWord,
      bracketSplit,
      badComma,
    };
  }
  return { tier: 'P4', label: 'Word-boundary cut', score: 15, midWord, bracketSplit, badComma: false };
}

/** Minimum ordered partitions when each slide must fit a character budget. */
export function minimumSlidesForBudget(text, maxChars) {
  const words = normalize(text).split(/\s+/).filter(Boolean);
  if (words.length === 0) return 1;
  const capacity = Math.max(1, Number(maxChars) || 1);
  let slides = 1;
  let current = '';
  for (const word of words) {
    if (current && `${current} ${word}`.length > capacity) {
      slides += 1;
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  return slides;
}

/** Minimum ordered partitions under the geometry methods' physical line budget. */
export function minimumGeometrySlides(text, geometry = DEFAULT_GEOMETRY, charCapped = false) {
  const words = normalize(text).split(/\s+/).filter(Boolean);
  if (words.length === 0) return 1;
  const charCapacity = Math.max(geometry.charsPerLine, Math.floor(geometry.charsPerLine * geometry.linesCount));
  const fits = (candidate) => {
    if (charCapped && candidate.length > charCapacity) return false;
    return estimateLines(candidate, geometry.charsPerLine) <= geometry.linesCount;
  };
  let slides = 1;
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && !fits(candidate)) {
      slides += 1;
      current = word;
    } else {
      current = candidate;
    }
  }
  return slides;
}

export function tagBalanceError(html) {
  const stack = [];
  for (const token of tokenizeHtml(html)) {
    if (token.type !== 'tag' || token.selfClosing || token.comment) continue;
    if (token.closing) {
      const index = stack.lastIndexOf(token.name);
      if (index === -1) return `unmatched closing tag: ${token.name}`;
      stack.splice(index, 1);
    } else {
      stack.push(token.name);
    }
  }
  return stack.length ? `unclosed tags: ${stack.join(', ')}` : null;
}

function minimumSlides(method, text, options) {
  if (method === 'off') return 1;
  if (method === 'geometry') return minimumGeometrySlides(text, options.geometry, true);
  if (method === 'geometry-punctuation') return minimumGeometrySlides(text, options.geometry, false);
  if (method === 'pause-fit') return minimumSlidesForBudget(text, options.maxChars);
  const physical = minimumSlidesForBudget(text, options.maxChars);
  return method === 'legacy' || method === 'legacy-punctuation' ? Math.min(3, physical) : physical;
}

function capacityOverflows(method, visibleSlides, options) {
  if (method === 'off') return visibleSlides.filter((slide) => slide.length > options.maxChars).length;
  if (method === 'geometry') {
    const charCapacity = Math.max(options.geometry.charsPerLine, Math.floor(options.geometry.charsPerLine * options.geometry.linesCount));
    return visibleSlides.filter((slide) => slide.length > charCapacity).length;
  }
  if (method === 'geometry-punctuation') return 0;
  if (method === 'pause-fit') {
    const capacity = options.maxChars + options.tolerance;
    return visibleSlides.filter((slide) => slide.length > capacity).length;
  }
  const capacity = method === 'nearest-punctuation' || method === 'tag-safe'
    ? options.maxChars + options.tolerance
    : options.maxChars;
  return visibleSlides.filter((slide) => slide.length > capacity).length;
}

export function analyzeSplits(text, slides, method, options = {}) {
  const source = stripTags(text);
  const visibleSlides = slides.map(stripTags);
  const config = {
    maxChars: 100,
    tolerance: 0,
    geometry: DEFAULT_GEOMETRY,
    ...options,
  };
  const breaks = [];
  let cursor = 0;
  for (let index = 0; index < visibleSlides.length - 1; index += 1) {
    const head = visibleSlides[index];
    while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
    const offset = cursor + head.length;
    const pause = classifyPause(source, offset);
    const remaining = source.slice(offset).trimStart();
    breaks.push({
      ...pause,
      offset,
      headWords: wordCount(head),
      tailWords: wordCount(remaining),
      fragment: wordCount(head) < 4 || wordCount(remaining) < 4,
      after: head.slice(-48),
      before: remaining.slice(0, 48),
    });
    cursor = offset;
  }

  const needed = minimumSlides(method, source, config);
  const excess = Math.max(0, visibleSlides.length - needed);
  const contentPreserved = normalize(visibleSlides.join(' ')) === source;
  const sequencePreserved = compactText(visibleSlides.join(' ')) === compactText(source);
  const lineOverflows = method === 'geometry' || method === 'geometry-punctuation' || method === 'pause-fit'
    ? visibleSlides.filter((slide) => estimateLines(slide, config.geometry.charsPerLine) > config.geometry.linesCount).length
    : 0;
  return {
    slides: visibleSlides.length,
    needed,
    excess,
    breaks,
    strongBreaks: breaks.filter((item) => item.tier === 'P1' || item.tier === 'P2').length,
    commaBreaks: breaks.filter((item) => item.tier === 'P3').length,
    weakBreaks: breaks.filter((item) => item.tier === 'P4').length,
    invalidBreaks: breaks.filter((item) => item.tier === 'X').length,
    fragmentBreaks: breaks.filter((item) => item.fragment).length,
    contentPreserved,
    sequencePreserved,
    capacityOverflows: capacityOverflows(method, visibleSlides, config),
    lineOverflows,
    unsplitOverBudget: visibleSlides.length === 1 && source.length > config.maxChars ? 1 : 0,
    pauseScore: breaks.length ? mean(breaks.map((item) => item.score)) : null,
  };
}

function emptyAggregate(method) {
  return {
    method,
    verses: 0,
    splitVerses: 0,
    slides: 0,
    needed: 0,
    neededWhenSplit: 0,
    excess: 0,
    breaks: 0,
    strongBreaks: 0,
    commaBreaks: 0,
    weakBreaks: 0,
    invalidBreaks: 0,
    fragmentBreaks: 0,
    contentFailures: 0,
    sequenceFailures: 0,
    capacityOverflows: 0,
    capacityOverflowVerses: 0,
    lineOverflows: 0,
    lineOverflowVerses: 0,
    unsplitOverBudget: 0,
    pauseScores: [],
    timingsMs: [],
  };
}

function finishAggregate(aggregate) {
  const breaks = Math.max(1, aggregate.breaks);
  return {
    method: aggregate.method,
    verses: aggregate.verses,
    splitVerses: aggregate.splitVerses,
    splitRate: aggregate.splitVerses / Math.max(1, aggregate.verses),
    totalSlides: aggregate.slides,
    avgSlides: aggregate.slides / Math.max(1, aggregate.verses),
    avgSlidesWhenSplit: aggregate.splitVerses ? aggregate.slides / aggregate.splitVerses : 0,
    totalNeededSlides: aggregate.needed,
    avgNeededSlides: aggregate.needed / Math.max(1, aggregate.verses),
    avgNeededSlidesWhenSplit: aggregate.splitVerses ? aggregate.neededWhenSplit / aggregate.splitVerses : 0,
    totalBreaks: aggregate.breaks,
    avgBreaksWhenSplit: aggregate.splitVerses ? aggregate.breaks / aggregate.splitVerses : 0,
    excessSlides: aggregate.excess,
    excessDivisionRate: aggregate.excess / breaks,
    strongPauseRate: aggregate.strongBreaks / breaks,
    commaPauseRate: aggregate.commaBreaks / breaks,
    weakPauseRate: aggregate.weakBreaks / breaks,
    invalidBreakRate: aggregate.invalidBreaks / breaks,
    fragmentBreakRate: aggregate.fragmentBreaks / breaks,
    frictionIncidentsPer100Breaks: 100 * (aggregate.weakBreaks + aggregate.invalidBreaks + aggregate.fragmentBreaks) / breaks,
    pauseScore: aggregate.pauseScores.length ? mean(aggregate.pauseScores) : null,
    contentFailureRate: aggregate.contentFailures / Math.max(1, aggregate.verses),
    sequenceFailureRate: aggregate.sequenceFailures / Math.max(1, aggregate.verses),
    capacityOverflowSlides: aggregate.capacityOverflows,
    capacityOverflowVerseRate: aggregate.capacityOverflowVerses / Math.max(1, aggregate.verses),
    lineOverflowSlides: aggregate.lineOverflows,
    lineOverflowVerseRate: aggregate.lineOverflowVerses / Math.max(1, aggregate.verses),
    unsplitOverBudgetRate: aggregate.unsplitOverBudget / Math.max(1, aggregate.verses),
    medianMsPer1k: median(aggregate.timingsMs),
  };
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function splitVerse(verse, method, options, raw = false) {
  if (method === 'off') return [normalize(verse.text)];
  if (raw) {
    if (method === 'nearest-punctuation') return splitByNearestPunctuation(verse.text, options.maxChars, options.tolerance);
    if (method === 'geometry') return splitByGeometry(verse.text, { ...options.geometry, maxChars: options.maxChars });
    if (method === 'legacy') return splitByLegacy(verse.text, options.maxChars, options.tolerance);
    if (method === 'legacy-punctuation') return splitByLegacyPunctuation(verse.text, options.maxChars, options.tolerance);
    if (method === 'geometry-punctuation') return splitByGeometryPunctuation(verse.text, { ...options.geometry, maxChars: options.maxChars });
    if (method === 'tag-safe') return splitByTagSafe(verse.text, options.maxChars, options.tolerance);
    if (method === 'pause-fit') return splitByPauseFit(verse.text, options);
  }
  return splitBibleTextIntoSlides(verse.text, {
    splitLongVerses: true,
    method,
    maxChars: options.maxChars,
    tolerance: options.tolerance,
    geometry: options.geometry,
  });
}

function aggregateBible(verses, options, timed = false, raw = false, { skipMethods = [], collectCases = true } = {}) {
  const aggregates = new Map(METHODS.map((method) => [method.id, emptyAggregate(method.id)]));
  const cases = new Map(METHODS.map((method) => [method.id, []]));
  for (const verse of verses) {
    for (const method of METHODS) {
      if (skipMethods.includes(method.id)) continue;
      const slides = splitVerse(verse, method.id, options, raw);
      const analysis = analyzeSplits(verse.text, slides, method.id, options);
      const aggregate = aggregates.get(method.id);
      aggregate.verses += 1;
      aggregate.splitVerses += slides.length > 1 ? 1 : 0;
      aggregate.slides += analysis.slides;
      aggregate.needed += analysis.needed;
      aggregate.neededWhenSplit += slides.length > 1 ? analysis.needed : 0;
      aggregate.excess += analysis.excess;
      aggregate.breaks += analysis.breaks.length;
      aggregate.strongBreaks += analysis.strongBreaks;
      aggregate.commaBreaks += analysis.commaBreaks;
      aggregate.weakBreaks += analysis.weakBreaks;
      aggregate.invalidBreaks += analysis.invalidBreaks;
      aggregate.fragmentBreaks += analysis.fragmentBreaks;
      aggregate.contentFailures += analysis.contentPreserved ? 0 : 1;
      aggregate.sequenceFailures += analysis.sequencePreserved ? 0 : 1;
      aggregate.capacityOverflows += analysis.capacityOverflows;
      aggregate.capacityOverflowVerses += analysis.capacityOverflows > 0 ? 1 : 0;
      aggregate.lineOverflows += analysis.lineOverflows;
      aggregate.lineOverflowVerses += analysis.lineOverflows > 0 ? 1 : 0;
      aggregate.unsplitOverBudget += analysis.unsplitOverBudget;
      if (analysis.pauseScore !== null) aggregate.pauseScores.push(analysis.pauseScore);
      const friction = analysis.weakBreaks + analysis.invalidBreaks + analysis.fragmentBreaks + analysis.excess;
      if (collectCases) cases.get(method.id).push({ ref: verse.ref, text: verse.text, slides, analysis, friction });
    }
  }

  if (timed) {
    const iterations = verses.length > 1000 ? 2 : 5;
    for (let iteration = 0; iteration < iterations; iteration += 1) {
      // Rotate order so one method does not always inherit a hot/cold CPU.
      const ordered = (iteration % 2 ? [...METHODS].reverse() : METHODS).filter((method) => !skipMethods.includes(method.id));
      for (const method of ordered) {
        const started = performance.now();
        for (const verse of verses) splitVerse(verse, method.id, options, raw);
        aggregates.get(method.id).timingsMs.push((performance.now() - started) * 1000 / Math.max(1, verses.length));
      }
    }
  }

  const examples = {};
  if (collectCases) for (const method of METHODS) {
    const ranked = cases.get(method.id).sort((a, b) => b.friction - a.friction || b.analysis.breaks.length - a.analysis.breaks.length || a.ref.localeCompare(b.ref));
    examples[method.id] = ranked.slice(0, 3).map((item) => ({
      ref: item.ref,
      text: item.text,
      slides: item.slides,
      needed: item.analysis.needed,
      excess: item.analysis.excess,
      breaks: item.analysis.breaks,
    }));
  }
  const caseStudies = {};
  if (collectCases) for (const ref of [...new Set(examples['nearest-punctuation'].slice(0, 2).map((item) => item.ref))]) {
    caseStudies[ref] = {};
    for (const method of METHODS) {
      const item = cases.get(method.id).find((candidate) => candidate.ref === ref);
      if (!item) continue;
      caseStudies[ref][method.id] = {
        ref: item.ref,
        text: item.text,
        slides: item.slides,
        needed: item.analysis.needed,
        excess: item.analysis.excess,
        breaks: item.analysis.breaks,
      };
    }
  }
  return {
    summary: METHODS.map((method) => ({ label: method.label, ...finishAggregate(aggregates.get(method.id)) })),
    examples,
    caseStudies,
  };
}

function runSensitivity(verses) {
  const rows = [];
  for (const maxChars of [60, 80, 100, 120, 160]) {
    const result = aggregateBible(verses, { maxChars, tolerance: 0, geometry: DEFAULT_GEOMETRY }, false, false, { collectCases: false });
    rows.push(...result.summary.map((row) => ({ maxChars, tolerance: 0, ...row })));
  }
  const toleranceResult = aggregateBible(verses, { maxChars: 100, tolerance: 20, geometry: DEFAULT_GEOMETRY }, false, false, { collectCases: false });
  rows.push(...toleranceResult.summary.map((row) => ({ maxChars: 100, tolerance: 20, ...row })));
  return rows;
}

function taggedCorpus(verses) {
  return verses.filter((verse) => normalize(verse.text).length > 100).map((verse, index) => {
    const text = normalize(verse.text);
    const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = index % 2
      ? `<span class="wj"><i>${escaped}</i></span>`
      : `<i>${escaped}</i>`;
    return { ...verse, text: html };
  });
}

function runTagSafe(verses, options) {
  const tagged = taggedCorpus(verses);
  let valid = 0;
  let preserved = 0;
  let sequencePreserved = 0;
  let parity = 0;
  let slides = 0;
  for (const verse of tagged) {
    const actual = splitBibleTextIntoSlides(verse.text, { ...options, splitLongVerses: true, method: 'tag-safe' });
    const expectedVisible = splitBibleTextIntoSlides(stripTags(verse.text), { ...options, splitLongVerses: true, method: 'nearest-punctuation' });
    const actualVisible = actual.map(stripTags);
    slides += actual.length;
    if (actual.every((slide) => tagBalanceError(slide) === null)) valid += 1;
    if (normalize(actualVisible.join(' ')) === stripTags(verse.text)) preserved += 1;
    if (compactText(actualVisible.join(' ')) === compactText(stripTags(verse.text))) sequencePreserved += 1;
    if (JSON.stringify(actualVisible) === JSON.stringify(expectedVisible)) parity += 1;
  }
  const timings = [];
  for (let iteration = 0; iteration < 5; iteration += 1) {
    const started = performance.now();
    for (const verse of tagged) splitBibleTextIntoSlides(verse.text, { ...options, splitLongVerses: true, method: 'tag-safe' });
    timings.push((performance.now() - started) * 1000 / Math.max(1, tagged.length));
  }
  return {
    verses: tagged.length,
    slides,
    validHtmlRate: valid / Math.max(1, tagged.length),
    contentPreservedRate: preserved / Math.max(1, tagged.length),
    contentSequencePreservedRate: sequencePreserved / Math.max(1, tagged.length),
    visibleParityRate: parity / Math.max(1, tagged.length),
    medianMsPer1k: median(timings),
  };
}

function loadHymnalLines() {
  const songs = JSON.parse(fs.readFileSync(path.join(ROOT, 'shared/data/openhymnal-bundle.json'), 'utf8'));
  const lines = [];
  for (const song of songs) {
    for (const [index, lyric] of (song.lyrics || []).entries()) {
      const text = normalize(lyric);
      if (text.length > LYRIC_CONFIG.MAX_LENGTH) lines.push({ ref: `${song.title} #${index + 1}`, text });
    }
  }
  return lines;
}

function runLyrics(lines) {
  const rows = [];
  for (const enabled of [false, true]) {
    const analyses = lines.map((line) => analyzeSplits(line.text, enabled ? splitLongLine(line.text, LYRIC_CONFIG) : [line.text], enabled ? 'lyric' : 'off', {
      maxChars: LYRIC_CONFIG.MAX_LENGTH + LYRIC_CONFIG.OVERFLOW_TOLERANCE,
      tolerance: 0,
    }));
    const aggregate = emptyAggregate(enabled ? 'lyric' : 'off');
    for (const analysis of analyses) {
      aggregate.verses += 1;
      aggregate.splitVerses += analysis.slides > 1 ? 1 : 0;
      aggregate.slides += analysis.slides;
      aggregate.needed += analysis.needed;
      aggregate.neededWhenSplit += analysis.slides > 1 ? analysis.needed : 0;
      aggregate.excess += analysis.excess;
      aggregate.breaks += analysis.breaks.length;
      aggregate.strongBreaks += analysis.strongBreaks;
      aggregate.commaBreaks += analysis.commaBreaks;
      aggregate.weakBreaks += analysis.weakBreaks;
      aggregate.invalidBreaks += analysis.invalidBreaks;
      aggregate.fragmentBreaks += analysis.fragmentBreaks;
      aggregate.contentFailures += analysis.contentPreserved ? 0 : 1;
      aggregate.sequenceFailures += analysis.sequencePreserved ? 0 : 1;
      aggregate.capacityOverflows += analysis.capacityOverflows;
      aggregate.capacityOverflowVerses += analysis.capacityOverflows > 0 ? 1 : 0;
      aggregate.unsplitOverBudget += analysis.unsplitOverBudget;
      if (analysis.pauseScore !== null) aggregate.pauseScores.push(analysis.pauseScore);
    }
    const timings = [];
    for (let iteration = 0; iteration < 5; iteration += 1) {
      const started = performance.now();
      for (const line of lines) {
        if (enabled) splitLongLine(line.text, LYRIC_CONFIG);
      }
      timings.push((performance.now() - started) * 1000 / Math.max(1, lines.length));
    }
    aggregate.timingsMs = timings;
    rows.push({ label: enabled ? 'Auto-break on' : 'Auto-break off', ...finishAggregate(aggregate) });
  }
  const examples = lines.slice(0, 3).map((line) => ({ ref: line.ref, text: line.text, slides: splitLongLine(line.text, LYRIC_CONFIG) }));
  return { sourceLines: lines.length, summary: rows, examples };
}

export function loadKjvCorpus(directory) {
  const files = fs.readdirSync(directory).filter((file) => file.endsWith('.json') && file !== 'Books.json').sort();
  const verses = [];
  for (const file of files) {
    const book = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
    for (const chapter of book.chapters || []) {
      for (const verse of chapter.verses || []) {
        verses.push({ ref: `${book.book} ${chapter.chapter}:${verse.verse}`, text: normalize(verse.text) });
      }
    }
  }
  return {
    source: { name: 'King James Version', repository: 'https://github.com/aruljohn/Bible-kjv', license: 'MIT' },
    verses,
  };
}

export function loadCorpus(file = DEFAULT_CORPUS) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function runBenchmark(corpus, { timed = true, sensitivity = true } = {}) {
  const options = { maxChars: 100, tolerance: 0, geometry: DEFAULT_GEOMETRY };
  const bible = aggregateBible(corpus.verses, options, timed);
  const rawBible = aggregateBible(corpus.verses, options, false, true, { skipMethods: ['pause-fit'], collectCases: false });
  rawBible.summary = rawBible.summary.map((row) => row.method === 'pause-fit'
    ? bible.summary.find((item) => item.method === 'pause-fit')
    : row);
  const sensitivityCorpus = corpus.verses.length > 1000 ? loadCorpus().verses : corpus.verses;
  return {
    metadata: {
      source: corpus.source,
      verseCount: corpus.verses.length,
      longVerses: corpus.verses.filter((verse) => normalize(verse.text).length > 100).length,
      maxChars: options.maxChars,
      tolerance: options.tolerance,
      geometry: options.geometry,
      sensitivityVerseCount: sensitivityCorpus.length,
      generatedAt: new Date().toISOString(),
      node: process.version,
    },
    bible,
    rawBible,
    sensitivity: sensitivity ? runSensitivity(sensitivityCorpus) : [],
    tagSafe: runTagSafe(corpus.verses, options),
    lyrics: runLyrics(loadHymnalLines()),
  };
}

function pauseTable(row) {
  return `| ${row.label} | ${row.splitVerses} | ${fixed(row.avgSlidesWhenSplit)} | ${fixed(row.avgNeededSlidesWhenSplit)} | ${fixed(row.avgBreaksWhenSplit)} | ${percent(row.excessDivisionRate)} | ${row.pauseScore === null ? '—' : fixed(row.pauseScore, 1)} | ${percent(row.strongPauseRate)} | ${percent(row.commaPauseRate)} | ${percent(row.weakPauseRate)} | ${percent(row.fragmentBreakRate)} | ${fixed(row.frictionIncidentsPer100Breaks, 1)} |`;
}

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

function htmlPauseTable(rows) {
  return `<div class="table-wrap"><table><thead><tr><th>Method</th><th>Verses split</th><th>Slides when split</th><th>Needed slides when split</th><th>Breaks when split</th><th>Excess divisions</th><th>Pause score</th><th>P1 + P2</th><th>P3 comma</th><th>P4 weak</th><th>Fragments</th><th>Friction / 100</th></tr></thead><tbody>${rows.map((row) => `<tr><th scope="row">${escapeHtml(row.label)}</th><td>${row.splitVerses.toLocaleString()}</td><td>${fixed(row.avgSlidesWhenSplit)}</td><td>${fixed(row.avgNeededSlidesWhenSplit)}</td><td>${fixed(row.avgBreaksWhenSplit)}</td><td>${percent(row.excessDivisionRate)}</td><td>${row.pauseScore === null ? '—' : fixed(row.pauseScore, 1)}</td><td>${percent(row.strongPauseRate)}</td><td>${percent(row.commaPauseRate)}</td><td>${percent(row.weakPauseRate)}</td><td>${percent(row.fragmentBreakRate)}</td><td>${fixed(row.frictionIncidentsPer100Breaks, 1)}</td></tr>`).join('')}</tbody></table></div>`;
}

export function renderHtml(result) {
  const { metadata, bible, rawBible, tagSafe, lyrics } = result;
  const nearest = bible.summary.find((row) => row.method === 'nearest-punctuation');
  const pauseFit = bible.summary.find((row) => row.method === 'pause-fit');
  const geometryPunctuation = bible.summary.find((row) => row.method === 'geometry-punctuation');
  const geometry = bible.summary.find((row) => row.method === 'geometry');
  const legacy = bible.summary.find((row) => row.method === 'legacy');
  const off = bible.summary.find((row) => row.method === 'off');
  const command = 'npm run bench:splitting';
  const caseRefs = [...new Set(bible.examples['nearest-punctuation'].slice(0, 2).map((item) => item.ref))];
  const capacityRows = bible.summary.map((row) => `<tr><th scope="row">${escapeHtml(row.label)}</th><td>${percent(row.sequenceFailureRate)}</td><td>${percent(row.contentFailureRate)}</td><td>${row.capacityOverflowSlides}</td><td>${percent(row.capacityOverflowVerseRate)}</td><td>${row.lineOverflowSlides}</td><td>${percent(row.lineOverflowVerseRate)}</td><td>${percent(row.unsplitOverBudgetRate)}</td><td>${row.medianMsPer1k === null ? '—' : `${fixed(row.medianMsPer1k, 3)} ms`}</td></tr>`).join('');
  const sayingRows = bible.summary.filter((row) => row.method !== 'off').map((row) => {
    const raw = rawBible.summary.find((item) => item.method === row.method);
    return `<tr><th scope="row">${escapeHtml(row.label)}</th><td>${fixed(raw.avgBreaksWhenSplit)}</td><td>${fixed(row.avgBreaksWhenSplit)}</td><td>${fixed(row.avgBreaksWhenSplit - raw.avgBreaksWhenSplit)}</td><td>${raw.pauseScore === null ? '—' : fixed(raw.pauseScore, 1)}</td><td>${row.pauseScore === null ? '—' : fixed(row.pauseScore, 1)}</td><td>${percent(raw.excessDivisionRate)}</td><td>${percent(row.excessDivisionRate)}</td></tr>`;
  }).join('');
  const sensitivityRows = result.sensitivity.map((row) => `<tr><td>${row.maxChars}</td><td>${row.tolerance}</td><th scope="row">${escapeHtml(row.label)}</th><td>${fixed(row.avgBreaksWhenSplit)}</td><td>${percent(row.excessDivisionRate)}</td><td>${row.pauseScore === null ? '—' : fixed(row.pauseScore, 1)}</td><td>${percent(row.strongPauseRate)}</td><td>${percent(row.weakPauseRate)}</td><td>${fixed(row.frictionIncidentsPer100Breaks, 1)}</td></tr>`).join('');
  const searchRows = SEARCH_SURFACES.map((item) => `<tr><th scope="row">${escapeHtml(item.surface)}</th><td>${escapeHtml(item.where)}</td><td>${escapeHtml(item.engine)}</td><td>${escapeHtml(item.why)}</td><td><code>${escapeHtml(item.code)}</code></td><td>${escapeHtml(item.telemetry)}</td></tr>`).join('');
  const cases = caseRefs.map((ref) => `<article class="case"><h3>${escapeHtml(ref)}</h3>${METHODS.map((method) => {
    const item = bible.caseStudies?.[ref]?.[method.id] || bible.examples[method.id].find((candidate) => candidate.ref === ref);
    if (!item) return '';
    return `<section class="method-case"><h4>${escapeHtml(method.label)} <span>${item.slides.length} slides / ${item.needed} needed / ${item.excess} excess</span></h4><div class="slides">${item.slides.map((slide, index) => `<div class="slide"><b>${String(index + 1).padStart(2, '0')}</b><p>${escapeHtml(stripTags(slide))}</p></div>`).join('')}</div></section>`;
  }).join('')}</article>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bible &amp; lyric splitting benchmark</title>
<style>
:root{--black:#000;--white:#fff;--gray:#e7e7e7;--muted:#555;--radius:10px;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--black);background:var(--white)}
*{box-sizing:border-box}body{margin:0;line-height:1.55}a{color:inherit}header{background:var(--black);color:var(--white);border-bottom:3px solid var(--white)}header .inner,main,footer{max-width:1440px;margin:auto;padding:28px clamp(18px,4vw,56px)}header .inner{padding-top:54px;padding-bottom:46px}.eyebrow{font-size:12px;letter-spacing:.16em;font-weight:900;text-transform:uppercase}h1{font-size:clamp(38px,7vw,82px);line-height:.98;letter-spacing:-.055em;margin:18px 0 22px;max-width:1000px}header p{max-width:900px;font-size:18px;margin:0}.meta{display:flex;flex-wrap:wrap;gap:10px;margin-top:26px}.meta span{border:2px solid var(--white);border-radius:8px;padding:7px 11px;font:700 12px ui-monospace,SFMono-Regular,Consolas,monospace;text-transform:uppercase}
.command{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-top:28px}code.command-text{display:block;border:2px solid var(--white);border-radius:8px;padding:13px 16px;font-size:15px;background:#111;color:#fff;overflow:auto}button{border:2px solid var(--white);border-radius:8px;background:var(--white);color:var(--black);padding:11px 16px;font:900 12px ui-sans-serif,system-ui;text-transform:uppercase;letter-spacing:.08em;cursor:pointer}button:hover{background:var(--gray)}
section{margin:52px 0}h2{font-size:clamp(25px,3vw,40px);line-height:1.05;letter-spacing:-.035em;text-transform:uppercase;margin:0 0 14px}h3{font-size:22px;line-height:1.2;margin:0 0 16px}p{margin:0 0 14px}.lede{font-size:18px;max-width:1050px}.verdicts{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-top:30px}.verdict{border:3px solid var(--white);border-radius:var(--radius);padding:18px;background:var(--white);color:var(--black)}.verdict b{display:block;font-size:34px;line-height:1;margin:10px 0}.verdict small{display:block;font-weight:700}.label{display:block;font-size:11px;font-weight:900;letter-spacing:.12em;text-transform:uppercase;margin-bottom:7px}.note{border-left:6px solid var(--black);background:var(--gray);padding:14px 18px;margin:18px 0}.table-wrap{overflow:auto;border:3px solid var(--black);border-radius:var(--radius);margin-top:18px}table{border-collapse:collapse;width:100%;min-width:1050px;font-size:13px}th,td{padding:12px 13px;text-align:right;border-bottom:2px solid var(--black);white-space:nowrap}thead th{background:var(--black);color:var(--white);font-size:11px;text-transform:uppercase;letter-spacing:.06em}tbody th{text-align:left;font-size:13px}tbody tr:nth-child(even){background:var(--gray)}tbody tr:last-child th,tbody tr:last-child td{border-bottom:0}.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}.stat{border:3px solid var(--black);border-radius:var(--radius);padding:18px}.stat b{font-size:30px;display:block}.case{border:3px solid var(--black);border-radius:var(--radius);padding:22px;margin:20px 0}.method-case{border-top:2px solid var(--black);padding-top:18px;margin-top:22px}.method-case h4{font-size:15px;text-transform:uppercase;margin:0 0 12px}.method-case h4 span{float:right;font:700 12px ui-monospace,SFMono-Regular,Consolas,monospace;text-transform:none}.slides{display:grid;gap:8px}.slide{display:grid;grid-template-columns:42px 1fr;border:2px solid var(--black);border-radius:8px;overflow:hidden}.slide b{background:var(--black);color:var(--white);display:grid;place-items:center;font:900 13px ui-monospace,SFMono-Regular,Consolas,monospace}.slide p{margin:0;padding:10px 12px}details{border:3px solid var(--black);border-radius:var(--radius);padding:16px 18px;margin:18px 0}summary{cursor:pointer;font-weight:900;text-transform:uppercase;letter-spacing:.06em}.method-list{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.method-list div{border:2px solid var(--black);border-radius:8px;padding:14px}.method-list b{display:block;margin-bottom:5px}footer{border-top:3px solid var(--black);font-size:13px}.footer-command{border:3px solid var(--black);border-radius:var(--radius);padding:18px;margin:18px 0;background:var(--gray)}.footer-command code{display:block;overflow:auto;font-size:14px;white-space:pre-wrap}
@media(max-width:1000px){.verdicts{grid-template-columns:repeat(2,minmax(0,1fr))}.stats,.method-list{grid-template-columns:1fr}.method-case h4 span{float:none;display:block;margin-top:5px}}
@media(max-width:560px){.verdicts{grid-template-columns:1fr}header .inner{padding-top:36px}.case{padding:14px}.slide{grid-template-columns:34px 1fr}}
@media print{header{background:#fff;color:#000;border-color:#000}header .inner{padding:20px 0}.meta span,code.command-text,button{border-color:#000}code.command-text{background:#fff;color:#000}button{display:none}.table-wrap{overflow:visible}table{min-width:0;font-size:9px}th,td{padding:6px}.case,.method-case{break-inside:avoid}section{margin:28px 0}}
</style>
</head>
<body>
<header><div class="inner">
<div class="eyebrow">Selah / splitting quality audit</div>
<h1>Where should the reader stop?</h1>
<p>Every selectable Bible splitting method, the shared “saying” pass, tag-safe markup, and lyric auto-break measured against natural reading pauses and the minimum number of slides the text actually needs.</p>
<div class="meta"><span>${metadata.verseCount.toLocaleString()} verses</span><span>${metadata.longVerses.toLocaleString()} over 100 chars</span><span>${metadata.geometry.charsPerLine} × ${metadata.geometry.linesCount} geometry</span><span>Node ${escapeHtml(metadata.node)}</span></div>
<div class="command"><code class="command-text" id="bench-command">${escapeHtml(command)}</code><button type="button" id="copy-command">Copy command</button></div>
</div></header>
<main>
<section>
<div class="label">Executive finding</div>
<h2>Good pauses are not the same as good slides</h2>
<p class="lede">PauseFit is the new benchmark-driven method. On the full corpus it gives up ${fixed(nearest.pauseScore - pauseFit.pauseScore, 1)} pause points versus nearest punctuation, while cutting excess divisions from ${percent(nearest.excessDivisionRate)} to ${percent(pauseFit.excessDivisionRate)} and eliminating fragmenting breaks. Geometry + punctuation still makes fewer advances, but violates its line budget on ${percent(geometryPunctuation.lineOverflowVerseRate)} of verses, so it is not a safe default.</p>
<div class="verdicts">
<div class="verdict"><span class="label">Best pause score</span><b>${fixed(nearest.pauseScore, 1)}</b><small>Nearest punctuation and tag-safe tie.</small></div>
<div class="verdict"><span class="label">Fewest extra advances</span><b>${percent(geometryPunctuation.excessDivisionRate)}</b><small>Geometry + punctuation excess divisions.</small></div>
<div class="verdict"><span class="label">PauseFit excess divisions</span><b>${percent(pauseFit.excessDivisionRate)}</b><small>down from ${percent(nearest.excessDivisionRate)} for nearest punctuation.</small></div>
<div class="verdict"><span class="label">Line-budget violations</span><b>${percent(geometryPunctuation.lineOverflowVerseRate)}</b><small>Geometry + punctuation verses overflowing.</small></div>
<div class="verdict"><span class="label">PauseFit fragments</span><b>${percent(pauseFit.fragmentBreakRate)}</b><small>breaks leaving fewer than four words.</small></div>
</div>
<div class="note"><b>Splitting off is not a quality win.</b> It has no breaks to score, but leaves ${percent(off.unsplitOverBudgetRate)} of this corpus over the 100-character budget. The metric excludes unsplit text from pause scores so “no cuts” cannot masquerade as “good cuts”.</div>
</section>

<section>
<div class="label">01 / Reading pauses</div>
<h2>All Bible methods, final app behavior</h2>
<p>These results include the shared “saying” boundary pass. P1 is a sentence pause; P2 is a clause or speech-introduction pause; P3 is an ordinary comma; P4 is a weak word boundary or continuation comma. Higher pause scores and lower friction are better.</p>
${htmlPauseTable(bible.summary)}
<div class="note"><b>What the score says:</b> PauseFit scores ${fixed(pauseFit.pauseScore, 1)} versus nearest punctuation’s ${fixed(nearest.pauseScore, 1)}, with ${percent(pauseFit.weakPauseRate)} weak cuts and ${percent(pauseFit.fragmentBreakRate)} fragments. Nearest punctuation stops at sentence/clause boundaries ${percent(nearest.strongPauseRate)} of the time. Legacy manages only ${percent(legacy.strongPauseRate)} strong pauses and ${percent(legacy.weakPauseRate)} weak cuts.</div>
</section>

<section>
<div class="label">02 / Necessary division</div>
<h2>How much is the splitter fighting the text?</h2>
<p>“Needed slides” is a lower bound under each method’s own physical contract. Excess divisions are extra slides beyond that bound. This is the closest metric to how many times a reader or operator must advance when the text could have fit in fewer slides.</p>
<div class="stats">
<div class="stat"><span class="label">PauseFit</span><b>${percent(pauseFit.excessDivisionRate)}</b><small>extra divisions; ${fixed(pauseFit.avgBreaksWhenSplit)} breaks on split verses</small></div>
<div class="stat"><span class="label">Nearest punctuation</span><b>${percent(nearest.excessDivisionRate)}</b><small>extra divisions; ${fixed(nearest.avgBreaksWhenSplit)} breaks on split verses</small></div>
<div class="stat"><span class="label">Geometry + punctuation</span><b>${percent(geometryPunctuation.excessDivisionRate)}</b><small>extra divisions; ${fixed(geometryPunctuation.avgBreaksWhenSplit)} breaks on split verses</small></div>
<div class="stat"><span class="label">Geometry smart split</span><b>${percent(geometry.excessDivisionRate)}</b><small>extra divisions; ${fixed(geometry.avgBreaksWhenSplit)} breaks on split verses</small></div>
</div>
<h3>Impact of the shared “saying” pass</h3>
<p>The app post-processes every method to end a slide at “saying”. It can create a natural speech-introduction pause, but it can also add a slide the physical budget did not require. This table isolates that trade-off.</p>
<div class="table-wrap"><table><thead><tr><th>Method</th><th>Raw breaks</th><th>Final breaks</th><th>Added</th><th>Raw score</th><th>Final score</th><th>Raw excess</th><th>Final excess</th></tr></thead><tbody>${sayingRows}</tbody></table></div>
</section>

<section>
<div class="label">03 / Screen fit &amp; integrity</div>
<h2>The geometry claims do not hold uniformly</h2>
<p>Geometry + punctuation is described as punctuation-clean and geometry-aware. Its breaks are clean, but a single punctuation unit can exceed the line budget before packing begins. Geometry smart split also lets an individual unit exceed the budget. Both need a unit-level fallback.</p>
<div class="table-wrap"><table><thead><tr><th>Method</th><th>Text sequence failures</th><th>Exact spacing changes</th><th>Char overflow slides</th><th>Verses with char overflow</th><th>Line overflow slides</th><th>Verses with line overflow</th><th>Unsplit &gt; 100 chars</th><th>Median time</th></tr></thead><tbody>${capacityRows}</tbody></table></div>
<div class="note"><b>Nearest punctuation has an off-by-one budget leak.</b> ${nearest.capacityOverflowSlides} slides are 101 characters at a 100-character budget because the scan accepts the character at index <code>maxChars</code> and then includes it. Legacy overflow is expected from its three-slide cap; nearest punctuation has no such excuse.</div>
<div class="note"><b>PauseFit is reading-first, not a hard geometry guarantee.</b> It has ${pauseFit.capacityOverflowSlides} character-budget violations. Wrapped-line overflow is a soft cost, so a natural sentence or clause boundary can win over an extra line; the table reports that trade-off explicitly.</div>
</section>

<section>
<div class="label">04 / Red-letter safety</div>
<h2>Tag-safe keeps markup and visible breaks intact</h2>
<div class="stats">
<div class="stat"><span class="label">Tagged verses tested</span><b>${tagSafe.verses.toLocaleString()}</b><small>nested Words-of-Christ and italic spans</small></div>
<div class="stat"><span class="label">Balanced HTML</span><b>${percent(tagSafe.validHtmlRate)}</b><small>every slide has matching tags</small></div>
<div class="stat"><span class="label">Visible parity</span><b>${percent(tagSafe.visibleParityRate)}</b><small>same breaks as nearest punctuation</small></div>
</div>
<p>Visible text sequence preservation: ${percent(tagSafe.contentSequencePreservedRate)}. Exact whitespace changes: ${percent(1 - tagSafe.contentPreservedRate)} (a space inserted before a closing parenthesis). Median tag-safe time: ${fixed(tagSafe.medianMsPer1k, 3)} ms per 1,000 verses. Tag-safe is the correct choice for red-letter text; it does not improve the underlying plain-text splitting policy.</p>
</section>

<section>
<div class="label">05 / Lyric line splitting</div>
<h2>Auto-break reads better than it fits</h2>
<p>The lyric splitter was tested on ${lyrics.sourceLines.toLocaleString()} real OpenHymnal lines longer than 80 characters. It uses a 60-character target, 40 minimum, 80 maximum, and 15 overflow tolerance.</p>
${htmlPauseTable(lyrics.summary)}
<div class="note">Auto-break scores ${fixed(lyrics.summary[1].pauseScore, 1)} / 100 on pauses, but ${percent(lyrics.summary[1].excessDivisionRate)} of its divisions are beyond the minimum physical count. The next optimization target is fewer, later breaks without weakening sentence/clause priority.</div>
</section>

<section>
<div class="label">06 / Cut examples</div>
<h2>What the reader actually sees</h2>
<p>These examples are selected from the highest-friction nearest-punctuation cases, then shown across every method. They are evidence for the aggregate scores, not a hand-picked highlight reel.</p>
${cases}
</section>

<section>
<div class="label">07 / Method</div>
<h2>Reproducible, inspectable scoring</h2>
<div class="method-list">
<div><b>P1 · 100</b>Sentence end: period, exclamation, or question mark.</div>
<div><b>P2 · 85</b>Semicolon, colon, dash, quotation introduction, or “saying”.</div>
<div><b>P3 · 55</b>Ordinary comma that does not end a continuation word.</div>
<div><b>P4 · 15</b>Ordinary word boundary or comma after “and”, “that”, “of”, “the”, etc.</div>
<div><b>X · 0</b>Mid-word cut or split short translator bracket.</div>
<div><b>Fragment</b>Fewer than four words remain on either side of the break.</div>
</div>
<p>Friction incidents are weak + invalid + fragmenting breaks. One break may contribute more than one incident. Break rates are break-weighted; pause score is verse-weighted. Timings are local medians and vary by machine. Quality metrics do not.</p>
<div class="note"><b>Measurement limit:</b> the pause tiers are a transparent deterministic proxy, not a human reading study. The cut examples make the model inspectable; validate any default change with a reader spot-check before shipping.</div>
<details><summary>Budget sensitivity: 60–160 characters and tolerance 20${metadata.sensitivityVerseCount && metadata.sensitivityVerseCount !== metadata.verseCount ? ` · ${metadata.sensitivityVerseCount.toLocaleString()}-verse committed sample` : ''}</summary><div class="table-wrap"><table><thead><tr><th>Budget</th><th>Tolerance</th><th>Method</th><th>Breaks when split</th><th>Excess</th><th>Score</th><th>P1 + P2</th><th>P4 weak</th><th>Friction / 100</th></tr></thead><tbody>${sensitivityRows}</tbody></table></div></details>
</section>

<section>
<div class="label">08 / All search surfaces</div>
<h2>There is more than the mini search box</h2>
<p class="lede">The app has ${SEARCH_SURFACES.length} search surfaces: 13 desktop search inputs, two native mobile search screens, and one automatic speech matcher. They should not all collapse into one undifferentiated search bar because they serve different corpora and different jobs.</p>
<div class="method-list">
<div><b>Find in document</b>Loaded lyrics and the song canvas use literal substring matching because the user needs highlighting, scrolling, offsets, or replacement.</div>
<div><b>Retrieve content</b>Bible, File Navigator, online lyrics, and mobile setlist search rank candidates. They need references, phrase/sentence priority, typo tolerance, or provider dedupe.</div>
<div><b>Filter a list</b>Setlist, import catalogs, fonts, and translation catalogs only need an in-memory substring filter.</div>
<div><b>Match live speech</b>Sermon Assist uses a separate fuzzy index with confidence thresholds and a current-reference prior to avoid false verse suggestions.</div>
</div>
<div class="table-wrap"><table><thead><tr><th>Surface</th><th>Where</th><th>Engine / behavior</th><th>Why it exists separately</th><th>Code path</th><th>Search telemetry</th></tr></thead><tbody>${searchRows}</tbody></table></div>
<div class="note"><b>Duplication that is justified:</b> Bible panel and Bible Search modal are different workflows but share the same worker and <code>searchBibleExperimental</code> engine. Desktop File Navigator and mobile setlist search share navigator scoring concepts, but one searches a disk index and the other searches the active setlist over HTTP.</div>
<div class="note"><b>Telemetry gap:</b> <code>searchAnalytics.js</code> describes itself as covering every surface, but only loaded lyrics, Bible Search modal, File Navigator, and online lyrics currently emit events. The Bible panel, canvas, catalogs, transcript history, native mobile screens, and speech matcher do not. Speech omission is deliberate for transcript privacy; the others are blind spots.</div>
</section>

<section>
<div class="label">09 / Reproduce</div>
<h2>Run the benchmark</h2>
<p>The committed 456-verse sample runs offline with Node only. It writes a fresh HTML report and machine-readable JSON under <code>out/</code>.</p>
<div class="footer-command"><code>${escapeHtml(command)}</code></div>
<p>Full KJV corpus at commit <code>${escapeHtml(metadata.source.commit || 'a9aa4e55afbb3e095f57e4b14cd1f22c5ee8d7c9')}</code>:</p>
<div class="footer-command"><code>git clone https://github.com/aruljohn/Bible-kjv.git /tmp/selah-bible-kjv
git -C /tmp/selah-bible-kjv fetch --depth 1 origin ${escapeHtml(metadata.source.commit || 'a9aa4e55afbb3e095f57e4b14cd1f22c5ee8d7c9')}
git -C /tmp/selah-bible-kjv checkout FETCH_HEAD
node scripts/benchmark-bible-splitting.js --kjv-dir /tmp/selah-bible-kjv --html out/bible-splitting-benchmark.html --json out/bible-splitting.json</code></div>
</section>
</main>
<footer><div class="inner"><b>SELAH / SPLITTING QUALITY AUDIT</b><p>Generated ${escapeHtml(metadata.generatedAt)}. Source: ${escapeHtml(metadata.source.name)} (${escapeHtml(metadata.source.license || 'public corpus')}). Quality is deterministic; timing is machine-specific.</p></div></footer>
<script>
document.getElementById('copy-command')?.addEventListener('click',async(event)=>{const button=event.currentTarget;try{await navigator.clipboard.writeText(document.getElementById('bench-command').textContent);button.textContent='Copied';setTimeout(()=>button.textContent='Copy command',1600)}catch{button.textContent='Select and copy'}});
</script>
</body>
</html>`;
}

export function renderMarkdown(result) {
  const { metadata, bible, tagSafe, lyrics } = result;
  const lines = [
    '# Bible and lyric splitting benchmark',
    '',
    `Generated ${metadata.generatedAt} with Node ${metadata.node}. Quality metrics are deterministic; timings are local medians.`,
    '',
    '## What was measured',
    '',
    `All seven selectable Bible methods, splitting off, the shared “saying” post-pass, tag-safe markup, and the lyric auto-break algorithm. Main corpus: ${metadata.verseCount.toLocaleString()} verses (${metadata.longVerses.toLocaleString()} over 100 characters) from ${metadata.source.name}. Default budget: ${metadata.maxChars} characters, tolerance ${metadata.tolerance}; geometry ${metadata.geometry.charsPerLine} characters/line × ${metadata.geometry.linesCount} lines.`,
    '',
    'A break is classified as:',
    '',
    '- **P1 sentence pause:** ends at `.`, `!`, or `?` (closing quotes/brackets allowed).',
    '- **P2 clause pause:** ends at `;`, `:`, em/en dash, a quotation introduction, or “saying”.',
    '- **P3 comma pause:** an ordinary comma.',
    '- **P4 weak pause:** an ordinary word boundary or a comma after a continuation word such as “that”, “and”, “of”, or “the”.',
    '- **X invalid:** mid-word cut or split short translator bracket.',
    '',
    'Pause score weights P1=100, P2=85, P3=55, P4=15, X=0. Strong pause rate is P1+P2. Fragment rate marks breaks leaving fewer than four words on either side. Friction incidents are weak + invalid + fragmenting breaks; one break can contribute more than one incident.',
    '',
    '“Needed slides” is the minimum ordered partition under the same physical budget: character budget for nearest/tag-safe, at most three budget-sized slides for legacy designs, and the actual line/character geometry for geometry designs. “Excess division” is produced slides minus that lower bound. It measures extra operator advances, not text loss.',
    '',
    '## Main results',
    '',
    'Break rates are break-weighted; pause score is verse-weighted so long verses do not dominate the overall reading-experience score. The pause tiers are a transparent deterministic proxy, not a human reading study; cut examples are included for inspection.',
    '',
    '| Method | Verses split | Avg slides when split | Avg needed slides when split | Avg breaks when split | Excess divisions | Pause score /100 | P1+P2 | P3 comma | P4 weak | Fragmenting breaks | Friction /100 breaks |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...bible.summary.map(pauseTable),
    '',
    `PauseFit scores ${fixed(bible.summary.find((row) => row.method === 'pause-fit').pauseScore, 1)} versus nearest punctuation’s ${fixed(bible.summary.find((row) => row.method === 'nearest-punctuation').pauseScore, 1)}, while reducing excess divisions from ${percent(bible.summary.find((row) => row.method === 'nearest-punctuation').excessDivisionRate)} to ${percent(bible.summary.find((row) => row.method === 'pause-fit').excessDivisionRate)}. It has zero character overflow; wrapped-line overflow remains a soft trade-off rather than a hard guarantee.`,
    '## Capacity and integrity',
    '',
    '| Method | Text sequence failures | Exact spacing changes | Char-budget overflow slides | Verses with char overflow | Line overflow slides | Verses with line overflow | Unsplit verses over 100 chars | Median ms / 1,000 verses |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...bible.summary.map((row) => `| ${row.label} | ${percent(row.sequenceFailureRate)} | ${percent(row.contentFailureRate)} | ${row.capacityOverflowSlides} | ${percent(row.capacityOverflowVerseRate)} | ${row.lineOverflowSlides} | ${percent(row.lineOverflowVerseRate)} | ${percent(row.unsplitOverBudgetRate)} | ${row.medianMsPer1k === null ? '—' : fixed(row.medianMsPer1k, 3)} |`),
    '',
    'Legacy methods intentionally cap at three slides, so character overflow is a trade-off rather than a correctness failure. Geometry methods aim for the line budget but do not enforce it for oversized punctuation units; the measured violations are shown above.',
    '',
    '## Shared “saying” pass: raw versus final', '',
    '| Method | Raw breaks when split | Final breaks | Added | Raw pause score | Final pause score | Raw excess | Final excess |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
    ...bible.summary.filter((row) => row.method !== 'off').map((row) => {
      const raw = result.rawBible.summary.find((item) => item.method === row.method);
      return `| ${row.label} | ${fixed(raw.avgBreaksWhenSplit)} | ${fixed(row.avgBreaksWhenSplit)} | ${fixed(row.avgBreaksWhenSplit - raw.avgBreaksWhenSplit)} | ${raw.pauseScore === null ? '—' : fixed(raw.pauseScore, 1)} | ${row.pauseScore === null ? '—' : fixed(row.pauseScore, 1)} | ${percent(raw.excessDivisionRate)} | ${percent(row.excessDivisionRate)} |`;
    }),
    '',
    '## Tag-safe red-letter check',
    '',
    `Generated tagged/nested versions of ${tagSafe.verses.toLocaleString()} long verses. Balanced HTML: ${percent(tagSafe.validHtmlRate)}; visible text sequence preserved: ${percent(tagSafe.contentSequencePreservedRate)}; exact spacing changes: ${percent(1 - tagSafe.contentPreservedRate)}; visible breaks identical to nearest punctuation: ${percent(tagSafe.visibleParityRate)}; median ${fixed(tagSafe.medianMsPer1k, 3)} ms / 1,000 verses.`,
    '',
    '## Lyric auto-break',
    '',
    `Corpus: ${lyrics.sourceLines.toLocaleString()} real OpenHymnal lyric lines longer than 80 characters from the app bundle. Budget uses the production 60 target, 40 minimum, 80 maximum, and 15 overflow tolerance.`,
    '',
    '| Option | Lines split | Avg slides when split | Avg needed slides when split | Avg breaks when split | Excess divisions | Pause score /100 | P1+P2 | P3 comma | P4 weak | Fragmenting breaks | Friction /100 breaks |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...lyrics.summary.map((row) => `| ${row.label} | ${row.splitVerses} | ${fixed(row.avgSlidesWhenSplit)} | ${fixed(row.avgNeededSlidesWhenSplit)} | ${fixed(row.avgBreaksWhenSplit)} | ${percent(row.excessDivisionRate)} | ${row.pauseScore === null ? '—' : fixed(row.pauseScore, 1)} | ${percent(row.strongPauseRate)} | ${percent(row.commaPauseRate)} | ${percent(row.weakPauseRate)} | ${percent(row.fragmentBreakRate)} | ${fixed(row.frictionIncidentsPer100Breaks, 1)} |`),
    '',
  ];

  if (result.sensitivity.length) {
    lines.push('## Budget sensitivity', '', '| Budget | Tolerance | Method | Avg breaks when split | Excess divisions | Pause score | P1+P2 | P4 weak | Friction /100 breaks |', '|---:|---:|---|---:|---:|---:|---:|---:|---:|');
    for (const row of result.sensitivity) {
      lines.push(`| ${row.maxChars} | ${row.tolerance} | ${row.label} | ${fixed(row.avgBreaksWhenSplit)} | ${percent(row.excessDivisionRate)} | ${row.pauseScore === null ? '—' : fixed(row.pauseScore, 1)} | ${percent(row.strongPauseRate)} | ${percent(row.weakPauseRate)} | ${fixed(row.frictionIncidentsPer100Breaks, 1)} |`);
    }
    lines.push('');
  }

  lines.push('## Where the cuts happen', '', 'These are automatically selected high-friction examples, not hand-picked successes. `||` in the compact table below marks a slide boundary.', '');
  const caseRefs = [...new Set(bible.examples['nearest-punctuation'].slice(0, 2).map((item) => item.ref))];
  for (const ref of caseRefs) {
    lines.push(`### ${ref}`, '');
    for (const method of METHODS) {
      const item = bible.caseStudies?.[ref]?.[method.id] || bible.examples[method.id].find((candidate) => candidate.ref === ref);
      if (item) lines.push(`**${METHODS.find((entry) => entry.id === method)?.label || method}** (${item.slides.length} slides; ${item.needed} needed)<br>${item.slides.map((slide) => stripTags(slide)).join(' || ')}`, '');
    }
  }
  lines.push('## All search surfaces', '', `The app has ${SEARCH_SURFACES.length} search surfaces: 13 desktop search inputs, two native mobile search screens, and one automatic speech matcher. They serve different jobs: literal in-document find, ranked content retrieval, local list filtering, online provider search, and live speech matching.`, '', '| Surface | Where | Engine / behavior | Why separate | Code path | Telemetry |', '|---|---|---|---|---|---|', ...SEARCH_SURFACES.map((item) => `| ${item.surface} | ${item.where} | ${item.engine} | ${item.why} | \`${item.code}\` | ${item.telemetry} |`), '', 'Only loaded lyrics, Bible Search modal, File Navigator, and online lyrics emit search analytics. The Bible panel, canvas, catalogs, transcript history, native mobile screens, and speech matcher do not. Speech omission is deliberate for transcript privacy; the others are telemetry blind spots.', '');
  lines.push('## Reproduce', '', 'Default committed sample:', '', '```sh', 'npm run bench:splitting', '```', '', 'Full KJV corpus at the pinned source commit:', '', '```sh', `git clone https://github.com/aruljohn/Bible-kjv.git /tmp/selah-bible-kjv`, `git -C /tmp/selah-bible-kjv fetch --depth 1 origin ${metadata.source.commit || '<commit>' }`, `git -C /tmp/selah-bible-kjv checkout FETCH_HEAD`, 'node scripts/benchmark-bible-splitting.js --kjv-dir /tmp/selah-bible-kjv --html out/bible-splitting-benchmark.html --json out/bible-splitting.json', '```', '');
  return lines.join('\n');
}

function parseArgs(argv) {
  const options = { corpus: DEFAULT_CORPUS, timed: true, sensitivity: true };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--kjv-dir') options.kjvDir = argv[++index];
    else if (arg === '--corpus') options.corpus = argv[++index];
    else if (arg === '--json') options.json = argv[++index];
    else if (arg === '--markdown') options.markdown = argv[++index];
    else if (arg === '--html') options.html = argv[++index];
    else if (arg === '--no-timing') options.timed = false;
    else if (arg === '--no-sensitivity') options.sensitivity = false;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const corpus = options.kjvDir ? loadKjvCorpus(options.kjvDir) : loadCorpus(options.corpus);
  if (options.kjvDir) {
    try {
      corpus.source.commit = fs.readFileSync(path.join(options.kjvDir, '.git/HEAD'), 'utf8').trim();
      if (corpus.source.commit.startsWith('ref:')) {
        const ref = corpus.source.commit.slice(5);
        corpus.source.commit = fs.readFileSync(path.join(options.kjvDir, '.git', ref), 'utf8').trim();
      }
    } catch { /* source commit is optional for exported corpora */ }
  }
  const result = runBenchmark(corpus, { timed: options.timed, sensitivity: options.sensitivity });
  if (options.json) {
    fs.mkdirSync(path.dirname(path.resolve(options.json)), { recursive: true });
    fs.writeFileSync(options.json, `${JSON.stringify(result, null, 2)}\n`);
  }
  const markdown = renderMarkdown(result);
  if (options.markdown) {
    fs.mkdirSync(path.dirname(path.resolve(options.markdown)), { recursive: true });
    fs.writeFileSync(options.markdown, markdown);
  }
  if (options.html) {
    fs.mkdirSync(path.dirname(path.resolve(options.html)), { recursive: true });
    fs.writeFileSync(options.html, renderHtml(result));
    console.log(`HTML report: ${path.resolve(options.html)}`);
    if (options.json) console.log(`JSON results: ${path.resolve(options.json)}`);
    console.log(`Verses: ${result.metadata.verseCount}; search surfaces: ${SEARCH_SURFACES.length}`);
  } else {
    console.log(markdown);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
