import { preprocessText, enhancedTextProcessing, splitLongLine, validateProcessing } from './lineSplitting.js';
import createSharedLogger from './logger.js';

const log = createSharedLogger('LyricsParsing');

export const BRACKET_PAIRS = [
  ['[', ']'],
  ['(', ')'],
  ['{', '}'],
  ['<', '>'],
];

export const NORMAL_GROUP_CONFIG = {
  ENABLED: true,
  MAX_LINE_LENGTH: 45,
  CROSS_BLANK_LINE_GROUPING: true,
};

export const STRUCTURE_TAGS_CONFIG = {
  ENABLED: true,
  MODE: 'isolate',
};

// A trailing `+` on a lyric line is the author's explicit "keep this line with
// the next one" marker. The marker itself is authoring metadata, so it is
// removed before the line reaches display, search or storage.
const CONTINUATION_MARKER_REGEX = /\s*\+\s*$/;

// Four lines is the most a single slide can stay readable at projection sizes.
export const MAX_GROUP_LINES = 4;

// Common structure tag patterns
export const STRUCTURE_TAG_PATTERNS = [
  // [Verse], [Verse 1], [Verse 1:], [Chorus], [Chorus: Artist Name], etc.
  // Matches section markers with optional numbers and optional artist/descriptor after colon
  /^\s*\[(Verse|Chorus|Bridge|Intro|Outro|Pre-Chorus|Pre Chorus|Hook|Refrain|Interlude|Break)(\s+\d+)?(?:\s*:\s*[^\]]*)?\s*\]\s*/i,

  // Verse 1:, Chorus:, etc. (WITH colon at start of line)
  /^\s*(Verse|Chorus|Bridge|Intro|Outro|Pre-Chorus|Pre Chorus|Hook|Refrain|Interlude|Break)(\s+\d+)?\s*:\s*/i,

  // (Verse 1), (Chorus), etc.
  /^\s*\((Verse|Chorus|Bridge|Intro|Outro|Pre-Chorus|Pre Chorus|Hook|Refrain|Interlude|Break)(\s+\d+)?(?:\s*:\s*[^)]*)?\s*\)\s*/i,

  // Verse 1, Chorus, Bridge, etc. (WITHOUT colon, standalone on line)
  /^\s*(Verse|Chorus|Bridge|Intro|Outro|Pre-Chorus|Pre Chorus|Hook|Refrain|Interlude|Break)(\s+\d+)?\s*$/i,
];

