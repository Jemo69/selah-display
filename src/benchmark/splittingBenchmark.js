/**
 * The Bible splitter benchmark, as a browser-safe module.
 *
 * This is the same measurement the CLI (`scripts/benchmark-splitting.mjs`)
 * runs, with no Node-only imports so the app can execute it too. The CLI
 * imports this file; keeping one implementation means the number a volunteer
 * sees in the app is the number we quote in the report.
 *
 * ## The reader model
 *
 * The benchmark does not ask "is this split algorithm the one I wrote?" It
 * replays a reader: at every slide break it looks at what the reader sees on
 * the last line and the first line, and asks whether they would stop there.
 * A sentence end is free, a clause break is cheap, a bare word gap is ignored,
 * and a dangling "the" or an orphaned closing quote is a fight.
 *
 * The reader model is deliberately NOT imported from `bibleSplitter.js` —
 * only the method list is shared. Sharing the algorithm's own cost model would
 * make the benchmark grade its own homework.
 */

import {
  BIBLE_SPLIT_METHODS as M,
  BIBLE_SPLIT_METHOD_OPTIONS,
  splitBibleTextIntoSlides,
  resolveBibleGeometry,
  estimateLines,
} from '../utils/bibleSplitter.js';

export { M as BIBLE_SPLIT_METHODS };

