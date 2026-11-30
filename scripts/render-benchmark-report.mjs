#!/usr/bin/env node
/**
 * Render the benchmark JSON into one self-contained HTML report.
 *
 * Reads:  benchmarks/splitting.json, benchmarks/search.json
 * Writes: docs/benchmarks/display-splitting-and-search.html
 *
 * Usage:
 *   node scripts/render-benchmark-report.mjs
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  BIBLE_SPLIT_METHODS as M,
  BIBLE_SPLIT_METHOD_OPTIONS,
  splitBibleTextIntoSlides,
  resolveBibleGeometry,
} from '../src/utils/bibleSplitter.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SPLIT_FILE = path.join(ROOT, 'benchmarks/splitting.json');
const SEARCH_FILE = path.join(ROOT, 'benchmarks/search.json');
const OUT_FILE = path.join(ROOT, 'docs/benchmarks/display-splitting-and-search.html');

if (!existsSync(SPLIT_FILE) || !existsSync(SEARCH_FILE)) {
  console.error('Missing benchmark data. Run:');
  console.error('  node scripts/benchmark-splitting.mjs --sample 1500');
  console.error('  node scripts/benchmark-search.mjs --verses 6000 --queries 60 --stress');
  process.exit(1);
}

const split = JSON.parse(readFileSync(SPLIT_FILE, 'utf8'));
const search = JSON.parse(readFileSync(SEARCH_FILE, 'utf8'));

const METHOD_LABELS = Object.fromEntries(
  BIBLE_SPLIT_METHOD_OPTIONS.map((option) => [
    option.id,
    option.id === M.READER_PAUSES ? `${option.label} (new)` : option.label,
  ]),
);
const TRANSLATIONS = Object.keys(split.translations);

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');
const fmt = (value, digits = 1) => (Number.isFinite(value) ? value.toFixed(digits) : '—');
const pct = (a, b) => (b ? (100 * a) / b : 0);
const badge = (value, good, warn) => {
  const cls = value <= good ? 'good' : value <= warn ? 'warn' : 'bad';
  return `<span class="badge ${cls}">${fmt(value)}%</span>`;
};

function aggregate(configId, method) {
  const totals = {
    verses: 0, splitVerses: 0, slides: 0, boundaries: 0, logical: 0, bare: 0, fighting: 0,
    hard: 0, charOverflowSlides: 0, lineOverflowSlides: 0, spaceBeforeCloseVerses: 0,
    idealVerses: 0, cleanAvailableVerses: 0, actualCleanVerses: 0, avoidableFightVerses: 0,
    extraCleanSlides: 0, totalChars: 0, timeMs: 0, maxSlide: 0,
  };
  for (const translation of Object.values(split.translations)) {
    const s = translation.configs[configId]?.methods?.[method];
    if (!s) continue;
    for (const key of Object.keys(totals)) {
      if (key === 'maxSlide') totals[key] = Math.max(totals[key], s[key] || 0);
      else totals[key] += s[key] || 0;
    }
  }
  return {
    ...totals,
    slidesPerSplit: totals.splitVerses ? totals.slides / totals.splitVerses : 0,
    logicalPct: pct(totals.logical, totals.boundaries),
    barePct: pct(totals.bare, totals.boundaries),
    fightingPct: pct(totals.fighting, totals.boundaries),
    hardPct: pct(totals.hard, totals.boundaries),
    cleanAvailablePct: pct(totals.cleanAvailableVerses, totals.idealVerses),
    actualCleanPct: pct(totals.actualCleanVerses, totals.idealVerses),
    avoidableFightPct: pct(totals.avoidableFightVerses, totals.cleanAvailableVerses),
    charOverflowPct: pct(totals.charOverflowSlides, totals.slides),
    lineOverflowPct: pct(totals.lineOverflowSlides, totals.slides),
    avgChars: totals.slides ? totals.totalChars / totals.slides : 0,
    msPer1k: totals.verses ? (totals.timeMs / totals.verses) * 1000 : 0,
  };
}

function translationAggregate(translationLabel, configId, method) {
  const s = split.translations[translationLabel]?.configs?.[configId]?.methods?.[method];
  if (!s) return null;
  return {
    ...s,
    slidesPerSplit: s.splitVerses ? s.slides / s.splitVerses : 0,
    logicalPct: s.logicalPct ?? 0,
    fightingPct: s.fightingPct ?? 0,
    lineOverflowPct: s.lineOverflowPct ?? 0,
    avoidableFightPct: s.avoidableFightPct ?? 0,
  };
}

function table(headers, rows, { className = '', rowClass = () => '' } = {}) {
  return `<div class="table-wrap"><table class="${className}">
    <thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((row) => `<tr class="${rowClass(row)}">${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>`;
}

const splitRows = (configId, methods) => methods.map((method) => {
  const a = aggregate(configId, method);
  return [
    `<span class="method ${method === 'reader-pauses' ? 'new' : ''}">${esc(METHOD_LABELS[method] || method)}</span>`,
    fmt(a.slidesPerSplit, 2),
    fmt(a.avgChars, 0),
    `<span class="${a.logicalPct >= 95 ? 'good-text' : a.logicalPct >= 70 ? 'warn-text' : 'bad-text'}">${fmt(a.logicalPct)}%</span>`,
    badge(a.fightingPct, 2, 10),
    `${fmt(a.cleanAvailablePct)}%`,
    `${fmt(a.avoidableFightPct)}%`,
    badge(a.lineOverflowPct, 1, 10),
    fmt(a.msPer1k, 0),
  ];
});

const charMethods = ['nearest-punctuation', 'legacy', 'legacy-punctuation', 'tag-safe'];
const fitMethods = ['nearest-punctuation', 'reader-pauses', 'geometry', 'geometry-punctuation', 'tag-safe', 'legacy', 'legacy-punctuation'];

// A side-by-side that makes the failure mode visible instead of only tabular.
function exampleSlides(text, method, geometry) {
  return splitBibleTextIntoSlides(text, {
    splitLongVerses: true,
    method,
    maxChars: 100,
    tolerance: 0,
    geometry,
  });
}

const geom48 = resolveBibleGeometry({ fontSize: 48, primaryViewportHeight: 1080 });
const geom72 = resolveBibleGeometry({ fontSize: 72, primaryViewportHeight: 1080, maxLinesEnabled: true, maxLines: 3 });

const quoteExample = 'God called the light “day,” and the darkness he called “night.” And there was evening, and there was morning—the first day.';
const longExample = 'And God said, “Let the water under the sky be gathered to one place, and let dry ground appear.” And it was so.';
const genesisExample = 'In the beginning God created the heavens and the earth.';

const exampleRows = [
  ['NIV · closing quote', quoteExample],
  ['NIV · quote + long clause', longExample],
].map(([label, text]) => {
  const nearest = exampleSlides(text, M.NEAREST_PUNCTUATION, geom72).map(esc).join('<span class="arrow">→</span>');
  const reader = exampleSlides(text, M.READER_PAUSES, geom72).map(esc).join('<span class="arrow">→</span>');
  const geometry = exampleSlides(text, M.GEOMETRY, geom72).map(esc).join('<span class="arrow">→</span>');
  return `<tr><td>${label}</td><td class="example bad-text">${nearest}</td><td class="example good-text">${reader}</td><td class="example warn-text">${geometry}</td></tr>`;
}).join('');

const genesisRow = `<tr><td>KJV · dangling article</td><td class="example">${exampleSlides(genesisExample, M.NEAREST_PUNCTUATION, geom48).map(esc).join('<span class="arrow">→</span>')}</td><td class="example">${exampleSlides(genesisExample, M.READER_PAUSES, geom48).map(esc).join('<span class="arrow">→</span>')}</td><td class="example bad-text">${exampleSlides(genesisExample, M.GEOMETRY, geom48).map(esc).join('<span class="arrow">→</span>')}</td></tr>`;

const lyrics = split.lyrics;
const bible = search.bible;
const nav = search.navigator;
const speech = search.speech;
const stress = search.speechStress;
const nextLyric = search.nextLyric;
const online = search.online;

const generated = new Date(split.generatedAt || Date.now());
const generatedLabel = generated.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
const sampleLabel = split.sample === 'full' ? 'full canon' : `${split.sample} verses per translation`;
const searchSampleLabel = `${bible.verses.toLocaleString()} verses`;

// Numbers used in the prose. Keeping them derived avoids a hand-edited report
// that drifts after the next benchmark run.
const bigReader = aggregate('big-output', 'reader-pauses');
const bigNearest = aggregate('big-output', 'nearest-punctuation');
const bigGeometry = aggregate('big-output', 'geometry');
const defReader = aggregate('default-output', 'reader-pauses');
const defGeometry = aggregate('default-output', 'geometry');
const defNearest = aggregate('default-output', 'nearest-punctuation');
const defLegacy = aggregate('default-output', 'legacy');
const defLegacyPunctuation = aggregate('default-output', 'legacy-punctuation');
const nivNearest = translationAggregate('NIV', 'big-output', 'nearest-punctuation');
const nivLegacyPunctuation = translationAggregate('NIV', 'default-output', 'legacy-punctuation');
const legacyMax = Math.max(
  ...TRANSLATIONS.map((t) => split.translations[t].configs['char100'].methods.legacy.maxSlide),
);

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Selah — Splitting & Search Benchmark</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0b0d12;
    --panel: #12151d;
    --panel-2: #171b25;
    --line: #272d3a;
    --text: #e8eaf0;
    --muted: #9aa3b5;
    --dim: #6f7889;
    --accent: #7ddbd3;
    --accent-2: #f5c26b;
    --good: #64d69a;
    --warn: #f5c26b;
    --bad: #ff7b7b;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    --sans: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  * { box-sizing: border-box; }
  html { background: var(--bg); }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.55 var(--sans);
    -webkit-font-smoothing: antialiased;
  }
  .page { max-width: 1220px; margin: 0 auto; padding: 40px 26px 80px; }
  .eyebrow { color: var(--accent); font: 600 11px/1 var(--mono); letter-spacing: .16em; text-transform: uppercase; }
  h1 { font-size: clamp(30px, 4vw, 48px); line-height: 1.05; letter-spacing: -.03em; margin: 12px 0 10px; }
  h2 { font-size: 22px; letter-spacing: -.02em; margin: 0 0 6px; }
  h3 { font-size: 15px; margin: 0 0 8px; }
  p { margin: 0 0 12px; color: var(--muted); }
  a { color: var(--accent); }
  .lede { max-width: 820px; font-size: 16px; color: #c7cbd6; }
  .meta { display: flex; flex-wrap: wrap; gap: 8px 18px; color: var(--dim); font: 12px/1.4 var(--mono); margin-top: 16px; }
  .grid { display: grid; gap: 14px; }
  .cards { grid-template-columns: repeat(4, minmax(0, 1fr)); margin: 28px 0 34px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 16px 18px; }
  .card .k { color: var(--dim); font: 600 10px/1.2 var(--mono); letter-spacing: .12em; text-transform: uppercase; }
  .card .v { font-size: 28px; line-height: 1; letter-spacing: -.04em; margin: 8px 0 6px; }
  .card .v small { font-size: 12px; letter-spacing: 0; color: var(--muted); }
  .card .s { color: var(--muted); font-size: 12px; }
  section { margin: 42px 0; }
  .section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
  .section-head .tag { color: var(--dim); font: 11px/1 var(--mono); }
  .panel { background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 20px; }
  .findings { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .finding { background: var(--panel-2); border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; }
  .finding strong { color: var(--text); }
  .finding p { margin: 6px 0 0; font-size: 13px; }
  .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th { text-align: left; color: var(--dim); font: 600 10px/1.2 var(--mono); letter-spacing: .08em; text-transform: uppercase; padding: 12px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  td { padding: 10px; border-bottom: 1px solid #1e2330; vertical-align: top; }
  tr:last-child td { border-bottom: 0; }
  tbody tr:hover { background: #161a24; }
  tbody tr.highlight { background: #10201f; }
  tbody tr.highlight:hover { background: #142825; }
  .num { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .method { font-weight: 600; color: #d9dde6; }
  .method.new { color: var(--accent); }
  .badge { display: inline-block; min-width: 48px; padding: 2px 7px; border-radius: 999px; font: 600 11px/1.5 var(--mono); text-align: center; }
  .badge.good { color: var(--good); background: #123024; border: 1px solid #1f5a3c; }
  .badge.warn { color: var(--warn); background: #2d2414; border: 1px solid #5c4a22; }
  .badge.bad { color: var(--bad); background: #32191d; border: 1px solid #633039; }
  .good-text { color: var(--good); }
  .warn-text { color: var(--warn); }
  .bad-text { color: var(--bad); }
  .muted { color: var(--dim); }
  .example { font-size: 12.5px; line-height: 1.7; min-width: 260px; }
  .arrow { color: var(--dim); padding: 0 7px; font-family: var(--mono); }
  .note { color: var(--dim); font-size: 12px; margin-top: 8px; }
  .callout { border-left: 3px solid var(--accent); background: #10201f; padding: 14px 16px; border-radius: 0 12px 12px 0; color: #c7d9d6; margin: 16px 0; }
  .callout.warn { border-color: var(--warn); background: #251f13; color: #e3d3b6; }
  .callout.bad { border-color: var(--bad); background: #2a171a; color: #e9c4c8; }
  .code { background: #080a0f; border: 1px solid var(--line); border-radius: 10px; padding: 13px 15px; overflow-x: auto; color: #cbd2df; font: 12px/1.65 var(--mono); }
  .code .c { color: var(--dim); }
  .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .stat { display: flex; justify-content: space-between; gap: 12px; padding: 7px 0; border-bottom: 1px solid #1e2330; font-size: 12.5px; }
  .stat:last-child { border-bottom: 0; }
  .stat span:last-child { font-family: var(--mono); color: #d9dde6; }
  ul { margin: 8px 0 0; padding-left: 18px; color: var(--muted); }
  li { margin: 5px 0; }
  .small { font-size: 11.5px; }
  @media (max-width: 860px) {
    .cards { grid-template-columns: 1fr 1fr; }
    .findings, .cols { grid-template-columns: 1fr; }
    .page { padding: 26px 16px 60px; }
  }
</style>
</head>
<body>
<div class="page">
  <div class="eyebrow">Selah · benchmark report</div>
  <h1>Splitting &amp; search, measured against a reader</h1>
  <p class="lede">Every user-selectable Bible split method, the lyric splitter, and every local search surface in the app. The splitting question is not “how many characters fit?” — it is “is this a place a reader would stop?” The search question is not only “did it find the verse?” — it is “which engine actually runs and how fast?”</p>
  <div class="meta">
    <span>Generated ${esc(generatedLabel)}</span>
    <span>${esc(sampleLabel)} · ${split.totalVerses.toLocaleString()} verses loaded</span>
    <span>Search sample: ${searchSampleLabel}</span>
    <span>${TRANSLATIONS.join(' / ')} + OpenHymnal</span>
  </div>

  <div class="grid cards">
    <div class="card"><div class="k">Bible split methods</div><div class="v">7</div><div class="s">Six shipped + reader pauses</div></div>
    <div class="card"><div class="k">Breaks measured</div><div class="v">${(bigReader.boundaries + defReader.boundaries).toLocaleString()}</div><div class="s">Across three translation passes</div></div>
    <div class="card"><div class="k">Worst legacy fight</div><div class="v">${fmt(defLegacy.fightingPct)}%</div><div class="s">of breaks are not punctuation pauses</div></div>
    <div class="card"><div class="k">Bible quotes</div><div class="v">${fmt(bible.quotes.experimental.top1)}%</div><div class="s">top-1 on the shipping path</div></div>
  </div>

  <div class="callout">
    <strong>The one-line answer.</strong> <strong>Nearest punctuation</strong> is still the best pure character-budget splitter, but it leaves closing quotes behind in modern translations. <strong>Legacy</strong> and <strong>Balanced + punctuation</strong> fight the sentence most of the time. <strong>Geometry</strong> fits the screen but picks bare gaps after articles and prepositions. The new <strong>Reader pauses</strong> method uses the benchmark’s clean-ideal model and wins the large-output comparison: ${fmt(bigReader.logicalPct)}% punctuation breaks, ${fmt(bigReader.fightingPct)}% fights, ${fmt(bigReader.slidesPerSplit, 2)} slides per split verse, and zero line overflow.
  </div>

  <section>
    <div class="section-head"><div><div class="eyebrow">Part 01</div><h2>Splitting</h2></div><div class="tag">${esc(sampleLabel)}</div></div>

    <div class="findings">
      <div class="finding"><strong>Legacy is the centre-cut, and it reads like one.</strong><p>${fmt(defLegacy.fightingPct)}% of breaks are bare word gaps or dangling function words. Its three-segment cap produced a ${legacyMax}-character slide. It uses the fewest slides (${fmt(defLegacy.slidesPerSplit, 2)} per split verse) because it gives up on the sentence.</p></div>
      <div class="finding"><strong>“Balanced + punctuation” re-breaks the text.</strong><p>The punctuation scan is clean; the balance step then moves words across the line. ${fmt(defLegacyPunctuation.fightingPct)}% of breaks fight, and NIV gets a space before a closing bracket in ${fmt(nivLegacyPunctuation?.spaceBeforeCloseVerses ?? 0, 0)} sampled verses.</p></div>
      <div class="finding"><strong>Nearest punctuation is good, then hits curly quotes.</strong><p>${fmt(defNearest.logicalPct)}% logical on the aggregate, but NIV drops to ${fmt(nivNearest?.logicalPct)}% logical and ${fmt(nivNearest?.fightingPct)}% fights. The visible symptom is a slide that begins with <span class="bad-text">”</span> because the break landed after the period and before the quote.</p></div>
      <div class="finding"><strong>Geometry fits the screen, not the phrase.</strong><p>At the default 48px / 2-line band, only ${fmt(defGeometry.cleanAvailablePct)}% of verses have a punctuation-only segmentation; geometry still picks a dangling function gap in ${fmt(defGeometry.fightingPct)}% of breaks, e.g. “the” → “earth.” Its line-overflow rate is ${fmt(defGeometry.lineOverflowPct)}%.</p></div>
      <div class="finding"><strong>Geometry + punctuation does not enforce geometry.</strong><p>At 48px it overflows the 2-line band on ${fmt(aggregate('default-output', 'geometry-punctuation').lineOverflowPct)}% of slides. The packer never splits an oversized unit; it only decides when to flush. Punctuation-clean, but not screen-clean.</p></div>
      <div class="finding"><strong>Tag-safe is nearest punctuation for plain text.</strong><p>Its only difference is balanced markup. Import a red-letter Bible and it keeps <span class="mono">&lt;span class="wj"&gt;</span> open/closed per slide; with plain text it inherits the same quote orphan as nearest punctuation.</p></div>
      <div class="finding"><strong>Reader pauses is the benchmark-derived method.</strong><p>It solves the punctuation-clean, screen-fit DP: sentence ends cost 0, clause ends cost 2, a bare gap costs 60, and a dangling function word or orphaned closing mark costs more than a whole extra slide. At 72px / 3 lines: ${fmt(bigReader.logicalPct)}% logical, ${fmt(bigReader.fightingPct)}% fights, ${fmt(bigReader.slidesPerSplit, 2)} slides per split verse, ${fmt(bigReader.lineOverflowPct)}% line overflow.</p></div>
      <div class="finding"><strong>The 48px default is the constraint, not the algorithm.</strong><p>At 48px / 2 lines only ${fmt(defReader.cleanAvailablePct)}% of verses can be split with punctuation alone. Reader pauses chooses the least-bad word gap (${fmt(defReader.fightingPct)}% fights vs ${fmt(defGeometry.fightingPct)}% for geometry) and still has zero line overflow; the cost is more bare gaps (${fmt(defReader.logicalPct)}% logical). Raise the line budget or font size to get the clean result.</p></div>
    </div>

    <h3 style="margin-top:28px">Character budget 100 — the non-geometry family</h3>
    <p class="note">Reader pauses and the geometry methods use the output slide budget instead of the 100-character budget; they are compared in the screen tables below. Tag-safe is byte-identical to nearest punctuation on plain text.</p>
    ${table(
      ['Method', 'Slides / split', 'Avg chars', 'Logical', 'Fight', 'Clean solution available', 'Avoidable fight', 'Line overflow', 'ms / 1k'],
      splitRows('char100', charMethods),
    )}

    <h3 style="margin-top:28px">Default output — 48px, 1080p, 24 chars × 2 safe lines</h3>
    <p class="note">This is what a fresh 1080p output gives the splitter. “Clean solution available” is the share of verses where punctuation alone can satisfy this budget. “Avoidable fight” is the share of those verses where the method still chose a non-punctuation break.</p>
    ${table(
      ['Method', 'Slides / split', 'Avg chars', 'Logical', 'Fight', 'Clean solution available', 'Avoidable fight', 'Line overflow', 'ms / 1k'],
      splitRows('default-output', fitMethods),
      { rowClass: (row) => (row[0].includes('Reader pauses') ? 'highlight' : '') },
    )}

    <h3 style="margin-top:28px">Big output — 72px, maxLines 3, 36 chars × 3 lines</h3>
    <p class="note">The configuration where the clean model is actually satisfiable for almost every verse. Reader pauses is the winner on breaks, slides, and fit.</p>
    ${table(
      ['Method', 'Slides / split', 'Avg chars', 'Logical', 'Fight', 'Clean solution available', 'Avoidable fight', 'Line overflow', 'ms / 1k'],
      splitRows('big-output', fitMethods),
      { rowClass: (row) => (row[0].includes('Reader pauses') ? 'highlight' : '') },
    )}

    <h3 style="margin-top:28px">Where it breaks — the same verses, three methods</h3>
    <p class="note">The quote examples are NIV at 72px / 3 lines. The Genesis example is KJV at 48px / 2 lines. Arrows are slide boundaries.</p>
    <div class="table-wrap"><table>
      <thead><tr><th>Passage</th><th>Nearest punctuation</th><th>Reader pauses</th><th>Geometry</th></tr></thead>
      <tbody>${exampleRows}${genesisRow}</tbody>
    </table></div>

    <h3 style="margin-top:28px">Lyric line splitter</h3>
    <div class="cols">
      <div class="panel">
        <div class="stat"><span>Long lines sampled</span><span>${lyrics.sampled.toLocaleString()} / ${lyrics.longLines.toLocaleString()}</span></div>
        <div class="stat"><span>Split lines</span><span>${lyrics.splitLines.toLocaleString()}</span></div>
        <div class="stat"><span>Slides per split line</span><span>${fmt(lyrics.slidesPerSplitLine, 2)}</span></div>
        <div class="stat"><span>Logical breaks</span><span>${fmt(lyrics.logicalPct)}%</span></div>
        <div class="stat"><span>Fighting breaks</span><span>${fmt(lyrics.fightingPct)}%</span></div>
        <div class="stat"><span>Slides over 80 chars</span><span>${fmt(lyrics.over80Pct)}%</span></div>
        <div class="stat"><span>Tiny tails (&lt;20 chars)</span><span>${fmt(lyrics.tinyTailPct)}%</span></div>
        <div class="stat"><span>Capitalized segments</span><span>${lyrics.capitalized.toLocaleString()}</span></div>
        <div class="stat"><span>Content loss</span><span>${lyrics.lossy}</span></div>
      </div>
      <div class="panel">
        <h3>What the lyric splitter does well</h3>
        <ul>
          <li>It preserves multi-word capitalized names and bracketed translations.</li>
          <li>${fmt(lyrics.logicalPct)}% of its breaks land on punctuation; only ${fmt(lyrics.fightingPct)}% fight.</li>
          <li>It keeps ${fmt(100 - lyrics.over80Pct)}% of produced slides within its own 80-character ceiling.</li>
        </ul>
        <h3 style="margin-top:16px">What to watch</h3>
        <ul>
          <li>It capitalizes every segment, so the display text is not textually identical to the source. That is a deliberate readability choice, not a content change.</li>
          <li>${fmt(lyrics.tinyTailPct)}% of split lines end with a tail under 20 characters. A minimum-tail merge would remove the “orphan word” slide.</li>
          <li>It shares the general bare-gap model; it does not know the output geometry.</li>
        </ul>
      </div>
    </div>
  </section>

  <section>
    <div class="section-head"><div><div class="eyebrow">Part 02</div><h2>Search</h2></div><div class="tag">${searchSampleLabel} · OpenHymnal · full-canon probes</div></div>

    <div class="callout warn"><strong>No MiniSearch.</strong> The dependency tree uses Fuse.js for the speech next-lyric lane; the Bible, file navigator, and speech verse detector are custom indexes. The app has ten search surfaces when the UI filters and remote providers are counted, not one.</div>

    <div class="findings">
      <div class="finding"><strong>The legacy Bible ranker is not viable for common-word quotes.</strong><p>${fmt(bible.quotes.old.top1)}% top-1, ${fmt(bible.quotes.old.emptyPct)}% empty on ${bible.verses.toLocaleString()} verses. It intersects every query term, then scores only the first 2×limit postings in canon order; late books fall off. <span class="mono">parseCombinedQuery</span> also treats short words like “so” as Song of Solomon. The shipping experimental path: ${fmt(bible.quotes.experimental.top1)}% top-1, ${fmt(bible.quotes.experimental.recall)}% recall@5, ${fmt(bible.quotes.experimental.emptyPct)}% empty.</p></div>
      <div class="finding"><strong>Navigator’s index is what makes typo search work.</strong><p>Typo top-1 goes from ${fmt(nav.typo.old.top1)}% (brute force) to ${fmt(nav.typo.indexed.top1)}% (indexed), with ${fmt(nav.typo.indexed.recall)}% recall@5. Line top-1 is ${fmt(nav.line.indexed.top1)}% and stanza is ${fmt(nav.stanza.indexed.top1)}%. Median latency is ${fmt(nav.line.indexed.medianMs, 2)}ms indexed vs ${fmt(nav.line.old.medianMs, 2)}ms brute.</p></div>
      <div class="finding"><strong>Speech verse search is accurate; full-canon latency is the watch item.</strong><p>${fmt(speech.top1)}% top-1 on ${speech.corpus}, but ${fmt(speech.medianMs)}ms median, ${fmt(speech.p95Ms)}ms p95, ${fmt(speech.maxMs)}ms worst on the sample. Full-canon probes ranged ${fmt(Math.min(...(stress?.probes || [{ ms: 0 }]).map((p) => p.ms)))}–${fmt(Math.max(...(stress?.probes || [{ ms: 0 }]).map((p) => p.ms)))}ms. Candidate scoring, not lookup, is the cost; the full-canon probes show the tail.</p></div>
      <div class="finding"><strong>Next lyric is fast and mostly right.</strong><p>${fmt(nextLyric.top1)}% top-1 and ${fmt(nextLyric.matchRate)}% match rate over ${nextLyric.queries} hymn tails; median ${fmt(nextLyric.medianMs, 2)}ms. Fuse is rebuilt per call, which is fine for a 20-line song and wasteful for a long set.</p></div>
      <div class="finding"><strong>Online metadata ranking is correct but the slowest local ranker.</strong><p>${fmt(online.exact.top1)}% top-1 on exact, “title by artist”, and typo queries; ${fmt(online.exact.medianMs, 2)}ms median / ${fmt(online.exact.p95Ms, 2)}ms p95. Known-artist inference runs on every <span class="mono">mergeResults</span> call. Cache <span class="mono">analyzeQuery</span> per input.</p></div>
      <div class="finding"><strong>The rest are not ranked engines.</strong><p>In-song quick find and canvas find are case-insensitive substring scans. Online Bible search is a network provider. MCP “search” is config-key lookup. None should be compared to the Bible/navigator/speech rankers.</p></div>
    </div>

    <h3 style="margin-top:28px">Bible search — reference, quote, typo</h3>
    ${table(
      ['Query type', 'Engine', 'Top-1', 'Recall@5', 'Empty', 'Median', 'p95', 'Max'],
      [
        ['Reference', 'Legacy', `${fmt(bible.references.old.top1)}%`, `${fmt(bible.references.old.recall)}%`, `${fmt(bible.references.old.emptyPct)}%`, `${fmt(bible.references.old.medianMs, 2)}ms`, `${fmt(bible.references.old.p95Ms, 2)}ms`, `${fmt(bible.references.old.maxMs, 1)}ms`],
        ['Reference', 'Experimental', `${fmt(bible.references.experimental.top1)}%`, `${fmt(bible.references.experimental.recall)}%`, `${fmt(bible.references.experimental.emptyPct)}%`, `${fmt(bible.references.experimental.medianMs, 2)}ms`, `${fmt(bible.references.experimental.p95Ms, 2)}ms`, `${fmt(bible.references.experimental.maxMs, 1)}ms`],
        ['Quote', 'Legacy', `<span class="bad-text">${fmt(bible.quotes.old.top1)}%</span>`, `${fmt(bible.quotes.old.recall)}%`, `<span class="bad-text">${fmt(bible.quotes.old.emptyPct)}%</span>`, `${fmt(bible.quotes.old.medianMs, 2)}ms`, `${fmt(bible.quotes.old.p95Ms, 2)}ms`, `${fmt(bible.quotes.old.maxMs, 1)}ms`],
        ['Quote', 'Experimental', `<span class="good-text">${fmt(bible.quotes.experimental.top1)}%</span>`, `${fmt(bible.quotes.experimental.recall)}%`, `${fmt(bible.quotes.experimental.emptyPct)}%`, `${fmt(bible.quotes.experimental.medianMs, 2)}ms`, `${fmt(bible.quotes.experimental.p95Ms, 2)}ms`, `${fmt(bible.quotes.experimental.maxMs, 1)}ms`],
        ['Typo', 'Legacy', `<span class="bad-text">${fmt(bible.typos.old.top1)}%</span>`, `${fmt(bible.typos.old.recall)}%`, `${fmt(bible.typos.old.emptyPct)}%`, `${fmt(bible.typos.old.medianMs, 2)}ms`, `${fmt(bible.typos.old.p95Ms, 2)}ms`, `${fmt(bible.typos.old.maxMs, 1)}ms`],
        ['Typo', 'Experimental', `<span class="good-text">${fmt(bible.typos.experimental.top1)}%</span>`, `${fmt(bible.typos.experimental.recall)}%`, `${fmt(bible.typos.experimental.emptyPct)}%`, `${fmt(bible.typos.experimental.medianMs, 2)}ms`, `${fmt(bible.typos.experimental.p95Ms, 2)}ms`, `${fmt(bible.typos.experimental.maxMs, 1)}ms`],
      ],
    )}
    <p class="note">Index build: ${bible.indexBuildMs}ms. ${bible.verses.toLocaleString()} of ${bible.totalVerses.toLocaleString()} verses sampled; experimental builds the lazy word-pair index on the first quote query. Reference accuracy is ${fmt(bible.references.old.top1)}% legacy / ${fmt(bible.references.experimental.top1)}% experimental.</p>

    <h3 style="margin-top:28px">File navigator / lyrics</h3>
    ${table(
      ['Query type', 'Engine', 'Top-1', 'Recall@5', 'Empty', 'Median', 'p95'],
      [
        ['Line', 'Brute force', `${fmt(nav.line.old.top1)}%`, `${fmt(nav.line.old.recall)}%`, `${fmt(nav.line.old.emptyPct)}%`, `${fmt(nav.line.old.medianMs, 2)}ms`, `${fmt(nav.line.old.p95Ms, 2)}ms`],
        ['Line', 'Token index', `${fmt(nav.line.indexed.top1)}%`, `${fmt(nav.line.indexed.recall)}%`, `${fmt(nav.line.indexed.emptyPct)}%`, `${fmt(nav.line.indexed.medianMs, 2)}ms`, `${fmt(nav.line.indexed.p95Ms, 2)}ms`],
        ['Stanza', 'Brute force', `${fmt(nav.stanza.old.top1)}%`, `${fmt(nav.stanza.old.recall)}%`, `${fmt(nav.stanza.old.emptyPct)}%`, `${fmt(nav.stanza.old.medianMs, 2)}ms`, `${fmt(nav.stanza.old.p95Ms, 2)}ms`],
        ['Stanza', 'Token index', `${fmt(nav.stanza.indexed.top1)}%`, `${fmt(nav.stanza.indexed.recall)}%`, `${fmt(nav.stanza.indexed.emptyPct)}%`, `${fmt(nav.stanza.indexed.medianMs, 2)}ms`, `${fmt(nav.stanza.indexed.p95Ms, 2)}ms`],
        ['Typo', 'Brute force', `<span class="bad-text">${fmt(nav.typo.old.top1)}%</span>`, `${fmt(nav.typo.old.recall)}%`, `<span class="bad-text">${fmt(nav.typo.old.emptyPct)}%</span>`, `${fmt(nav.typo.old.medianMs, 2)}ms`, `${fmt(nav.typo.old.p95Ms, 2)}ms`],
        ['Typo', 'Token index', `<span class="good-text">${fmt(nav.typo.indexed.top1)}%</span>`, `${fmt(nav.typo.indexed.recall)}%`, `${fmt(nav.typo.indexed.emptyPct)}%`, `${fmt(nav.typo.indexed.medianMs, 2)}ms`, `${fmt(nav.typo.indexed.p95Ms, 2)}ms`],
        ['Title', 'Brute force', `${fmt(nav.title.old.top1)}%`, `${fmt(nav.title.old.recall)}%`, `${fmt(nav.title.old.emptyPct)}%`, `${fmt(nav.title.old.medianMs, 2)}ms`, `${fmt(nav.title.old.p95Ms, 2)}ms`],
        ['Title', 'Token index', `${fmt(nav.title.indexed.top1)}%`, `${fmt(nav.title.indexed.recall)}%`, `${fmt(nav.title.indexed.emptyPct)}%`, `${fmt(nav.title.indexed.medianMs, 2)}ms`, `${fmt(nav.title.indexed.p95Ms, 2)}ms`],
      ],
    )}
    <p class="note">${nav.corpus}. Index build: ${nav.indexBuildMs}ms. Brute force is fast at ${nav.corpus} only because it usually returns nothing on typos.</p>

    <div class="cols" style="margin-top:28px">
      <div class="panel">
        <h3>Speech verse detector</h3>
        <div class="stat"><span>Corpus</span><span>${esc(speech.corpus)}</span></div>
        <div class="stat"><span>Top-1</span><span class="good-text">${fmt(speech.top1)}%</span></div>
        <div class="stat"><span>Median / p95</span><span>${fmt(speech.medianMs)}ms / ${fmt(speech.p95Ms)}ms</span></div>
        <div class="stat"><span>Worst sample</span><span>${fmt(speech.maxMs)}ms</span></div>
        <div class="stat"><span>Index build</span><span>${fmt(speech.indexBuildMs, 0)}ms</span></div>
        <p class="note">Full-canon warmth probes are listed below. Accuracy is not the problem; tail latency is.</p>
        ${stress ? table(['Probe', 'Time', 'Result'], [
          ...stress.probes.map((p) => [esc(p.query), `${fmt(p.ms)}ms`, p.got || '(none)']),
        ]) : ''}
      </div>
      <div class="panel">
        <h3>Speech next lyric + online metadata</h3>
        <div class="stat"><span>Next lyric top-1</span><span class="good-text">${fmt(nextLyric.top1)}%</span></div>
        <div class="stat"><span>Next lyric match rate</span><span>${fmt(nextLyric.matchRate)}%</span></div>
        <div class="stat"><span>Next lyric median</span><span>${fmt(nextLyric.medianMs, 2)}ms</span></div>
        <div class="stat"><span>Online exact / combined / typo</span><span>${fmt(online.exact.top1)}% / ${fmt(online.combined.top1)}% / ${fmt(online.typo.top1)}%</span></div>
        <div class="stat"><span>Online exact median / p95</span><span>${fmt(online.exact.medianMs, 2)}ms / ${fmt(online.exact.p95Ms, 2)}ms</span></div>
        <div class="stat"><span>Online artist top-3</span><span>${fmt(online.artist.top3)}%</span></div>
        <p class="note">Fuse is rebuilt for every next-lyric call. Online metadata runs the full known-artist inference per query; both are visible above.</p>
      </div>
    </div>

    <h3 style="margin-top:28px">Every search surface found</h3>
    ${table(
      ['Surface', 'Entry point', 'Engine', 'Measured'],
      search.inventory.map((item) => [
        `<strong>${esc(item.surface)}</strong>`,
        `<span class="mono small">${esc(item.entry)}</span>`,
        esc(item.engine),
        esc(item.measured),
      ]),
    )}
  </section>

  <section>
    <div class="section-head"><div><div class="eyebrow">Part 03</div><h2>Reproduce</h2></div><div class="tag">the whole report, from source</div></div>
    <div class="panel">
      <p>One command regenerates the JSON and this HTML. The splitting step samples 1,500 verses per translation; the search step samples 6,000 verses for the Bible tables and builds the full-canon speech probes.</p>
      <pre class="code">npm run benchmark:display</pre>
      <p class="small muted">Individual pieces:</p>
      <pre class="code">node scripts/benchmark-splitting.mjs --sample 1500
node scripts/benchmark-search.mjs --verses 6000 --queries 60 --stress
node scripts/render-benchmark-report.mjs</pre>
      <p class="small muted">Full canon (slower):</p>
      <pre class="code">node scripts/benchmark-splitting.mjs --full
node scripts/benchmark-search.mjs --full --queries 120 --stress
node scripts/render-benchmark-report.mjs</pre>
      <p class="small muted" style="margin-top:14px">Data files: <span class="mono">benchmarks/splitting.json</span>, <span class="mono">benchmarks/search.json</span>. The report is self-contained; no server is needed.</p>
    </div>
  </section>
</div>
</body>
</html>`;

mkdirSync(path.dirname(OUT_FILE), { recursive: true });
writeFileSync(OUT_FILE, html);
console.log(`Wrote ${OUT_FILE} (${(html.length / 1024).toFixed(1)} KB)`);
process.exit(0);