const TIME_TAG_REGEX = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,2}))?\]/g;
const META_TAG_REGEX = /^\s*\[(ti|ar|al|by|offset|length|au|lr|re|tool|ve|#):.*\]\s*$/i;

const TIMESTAMP_LIKE_PATTERNS = [
  /\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]/g,
  /\(\d{1,2}:\d{2}(?:\.\d{1,3})?\)/g,
  /^\d{1,2}:\d{2}\s+/gm,
];

/**
 * Check if a line contains only placeholder or metadata content (not a real translation).
 * Examples: [?], [...], [*], [~], etc.
 * @param {string} line
 * @returns {boolean}
 */
function isPlaceholderLine(line) {
  if (!line || typeof line !== 'string') return false;
  const trimmed = line.trim();

  return /^\[\s*[\?\*\.~…]+\s*\]$/.test(trimmed) || /^\[\s*\.{3,}\s*\]$/.test(trimmed);
}

/**
 * Determine if a lyric line should be treated as a translation line based on bracket delimiters.
 * Excludes section tags and placeholder lines.
 * @param {string} line
 * @returns {boolean}
 */
export function isTranslationLine(line) {
  if (!line || typeof line !== 'string') return false;
  const trimmed = line.trim();
  if (trimmed.length <= 2) return false;

  if (isStructureTag(trimmed)) return false;
  if (isPlaceholderLine(trimmed)) return false;

  return BRACKET_PAIRS.some(([open, close]) => trimmed.startsWith(open) && trimmed.endsWith(close));
}

/**
 * Separate a line from its trailing `+` continuation marker.
 * @param {string} line
 * @returns {{ text: string, continued: boolean }}
 */
export function extractContinuationMarker(line) {
  if (!line || typeof line !== 'string') return { text: '', continued: false };
  const trimmed = line.trim();
  if (!CONTINUATION_MARKER_REGEX.test(trimmed)) return { text: trimmed, continued: false };

  const text = trimmed.replace(CONTINUATION_MARKER_REGEX, '').trim();
  // A bare `+` carries no lyric, so it cannot continue anything.
  return { text, continued: text.length > 0 };
}

/**
 * Build the shared normal-group item shape from its lines.
 * `lines` is the source of truth; `line1`/`line2` stay populated for consumers
 * that still read the pair fields.
 * @param {string} id
 * @param {string[]} lines
 * @param {number} originalIndex
 * @returns {object}
 */
function createNormalGroup(id, lines, originalIndex) {
  return {
    type: 'normal-group',
    id,
    lines,
    line1: lines[0],
    line2: lines[1] ?? '',
    displayText: lines.join('\n'),
    searchText: lines.join(' '),
    originalIndex,
  };
}

/**
 * Check if a line is eligible for normal grouping (not bracketed, within character limit)
 * @param {string} line
 * @returns {boolean}
 */
export function isNormalGroupCandidate(line, normalGroupEnabled = NORMAL_GROUP_CONFIG.ENABLED) {
  if (!line || typeof line !== 'string') return false;
  if (!normalGroupEnabled) return false;
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  if (isTranslationLine(trimmed)) return false;
  return trimmed.length <= NORMAL_GROUP_CONFIG.MAX_LINE_LENGTH;
}

/**
 * Check if a line is a song separator (multiple asterisks, dashes, or underscores used to mark song boundaries)
 * @param {string} line
 * @returns {boolean}
 */
function isSongSeparator(line) {
  if (!line || typeof line !== 'string') return false;
  const trimmed = line.trim();
  return /^[\*\-_]{2,}/.test(trimmed);
}

/**
 * Convert a structure tag line into a label (includes artist/descriptor if present).
 * @param {string} line
 * @returns {string}
 */
function getSectionLabelFromLine(line = '') {
  const cleaned = String(line)
    .replace(/^[\s\[\(\{<]+/, '')
    .replace(/[\]\)\}>]+$/, '')
    .replace(/\s*:\s*$/, '')
    .trim();

  return cleaned.replace(/\s+/g, ' ') || 'Section';
}

/**
 * Extract clean section label for quick-jump buttons (without artist/descriptor).
 * Removes everything after the colon in section markers like "[Chorus: Artist Name]" -> "Chorus"
 * @param {string} line
 * @returns {string}
 */
export function getCleanSectionLabel(line = '') {
  const cleaned = String(line)
    .replace(/^[\s\[\(\{<]+/, '')
    .replace(/[\]\)\}>]+$/, '')
    .trim();

  const cleanedNoArtist = cleaned.split(':')[0].trim();

  return cleanedNoArtist.replace(/\s+/g, ' ') || 'Section';
}

/**
 * Check if a line is a structure tag (Verse, Chorus, etc.)
 * @param {string} line
 * @returns {boolean}
 */
function isStructureTag(line) {
  if (!line || typeof line !== 'string') return false;
  const trimmed = line.trim();
  return STRUCTURE_TAG_PATTERNS.some(pattern => pattern.test(trimmed));
}

/**
 * Extract and isolate structure tags from text.
 * Handles cases where tags are on their own line or combined with lyrics.
 * @param {string} text
 * @returns {string}
 */
function extractStructureTags(text) {
  if (!text || typeof text !== 'string') return text;
  if (!STRUCTURE_TAGS_CONFIG.ENABLED) return text;

  const lines = text.split(/\r?\n/);
  const processedLines = [];

  for (const line of lines) {
    if (!line || line.trim().length === 0) {
      processedLines.push(line);
      continue;
    }

    let processed = false;

    for (const pattern of STRUCTURE_TAG_PATTERNS) {
      const match = line.match(pattern);
      if (match) {
        const tag = match[0].trim();
        const remainder = line.substring(match[0].length).trim();

        if (STRUCTURE_TAGS_CONFIG.MODE === 'strip') {

          if (remainder) {
            processedLines.push(remainder);
          }
        } else if (STRUCTURE_TAGS_CONFIG.MODE === 'isolate') {

          processedLines.push(tag);
          if (remainder) {
            processedLines.push(remainder);
          }
        } else {
          processedLines.push(line);
        }

        processed = true;
        break;
      }
    }

    if (!processed) {
      processedLines.push(line);
    }
  }

  return processedLines.join('\n');
}

/**
 * Remove timestamp-like patterns from text (useful for TXT files that may contain them)
 * @param {string} text
 * @returns {string}
 */
function stripTimestampPatterns(text) {
  if (!text || typeof text !== 'string') return text;

  let cleaned = text;
  TIMESTAMP_LIKE_PATTERNS.forEach(pattern => {
    cleaned = cleaned.replace(pattern, '');
  });

  return cleaned;
}

/**
 * Apply intelligent line splitting to an array of raw lines
 * IMPORTANT: Preserves translation line relationships
 * @param {string[]} rawLines
 * @param {object} options
 * @returns {string[]}
 */
function applyIntelligentSplitting(rawLines, options = {}) {
  const { enableSplitting = true, splitConfig = {} } = options;

  if (!enableSplitting) return rawLines;

  const result = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line || typeof line !== 'string') continue;

    const trimmed = line.trim();
    if (!trimmed) continue;

    if (isTranslationLine(trimmed)) {
      result.push(trimmed);
      continue;
    }

    const nextLine = rawLines[i + 1];
    const nextIsTrans = nextLine && isTranslationLine(nextLine.trim());

    if (nextIsTrans) {
      result.push(trimmed);
      continue;
    }

    const segments = splitLongLine(trimmed, splitConfig);
    result.push(...segments);
  }

  return result;
}

