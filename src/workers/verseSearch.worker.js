// src/workers/verseSearch.worker.js — off-thread verse search (plan 11, detector 3)
//
// "using the existing src/utils/bibleSearch.worker.js off-thread pattern
//  so a 30,000-verse search never touches the UI thread during a service."
//
// Message shape extends bibleSearch.worker.js with request correlation:
//   in  { requestId?, query, currentBible, allBibles, maxResults, refreshBibles, pruneBibles }
//   out { requestId, results } — results is an Array of scored verse hits, or
//       null when nothing matched (or the message was unusable), never throwing.
//
// The bible corpus is retained across messages so the renderer can omit
// `currentBible` on subsequent sends, and pruned when the renderer evicts
// inactive translations — same retention rules as the existing worker.
//
// Detector 3 uses the INVERTED INDEX (verseIndex + verseScore), not the
// containment counter: the index weighs rare words and phrase adjacency, which
// is what separates a real reading from a handful of common words.

import { createVerseSearcher } from '../speech/verseSearchEngine.js';

const searcher = createVerseSearcher();

let cachedBibles = {};
let cachedCurrentBible = null;
let cachedCurrentKey = null;

/** Stable identity for a corpus across structured clones. */
function corpusKey(bible) {
  if (!bible || typeof bible !== 'object') return null;
  const version = [bible.version, bible.revision, bible.updatedAt, bible.hash]
    .find((value) => typeof value === 'string' && value.trim()) ?? '';
  const id =
    (typeof bible.id === 'string' && bible.id.trim()) ||
    (typeof bible.name === 'string' && bible.name.trim()) ||
    '';
  return id ? `${id}|${version}` : null;
}

self.onmessage = function (e) {
  let {
    requestId = null,
    currentBible,
    query,
    allBibles,
    currentReference,
    minScore,
    refreshBibles,
    pruneBibles,
  } = e.data ?? {};

  try {
    if (refreshBibles && allBibles && typeof allBibles === 'object') {
      cachedBibles = allBibles;
    }
    if (currentBible) {
      // The index in createVerseSearcher is keyed by object identity. Every
      // postMessage clones `currentBible`, so keeping the cached object when
      // the stable id/version matches avoids rebuilding the ~31k-verse index
      // on every query of the same translation.
      const key = corpusKey(currentBible);
      if (key && key === cachedCurrentKey && cachedCurrentBible) {
        currentBible = cachedCurrentBible;
      } else {
        cachedCurrentKey = key;
        cachedCurrentBible = currentBible;
      }
    }
    if (pruneBibles && typeof pruneBibles === 'object') {
      const keptIds = new Set(Object.keys(pruneBibles));
      for (const bibleId of Object.keys(cachedBibles)) {
        if (!keptIds.has(bibleId)) delete cachedBibles[bibleId];
      }
    }

    const activeBible = currentBible || cachedCurrentBible;
    if (typeof query !== 'string' || query.trim().length === 0 || !activeBible) {
      self.postMessage({ requestId, results: null });
      return;
    }

    const results = searcher.search(activeBible, query, { currentReference, minScore });
    self.postMessage({ requestId, results });
  } catch {
    // A search failure during a service is silence, never an exception
    // that could take the rail down mid-sermon.
    self.postMessage({ requestId, results: null });
  }
};
