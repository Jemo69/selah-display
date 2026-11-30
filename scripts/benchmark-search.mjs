#!/usr/bin/env node
/**
 * Search-surface benchmark.
 *
 * The app has more than one search. This script inventories every search path
 * and measures the local ranked engines on real corpora:
 *   - Bible reference + quote search: legacy `searchBible` vs the shipping
 *     `searchBibleExperimental` path (pair index, two-tier fuzzy).
 *   - Lyrics / file navigator: brute `scoreNavigatorSearchRecord` vs the
 *     indexed pipeline used by the file navigator.
 *   - Speech verse detector: inverted-index `scoreVerses`.
 *   - Speech next-lyric lane: Fuse.js `rankNextLyric`.
 *   - Online lyrics metadata ranking: `mergeResults`.
 *
 * Usage:
 *   node scripts/benchmark-search.mjs
 *   node scripts/benchmark-search.mjs --full
 *   node scripts/benchmark-search.mjs --bible /path/KJV.xml --verses 5000
 *
 * Output: benchmarks/search.json
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  buildSearchIndex,
  searchBible,
  searchBibleExperimental,
} from '../shared/bible/index.js';
import {
  prepareNavigatorSearchRecord,
  parseFileNavigatorQueryCached,
  isWeakNavigatorTerm,
  extractSubstantiveFlatTerms,
  scoreNavigatorSearchRecord,
  scoreNavigatorSearchRecordExperimental,
} from '../shared/fileNavigatorSearch.js';
import { createNavigatorTokenIndex } from '../shared/navigatorTokenIndex.js';
import { buildVerseIndex } from '../src/speech/verseIndex.js';
import { scoreVerses } from '../src/speech/verseScore.js';
import { mergeResults } from '../main/lyricsProviders/searchAlgorithm.js';

// Fuse.js is a normal app dependency, but keep the benchmark runnable in a
// production-only install. The next-lyric lane reports itself as skipped when
// the module cannot be loaded.
let rankNextLyric = null;
try {
  ({ rankNextLyric } = await import('../src/speech/rankNextLyric.js'));
} catch (error) {
  console.warn(`[skip] speech next-lyric lane: ${error.message}`);
}

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DEFAULT_KJV = '/home/jemo/projects/video-psalm-reverse-eng-v-2/gpui-app/bibles/KJV.xml';
const OPENHYMNAL = path.join(ROOT, 'shared/data/openhymnal-bundle.json');
const OUT_DIR = path.join(ROOT, 'benchmarks');
const OUT_FILE = path.join(OUT_DIR, 'search.json');

function parseArgs(argv) {
  const out = { bible: DEFAULT_KJV, verses: 6000, full: false, out: OUT_FILE, queries: 120, speechVerses: 3000, stress: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--bible') out.bible = argv[++i];
    else if (a === '--verses') out.verses = Math.max(500, Number(argv[++i]) || 6000);
    else if (a === '--full') out.full = true;
    else if (a === '--queries') out.queries = Math.max(5, Number(argv[++i]) || 120);
    else if (a === '--speech-verses') out.speechVerses = Math.max(300, Number(argv[++i]) || 3000);
    else if (a === '--stress') out.stress = true;
    else if (a === '--out') out.out = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
      process.exit(0);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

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
  return decodeXml(String(inner || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseBibleXml(xml, label) {
  const rows = [];
  if (/<XMLBIBLE\b/i.test(xml)) {
    const bookRe = /<BIBLEBOOK\b([^>]*)>([\s\S]*?)<\/BIBLEBOOK>/gi;
    let book;
    while ((book = bookRe.exec(xml)) !== null) {
      const ba = parseAttrs(book[1]);
      const chapterRe = /<CHAPTER\b([^>]*)>([\s\S]*?)<\/CHAPTER>/gi;
      let chapter;
      while ((chapter = chapterRe.exec(book[2])) !== null) {
        const ca = parseAttrs(chapter[1]);
        const verseRe = /<VERS\b([^>]*)>([\s\S]*?)<\/VERS>/gi;
        let verse;
        while ((verse = verseRe.exec(chapter[2])) !== null) {
          const va = parseAttrs(verse[1]);
          const text = plainText(verse[2]);
          if (!text) continue;
          rows.push({
            t: label,
            b: ba.bname || ba.bsname || '',
            bn: Number(ba.bnumber) || 0,
            c: Number(ca.cnumber) || 0,
            v: Number(va.vnumber) || 0,
            text,
          });
        }
      }
    }
    return rows;
  }
  const verseRe = /<verse\b([^>]*)>([\s\S]*?)<\/verse>/gi;
  let verse;
  while ((verse = verseRe.exec(xml)) !== null) {
    const va = parseAttrs(verse[1]);
    const text = plainText(verse[2]);
    if (!text) continue;
    const parts = String(va.osisID || '').split('.');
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

function buildBible(rows, label) {
  const bookMap = new Map();
  for (const row of rows) {
    if (!bookMap.has(row.bn)) bookMap.set(row.bn, { number: row.bn, name: row.b, chapters: new Map() });
    const book = bookMap.get(row.bn);
    if (!book.chapters.has(row.c)) book.chapters.set(row.c, { number: row.c, verses: [] });
    book.chapters.get(row.c).verses.push({ number: row.v, text: row.text });
  }
  const books = [...bookMap.values()]
    .sort((a, b) => a.number - b.number)
    .map((book) => ({
      ...book,
      chapters: [...book.chapters.values()].sort((a, b) => a.number - b.number),
    }));
  const bible = { id: label, name: label, books, bookMap: {} };
  for (const book of books) {
    bible.bookMap[book.number] = book;
    book.chapterMap = {};
    for (const chapter of book.chapters) {
      book.chapterMap[chapter.number] = chapter;
      chapter.verseMap = {};
      for (const verse of chapter.verses) chapter.verseMap[verse.number] = verse;
    }
  }
  return bible;
}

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

const rng = mulberry32(0x5eed1234);
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const shuffle = (arr) => {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

function sample(arr, n) {
  if (arr.length <= n) return [...arr];
  return shuffle(arr).slice(0, n);
}

function pct(a, b) { return b ? (100 * a) / b : 0; }
function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}
function latency(values) {
  return {
    medianMs: Number(percentile(values, 50).toFixed(3)),
    p95Ms: Number(percentile(values, 95).toFixed(3)),
    maxMs: Number(Math.max(...values).toFixed(3)),
  };
}

function scoreRun(queries, run, truth, limit = 5) {
  const latencies = [];
  let top1 = 0;
  let recall = 0;
  let empty = 0;
  const misses = [];
  for (const q of queries) {
    const t0 = performance.now();
    const results = run(q.query);
    latencies.push(performance.now() - t0);
    if (!results || results.length === 0) {
      empty++;
      if (misses.length < 8) misses.push({ query: q.query, truth: truth(q), got: [] });
      continue;
    }
    const got = results.slice(0, limit).map((r) => r.reference || r.filePath || r.title);
    const expected = truth(q);
    if (got[0] === expected) top1++;
    if (got.includes(expected)) recall++;
    else if (misses.length < 8) misses.push({ query: q.query, truth: expected, got });
  }
  return {
    queries: queries.length,
    top1: pct(top1, queries.length),
    recall: pct(recall, queries.length),
    emptyPct: pct(empty, queries.length),
    ...latency(latencies),
    misses,
  };
}

// ---------------------------------------------------------------------------
// 1. Bible search
// ---------------------------------------------------------------------------
function benchBible(rows) {
  const bible = buildBible(rows, 'KJV');
  let t0 = performance.now();
  bible.searchIndex = buildSearchIndex(bible);
  const indexBuildMs = performance.now() - t0;
  console.log(`  Bible index built in ${indexBuildMs.toFixed(0)}ms`);

  const indexed = bible;
  const allRows = rows;
  const refQueries = [];
  const quoteQueries = [];
  const typoQueries = [];
  const candidates = allRows.filter((r) => String(r.text).split(/\s+/).length >= 10);

  for (const row of sample(allRows, args.queries)) {
    refQueries.push({
      query: `${row.b} ${row.c}:${row.v}`,
      truth: `${row.b} ${row.c}:${row.v}`,
    });
  }
  for (const row of sample(candidates, args.queries)) {
    const words = row.text.replace(/[“”‘’"]/g, '').split(/\s+/).filter(Boolean);
    if (words.length < 8) continue;
    const start = Math.max(0, Math.floor(words.length / 2) - 3);
    const snippet = words.slice(start, start + 5).join(' ');
    quoteQueries.push({ query: snippet, truth: `${row.b} ${row.c}:${row.v}` });
    const longest = snippet.split(/\s+/).reduce((a, b) => (a.length >= b.length ? a : b));
    if (longest.length >= 5) {
      const mid = Math.floor(longest.length / 2);
      const typo = longest.slice(0, mid) + longest.slice(mid + 1);
      typoQueries.push({
        query: snippet.replace(longest, typo),
        truth: `${row.b} ${row.c}:${row.v}`,
      });
    }
  }

  // Build the lazy pair index before timing so the first quote query is not
  // charged for a one-time index build.
  searchBibleExperimental(indexed, 'for God so loved the world', {}, 5);

  const runReference = (engine) => (q) => engine(indexed, q, {}, 5);
  const runText = (engine) => (q) => engine(indexed, q, {}, 5);

  console.log(`  ${refQueries.length} reference, ${quoteQueries.length} quote, ${typoQueries.length} typo queries`);
  const oldRef = scoreRun(refQueries, runReference(searchBible), (q) => q.truth);
  const newRef = scoreRun(refQueries, runReference(searchBibleExperimental), (q) => q.truth);
  console.log('  references done');
  const oldQuotes = scoreRun(quoteQueries, runText(searchBible), (q) => q.truth);
  const newQuotes = scoreRun(quoteQueries, runText(searchBibleExperimental), (q) => q.truth);
  console.log('  quotes done');
  const oldTypos = scoreRun(typoQueries, runText(searchBible), (q) => q.truth);
  const newTypos = scoreRun(typoQueries, runText(searchBibleExperimental), (q) => q.truth);
  console.log('  typos done');

  return {
    corpus: `${rows.length} verses`,
    indexBuildMs: Number(indexBuildMs.toFixed(1)),
    references: { old: oldRef, experimental: newRef },
    quotes: { old: oldQuotes, experimental: newQuotes },
    typos: { old: oldTypos, experimental: newTypos },
  };
}

// ---------------------------------------------------------------------------
// 2. Lyrics / file navigator
// ---------------------------------------------------------------------------
function indexedNavigatorSearch(records, byKey, index, query, limit = 5) {
  const fresh = parseFileNavigatorQueryCached(query);
  const parsed = { ...fresh, terms: [...fresh.terms], fileTypes: [...fresh.fileTypes] };
  parsed.searchContent = true;
  let candidateKeys = null;
  let singleWeakStem = false;
  if (parsed.terms.length === 1 && isWeakNavigatorTerm(parsed.terms[0])) {
    singleWeakStem = true;
    candidateKeys = index.findStemKeys(parsed.terms[0]);
  }
  if (!candidateKeys) {
    if (parsed.terms.length >= 3 && !singleWeakStem) {
      candidateKeys = index.findRarestUnigramKeys(parsed.terms, 12);
    }
    if ((!candidateKeys || candidateKeys.size === 0) && parsed.terms.length >= 3) {
      candidateKeys = index.findPhraseCandidateKeys(parsed.terms);
    }
  }
  if ((!candidateKeys || candidateKeys.size === 0) && !singleWeakStem) {
    const withVariants = index.findCandidatesWithVariants(parsed.terms);
    candidateKeys = withVariants.keys;
    if (withVariants.variants && Object.keys(withVariants.variants).length > 0) {
      parsed.fuzzyVariants = withVariants.variants;
    }
  }

  const scored = [];
  const seenPaths = new Set();
  if (candidateKeys && candidateKeys.size > 0) {
    for (const key of candidateKeys) {
      const rec = byKey.get(key);
      if (!rec) continue;
      const m = scoreNavigatorSearchRecordExperimental(rec, parsed);
      if (m) {
        scored.push({ rec, score: m.score, phrase: m.phrase === true });
        seenPaths.add(rec.filePath);
      }
    }
  }
  if (parsed.terms.length >= 2 && !singleWeakStem && !scored.some((s) => s.phrase)) {
    const substantive = extractSubstantiveFlatTerms(parsed);
    const { keys: inflectionKeys, variants: inflectionVariants } =
      index.findInflectionExpandedKeys(substantive, { exclude: seenPaths });
    if (inflectionVariants && Object.keys(inflectionVariants).length > 0) {
      const merged = { ...(parsed.fuzzyVariants || {}) };
      for (const term of Object.keys(inflectionVariants)) {
        const incoming = inflectionVariants[term] || [];
        const existing = merged[term];
        if (incoming.length > 0) merged[term] = [...new Set([...(existing || []), ...incoming])];
        else if (!(term in merged)) merged[term] = [];
      }
      parsed.fuzzyVariants = merged;
    }
    for (const key of inflectionKeys || []) {
      const rec = byKey.get(key);
      if (!rec || seenPaths.has(rec.filePath)) continue;
      const m = scoreNavigatorSearchRecordExperimental(rec, parsed);
      if (m) scored.push({ rec, score: m.score, phrase: m.phrase === true });
    }
  }
  if (scored.length === 0) {
    for (const rec of records) {
      const m = scoreNavigatorSearchRecordExperimental(rec, parsed);
      if (m) scored.push({ rec, score: m.score, phrase: m.phrase === true });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => ({ filePath: s.rec.filePath }));
}

function benchNavigator(hymns) {
  const records = hymns.map((hymn) => prepareNavigatorSearchRecord({
    filePath: `/hymns/${hymn.id}.txt`,
    fileName: `${hymn.title}.txt`,
    fileType: 'txt',
    contentText: `${hymn.title}\n\n${(hymn.lyrics || []).join('\n')}`,
    modifiedMs: 0,
  }));
  const byKey = new Map(records.map((r) => [r.filePath, r]));
  let t0 = performance.now();
  const index = createNavigatorTokenIndex();
  for (const record of records) index.indexRecordTokens(record);
  const indexBuildMs = performance.now() - t0;

  const lineEntries = [];
  for (const hymn of hymns) {
    const lines = (hymn.lyrics || []).filter((line) => line.split(/\s+/).length >= 6);
    for (let i = 0; i < lines.length; i++) {
      lineEntries.push({ hymn, line: lines[i], next: lines[i + 1] || null });
    }
  }

  const makeSnippet = (line) => {
    const words = line.split(/\s+/).filter(Boolean);
    if (words.length <= 5) return words.join(' ');
    const start = Math.floor(rng() * Math.max(1, words.length - 5));
    return words.slice(start, start + 5).join(' ');
  };

  const lineQueries = [];
  const stanzaQueries = [];
  const typoQueries = [];
  const titleQueries = [];
  for (const entry of sample(lineEntries, args.queries)) {
    const snippet = makeSnippet(entry.line);
    lineQueries.push({ query: snippet, truth: `/hymns/${entry.hymn.id}.txt` });
    const longest = snippet.split(/\s+/).reduce((a, b) => (a.length >= b.length ? a : b));
    if (longest.length >= 5) {
      const mid = Math.floor(longest.length / 2);
      typoQueries.push({
        query: snippet.replace(longest, longest.slice(0, mid) + longest.slice(mid + 1)),
        truth: `/hymns/${entry.hymn.id}.txt`,
      });
    }
    if (entry.next) {
      stanzaQueries.push({
        query: `${entry.line} ${entry.next}`,
        truth: `/hymns/${entry.hymn.id}.txt`,
      });
    }
  }
  for (const hymn of sample(hymns, args.queries)) {
    const words = String(hymn.title || '').replace(/[“”‘’"]/g, '').split(/\s+/).filter(Boolean);
    titleQueries.push({
      query: words.slice(0, Math.min(3, words.length)).join(' '),
      truth: `/hymns/${hymn.id}.txt`,
    });
  }

  const oldRun = (q) => {
    const parsed = parseFileNavigatorQueryCached(q);
    parsed.searchContent = true;
    return records
      .map((rec) => ({ rec, match: scoreNavigatorSearchRecord(rec, parsed) }))
      .filter((x) => x.match)
      .sort((a, b) => b.match.score - a.match.score)
      .slice(0, 5)
      .map((x) => ({ filePath: x.rec.filePath }));
  };
  const newRun = (q) => indexedNavigatorSearch(records, byKey, index, q, 5);

  return {
    corpus: `${records.length} hymns`,
    indexBuildMs: Number(indexBuildMs.toFixed(1)),
    line: {
      old: scoreRun(lineQueries, oldRun, (q) => q.truth),
      indexed: scoreRun(lineQueries, newRun, (q) => q.truth),
    },
    stanza: {
      old: scoreRun(stanzaQueries, oldRun, (q) => q.truth),
      indexed: scoreRun(stanzaQueries, newRun, (q) => q.truth),
    },
    typo: {
      old: scoreRun(typoQueries, oldRun, (q) => q.truth),
      indexed: scoreRun(typoQueries, newRun, (q) => q.truth),
    },
    title: {
      old: scoreRun(titleQueries, oldRun, (q) => q.truth),
      indexed: scoreRun(titleQueries, newRun, (q) => q.truth),
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Speech verse detector
// ---------------------------------------------------------------------------
function benchSpeechStress(rows) {
  const bible = buildBible(rows, 'KJV');
  const index = buildVerseIndex(bible);
  const freq = new Map();
  for (const row of rows) {
    for (const word of row.text.toLowerCase().split(/\s+/)) {
      const w = word.replace(/[^a-z]/g, '');
      if (w.length >= 3) freq.set(w, (freq.get(w) || 0) + 1);
    }
  }
  const common = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([w]) => w);
  const scored = rows.map((row) => {
    const words = row.text.split(/\s+/);
    const commonCount = words.filter((w) => common.includes(w.toLowerCase().replace(/[^a-z]/g, ''))).length;
    return { row, words, commonCount };
  }).sort((a, b) => b.commonCount - a.commonCount).slice(0, 3);
  const results = [];
  for (const { row, words } of scored) {
    const query = words.slice(-10).join(' ');
    const t0 = performance.now();
    const result = scoreVerses(index, query, {});
    results.push({
      reference: `${row.b} ${row.c}:${row.v}`,
      query,
      ms: Number((performance.now() - t0).toFixed(1)),
      got: result?.reference ?? null,
    });
  }
  // Fixed full-canon probes: stopword-heavy tails that exercise candidate
  // scoring, not just lookup. They are the tails that exposed the worst
  // full-corpus stalls in the diagnostic run.
  const probes = [
    'from Caesar Augustus, that all the world should be taxed.',
    'forth out of thine own bowels shall be thine heir.',
    'is in them, because of the blindness of their heart:',
    'cheek bone; thou hast broken the teeth of the ungodly.',
  ];
  const probeResults = [];
  for (const query of probes) {
    const t0 = performance.now();
    const result = scoreVerses(index, query, {});
    probeResults.push({
      query,
      ms: Number((performance.now() - t0).toFixed(1)),
      got: result?.reference ?? null,
    });
  }
  return { corpus: `${rows.length} verses`, queries: results.length, results, probes: probeResults };
}

function benchSpeechVerse(rows) {
  const bible = buildBible(rows, 'KJV');
  console.log('  speech corpus built');
  let t0 = performance.now();
  const index = buildVerseIndex(bible);
  const indexBuildMs = performance.now() - t0;
  console.log(`  speech index built in ${indexBuildMs.toFixed(0)}ms`);
  const candidates = rows.filter((r) => r.text.split(/\s+/).length >= 12);
  const queries = sample(candidates, args.queries).map((row) => {
    const words = row.text.replace(/[“”‘’"]/g, '').split(/\s+/).filter(Boolean);
    return {
      query: words.slice(-10).join(' '),
      truth: `${row.b} ${row.c}:${row.v}`,
    };
  });
  console.log(`  ${queries.length} speech queries`);
  let slow = 0;
  const run = (q) => {
    const t = performance.now();
    const result = scoreVerses(index, q, {});
    const ms = performance.now() - t;
    if (ms > 200 && slow < 5) {
      slow++;
      console.log(`    slow speech query ${ms.toFixed(0)}ms: ${q.slice(0, 60)}`);
    }
    return result ? [result] : [];
  };
  return {
    corpus: `${rows.length} verses`,
    indexBuildMs: Number(indexBuildMs.toFixed(1)),
    ...scoreRun(queries, run, (q) => q.truth, 1),
  };
}

// ---------------------------------------------------------------------------
// 4. Speech next lyric (Fuse.js)
// ---------------------------------------------------------------------------
function benchNextLyric(hymns) {
  let rankNextLyricFn = rankNextLyric;
  try {
    // The import above succeeds when app dependencies are installed. If it is
    // missing, the whole script would fail at import time; this guard is kept
    // for repositories that install production deps only.
    if (typeof rankNextLyricFn !== 'function') throw new Error('not a function');
  } catch {
    return { skipped: 'fuse.js not installed' };
  }
  const items = [];
  for (const hymn of sample(hymns, Math.min(40, hymns.length))) {
    const lines = (hymn.lyrics || []).map((line) => String(line || '').trim()).filter(Boolean);
    const usable = lines.filter((line) => line.split(/\s+/).length >= 6);
    if (!usable.length) continue;
    const target = pick(usable);
    const targetIndex = lines.indexOf(target);
    items.push({ lines, targetIndex, transcript: target.split(/\s+/).slice(-8).join(' ') });
  }
  const latencies = [];
  let top1 = 0;
  let any = 0;
  for (const item of items) {
    const t0 = performance.now();
    const result = rankNextLyricFn(item.lines, item.transcript);
    latencies.push(performance.now() - t0);
    if (result?.match) {
      any++;
      if (result.match.index === item.targetIndex) top1++;
    }
  }
  return {
    corpus: `${items.length} hymns`,
    queries: items.length,
    top1: pct(top1, items.length),
    matchRate: pct(any, items.length),
    ...latency(latencies),
  };
}

// ---------------------------------------------------------------------------
// 5. Online lyrics metadata ranking
// ---------------------------------------------------------------------------
function benchOnlineLyrics(hymns) {
  const items = hymns.map((h) => ({ title: h.title, artist: h.author || '', provider: 'openhymnal' }));
  // mergeResults runs the full known-artist inference on every call. That is
  // the real path, and it is expensive; keep the benchmark honest but bounded.
  const qLimit = Math.min(args.queries, 10);
  const byTitle = new Map(items.map((item) => [item.title, item]));
  const makeTypo = (title) => {
    const words = title.split(/\s+/);
    const longest = words.reduce((a, b) => (a.length >= b.length ? a : b));
    if (longest.length < 5) return null;
    const mid = Math.floor(longest.length / 2);
    return title.replace(longest, longest.slice(0, mid) + longest.slice(mid + 1));
  };
  const exact = sample(items, qLimit).map((item) => ({ query: item.title, truth: item.title }));
  const combined = sample(items, qLimit).map((item) => ({
    query: `${item.title} by ${item.artist}`,
    truth: item.title,
  }));
  const typos = [];
  for (const item of sample(items, qLimit)) {
    const typo = makeTypo(item.title);
    if (typo) typos.push({ query: typo, truth: item.title });
  }
  const artists = sample(items.filter((i) => i.artist), qLimit).map((item) => ({
    query: item.artist,
    truth: item.artist,
  }));

  const run = (q) => mergeResults([{ provider: 'openhymnal', results: items }], { query: q, limit: 5 });
  const exactRun = scoreRun(exact, run, (q) => q.truth);
  const combinedRun = scoreRun(combined, run, (q) => q.truth);
  const typoRun = scoreRun(typos, run, (q) => q.truth);

  // Artist queries: the expected answer is any title by that artist.
  const artistLatencies = [];
  let artistTop3 = 0;
  for (const q of artists) {
    const t0 = performance.now();
    const results = mergeResults([{ provider: 'openhymnal', results: items }], { query: q.query, limit: 5 });
    artistLatencies.push(performance.now() - t0);
    if ((results || []).slice(0, 3).some((item) => item.artist === q.truth)) artistTop3++;
  }
  return {
    corpus: `${items.length} titles`,
    exact: exactRun,
    combined: combinedRun,
    typo: typoRun,
    artist: {
      queries: artists.length,
      top3: pct(artistTop3, artists.length),
      ...latency(artistLatencies),
    },
  };
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------
const SEARCH_INVENTORY = [
  {
    surface: 'Bible sidebar search',
    entry: 'src/components/Bible/BibleSearchModal.jsx → src/utils/bibleSearch.worker.js',
    engine: 'searchBibleExperimental: unigram/word-pair index, exact → variant → typo tiers, sentence-first re-rank',
    corpus: 'active translation(s), optionally all translations',
    measured: 'Bible reference / quote / typo table',
  },
  {
    surface: 'Bible legacy ranker',
    entry: 'server/bibleManager.js → shared/bible/index.js searchBible',
    engine: 'Legacy per-word postings intersection, then phrase/position scoring',
    corpus: 'active translation(s)',
    measured: 'Bible reference / quote / typo table (control)',
  },
  {
    surface: 'File navigator / lyrics library',
    entry: 'main/fileNavigator.js → shared/fileNavigatorSearch.js + shared/navigatorTokenIndex.js',
    engine: 'Navigator token index: rarest-unigram candidates, phrase pairs, typo variants, inflection pass',
    corpus: 'lyric files and setlists',
    measured: 'Lyrics line / stanza / typo / title table',
  },
  {
    surface: 'Speech verse detector',
    entry: 'src/workers/verseSearch.worker.js → src/speech/verseSearchEngine.js',
    engine: 'Inverted index, IDF weights, phrase bonus, positional decay',
    corpus: 'active Bible translation',
    measured: 'Speech verse table',
  },
  {
    surface: 'Speech next-lyric lane',
    entry: 'src/hooks/useSpeechRuntime.js → src/speech/rankNextLyric.js',
    engine: 'Fuse.js fuzzy search over the current song lines',
    corpus: 'current song (dozens of lines)',
    measured: 'Next-lyric table',
  },
  {
    surface: 'Online lyrics provider results',
    entry: 'main/lyricsProviders/index.js → main/lyricsProviders/searchAlgorithm.js',
    engine: 'Known-artist inference + multi-tier fuzzy relevance + provider merge',
    corpus: 'provider result chunks',
    measured: 'Online metadata table',
  },
  {
    surface: 'In-song quick find',
    entry: 'src/hooks/useSearch.js',
    engine: 'Case-insensitive substring scan over loaded lyric lines',
    corpus: 'current song',
    measured: 'Inventory only (UI filter, not a ranked engine)',
  },
  {
    surface: 'Canvas find / replace',
    entry: 'src/hooks/NewSongCanvas/useCanvasSearch.js',
    engine: 'Textarea substring scan with next/previous navigation',
    corpus: 'current draft',
    measured: 'Inventory only (editor control)',
  },
  {
    surface: 'Online Bible search',
    entry: 'src/components/OnlineBibleSearchModal.jsx',
    engine: 'Remote provider query',
    corpus: 'network',
    measured: 'Inventory only (network-dependent)',
  },
  {
    surface: 'EasyWorship import song picker',
    entry: 'src/components/EasyWorshipImportModal.jsx',
    engine: 'Case-insensitive title/author substring filter',
    corpus: 'imported song list',
    measured: 'Inventory only (UI filter, not a ranked engine)',
  },
  {
    surface: 'MCP configuration search',
    entry: 'server/mcpCore.js',
    engine: 'Config key lookup, not text search',
    corpus: 'app config',
    measured: 'Inventory only (not a user search surface)',
  },
];

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
if (!existsSync(args.bible)) {
  console.error(`Bible not found: ${args.bible}`);
  console.error('Pass --bible /path/to/KJV.xml (Zefania or OSIS).');
  process.exit(1);
}
const xml = readFileSync(args.bible, 'utf8');
const allRows = parseBibleXml(xml, path.basename(args.bible, path.extname(args.bible)))
  .map((row) => ({ ...row, text: row.text.replace(/\s+/g, ' ').trim() }))
  .filter((row) => row.text);
const rows = args.full ? allRows : sample(allRows, args.verses);
console.log(`Bible: ${rows.length}/${allRows.length} verses from ${args.bible}`);

const hymns = JSON.parse(readFileSync(OPENHYMNAL, 'utf8'));
console.log(`Lyrics: ${hymns.length} OpenHymnal hymns`);

const started = performance.now();
console.log('\nBible search...');
const bible = benchBible(rows);
console.log(`  references  old ${bible.references.old.top1.toFixed(1)}%  experimental ${bible.references.experimental.top1.toFixed(1)}%`);
console.log(`  quotes      old ${bible.quotes.old.top1.toFixed(1)}% (${bible.quotes.old.emptyPct.toFixed(1)}% empty)  experimental ${bible.quotes.experimental.top1.toFixed(1)}%`);
console.log(`  typos       old ${bible.typos.old.top1.toFixed(1)}%  experimental ${bible.typos.experimental.top1.toFixed(1)}%`);

console.log('\nFile navigator / lyrics...');
const navigator = benchNavigator(hymns);
console.log(`  line   old ${navigator.line.old.top1.toFixed(1)}%  indexed ${navigator.line.indexed.top1.toFixed(1)}%`);
console.log(`  stanza old ${navigator.stanza.old.top1.toFixed(1)}%  indexed ${navigator.stanza.indexed.top1.toFixed(1)}%`);
console.log(`  typo   old ${navigator.typo.old.top1.toFixed(1)}%  indexed ${navigator.typo.indexed.top1.toFixed(1)}%`);

console.log('\nSpeech verse detector...');
const speechRows = sample(rows, Math.min(args.speechVerses, rows.length));
const speech = benchSpeechVerse(speechRows);
console.log(`  top1 ${speech.top1.toFixed(1)}%  median ${speech.medianMs}ms  index ${speech.indexBuildMs}ms  (${speechRows.length} verses)`);
let speechStress = null;
if (args.stress) {
  console.log('  full-corpus stress queries...');
  speechStress = benchSpeechStress(allRows);
  for (const r of speechStress.results) console.log(`    ${r.ms}ms  ${r.reference}  ${r.query.slice(0, 60)}`);
  for (const r of speechStress.probes) console.log(`    probe ${r.ms}ms  ${r.got ?? '(none)'}  ${r.query.slice(0, 60)}`);
}

console.log('\nSpeech next lyric...');
const nextLyric = benchNextLyric(hymns);
if (nextLyric.skipped) console.log(`  skipped: ${nextLyric.skipped}`);
else console.log(`  top1 ${nextLyric.top1.toFixed(1)}%  match ${nextLyric.matchRate.toFixed(1)}%  median ${nextLyric.medianMs}ms`);

console.log('\nOnline lyrics metadata...');
const online = benchOnlineLyrics(hymns);
console.log(`  exact ${online.exact.top1.toFixed(1)}%  combined ${online.combined.top1.toFixed(1)}%  typo ${online.typo.top1.toFixed(1)}%`);

const data = {
  generatedAt: new Date().toISOString(),
  kind: 'search',
  bible: {
    path: args.bible,
    verses: rows.length,
    totalVerses: allRows.length,
    ...bible,
  },
  navigator,
  speech,
  speechStress,
  nextLyric,
  online,
  inventory: SEARCH_INVENTORY,
  elapsedMs: Number((performance.now() - started).toFixed(1)),
};

mkdirSync(path.dirname(args.out), { recursive: true });
writeFileSync(args.out, JSON.stringify(data, null, 2));
console.log(`\nWrote ${args.out} in ${(data.elapsedMs / 1000).toFixed(1)}s`);
process.exit(0);