/**
 * Apply intelligent line splitting while keeping timestamp association intact.
 * @param {{ text: string, t: number|null }[]} entries
 * @param {object} options
 * @returns {{ text: string, t: number|null }[]}
 */
function applyIntelligentSplittingWithTimestamps(entries = [], options = {}) {
  const { enableSplitting = true, splitConfig = {} } = options;

  if (!enableSplitting) return entries;

  const result = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry.text !== 'string') continue;

    const trimmed = entry.text.trim();
    if (!trimmed) continue;

    if (isTranslationLine(trimmed)) {
      result.push({ text: trimmed, t: entry.t });
      continue;
    }

    const nextEntry = entries[i + 1];
    const nextIsTrans = nextEntry && isTranslationLine(String(nextEntry.text || '').trim());

    if (nextIsTrans) {
      result.push({ text: trimmed, t: entry.t });
      continue;
    }

    const segments = splitLongLine(trimmed, splitConfig);
    segments.forEach(seg => result.push({ text: seg, t: entry.t }));
  }

  return result;
}

/**
 * Groups clusters of raw lines into either individual strings, translation groups, or normal groups.
 * Handles both translation grouping (bracketed) and normal grouping (two-line pairs).
 * @param {Array<{ line: string, originalIndex: number }[]>} clusters
 * @returns {Array<string | object>}
 */
