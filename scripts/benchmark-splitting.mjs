#!/usr/bin/env node
/**
 * Bible + lyric splitting benchmark.
 *
 * Measures every user-selectable split algorithm against the question a reader
 * actually asks: "would I stop here?" A break is classified as a sentence end,
 * a clause end, a bare word gap, or a fight (dangling function word, orphaned
 * closing quote/bracket, mid-word cut). The script also computes the fewest
 * slides a verse needs under each method's own budget, and the fewest slides
 * that can be made using punctuation only ("clean ideal").
 *
 * Usage:
 *   node scripts/benchmark-splitting.mjs
 *   node scripts/benchmark-splitting.mjs --full
 *   node scripts/benchmark-splitting.mjs --bible /path/KJV.xml --bible /path/ASV.xml
 *   node scripts/benchmark-splitting.mjs --corpus /tmp/bibles.jsonl --sample 5000
 *
 * Output: benchmarks/splitting.json (plus a console summary).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  BIBLE_SPLIT_METHODS as M,
  splitBibleTextIntoSlides,
  resolveBibleGeometry,
  estimateLines,
} from '../src/utils/bibleSplitter.js';
import { splitLongLine } from '../shared/lineSplitting.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DEFAULT_BIBLES = [
  '/home/jemo/projects/video-psalm-reverse-eng-v-2/gpui-app/bibles/KJV.xml',
  '/home/jemo/projects/video-psalm-reverse-eng-v-2/gpui-app/bibles/ASV.xml',
  '/home/jemo/projects/video-psalm-reverse-eng-v-2/gpui-app/bibles/NIV.xml',
];
const OPENHYMNAL = path.join(ROOT, 'shared/data/openhymnal-bundle.json');
const OUT_DIR = path.join(ROOT, 'benchmarks');
const OUT_FILE = path.join(OUT_DIR, 'splitting.json');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { bibles: [], corpus: null, sample: 2200, full: false, out: OUT_FILE, demo: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--bible') out.bibles.push(argv[++i]);
    else if (a === '--corpus') out.corpus = argv[++i];
    else if (a === '--sample') out.sample = Math.max(50, Number(argv[++i]) || 2200);
    else if (a === '--full') out.full = true;
    else if (a === '--out') out.out = path.resolve(argv[++i]);
    else if (a === '--demo') out.demo = true;
    else if (a === '--help' || a === '-h') {
      console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
      process.exit(0);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

// ---------------------------------------------------------------------------
// XML / corpus loading
// ---------------------------------------------------------------------------
function decodeXml(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseAttrs(source) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(source)) !== null) attrs[m[1]] = decodeXml(m[2]);
  return attrs;
}

function plainText(inner) {
  return decodeXml(String(inner || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseBibleXml(xml, label) {
  const rows = [];
  if (/<XMLBIBLE\b/i.test(xml)) {
    const bookRe = /<BIBLEBOOK\b([^>]*)>([\s\S]*?)<\/BIBLEBOOK>/gi;
    let book;
    while ((book = bookRe.exec(xml)) !== null) {
      const ba = parseAttrs(book[1]);
      const bookName = ba.bname || ba.bsname || '';
      const bookNo = ba.bnumber || '';
      const chapterRe = /<CHAPTER\b([^>]*)>([\s\S]*?)<\/CHAPTER>/gi;
      let chapter;
      while ((chapter = chapterRe.exec(book[2])) !== null) {
        const ca = parseAttrs(chapter[1]);
        const chapterNo = ca.cnumber || '';
        const verseRe = /<VERS\b([^>]*)>([\s\S]*?)<\/VERS>/gi;
        let verse;
        while ((verse = verseRe.exec(chapter[2])) !== null) {
          const va = parseAttrs(verse[1]);
          const text = plainText(verse[2]);
          if (!text) continue;
          rows.push({
            t: label,
            b: bookName,
            bn: Number(bookNo) || 0,
            c: Number(chapterNo) || 0,
            v: Number(va.vnumber) || 0,
            text,
          });
        }
      }
    }
    return rows;
  }

  // OSIS (or any XML with <verse osisID="Gen.1.1">).
  const verseRe = /<verse\b([^>]*)>([\s\S]*?)<\/verse>/gi;
  let verse;
  while ((verse = verseRe.exec(xml)) !== null) {
    const va = parseAttrs(verse[1]);
    const text = plainText(verse[2]);
    if (!text) continue;
    const osis = va.osisID || va.osisid || '';
    const parts = osis.split('.');
    rows.push({
      t: label,
      b: parts[0] || '',
      bn: 0,
      c: Number(parts[1]) || 0,
      v: Number(parts[2]) || 0,
      text,
    });
  }
  return rows;
}

const DEMO_XML = `<?xml version="1.0"?><XMLBIBLE><BIBLEBOOK bnumber="1" bname="Genesis"><CHAPTER cnumber="1">
<VERS vnumber="1">In the beginning God created the heaven and the earth.</VERS>
<VERS vnumber="2">And the earth was without form, and void; and darkness was upon the face of the deep. And the Spirit of God moved upon the face of the waters.</VERS>
</CHAPTER></BIBLEBOOK><BIBLEBOOK bnumber="43" bname="John"><CHAPTER cnumber="3">
<VERS vnumber="16">For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life.</VERS>
<VERS vnumber="17">For God sent not his Son into the world to condemn the world; but that the world through him might be saved.</VERS>
</CHAPTER></BIBLEBOOK><BIBLEBOOK bnumber="49" bname="Ephesians"><CHAPTER cnumber="3">
<VERS vnumber="20">Now unto him that is able to do exceeding abundantly above all that we ask or think, according to the power that worketh in us,</VERS>
<VERS vnumber="21">unto him be glory in the church by Christ Jesus throughout all ages, world without end. Amen.</VERS>
</CHAPTER></BIBLEBOOK></XMLBIBLE>`;

function loadCorpus() {
  const translations = new Map();
  const add = (rows) => {
    for (const row of rows) {
      const text = String(row.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const key = row.t || 'Bible';
      if (!translations.has(key)) translations.set(key, []);
      translations.get(key).push({ ...row, text });
    }
  };

  if (args.corpus) {
    const lines = readFileSync(args.corpus, 'utf8').split('\n').filter(Boolean);
    add(lines.map((line) => JSON.parse(line)));
    return translations;
  }

  const paths = args.bibles.length
    ? args.bibles
    : (args.demo ? [] : DEFAULT_BIBLES.filter((p) => existsSync(p)));
  if (paths.length === 0) {
    add(parseBibleXml(DEMO_XML, 'DEMO (KJV snippets)'));
    return translations;
  }
  for (const file of paths) {
    const xml = readFileSync(file, 'utf8');
    const label = path.basename(file, path.extname(file));
    const rows = parseBibleXml(xml, label);
    if (rows.length) add(rows);
    else console.warn(`[skip] ${file}: no verses parsed`);
  }
  return translations;
}

// ---------------------------------------------------------------------------
// Break classification — the reader model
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

function qualityCost(c) {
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

function isLogical(c) {
  return c.kind === 'sentence' || c.kind === 'clause';
}

// ---------------------------------------------------------------------------
// Ideal segmentation
// ---------------------------------------------------------------------------
const SLIDE_COST = 100000;

function candidatePositions(text) {
  const set = new Set([text.length]);
  const re = /([.!?\u2026]+|[,;:\u2014\u2013])["'\u201d\u2019)\]]*(?=\s|$)|\s+/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (/^\s+$/.test(m[0])) set.add(m.index);
    else set.add(m.index + m[0].length);
  }
  return [...set].filter((p) => p > 0 && p <= text.length).sort((a, b) => a - b);
}

function cleanPositions(text) {
  return candidatePositions(text).filter((p) => p === text.length || isLogical(classifyBoundary(text, p)));
}

function solveDp(text, points, canFit) {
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

function idealCharSplit(text, budget) {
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

function idealLineSplit(text, charsPerLine, linesCount) {
  if (estimateLines(text, charsPerLine) <= linesCount) {
    return { slides: [text], positions: [], qualityCost: 0, clean: true };
  }
  return solveDp(text, candidatePositions(text), (s) => estimateLines(s, charsPerLine) <= linesCount);
}

function idealCleanSplit(text, canFit) {
  if (canFit(text)) return { slides: [text], positions: [], qualityCost: 0 };
  return solveDp(text, cleanPositions(text), canFit);
}

// ---------------------------------------------------------------------------
// Boundary mapping
// ---------------------------------------------------------------------------
function boundariesFromSlides(text, slides, { ignoreCase = false } = {}) {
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

function countSpaceBeforeClose(slides) {
  let n = 0;
  for (const slide of slides) n += (slide.match(/\s+[)\]}”’]/g) || []).length;
  return n;
}

// ---------------------------------------------------------------------------
// Deterministic corpus sampling
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleRows(rows, count) {
  if (rows.length <= count) return rows;
  const out = [];
  const step = rows.length / count;
  for (let i = 0; i < count; i++) out.push(rows[Math.floor(i * step)]);
  return out;
}

// ---------------------------------------------------------------------------
// Bible split benchmark
// ---------------------------------------------------------------------------
const METHODS = [
  M.NEAREST_PUNCTUATION,
  M.READER_PAUSES,
  M.GEOMETRY,
  M.LEGACY,
  M.LEGACY_PUNCTUATION,
  M.GEOMETRY_PUNCTUATION,
  M.TAG_SAFE,
];

const METHOD_LABELS = {
  [M.NEAREST_PUNCTUATION]: 'Nearest punctuation',
  [M.READER_PAUSES]: 'Reader pauses (new, fit-aware)',
  [M.GEOMETRY]: 'Geometry smart split',
  [M.LEGACY]: 'Legacy (previous)',
  [M.LEGACY_PUNCTUATION]: 'Balanced + punctuation',
  [M.GEOMETRY_PUNCTUATION]: 'Geometry + punctuation',
  [M.TAG_SAFE]: 'Tag-safe (red-letter)',
};

const geom48 = resolveBibleGeometry({ fontSize: 48, primaryViewportHeight: 1080 });
const geom72m3 = resolveBibleGeometry({ fontSize: 72, primaryViewportHeight: 1080, maxLinesEnabled: true, maxLines: 3 });

const CONFIGS = [
  {
    id: 'char100',
    label: 'Character budget 100',
    short: '100 chars',
    maxChars: 100,
    tolerance: 0,
    geometry: geom48,
    lineBudget: geom48,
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
    label: 'Default output geometry',
    short: '48px · 24×2',
    maxChars: 100,
    tolerance: 0,
    geometry: geom48,
    lineBudget: geom48,
    idealCacheKey: () => 'line48',
    idealFor: (_method, text) => idealLineSplit(text, geom48.charsPerLine, geom48.linesCount),
    cleanFor: (_method, text) => idealCleanSplit(text, (s) => estimateLines(s, geom48.charsPerLine) <= geom48.linesCount),
  },
  {
    id: 'big-output',
    label: 'Big output geometry',
    short: '72px · 36×3',
    maxChars: 100,
    tolerance: 0,
    geometry: geom72m3,
    lineBudget: geom72m3,
    idealCacheKey: () => 'line36',
    idealFor: (_method, text) => idealLineSplit(text, geom72m3.charsPerLine, geom72m3.linesCount),
    cleanFor: (_method, text) => idealCleanSplit(text, (s) => estimateLines(s, geom72m3.charsPerLine) <= geom72m3.linesCount),
  },
];

function isFitAware(method) {
  return method === M.GEOMETRY || method === M.GEOMETRY_PUNCTUATION || method === M.READER_PAUSES;
}

function emptyStats(method) {
  return {
    method,
    verses: 0,
    splitVerses: 0,
    slides: 0,
    boundaries: 0,
    kinds: {},
    flags: {},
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
    examples: [],
  };
}

function runMethod(rows, method, config, idealFor, cleanFor, idealSample) {
  const stats = emptyStats(method);
  // Warm the splitter/JIT; do not count it.
  for (let i = 0; i < Math.min(150, rows.length); i++) {
    splitBibleTextIntoSlides(rows[i].text, {
      splitLongVerses: true, method, maxChars: config.maxChars,
      tolerance: config.tolerance, geometry: config.geometry,
    });
  }
  const t0 = performance.now();
  for (const row of rows) {
    const text = row.text;
    stats.verses++;
    const slides = splitBibleTextIntoSlides(text, {
      splitLongVerses: true,
      method,
      maxChars: config.maxChars,
      tolerance: config.tolerance,
      geometry: config.geometry,
    });
    const actual = slides.length;
    if (actual > 1) stats.splitVerses++;
    stats.slides += actual;
    stats.actualSlidesOnIdeal += 0;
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
        for (const f of [c.kind]) stats.flags[f] = (stats.flags[f] || 0) + 1;
        if (c.kind !== 'sentence') stats.actualMidSentence++;
      }
    }

    if (stats.verses <= idealSample) {
      const ideal = idealFor(method, text);
      const clean = cleanFor(method, text);
      stats.idealVerses++;
      stats.actualSlidesOnIdeal += actual;
      stats.idealSlides += ideal.slides.length;
      stats.idealBreakCost += ideal.qualityCost;
      stats.idealMidSentence += ideal.positions.filter((p) => classifyBoundary(text, p).kind !== 'sentence').length;
      if (actual > ideal.slides.length) stats.overIdealVerses++;
      else if (actual < ideal.slides.length) stats.underIdealVerses++;
      if (clean) {
        stats.cleanAvailableVerses++;
        stats.cleanIdealSlides += clean.slides.length;
        stats.extraCleanSlides += actual - clean.slides.length;
        const actualClean = positions !== null
          && (positions.length === 0 || positions.every((p) => isLogical(classifyBoundary(text, p))));
        if (actualClean) stats.actualCleanVerses++;
        else stats.avoidableFightVerses++;
      }
    }

    if (stats.examples.length < 6 && positions) {
      const worst = positions
        .map((p) => ({ p, c: classifyBoundary(text, p) }))
        .sort((a, b) => qualityCost(b.c) - qualityCost(a.c))[0];
      if (worst && qualityCost(worst.c) >= 30) {
        stats.examples.push({
          ref: `${row.b} ${row.c}:${row.v}`,
          text,
          slides,
          worst,
          method,
        });
      }
    }
  }
  stats.timeMs = performance.now() - t0;
  stats.msPer1k = (stats.timeMs / stats.verses) * 1000;
  const pct = (a, b) => (b ? (100 * a) / b : 0);
  stats.logicalPct = pct(stats.logical, stats.boundaries);
  stats.barePct = pct(stats.bare, stats.boundaries);
  stats.fightingPct = pct(stats.fighting, stats.boundaries);
  stats.hardPct = pct(stats.hard, stats.boundaries);
  stats.avgChars = stats.slides ? stats.totalChars / stats.slides : 0;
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
  delete stats.flags;
  return stats;
}

function benchTranslation(label, rowsIn, sampleN, idealSample) {
  const rows = sampleRows(rowsIn, args.full ? rowsIn.length : sampleN);
  console.log(`\n${label}: ${rows.length}/${rowsIn.length} verses`);
  const result = { label, verses: rows.length, configs: {} };
  for (const config of CONFIGS) {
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
    for (const method of METHODS) {
      methods[method] = runMethod(rows, method, config, idealFor, cleanFor, idealSample);
      const s = methods[method];
      console.log(
        `  ${config.id.padEnd(14)} ${method.padEnd(22)} `
        + `slides/split ${s.slidesPerSplitVerse.toFixed(2)}  logical ${s.logicalPct.toFixed(1)}%  `
        + `fight ${s.fightingPct.toFixed(1)}%  clean ${s.actualCleanPct.toFixed(1)}%  `
        + `line-over ${s.lineOverflowPct.toFixed(1)}%  ${s.msPer1k.toFixed(0)}ms/1k`,
      );
    }
    result.configs[config.id] = {
      id: config.id, label: config.label, short: config.short,
      geometry: config.lineBudget, maxChars: config.maxChars,
      idealVerses: Math.min(idealSample, rows.length),
      methods,
    };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Lyric split benchmark
// ---------------------------------------------------------------------------
function runLyricBench(sampleN) {
  if (!existsSync(OPENHYMNAL)) return null;
  const hymns = JSON.parse(readFileSync(OPENHYMNAL, 'utf8'));
  const lines = [];
  for (const hymn of hymns) {
    for (const line of hymn.lyrics || []) {
      const text = String(line || '').replace(/\s+/g, ' ').trim();
      if (text) lines.push({ text, hymn: hymn.title });
    }
  }
  const longLines = lines.filter((l) => l.text.length > 80);
  const sample = sampleRows(longLines, args.full ? longLines.length : sampleN);
  const stats = {
    hymns: hymns.length,
    lines: lines.length,
    longLines: longLines.length,
    sampled: sample.length,
    splitLines: 0,
    slides: 0,
    boundaries: 0,
    kinds: {},
    logical: 0,
    bare: 0,
    fighting: 0,
    hard: 0,
    over80: 0,
    tinyTail: 0,
    lossy: 0,
    mappingSkipped: 0,
    capitalized: 0,
    idealVerses: 0,
    actualSlidesIdeal: 0,
    idealSlides: 0,
    overIdeal: 0,
    maxSlide: 0,
    totalChars: 0,
    examples: [],
  };
  const idealCache = new Map();
  const t0 = performance.now();
  for (const row of sample) {
    const text = row.text;
    const slides = splitLongLine(text);
    stats.slides += slides.length;
    if (slides.length > 1) stats.splitLines++;
    if (slides.at(-1) && slides.at(-1).length < 20) stats.tinyTail++;
    for (const s of slides) {
      stats.totalChars += s.length;
      stats.maxSlide = Math.max(stats.maxSlide, s.length);
      if (s.length > 80) stats.over80++;
      if (s && s[0] !== s[0].toLowerCase()) stats.capitalized++;
    }
    if (slides.join(' ').replace(/\s+/g, '').toLowerCase() !== text.replace(/\s+/g, '').toLowerCase()) {
      stats.lossy++;
    }
    const positions = boundariesFromSlides(text, slides, { ignoreCase: true });
    if (!positions) {
      stats.mappingSkipped++;
    } else {
      stats.boundaries += positions.length;
      for (const p of positions) {
        const c = classifyBoundary(text, p);
        stats.kinds[c.kind] = (stats.kinds[c.kind] || 0) + 1;
        if (isLogical(c)) stats.logical++;
        else if (c.kind === 'bare' || c.kind === 'nameGap') stats.bare++;
        else stats.fighting++;
        if (c.kind === 'functionGap' || c.kind === 'orphan' || c.kind === 'bracket' || c.kind === 'midWord') stats.hard++;
      }
    }
    if (stats.idealVerses < Math.min(1200, sample.length)) {
      let ideal = idealCache.get(text);
      if (!ideal) {
        ideal = idealCharSplit(text, 80);
        idealCache.set(text, ideal);
      }
      stats.idealVerses++;
      stats.actualSlidesIdeal += slides.length;
      stats.idealSlides += ideal.slides.length;
      if (slides.length > ideal.slides.length) stats.overIdeal++;
    }
    if (stats.examples.length < 30 && positions) {
      const worst = positions
        .map((p) => ({ p, c: classifyBoundary(text, p) }))
        .sort((a, b) => qualityCost(b.c) - qualityCost(a.c))[0];
      if (worst && qualityCost(worst.c) >= 30) {
        stats.examples.push({ text, slides, worst, hymn: row.hymn });
      }
    }
  }
  stats.timeMs = performance.now() - t0;
  const pct = (a, b) => (b ? (100 * a) / b : 0);
  stats.logicalPct = pct(stats.logical, stats.boundaries);
  stats.barePct = pct(stats.bare, stats.boundaries);
  stats.fightingPct = pct(stats.fighting, stats.boundaries);
  stats.hardPct = pct(stats.hard, stats.boundaries);
  stats.slidesPerSplitLine = stats.splitLines ? stats.slides / stats.splitLines : 0;
  stats.avgChars = stats.slides ? stats.totalChars / stats.slides : 0;
  stats.over80Pct = pct(stats.over80, stats.slides);
  stats.tinyTailPct = pct(stats.tinyTail, stats.sampled);
  stats.excessIdealPerLine = stats.idealVerses ? (stats.actualSlidesIdeal - stats.idealSlides) / stats.idealVerses : 0;
  stats.overIdealPct = pct(stats.overIdeal, stats.idealVerses);
  return stats;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const translations = loadCorpus();
if (translations.size === 0) {
  console.error('No corpus loaded. Pass --bible <xml> or --corpus <jsonl>.');
  process.exit(1);
}
const totalVerses = [...translations.values()].reduce((n, rows) => n + rows.length, 0);
console.log(`Loaded ${translations.size} translation(s), ${totalVerses} verses.`);

const started = performance.now();
const data = {
  generatedAt: new Date().toISOString(),
  kind: 'splitting',
  sample: args.full ? 'full' : args.sample,
  totalVerses,
  translations: {},
  lyrics: null,
  configs: CONFIGS.map((c) => ({ id: c.id, label: c.label, short: c.short, geometry: c.lineBudget })),
};

for (const [label, rows] of translations) {
  data.translations[label] = benchTranslation(label, rows, args.sample, args.full ? Math.min(rows.length, 2500) : 1200);
}

if (OPENHYMNAL) {
  console.log('\nLyrics: OpenHymnal');
  data.lyrics = runLyricBench(args.sample);
  if (data.lyrics) {
    console.log(
      `  ${data.lyrics.sampled} long lines  slides/split ${data.lyrics.slidesPerSplitLine.toFixed(2)}  `
      + `logical ${data.lyrics.logicalPct.toFixed(1)}%  fight ${data.lyrics.fightingPct.toFixed(1)}%  `
      + `over-80 ${data.lyrics.over80Pct.toFixed(1)}%  ${data.lyrics.timeMs.toFixed(0)}ms`,
    );
  }
}

data.elapsedMs = performance.now() - started;
mkdirSync(path.dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(data, null, 2));
console.log(`\nWrote ${args.out} in ${(data.elapsedMs / 1000).toFixed(1)}s`);
process.exit(0);
