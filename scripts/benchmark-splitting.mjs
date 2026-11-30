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
 * The measurement itself lives in `src/benchmark/splittingBenchmark.js` so the
 * in-app Benchmark module and this script run the same code.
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
import { parseBibleXml } from './lib/benchmark-corpus.mjs';
import {
  BENCHMARK_METHODS,
  METHOD_LABELS,
  boundariesFromSlides,
  classifyBoundary,
  idealCharSplit,
  isLogical,
  runBibleSplittingBenchmark,
  sampleRows,
} from '../src/benchmark/splittingBenchmark.js';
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
// Lyric split benchmark (lyrics have their own splitter; same reader model)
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
const sources = [...translations.entries()].map(([label, rows]) => ({
  label,
  rows,
  loadedVerses: rows.length,
}));
const data = await runBibleSplittingBenchmark({
  translations: sources,
  sampleSize: args.full ? totalVerses : args.sample,
  idealSample: args.full ? 2500 : 1200,
  methods: BENCHMARK_METHODS,
  onProgress: ({ label }) => console.log(`  running ${label}`),
});

for (const [label, result] of Object.entries(data.translations)) {
  console.log(`\n${label}: ${result.verses}/${result.totalVerses} verses`);
  for (const [configId, config] of Object.entries(result.configs)) {
    for (const method of config.methodIds) {
      const s = config.methods[method];
      console.log(
        `  ${configId.padEnd(14)} ${(METHOD_LABELS[method] || method).padEnd(28)} `
        + `slides/split ${s.slidesPerSplitVerse.toFixed(2)}  logical ${s.logicalPct.toFixed(1)}%  `
        + `fight ${s.fightingPct.toFixed(1)}%  clean ${s.actualCleanPct.toFixed(1)}%  `
        + `line-over ${s.lineOverflowPct.toFixed(1)}%  ${s.msPer1k.toFixed(0)}ms/1k`,
      );
    }
  }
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
data.sample = args.full ? 'full' : args.sample;
mkdirSync(path.dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(data, null, 2));
console.log(`\nWrote ${args.out} in ${(data.elapsedMs / 1000).toFixed(1)}s`);
process.exit(0);