function flattenClusters(clusters, normalGroupEnabled = NORMAL_GROUP_CONFIG.ENABLED) {
  const result = [];

  clusters.forEach((cluster, clusterIndex) => {
    if (cluster.length === 2 && isTranslationLine(cluster[1].line) && !isTranslationLine(cluster[0].line) && !isStructureTag(cluster[0].line) && !isStructureTag(cluster[1].line)) {
      const groupedLine = {
        type: 'group',
        id: `group_${clusterIndex}_${cluster[0].originalIndex}`,
        mainLine: cluster[0].line,
        translation: cluster[1].line,
        displayText: `${cluster[0].line}\n${cluster[1].line}`,
        searchText: `${cluster[0].line} ${cluster[1].line}`,
        originalIndex: cluster[0].originalIndex,
      };
      result.push(groupedLine);
      return;
    }

    if (cluster.length >= 2 && normalGroupEnabled) {
      let i = 0;
      while (i < cluster.length) {
        const currentItem = cluster[i];
        const nextItem = cluster[i + 1];
        const nextNextItem = cluster[i + 2];

        if (nextItem && isTranslationLine(nextItem.line) && !isTranslationLine(currentItem.line) && !isStructureTag(currentItem.line) && !isStructureTag(nextItem.line)) {
          const translationGroup = {
            type: 'group',
            id: `group_${clusterIndex}_${currentItem.originalIndex}`,
            mainLine: currentItem.line,
            translation: nextItem.line,
            displayText: `${currentItem.line}\n${nextItem.line}`,
            searchText: `${currentItem.line} ${nextItem.line}`,
            originalIndex: currentItem.originalIndex,
          };
          result.push(translationGroup);
          i += 2;
          continue;
        }

        const continuedRun = collectContinuedRun(cluster, i);
        if (continuedRun) {
          result.push(createNormalGroup(
            `normal_group_${clusterIndex}_${continuedRun[0].originalIndex}`,
            continuedRun.map(item => item.line),
            continuedRun[0].originalIndex
          ));
          i += continuedRun.length;
          continue;
        }

        if (nextItem && nextNextItem && isTranslationLine(nextNextItem.line) && !isTranslationLine(nextItem.line) && !isStructureTag(nextItem.line) && !isStructureTag(nextNextItem.line)) {
          result.push(currentItem.line);
          const translationGroup = {
            type: 'group',
            id: `group_${clusterIndex}_${nextItem.originalIndex}`,
            mainLine: nextItem.line,
            translation: nextNextItem.line,
            displayText: `${nextItem.line}\n${nextNextItem.line}`,
            searchText: `${nextItem.line} ${nextNextItem.line}`,
            originalIndex: nextItem.originalIndex,
          };
          result.push(translationGroup);
          i += 3;
          continue;
        }

        if (
          nextItem &&
          isNormalGroupCandidate(currentItem.line, normalGroupEnabled) &&
          isNormalGroupCandidate(nextItem.line, normalGroupEnabled) &&
          !isTranslationLine(nextItem.line) &&
          !isStructureTag(currentItem.line) &&
          !isStructureTag(nextItem.line)
        ) {

          const normalGroup = createNormalGroup(
            `normal_group_${clusterIndex}_${currentItem.originalIndex}`,
            [currentItem.line, nextItem.line],
            currentItem.originalIndex
          );
          result.push(normalGroup);
          i += 2;
        } else {
          result.push(currentItem.line);
          i += 1;
        }
      }
    } else {
      cluster.forEach((item) => {
        result.push(item.line);
      });
    }
  });

  return result;
}

/**
 * Collect the explicit `+` continuation run that starts at `start`.
 * A run stops at a blank line (clusters never span one), at MAX_GROUP_LINES, at
 * the first line without a marker, or at a line that is not plain lyric text.
 * The marker is explicit intent, so the 45-character pairing heuristic does not
 * apply here.
 * @param {Array<{ line: string, originalIndex: number, continued?: boolean }>} cluster
 * @param {number} start
 * @returns {Array<{ line: string, originalIndex: number }>|null}
 */