// ---------------------------------------------------------------------------
// Reader model
// ---------------------------------------------------------------------------
const SENT_RE = /[.!?\u2026]["'\u201d\u2019)\]]*$/;
const CLAUSE_RE = /[,;:\u2014\u2013]["'\u201d\u2019)\]]*$/;
const CLOSE_LEAD_RE = /^["'\u201d\u2019)\]]/;
const OPEN_TAIL_RE = /["'\u201c\u2018([{]$/;

const DANGLING_LEFT = new Set([
  'the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'your', 'his', 'her', 'its', 'our', 'their',
  'thy', 'thine', 'whose', 'which', 'every', 'each', 'any', 'no', 'some', 'all', 'both', 'either', 'neither',
  'another', 'such', 'of', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'to', 'into', 'upon', 'through',
  'over', 'under', 'before', 'after', 'among', 'against', 'unto', 'without', 'within', 'between', 'concerning',
  'according', 'because', 'shall', 'will', 'would', 'should', 'can', 'could', 'may', 'might', 'must', 'have',
  'has', 'had', 'do', 'does', 'did', 'is', 'are', 'was', 'were', 'be', 'being', 'been', 'am', 'and', 'but',
  'or', 'nor', 'yet', 'so', 'if', 'when', 'while', 'as', 'since', 'though', 'although', 'than', 'lest',
  'whether', 'not', 'never', 'very', 'more', 'most', 'also', 'then', 'therefore', 'wherefore', 'behold',
]);
const DEPENDENT_RIGHT = new Set([
  'not', 'never', 'to', 'of', 'and', 'but', 'or', 'nor', 'that', 'which', 'who', 'whom', 'whose', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'shall', 'will', 'would', 'should', 'may', 'might', 'must', 'can',
  'could', 'have', 'has', 'had', 'do', 'does', 'did', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'unto',
  'upon', 'through', 'into', 'as', 'than', 'because', 'if', 'when', 'while', 'though', 'although',
]);
const NAME_PAIRS = new Set([
  'jesus christ', 'christ jesus', 'holy ghost', 'holy spirit', 'lord jesus', 'son of man', 'son of god',
  'god the father', 'king james', 'john the baptist', 'mary magdalene',
]);

function wordsAround(text, idx) {
  const left = text.slice(0, idx).trimEnd();
  const right = text.slice(idx).trimStart();
  const leftWords = left.split(/\s+/).filter(Boolean);
  const rightWords = right.split(/\s+/).filter(Boolean);
  const leftRaw = leftWords.at(-1) || '';
  const rightRaw = rightWords[0] || '';
  return {
    left, right, leftRaw, rightRaw,
    leftWord: leftRaw.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9']+$/g, ''),
    rightWord: rightRaw.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9']+$/g, ''),
    pair: `${leftRaw.toLowerCase().replace(/[^a-z]/g, '')} ${rightRaw.toLowerCase().replace(/[^a-z]/g, '')}`.trim(),
  };
}

export function classifyBoundary(text, idx) {
  const w = wordsAround(text, idx);
  const isSentence = SENT_RE.test(w.left);
  const isClause = !isSentence && CLAUSE_RE.test(w.left);
  const leftChar = text[idx - 1] || '';
  const rightChar = text[idx] || '';
  const midWord = /[A-Za-z0-9]/.test(leftChar) && /[A-Za-z0-9]/.test(rightChar);
  const orphanClose = CLOSE_LEAD_RE.test(w.right);
  const orphanOpen = OPEN_TAIL_RE.test(w.left);
  const bracketDepth = (w.left.match(/\[/g) || []).length - (w.left.match(/\]/g) || []).length;
  const splitBracket = bracketDepth > 0 && w.right.includes(']');
  const functionGap = !isSentence && !isClause && (DANGLING_LEFT.has(w.leftWord) || DEPENDENT_RIGHT.has(w.rightWord));
  const nameGap = !isSentence && !isClause && NAME_PAIRS.has(w.pair);

  let kind;
  if (midWord) kind = 'midWord';
  else if (splitBracket) kind = 'bracket';
  else if (orphanClose || orphanOpen) kind = 'orphan';
  else if (functionGap) kind = 'functionGap';
  else if (nameGap) kind = 'nameGap';
  else if (isSentence) kind = 'sentence';
  else if (isClause) kind = 'clause';
  else kind = 'bare';

  return {
    kind, leftWord: w.leftWord, rightWord: w.rightWord, pair: w.pair,
    leftTail: w.left.slice(-28), rightHead: w.right.slice(0, 28),
  };
}

export function qualityCost(c) {
  switch (c.kind) {
    case 'sentence': return 0;
    case 'clause': return 1;
    case 'bare': return 8;
    case 'nameGap': return 10;
    case 'functionGap': return 30;
    case 'orphan': return 40;
    case 'bracket': return 60;
    case 'midWord': return 100;
    default: return 100;
  }
}

export function isLogical(c) {
  return c.kind === 'sentence' || c.kind === 'clause';
}

/** Reader-facing label for a break kind, used by the results table. */
export const BREAK_KIND_LABELS = {
  sentence: 'Sentence end',
  clause: 'Clause end',
  bare: 'Bare word gap',
  nameGap: 'Split name',
  functionGap: 'Dangling word',
  orphan: 'Orphaned quote/bracket',
  bracket: 'Bracket split',
  midWord: 'Mid-word cut',
};

// ---------------------------------------------------------------------------
// Ideal segmentation (the fair target a method is graded against)
// ---------------------------------------------------------------------------
const SLIDE_COST = 100000;

export function candidatePositions(text) {
  const set = new Set([text.length]);
  const re = /([.!?\u2026]+|[,;:\u2014\u2013])["'\u201d\u2019)\]]*(?=\s|$)|\s+/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (/^\s+$/.test(m[0])) set.add(m.index);
    else set.add(m.index + m[0].length);
  }
  return [...set].filter((p) => p > 0 && p <= text.length).sort((a, b) => a - b);
}

export function cleanPositions(text) {
  return candidatePositions(text).filter((p) => p === text.length || isLogical(classifyBoundary(text, p)));
}

export function solveDp(text, points, canFit) {
  const pts = [0, ...points];
  const best = new Array(pts.length).fill(Infinity);
  const back = new Array(pts.length).fill(-1);
  best[0] = 0;
  for (let j = 1; j < pts.length; j++) {
    const end = pts[j];
    for (let i = j - 1; i >= 0; i--) {
      const start = pts[i];
      const slice = text.slice(start, end).trim();
      if (!slice) continue;
      if (!canFit(slice)) break;
      const slideNo = j === pts.length - 1 ? 0 : 1;
      const bc = j === pts.length - 1 ? 0 : qualityCost(classifyBoundary(text, end));
      const cand = best[i] + slideNo * SLIDE_COST + bc;
      if (cand < best[j]) {
        best[j] = cand;
        back[j] = i;
      }
    }
  }
  if (!Number.isFinite(best.at(-1))) return null;
  const cut = [];
  for (let j = pts.length - 1; j > 0; j = back[j]) cut.push(pts[j]);
  cut.reverse();
  const slides = [];
  let s = 0;
  for (const p of cut) { slides.push(text.slice(s, p).trim()); s = p; }
  const positions = cut.slice(0, -1);
  return {
    slides,
    positions,
    qualityCost: positions.reduce((sum, p) => sum + qualityCost(classifyBoundary(text, p)), 0),
  };
}

export function idealCharSplit(text, budget) {
  if (text.length <= budget) return { slides: [text], positions: [], qualityCost: 0, clean: true };
  const points = candidatePositions(text);
  let maxGap = 0;
  let prev = 0;
  for (const p of points) { maxGap = Math.max(maxGap, p - prev); prev = p; }
  if (maxGap > budget) {
    const all = new Set([0, text.length]);
    for (let i = 1; i < text.length; i++) all.add(i);
    return solveDp(text, [...all].sort((a, b) => a - b), (s) => s.length <= budget);
  }
  return solveDp(text, points, (s) => s.length <= budget);
}

export function idealLineSplit(text, charsPerLine, linesCount) {
  if (estimateLines(text, charsPerLine) <= linesCount) {
    return { slides: [text], positions: [], qualityCost: 0, clean: true };
  }
  const points = candidatePositions(text);
  // A word longer than the whole budget leaves no punctuation or space to
  // break at. Fall back to character positions so the ideal target still
  // exists, instead of returning null and aborting the benchmark.
  let maxGap = 0;
  let prev = 0;
  for (const p of points) { maxGap = Math.max(maxGap, p - prev); prev = p; }
  const canFit = (s) => estimateLines(s, charsPerLine) <= linesCount;
  if (maxGap > Math.max(charsPerLine, linesCount * charsPerLine)) {
    const all = new Set([0, text.length]);
    for (let i = 1; i < text.length; i++) all.add(i);
    return solveDp(text, [...all].sort((a, b) => a - b), canFit);
  }
  return solveDp(text, points, canFit);
}

export function idealCleanSplit(text, canFit) {
  if (canFit(text)) return { slides: [text], positions: [], qualityCost: 0 };
  return solveDp(text, cleanPositions(text), canFit);
}

// ---------------------------------------------------------------------------
// Boundary mapping
// ---------------------------------------------------------------------------
export function boundariesFromSlides(text, slides, { ignoreCase = false } = {}) {
  const positions = [];
  let cursor = 0;
  for (let i = 0; i < slides.length - 1; i++) {
    const slide = slides[i];
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    const same = ignoreCase
      ? text.slice(cursor, cursor + slide.length).toLowerCase() === slide.toLowerCase()
      : text.startsWith(slide, cursor);
    if (!same) {
      const hay = ignoreCase ? text.toLowerCase() : text;
      const needle = ignoreCase ? slide.toLowerCase() : slide;
      const idx = hay.indexOf(needle, cursor);
      if (idx < 0 || idx - cursor > 2) return null;
      cursor = idx;
    }
    cursor += slide.length;
    positions.push(cursor);
  }
  return positions;
}

export function countSpaceBeforeClose(slides) {
  let n = 0;
  for (const slide of slides) n += (slide.match(/\s+[)\]}”’]/g) || []).length;
  return n;
}

// ---------------------------------------------------------------------------
// Deterministic corpus sampling
// ---------------------------------------------------------------------------
export function sampleRows(rows, count) {
  if (!rows || !Array.isArray(rows)) return [];
  if (!(count > 0)) return [];
  if (rows.length <= count) return rows;
  const out = [];
  const step = rows.length / count;
  for (let i = 0; i < count; i++) out.push(rows[Math.floor(i * step)]);
  return out;
}

// ---------------------------------------------------------------------------
// Benchmark configurations
// ---------------------------------------------------------------------------
const geom48 = resolveBibleGeometry({ fontSize: 48, primaryViewportHeight: 1080 });
const geom72m3 = resolveBibleGeometry({ fontSize: 72, primaryViewportHeight: 1080, maxLinesEnabled: true, maxLines: 3 });

export const METHOD_LABELS = Object.fromEntries(
  BIBLE_SPLIT_METHOD_OPTIONS.map((option) => [
    option.id,
    option.id === M.READER_PAUSES ? `${option.label} (new)` : option.label,
  ]),
);

export const BENCHMARK_METHODS = BIBLE_SPLIT_METHOD_OPTIONS.map((option) => option.id);

function isFitAware(method) {
  return method === M.GEOMETRY || method === M.GEOMETRY_PUNCTUATION || method === M.READER_PAUSES;
}

export const BENCHMARK_CONFIGS = [
  {
    id: 'char100',
    label: 'Report config · 100-char budget',
    short: '100 chars',
    maxChars: 100,
    tolerance: 0,
    geometry: null,
    lineBudget: geom48,
    methods: [M.NEAREST_PUNCTUATION, M.LEGACY, M.LEGACY_PUNCTUATION, M.TAG_SAFE],
    idealCacheKey: (method) => (isFitAware(method) ? 'line48' : 'char100'),
    idealFor: (method, text) => {
      if (isFitAware(method)) return idealLineSplit(text, geom48.charsPerLine, geom48.linesCount);
      return idealCharSplit(text, 100);
    },
    cleanFor: (method, text) => {
      if (isFitAware(method)) {
        return idealCleanSplit(text, (s) => estimateLines(s, geom48.charsPerLine) <= geom48.linesCount);
      }
      return idealCleanSplit(text, (s) => s.length <= 100);
    },
  },
  {
    id: 'default-output',
    label: 'Report config · default 48px output',
    short: '48px · 24×2',
    maxChars: 100,
    tolerance: 0,
    geometry: geom48,
    lineBudget: geom48,
    methods: BENCHMARK_METHODS,
    idealCacheKey: () => 'line48',
    idealFor: (_method, text) => idealLineSplit(text, geom48.charsPerLine, geom48.linesCount),
    cleanFor: (_method, text) => idealCleanSplit(text, (s) => estimateLines(s, geom48.charsPerLine) <= geom48.linesCount),
  },
  {
    id: 'big-output',
    label: 'Report config · big 72px output',
    short: '72px · 36×3',
    maxChars: 100,
    tolerance: 0,
    geometry: geom72m3,
    lineBudget: geom72m3,
    methods: BENCHMARK_METHODS,
    idealCacheKey: () => 'line36',
    idealFor: (_method, text) => idealLineSplit(text, geom72m3.charsPerLine, geom72m3.linesCount),
    cleanFor: (_method, text) => idealCleanSplit(text, (s) => estimateLines(s, geom72m3.charsPerLine) <= geom72m3.linesCount),
  },
];

function emptyStats(method) {
  return {
    method,
    verses: 0,
    splitVerses: 0,
    slides: 0,
    boundaries: 0,
    kinds: {},
    logical: 0,
    bare: 0,
    fighting: 0,
    hard: 0,
    charOverflowSlides: 0,
    charOverflowVerses: 0,
    lineOverflowSlides: 0,
    lineOverflowVerses: 0,
    spaceBeforeClose: 0,
    spaceBeforeCloseVerses: 0,
    lossyVerses: 0,
    mappingSkipped: 0,
    idealVerses: 0,
    actualSlidesOnIdeal: 0,
    idealSlides: 0,
    cleanIdealSlides: 0,
    cleanAvailableVerses: 0,
    actualCleanVerses: 0,
    avoidableFightVerses: 0,
    extraCleanSlides: 0,
    overIdealVerses: 0,
    underIdealVerses: 0,
    actualMidSentence: 0,
    idealMidSentence: 0,
    actualBreakCost: 0,
    idealBreakCost: 0,
    totalChars: 0,
    maxSlide: 0,
  };
}

/** Split one verse with a method/config — the exact call the app makes. */
function splitVerse(text, method, config) {
  return splitBibleTextIntoSlides(text, {
    splitLongVerses: true,
    method,
    maxChars: config.maxChars,
    tolerance: config.tolerance,
    geometry: config.geometry,
  });
}

function finishStats(stats) {
  stats.msPer1k = stats.verses ? (stats.timeMs / stats.verses) * 1000 : 0;
  const pct = (a, b) => (b ? (100 * a) / b : 0);
  stats.logicalPct = pct(stats.logical, stats.boundaries);
  stats.barePct = pct(stats.bare, stats.boundaries);
  stats.fightingPct = pct(stats.fighting, stats.boundaries);
  stats.hardPct = pct(stats.hard, stats.boundaries);
  stats.avgChars = stats.slides ? stats.totalChars / stats.slides : 0;
  stats.slidesPerVerse = stats.verses ? stats.slides / stats.verses : 0;
  stats.slidesPerSplitVerse = stats.splitVerses ? stats.slides / stats.splitVerses : 0;
  stats.charOverflowPct = pct(stats.charOverflowSlides, stats.slides);
  stats.lineOverflowPct = pct(stats.lineOverflowSlides, stats.slides);
  stats.cleanAvailablePct = pct(stats.cleanAvailableVerses, stats.idealVerses);
  stats.actualCleanPct = pct(stats.actualCleanVerses, stats.idealVerses);
  stats.avoidableFightPct = pct(stats.avoidableFightVerses, stats.cleanAvailableVerses);
  stats.extraCleanPerVerse = stats.cleanAvailableVerses ? stats.extraCleanSlides / stats.cleanAvailableVerses : 0;
  stats.excessIdealPerVerse = stats.idealVerses ? (stats.actualSlidesOnIdeal - stats.idealSlides) / stats.idealVerses : 0;
  stats.actualBreakCostPerBoundary = stats.boundaries ? stats.actualBreakCost / stats.boundaries : 0;
  stats.idealBreakCostPerBoundary = stats.idealSlides ? stats.idealBreakCost / Math.max(1, stats.idealSlides - stats.idealVerses) : 0;
  return stats;
}

/** Score one method over one config's sample. */
async function runMethod(rows, method, config, idealFor, cleanFor, idealSample, isCancelled = () => false) {
  const stats = emptyStats(method);
  // Warm the splitter/JIT; do not count it.
  for (let i = 0; i < Math.min(150, rows.length); i++) {
    if (isCancelled()) throw new Error('benchmark cancelled');
    splitVerse(rows[i].text, method, config);
  }
  let splitTimeMs = 0;
  let sinceYield = 0;
  for (const row of rows) {
    // Cancel inside a run, not only between methods: "every verse" on a full
    // canon is tens of thousands of splits and Stop must answer mid-method.
    if (isCancelled()) throw new Error('benchmark cancelled');
    // Yield periodically so a large "every verse" sample never freezes the
    // UI with a Stop button that cannot answer.
    if (++sinceYield >= 250) {
      sinceYield = 0;
      await yieldToEventLoop();
    }
    const text = row.text;
    stats.verses++;
    const splitStart = performance.now();
    const slides = splitVerse(text, method, config);
    splitTimeMs += performance.now() - splitStart;
    const actual = slides.length;
    if (actual > 1) stats.splitVerses++;
    stats.slides += actual;
    for (const s of slides) {
      stats.totalChars += s.length;
      stats.maxSlide = Math.max(stats.maxSlide, s.length);
    }

    const charOver = slides.filter((s) => s.length > config.maxChars + config.tolerance);
    stats.charOverflowSlides += charOver.length;
    if (charOver.length) stats.charOverflowVerses++;

    const lineOver = slides.filter((s) => estimateLines(s, config.lineBudget.charsPerLine) > config.lineBudget.linesCount);
    stats.lineOverflowSlides += lineOver.length;
    if (lineOver.length) stats.lineOverflowVerses++;

    const joined = slides.join(' ').replace(/\s+/g, ' ').trim();
    if (joined.replace(/\s+/g, '') !== text.replace(/\s+/g, '')) stats.lossyVerses++;
    const closeSpaces = countSpaceBeforeClose(slides);
    if (closeSpaces) {
      stats.spaceBeforeClose += closeSpaces;
      stats.spaceBeforeCloseVerses++;
    }

    const positions = boundariesFromSlides(text, slides);
    if (!positions) {
      stats.mappingSkipped++;
    } else {
      stats.boundaries += positions.length;
      for (const p of positions) {
        const c = classifyBoundary(text, p);
        stats.kinds[c.kind] = (stats.kinds[c.kind] || 0) + 1;
        const qc = qualityCost(c);
        stats.actualBreakCost += qc;
        if (isLogical(c)) stats.logical++;
        else if (c.kind === 'bare' || c.kind === 'nameGap') stats.bare++;
        else stats.fighting++;
        if (c.kind === 'functionGap' || c.kind === 'orphan' || c.kind === 'bracket' || c.kind === 'midWord') stats.hard++;
        if (c.kind !== 'sentence') stats.actualMidSentence++;
      }
    }

    if (stats.verses <= idealSample) {
      const ideal = idealFor(method, text);
      // An impossible fit has no ideal target. Skip the verse rather than
      // dereference null, so one freak verse cannot abort a whole benchmark.
      if (!ideal) continue;
      stats.idealVerses++;
      stats.actualSlidesOnIdeal += actual;
      stats.idealSlides += ideal.slides.length;
      stats.idealBreakCost += ideal.qualityCost;
      stats.idealMidSentence += ideal.positions.filter((p) => classifyBoundary(text, p).kind !== 'sentence').length;
      if (actual > ideal.slides.length) stats.overIdealVerses++;
      else if (actual < ideal.slides.length) stats.underIdealVerses++;
      // Clean-availability can only be graded when the breaks mapped back;
      // skip the (expensive) clean solve otherwise.
      if (positions === null) continue;
      const clean = cleanFor(method, text);
      if (clean) {
        stats.cleanAvailableVerses++;
        stats.cleanIdealSlides += clean.slides.length;
        stats.extraCleanSlides += actual - clean.slides.length;
        // A verse whose breaks could not be mapped back is not evidence of a
        // fight; counting it inflates the number the table reports.
        const actualClean = positions.length === 0
          || positions.every((p) => isLogical(classifyBoundary(text, p)));
        if (actualClean) stats.actualCleanVerses++;
        else stats.avoidableFightVerses++;
      }
    }
  }
  // Splitter-call time only: the ideal/clean DP, boundary classification and
  // estimateLines work are benchmark scaffolding, not algorithm cost.
  stats.timeMs = splitTimeMs;
  return finishStats(stats);
}

const yieldToEventLoop = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Run the full split benchmark across translations and configs.
 *
 * @param {object} options
 * @param {Array<{label: string, rows: Array<{text: string}>}>} options.translations
 * @param {number} [options.sampleSize] verses per translation
 * @param {number} [options.idealSample] verses per method scored against the ideal target
 * @param {string[]} [options.configIds] configs to include (default all)
 * @param {string[]} [options.methods] methods to include within each config
 * @param {(progress: {fraction: number, label: string}) => void} [options.onProgress]
 * @param {() => boolean} [options.isCancelled]
 * @returns {Promise<{generatedAt: string, sample: number | 'full', totalVerses: number,
 *   configs: object[], translations: Record<string, object>, elapsedMs: number}>}
 */
export async function runBibleSplittingBenchmark({
  translations,
  sampleSize = 400,
  idealSample = 200,
  configIds = null,
  methods: methodFilter = null,
  onProgress = null,
  isCancelled = () => false,
} = {}) {
  const started = performance.now();
  const configs = BENCHMARK_CONFIGS
    .filter((config) => !configIds || configIds.includes(config.id))
    .map((config) => ({
      ...config,
      methods: methodFilter ? config.methods.filter((m) => methodFilter.includes(m)) : config.methods,
    }))
    .filter((config) => config.methods.length > 0);

  const sources = (translations || []).filter((t) => t.rows?.length);
  const totalVerses = sources.reduce((n, t) => n + t.rows.length, 0);

  // Total work unit = one method run. Progress can then be exact.
  const totalRuns = sources.length * configs.reduce((n, c) => n + c.methods.length, 0);
  let doneRuns = 0;

  const data = {
    generatedAt: new Date().toISOString(),
    kind: 'splitting',
    sample: sampleSize,
    totalVerses,
    configs: configs.map((c) => ({ id: c.id, label: c.label, short: c.short, geometry: c.geometry, lineBudget: c.lineBudget })),
    translations: {},
  };

  for (const [index, source] of sources.entries()) {
    const rows = sampleRows(source.rows, sampleSize);
    const result = { label: source.label, totalVerses: source.rows.length, verses: rows.length, configs: {} };

    for (const config of configs) {
      const idealCaches = new Map();
      const idealFor = (method, text) => {
        const key = config.idealCacheKey(method);
        if (!idealCaches.has(key)) idealCaches.set(key, new Map());
        const cache = idealCaches.get(key);
        if (!cache.has(text)) cache.set(text, config.idealFor(method, text));
        return cache.get(text);
      };
      const cleanCaches = new Map();
      const cleanFor = (method, text) => {
        const key = config.idealCacheKey(method);
        if (!cleanCaches.has(key)) cleanCaches.set(key, new Map());
        const cache = cleanCaches.get(key);
        if (!cache.has(text)) cache.set(text, config.cleanFor(method, text));
        return cache.get(text);
      };

      const methods = {};
      for (const method of config.methods) {
        if (isCancelled()) throw new Error('benchmark cancelled');
        if (onProgress) {
          onProgress({
            fraction: totalRuns ? doneRuns / totalRuns : 0,
            label: `${source.label} · ${config.short} · ${METHOD_LABELS[method] || method}`,
          });
        }
        // Let the UI paint progress between method runs.
        await yieldToEventLoop();
        methods[method] = await runMethod(rows, method, config, idealFor, cleanFor, idealSample, isCancelled);
        doneRuns++;
      }
      result.configs[config.id] = {
        id: config.id, label: config.label, short: config.short,
        geometry: config.lineBudget, maxChars: config.maxChars,
        methodIds: config.methods,
        idealVerses: Math.min(idealSample, rows.length),
        methods,
      };
    }
    // Key by caller id when given, so two corpora that share a display name
    // cannot overwrite each other. The label stays for display.
    const key = source.id || source.label;
    data.translations[data.translations[key] ? `${key}#${index}` : key] = result;
  }

  data.elapsedMs = performance.now() - started;
  if (onProgress) onProgress({ fraction: 1, label: 'done' });
  return data;
}

/**
 * The live "watch it split" view: run one sample of verses through a method
 * and return exactly what the reader will see on each slide, plus why each
 * break is where it is. This is the part that makes the numbers mean something.
 */
export function previewSplits(rows, method, config, limit = 8) {
  return rows.slice(0, limit).map((row) => {
    const slides = splitVerse(row.text, method, config);
    const positions = boundariesFromSlides(row.text, slides);
    const breaks = (positions || []).map((p) => classifyBoundary(row.text, p));
    return { text: row.text, reference: row.reference || '', slides, breaks, mapped: positions !== null };
  });
}
