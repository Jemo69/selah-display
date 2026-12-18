/**
 * PauseFit — benchmark-driven Bible slide splitting.
 *
 * The benchmark showed two opposite failure modes: greedy punctuation scanning
 * creates avoidable slides and tiny tails, while geometry packing accepts a
 * punctuation unit that can overflow the line budget. PauseFit uses one global
 * partition instead: every candidate respects the character budget, every
 * boundary is scored as a sentence/clause/comma/word pause, extra wrapped lines
 * are penalized, and the chosen path minimizes
 *
 *     slide advances × 5 + weak/comma/clause penalties + line-overflow cost
 *
 * A verse that already fits is never split. Short translator brackets stay
 * whole, and ordinary word boundaries are strongly discouraged when punctuation
 * can produce a better overall partition.
 */

const SLIDE_COST = 5;
const LINE_OVERFLOW_COST = 8;
const MIN_SEGMENT_WORDS = 4;
const CONTINUATION_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'because', 'but', 'by', 'for', 'from', 'her',
  'his', 'if', 'in', 'into', 'my', 'nor', 'of', 'on', 'or', 'our', 'since',
  'so', 'than', 'that', 'the', 'their', 'then', 'though', 'thy', 'to', 'unto',
  'unless', 'until', 'when', 'where', 'which', 'while', 'who', 'whom', 'whose',
  'with', 'yet',
]);

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function boundaryOffset(source, wordEnd) {
  let offset = wordEnd;
  // Closing quotes/brackets belong with the word and punctuation before them.
  while (offset < source.length && /["'’”)\]]/.test(source[offset])) offset += 1;
  return offset;
}

function bracketDepth(source, offset) {
  const prefix = source.slice(0, offset);
  return (prefix.match(/\[/g) || []).length - (prefix.match(/\]/g) || []).length;
}

/** Same pause tiers used by the benchmark, kept local so scoring stays independent. */
function scorePause(source, offset) {
  const left = source.slice(0, offset).trimEnd();
  const right = source.slice(offset).trimStart();
  const core = left.replace(/["'’”)\]]+$/u, '');
  const last = core.at(-1) || '';
  if (/[.!?]/.test(last)) return 100;
  if (/[;:—–]/.test(last)) return 85;
  if (/\bsaying[,.;:!?]$/i.test(core)) return 85;
  if (last === ',' && /^["'“‘]/.test(right)) return 85;
  if (last === ',') {
    const previousWord = (core.match(/([\p{L}]+)[,.;:!?]?$/u) || [])[1]?.toLowerCase();
    return CONTINUATION_WORDS.has(previousWord) ? 15 : 55;
  }
  return 15;
}

function makeWords(source) {
  const words = [];
  for (const match of source.matchAll(/\S+/g)) {
    words.push({
      start: match.index,
      offset: boundaryOffset(source, match.index + match[0].length),
    });
  }
  return words;
}

function characterCapacity(options) {
  const maxChars = Math.max(1, Number(options.maxChars) || 100);
  const tolerance = Math.max(0, Number(options.tolerance) || 0);
  return maxChars + tolerance;
}

function buildLineCounts(words, charsPerLine, linesCount) {
  if (!Number.isFinite(charsPerLine) || charsPerLine <= 0 || !Number.isFinite(linesCount) || linesCount <= 0) return null;
  const counts = Array.from({ length: words.length }, () => new Uint16Array(words.length + 1));
  for (let start = 0; start < words.length; start += 1) {
    let wrappedLines = 1;
    let currentLength = words[start].offset - words[start].start;
    counts[start][start + 1] = wrappedLines;
    for (let end = start + 2; end <= words.length; end += 1) {
      const word = words[end - 1];
      const wordLength = word.offset - word.start;
      const needed = currentLength + 1 + wordLength;
      if (needed > charsPerLine && currentLength > 0) {
        wrappedLines += 1;
        currentLength = wordLength;
      } else {
        currentLength = needed;
      }
      counts[start][end] = wrappedLines;
    }
  }
  return counts;
}

function boundaryPenalty(score, options) {
  if (score >= 100) return 0;
  const clause = Number.isFinite(Number(options.clausePenalty)) ? Number(options.clausePenalty) : 12;
  const comma = Number.isFinite(Number(options.commaPenalty)) ? Number(options.commaPenalty) : 35;
  const weak = Number.isFinite(Number(options.weakPenalty)) ? Number(options.weakPenalty) : 160;
  if (score >= 85) return clause;
  if (score >= 55) return comma;
  return weak;
}

function findPartition(source, words, options, allowShortSegments) {
  const slideCost = Number.isFinite(Number(options.slideCost)) ? Number(options.slideCost) : SLIDE_COST;
  const lineOverflowCost = Number.isFinite(Number(options.lineOverflowCost)) ? Number(options.lineOverflowCost) : LINE_OVERFLOW_COST;
  const capacity = characterCapacity(options);
  const charsPerLine = Number(options.geometry?.charsPerLine);
  const linesCount = Number(options.geometry?.linesCount);
  const lineCounts = buildLineCounts(words, charsPerLine, linesCount);
  const count = words.length;
  const costs = new Array(count + 1).fill(Infinity);
  const previous = new Array(count + 1).fill(-1);
  const boundaryScores = words.map((word) => scorePause(source, word.offset));
  const protectedBoundaries = words.map((word) => bracketDepth(source, word.offset) === 0);
  costs[0] = 0;

  for (let end = 1; end <= count; end += 1) {
    for (let start = end - 1; start >= 0; start -= 1) {
      const segmentLength = words[end - 1].offset - words[start].start;
      // A single overlong word cannot be split without violating the no-mid-word
      // invariant. Let it occupy one slide rather than dropping text or looping.
      if (end - start > 1 && segmentLength > capacity) break;
      if (start > 0) {
        const headWords = start;
        const tailWords = count - start;
        if (!protectedBoundaries[start - 1]) continue;
        if (!allowShortSegments && (headWords < MIN_SEGMENT_WORDS || tailWords < MIN_SEGMENT_WORDS)) continue;
      }
      const pausePenalty = start > 0 ? boundaryPenalty(boundaryScores[start - 1], options) : 0;
      const overflowLines = lineCounts ? Math.max(0, lineCounts[start][end] - linesCount) : 0;
      const candidate = costs[start] + slideCost + pausePenalty + overflowLines * lineOverflowCost;
      if (candidate < costs[end] - 1e-9) {
        costs[end] = candidate;
        previous[end] = start;
      }
    }
  }

  if (!Number.isFinite(costs[count])) return null;
  const breaks = [];
  let cursor = count;
  while (cursor > 0) {
    const start = previous[cursor];
    if (start < 0) return null;
    if (start > 0) breaks.push(words[start - 1].offset);
    cursor = start;
  }
  return breaks.reverse();
}

/**
 * Return end-exclusive visible-text offsets for the optimal PauseFit partition.
 * Geometry is optional; without it PauseFit enforces only maxChars + tolerance.
 */
export function findPauseFitBreaks(text, options = {}) {
  const source = normalizeText(text);
  if (!source) return [];
  const words = makeWords(source);
  if (words.length === 0) return [];
  const wholeLength = words[words.length - 1].offset - words[0].start;
  if (words.length === 1 || wholeLength <= characterCapacity(options)) return [];
  return findPartition(source, words, options, false) || findPartition(source, words, options, true) || [];
}

/** Plain-text PauseFit splitter. The Bible dispatcher adds equivalent HTML safety. */
export function splitByPauseFit(text, options = {}) {
  const source = normalizeText(text);
  if (!source) return [''];
  const breaks = findPauseFitBreaks(source, options);
  if (breaks.length === 0) return [source];
  const slides = [];
  let start = 0;
  for (const offset of breaks) {
    slides.push(source.slice(start, offset).trim());
    start = offset;
  }
  slides.push(source.slice(start).trim());
  return slides.filter(Boolean).length > 0 ? slides : [source];
}