function collectContinuedRun(cluster, start) {
  const run = [];
  let index = start;

  while (index < cluster.length && run.length < MAX_GROUP_LINES) {
    const item = cluster[index];
    if (!item || isTranslationLine(item.line) || isStructureTag(item.line)) break;

    run.push(item);
    if (!item.continued) break;

    index += 1;
  }

  return run.length >= 2 ? run : null;
}

/**
 * Merge eligible single-line items across blank line boundaries.
 * Only merges consecutive standalone strings that are both normal group candidates.
 * Preserves all existing groups and multi-line structures.
 * Excludes structure tags from grouping.
 * @param {Array<string | object>} processedLines
 * @returns {Array<string | object>}
 */
function mergeAcrossBlankLines(processedLines, normalGroupEnabled = NORMAL_GROUP_CONFIG.ENABLED) {
  if (!normalGroupEnabled || !NORMAL_GROUP_CONFIG.CROSS_BLANK_LINE_GROUPING) {
    return processedLines;
  }

  const result = [];
  let i = 0;

  while (i < processedLines.length) {
    const current = processedLines[i];
    const next = processedLines[i + 1];

    const currentIsString = typeof current === 'string';
    const nextIsString = typeof next === 'string';

    const currentIsStructureTag = currentIsString && isStructureTag(current);
    const nextIsStructureTag = nextIsString && isStructureTag(next);
    const currentIsSongSeparator = currentIsString && isSongSeparator(current);
    const nextIsSongSeparator = nextIsString && isSongSeparator(next);

    if (
      currentIsString &&
      nextIsString &&
      !currentIsStructureTag &&
      !nextIsStructureTag &&
      !currentIsSongSeparator &&
      !nextIsSongSeparator &&
      isNormalGroupCandidate(current, normalGroupEnabled) &&
      isNormalGroupCandidate(next, normalGroupEnabled)
    ) {

      const crossBlankGroup = createNormalGroup(`cross_blank_group_${i}`, [current, next], i);
      result.push(crossBlankGroup);
      i += 2;
    } else {
      result.push(current);
      i += 1;
    }
  }

  return result;
}

/**
 * Split raw text into clusters separated by blank lines and convert into processed lyric lines.
 * Enhanced with intelligent line splitting.
 * @param {string} rawText
 * @param {object} options - { enableSplitting: boolean, splitConfig: object }
 * @returns {Array<string | object>}
 */
export function processRawTextToLines(rawText = '', options = {}) {
  const { enableSplitting = true, splitConfig = {}, enableNormalGrouping = NORMAL_GROUP_CONFIG.ENABLED } = options;
  log.debug(`processRawTextToLines: input length=${rawText.length}, splitting=${enableSplitting}`);

  let cleaned = preprocessText(rawText);
  cleaned = stripTimestampPatterns(cleaned);
  cleaned = extractStructureTags(cleaned);
  const allLines = cleaned.split(/\r?\n/);
  const preClusters = [];
  let currentCluster = [];

  for (let i = 0; i < allLines.length; i += 1) {
    const line = allLines[i].trim();

    if (line.length > 0) {
      currentCluster.push(line);
    } else if (currentCluster.length > 0) {
      preClusters.push([...currentCluster]);
      currentCluster = [];
    }
  }

  if (currentCluster.length > 0) {
    preClusters.push(currentCluster);
  }

  const finalClusters = [];

  for (const cluster of preClusters) {
    const processedCluster = [];

    for (let i = 0; i < cluster.length; i++) {
      const { text: line, continued } = extractContinuationMarker(cluster[i]);
      if (!line) continue;

      const segments = enableSplitting && !isTranslationLine(line) && line.length > (splitConfig.MAX_LENGTH || 70)
        ? splitLongLine(line, splitConfig)
        : [line];

      segments.forEach((segment, segmentIndex) => {
        processedCluster.push({
          line: segment,
          originalIndex: processedCluster.length,
          // The marker binds this raw line to the next raw line, so only the
          // last segment of a split line can carry it forward.
          continued: continued && segmentIndex === segments.length - 1,
        });
      });
    }

    finalClusters.push(processedCluster);
  }

  const clusteredResult = flattenClusters(finalClusters, enableNormalGrouping);

  return mergeAcrossBlankLines(clusteredResult, enableNormalGrouping);
}

/**
 * Derive section metadata from processed lyric lines without altering the lines.
 * @param {Array<string|object>} processedLines
 * @returns {{ sections: Array<{id: string, label: string, startLine: number, endLine: number|null}>, lineToSection: Record<number, string> }}
 */
export function deriveSectionsFromProcessedLines(processedLines = []) {
  log.debug(`deriveSectionsFromProcessedLines: processing ${processedLines.length} lines`);
  const sections = [];
  const lineToSection = {};

  let currentSection = null;

  for (let i = 0; i < processedLines.length; i += 1) {
    const item = processedLines[i];
    const isTag = typeof item === 'string' && isStructureTag(item);

    if (isTag) {
      const label = getSectionLabelFromLine(item);
      let startLine = i + 1;

      while (
        startLine < processedLines.length &&
        typeof processedLines[startLine] === 'string' &&
        isStructureTag(processedLines[startLine])
      ) {
        startLine += 1;
      }

      if (startLine >= processedLines.length) {
        startLine = i;
      }

      const id = `section_${sections.length}_${i}`;

      currentSection = {
        id,
        label,
        startLine,
        endLine: startLine >= 0 ? startLine : null,
      };
      sections.push(currentSection);

      if (startLine >= 0) {
        lineToSection[startLine] = id;
      }
      continue;
    }

    if (currentSection) {
      currentSection.endLine = i;
      lineToSection[i] = currentSection.id;
    }
  }

  sections.forEach((section) => {
    if (section.endLine == null || section.endLine < section.startLine) {
      section.endLine = section.startLine;
    }
  });

  return { sections, lineToSection };
}

/**
 * Parse plain text lyric content into processed lines with translation and normal groupings.
 * Enhanced with intelligent line splitting.
 * @param {string} rawText
 * @param {object} options - { enableSplitting: boolean, splitConfig: object }
 * @returns {{ rawText: string, processedLines: Array<string | object> }}
 */
export function parseTxtContent(rawText = '', options = {}) {
  log.info(`parseTxtContent: parsing ${rawText.length} chars`);
  const processedLines = processRawTextToLines(rawText, options);
  const { sections, lineToSection } = deriveSectionsFromProcessedLines(processedLines);
  log.debug(`parseTxtContent: produced ${processedLines.length} lines, ${sections.length} sections`);

  const reconstructed = processedLines.map(line => {
    if (typeof line === 'string') return line;
    if (line && line.type === 'group') {
      return `${line.mainLine}\n${line.translation}`;
    }
    if (line && line.type === 'normal-group') {
      return (line.lines ?? [line.line1, line.line2]).join('\n');
    }
    return '';
  }).join('\n\n');

  return { rawText: reconstructed, processedLines, sections, lineToSection };
}

/**
 * Parse LRC content into visible lyric lines preserving ordering and translation groupings.
 * Enhanced with intelligent line splitting.
 * @param {string} rawText
 * @param {object} options - { enableSplitting: boolean, splitConfig: object }
 * @returns {{ rawText: string, processedLines: Array<string | object>, timestamps: Array<number | null> }}
 */
export function parseLrcContent(rawText = '', options = {}) {
  const { enableSplitting = true, splitConfig = {}, enableNormalGrouping = NORMAL_GROUP_CONFIG.ENABLED } = options;
  log.info(`parseLrcContent: parsing ${rawText.length} chars`);

  const lines = String(rawText).split(/\r?\n/);
  const entries = [];

  for (const line of lines) {
    if (!line?.trim()) continue;
    if (META_TAG_REGEX.test(line)) continue;

    let match;
    const times = [];
    TIME_TAG_REGEX.lastIndex = 0;

    while ((match = TIME_TAG_REGEX.exec(line)) !== null) {
      const mm = parseInt(match[1], 10) || 0;
      const ss = parseInt(match[2], 10) || 0;
      const cs = match[3] ? parseInt(match[3].slice(0, 2).padEnd(2, '0'), 10) : 0;
      const t = mm * 60 * 100 + ss * 100 + cs;
      times.push(t);
    }

    let text = line.replace(TIME_TAG_REGEX, '').trim();

    text = preprocessText(text);
    // LRC lines are already individually timed, so a continuation marker is only
    // ever cleared here: it must not leak into display or search text.
    text = extractContinuationMarker(text).text;

    if (!text && times.length > 0) {
      text = '♪';
    }

    if (!text) continue;

    if (times.length === 0) {
      entries.push({ t: null, text });
    } else {
      times.forEach((t) => entries.push({ t, text }));
    }
  }

  entries.sort((a, b) => {
    if (a.t === null && b.t === null) return 0;
    if (a.t === null) return 1;
    if (b.t === null) return -1;
    return a.t - b.t;
  });

  const uniqueEntries = [];
  const seen = new Set();

  for (const entry of entries) {
    const key = `${entry.t}|${entry.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueEntries.push(entry);
  }

  const splitEntries = applyIntelligentSplittingWithTimestamps(uniqueEntries, { enableSplitting, splitConfig });

  const grouped = [];
  const groupedTimestamps = [];
  for (let i = 0; i < splitEntries.length; i += 1) {
    const main = splitEntries[i];
    const next = splitEntries[i + 1];
    const nextIsTranslation = next && isTranslationLine(next.text);
    const sameTimestamp = next && main.t === next.t;

    if (next && nextIsTranslation && !isTranslationLine(main.text) && sameTimestamp) {
      grouped.push({
        type: 'group',
        id: `lrc_group_${i}`,
        mainLine: main.text,
        translation: next.text,
        displayText: `${main.text}\n${next.text}`,
        searchText: `${main.text} ${next.text}`,
        originalIndex: i,
      });
      groupedTimestamps.push(main.t !== undefined ? main.t : null);
      i += 1;
    } else if (
      next &&
      sameTimestamp &&
      !isTranslationLine(main.text) &&
      !isTranslationLine(next.text) &&
      isNormalGroupCandidate(main.text, enableNormalGrouping) &&
      isNormalGroupCandidate(next.text, enableNormalGrouping)
    ) {
      const normalGroup = createNormalGroup(`lrc_normal_group_${i}`, [main.text, next.text], i);
      grouped.push(normalGroup);
      groupedTimestamps.push(main.t !== undefined ? main.t : null);
      i += 1;
    } else {
      grouped.push(main.text);
      groupedTimestamps.push(main.t !== undefined ? main.t : null);
    }
  }

  const visibleRawText = splitEntries.map(entry => entry.text).join('\n');
  const { sections, lineToSection } = deriveSectionsFromProcessedLines(grouped);
  return { rawText: visibleRawText, processedLines: grouped, timestamps: groupedTimestamps, sections, lineToSection };
}

/**
 * Enhanced processing specifically for online lyrics search results
 * Assumes more aggressive cleanup may be needed
 * @param {string} rawText
 * @param {object} options
 * @returns {{ rawText: string, processedLines: Array<string | object> }}
 */
export function parseOnlineLyricsContent(rawText = '', options = {}) {
  log.info(`parseOnlineLyricsContent: parsing ${rawText.length} chars`);
  const enhancedOptions = {
    enableSplitting: true,
    splitConfig: {
      TARGET_LENGTH: 60,
      MIN_LENGTH: 40,
      MAX_LENGTH: 80,
      OVERFLOW_TOLERANCE: 15,
    },
    ...options,
  };

  return parseTxtContent(rawText, enhancedOptions);
}