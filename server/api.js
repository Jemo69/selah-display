import express from 'express';
import { createHash } from 'node:crypto';
import { processRawTextToLines } from '../shared/lyricsParsing.js';
import {
  getStatus,
  getSetlistFiles,
  addSetlistFilesInternal,
  removeSetlistFileInternal,
  clearSetlistInternal,
  reorderSetlistInternal,
  loadSetlistFileInternal,
  nextLineInternal,
  prevLineInternal,
  gotoLineInternal,
  loadRawTextInternal,
  toggleIndividualOutputInternal,
  toggleOutputInternal,
  setShowStateInternal,
  getShowState,
  getTickerState,
  addTickerItemInternal,
  removeTickerItemInternal,
  clearTickerInternal,
  showTickerItemInternal,
  getCurrentLyricsState,
  setSelectedLineInternal,
  getStateFingerprint,
  buildLightState,
  getScheduleSnapshot,
  loadScheduleInternal,
  controlScheduleInternal,
  getAppConfigSnapshot,
  updateAppConfigInternal,
  resetAppConfigSectionInternal,
  getOutputSettingsSnapshot,
} from './events.js';
import {
  parseFileNavigatorQuery,
  prepareNavigatorSearchRecord,
  scoreNavigatorSearchRecord,
} from '../shared/fileNavigatorSearch.js';
import { scoreNavigatorRecordSentence } from '../shared/fileNavigatorSentence.js';
import {
  search as bibleSearch,
  resolveReference as bibleResolve,
  getActiveBible,
  getAllBibles,
  getActiveBibleId,
  setActiveBible,
} from './bibleManager.js';
import createServerLogger from './logger.js';
import { todayServiceLog } from './serviceVerseLog.js';

const log = createServerLogger('API');

const router = express.Router();

// RFC 9110 §13.1.2: If-None-Match uses weak comparison against the current
// representation, accepts a comma-separated list of tags, and `*` matches any.
function ifNoneMatchHit(header, etag) {
  if (typeof header !== 'string' || !header.trim()) return false;
  const normalized = String(etag).replace(/^W\//i, '');
  return header.split(',').some((raw) => {
    const candidate = raw.trim().replace(/^W\//i, '');
    if (candidate === '*') return true;
    return candidate.startsWith('"') && candidate === normalized;
  });
}

// Send a JSON reply with a stable weak ETag so unchanged reads cost 0 body
// bytes via 304. `etagSource` is either a precomputed fingerprint string or an
// arbitrary value whose JSON serialization is hashed (so volatile fields like
// `timestamp` can be excluded by selecting only the stable part).
export function sendWithEtag(req, res, payload, etagSource) {
  const tag = typeof etagSource === 'string'
    ? `W/"${etagSource}"`
    : `W/"${createHash('sha256').update(JSON.stringify(etagSource), 'utf8').digest('hex').slice(0, 24)}"`;
  res.setHeader('ETag', tag);
  res.setHeader('Cache-Control', 'no-cache');
  if (ifNoneMatchHit(req.headers['if-none-match'], tag)) {
    return res.status(304).end();
  }
  return res.json(payload);
}

router.get('/status', (req, res) => {
  try {
    const status = getStatus();
    const lyricsState = getCurrentLyricsState();
    res.json({
      success: true,
      status: {
        ...status,
        currentLyrics: lyricsState.lyrics?.slice(0, 10) || [],
        lyricsFileName: lyricsState.fileName,
        sectionsCount: lyricsState.sections?.length || 0,
      },
      timestamp: Date.now(),
    });
  } catch (e) {
    log.error('Status error:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

router.get('/setlist', (req, res) => {
  try {
    const files = getSetlistFiles();
    const mapped = files.map(f => ({
      id: f.id,
      name: f.displayName || f.originalName,
      displayName: f.displayName,
      originalName: f.originalName,
      fileType: f.fileType,
      addedAt: f.addedAt,
      lastModified: f.lastModified,
      metadata: f.metadata || null,
    }));
    sendWithEtag(req, res, { success: true, count: mapped.length, setlist: mapped }, mapped);
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post('/setlist/load', (req, res) => {
  try {
    const { fileId, enableNormalGrouping, enableSplitting } = req.body || {};
    if (!fileId) return res.status(400).json({ success: false, error: 'fileId required' });
    const result = loadSetlistFileInternal(fileId, { enableNormalGrouping, enableSplitting });
    res.json({ success: true, ...result });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/setlist/add', (req, res) => {
  try {
    const { name, content, originalName, fileType, metadata } = req.body || {};
    const fileName = name || originalName;
    if (!fileName || !content) return res.status(400).json({ success: false, error: 'name and content required' });
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) return res.status(400).json({ success: false, error: 'Invalid content size' });
    const filesArray = [{
      name: fileName,
      content,
      fileType,
      metadata: metadata || null,
      lastModified: Date.now(),
    }];
    const added = addSetlistFilesInternal(filesArray, { clientType: 'api', deviceId: req.user?.deviceId || 'api', sessionId: req.user?.sessionId || 'api' });
    res.json({ success: true, added: added.map(f => ({ id: f.id, displayName: f.displayName, originalName: f.originalName, fileType: f.fileType })), totalCount: getSetlistFiles().length });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/setlist/reorder', (req, res) => {
  try {
    const { orderedIds } = req.body || {};
    if (!Array.isArray(orderedIds)) return res.status(400).json({ success: false, error: 'orderedIds array required' });
    const reordered = reorderSetlistInternal(orderedIds);
    res.json({ success: true, orderedIds, totalCount: reordered.length });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.delete('/setlist/:fileId', (req, res) => {
  try {
    const { fileId } = req.params;
    if (!fileId) return res.status(400).json({ success: false, error: 'fileId required' });
    const removed = removeSetlistFileInternal(fileId);
    if (!removed) return res.status(404).json({ success: false, error: 'File not found' });
    res.json({ success: true, removedId: fileId, totalCount: getSetlistFiles().length });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/setlist/clear', (req, res) => {
  try {
    clearSetlistInternal();
    res.json({ success: true, message: 'Setlist cleared', totalCount: 0 });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post('/lyrics/next', (req, res) => {
  try {
    const newIndex = nextLineInternal();
    res.json({ success: true, selectedLine: newIndex });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/lyrics/prev', (req, res) => {
  try {
    const newIndex = prevLineInternal();
    res.json({ success: true, selectedLine: newIndex });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/lyrics/goto', (req, res) => {
  try {
    const { lineIndex } = req.body || {};
    if (lineIndex === undefined || lineIndex === null) return res.status(400).json({ success: false, error: 'lineIndex required' });
    const idx = Number(lineIndex);
    if (!Number.isInteger(idx)) return res.status(400).json({ success: false, error: 'lineIndex must be integer' });
    const newIndex = gotoLineInternal(idx);
    res.json({ success: true, selectedLine: newIndex });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/lyrics/load-text', (req, res) => {
  try {
    const { title, content, enableNormalGrouping, enableSplitting } = req.body || {};
    if (!content) return res.status(400).json({ success: false, error: 'content required' });
    const result = loadRawTextInternal(title || 'Untitled', content, { enableNormalGrouping, enableSplitting, contentMode: 'song' });
    res.json({ success: true, ...result, title: result.fileName });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/output/toggle', (req, res) => {
  try {
    const { on } = req.body || {};
    let newState;
    if (typeof on === 'boolean') {
      newState = toggleOutputInternal(on);
    } else if (on === undefined || on === null) {
      newState = toggleOutputInternal();
    } else {
      const boolVal = String(on).toLowerCase() === 'true' || on === 1 || on === '1';
      newState = toggleOutputInternal(boolVal);
    }
    res.json({ success: true, isOutputOn: newState, showState: getShowState() });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/output/individual', (req, res) => {
  try {
    const permissions = req.user?.permissions;
    if (Array.isArray(permissions)
      && !permissions.includes('output:control')
      && !permissions.includes('admin:full')) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions' });
    }
    const { output, enabled } = req.body || {};
    if (typeof output !== 'string' || !output.trim()) {
      return res.status(400).json({ success: false, error: 'output required' });
    }
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ success: false, error: 'enabled must be a boolean' });
    }
    toggleIndividualOutputInternal(output, enabled);
    res.json({ success: true, output, enabled });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/output/show-state', (req, res) => {
  try {
    const { state } = req.body || {};
    if (state === undefined || state === null || String(state).trim() === '') {
      return res.status(400).json({ success: false, error: 'state required (LIVE, CLEAR, BLACKOUT, LOGO)' });
    }
    const normalized = String(state).trim().toUpperCase();
    if (!['LIVE', 'CLEAR', 'BLACKOUT', 'LOGO'].includes(normalized)) {
      return res.status(400).json({ success: false, error: 'state must be one of LIVE, CLEAR, BLACKOUT, LOGO' });
    }
    const next = setShowStateInternal(normalized);
    res.json({ success: true, showState: next, isOutputOn: next === 'LIVE' });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.get('/output/show-state', (req, res) => {
  try {
    const showState = getShowState();
    res.json({ success: true, showState, isOutputOn: showState === 'LIVE' });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.get('/ticker', (req, res) => {
  try {
    res.json({ success: true, ...getTickerState() });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post('/ticker', (req, res) => {
  try {
    const { text, targetOutput, targetOutputKey, style } = req.body || {};
    if (!text || typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ success: false, error: 'text required' });
    }
    const item = addTickerItemInternal(text, { targetOutput: targetOutput ?? targetOutputKey, style });
    res.json({ success: true, item, ...getTickerState() });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/ticker/show', (req, res) => {
  try {
    const { id } = req.body || {};
    const state = showTickerItemInternal(id ?? null);
    res.json({ success: true, ...state });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/ticker/clear', (req, res) => {
  try {
    clearTickerInternal();
    res.json({ success: true, message: 'Announcements cleared', ...getTickerState() });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.delete('/ticker/:id', (req, res) => {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ success: false, error: 'id required' });
    const removed = removeTickerItemInternal(id);
    if (!removed) return res.status(404).json({ success: false, error: 'Announcement not found' });
    res.json({ success: true, removedId: id, ...getTickerState() });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/bible/reference', (req, res) => {
  try {
    const { reference, text, slides, bible } = req.body || {};
    if (!reference) return res.status(400).json({ success: false, error: 'reference required' });

    const hasExplicitText = typeof text === 'string' && text.trim().length > 0;
    const hasExplicitSlides = Array.isArray(slides) && slides.length > 0;
    const requestedBible = typeof bible === 'string' && bible.trim() ? bible.trim() : '';

    let verseText = text || '';
    let slideTexts = [];
    let resolvedBibleName = requestedBible;

    const activeBible = getActiveBible();
    if (activeBible) {
      const results = bibleResolve(reference, 20);
      if (results && results.length > 0) {
        const first = results[0];
        const resolvedName = first.bibleName || activeBible.name || '';
        const matchesRequestedBible = Boolean(
          requestedBible && resolvedName.toLowerCase() === requestedBible.toLowerCase()
        );
        // A mobile searchAll hit carries text from a different translation than
        // the active Bible; never replace that text with the active one's wording.
        if ((!hasExplicitText && !hasExplicitSlides) || matchesRequestedBible) {
          if (!requestedBible || matchesRequestedBible) {
            resolvedBibleName = resolvedName || resolvedBibleName;
          }
          if (first.text) {
            verseText = first.text;
            slideTexts = results.map(r => r.text).filter(Boolean);
          }
        }
      }
    }

    if (slides && Array.isArray(slides) && slides.length > 0) {
      slideTexts = slides;
    } else if (!slideTexts.length) {
      if (verseText) {
        slideTexts = [verseText];
      } else {
        slideTexts = [reference];
      }
    }

    const lines = slideTexts.map(slide => `${slide}\n\n${reference}`.trim());
    const combinedContent = lines.join('\n\n');

    const result = loadRawTextInternal(reference, combinedContent, { contentMode: 'bible', bibleVersion: resolvedBibleName });

    res.json({
      success: true,
      reference,
      resolved: verseText ? true : false,
      bible: resolvedBibleName || getActiveBible()?.name || null,
      activeBibleId: getActiveBibleId(),
      slides: slideTexts.length,
      fileName: result.fileName,
      linesCount: result.linesCount,
    });
  } catch (e) {
    log.error('Bible reference error:', e.message);
    res.status(400).json({ success: false, error: e.message });
  }
});

router.get('/bible/search', (req, res) => {
  try {
    const q = req.query.q || req.query.query;
    const limit = parseInt(req.query.limit || '20', 10);
    const searchAll = String(req.query.searchAll || '').toLowerCase() === 'true';
    // Sentence-first ranking (default ON desktop + mobile; pass ?experimental=false to opt out).
    const experimental = !['false', '0', 'no', 'off'].includes(String(req.query.experimental ?? 'true').toLowerCase());
    const includeBibles = !['false', '0', 'no', 'off'].includes(String(req.query.includeBibles ?? 'true').toLowerCase());

    if (!q) return res.status(400).json({ success: false, error: 'q query param required' });

    const activeBible = getActiveBible();
    if (!activeBible) {
      return res.json({
        success: true,
        query: q,
        results: [],
        count: 0,
        message: 'No bible loaded on server. Place bible files in uploads/bibles directory.',
        ...(includeBibles ? { bibles: getAllBibles() } : {}),
      });
    }

    const results = bibleSearch(q, Number.isNaN(limit) ? 20 : Math.min(Math.max(limit, 1), 100), searchAll, experimental);

    res.json({
      success: true,
      query: q,
      count: results.length,
      results,
      experimental,
      activeBible: { id: activeBible.id, name: activeBible.name },
      ...(includeBibles ? { bibles: getAllBibles() } : {}),
    });
  } catch (e) {
    log.error('Bible search error:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post('/bible/select', (req, res) => {
  try {
    const { bibleId } = req.body || {};
    if (typeof bibleId !== 'string' || !bibleId.trim()) {
      return res.status(400).json({ success: false, error: 'bibleId required' });
    }
    const selected = setActiveBible(bibleId);
    const active = getActiveBible() || selected;
    res.json({
      success: true,
      activeBibleId: getActiveBibleId(),
      activeBible: active
        ? { id: active.id, name: active.name, bookCount: active.books?.length || 0 }
        : null,
      bibles: getAllBibles(),
    });
  } catch (e) {
    const status = e.message === 'Bible not found' ? 404 : 400;
    res.status(status).json({ success: false, error: e.message });
  }
});

router.get('/bible/list', (req, res) => {
  try {
    const bibles = getAllBibles();
    const activeBibleId = getActiveBibleId();
    const active = getActiveBible();
    sendWithEtag(req, res, {
      success: true,
      bibles,
      activeBibleId,
      activeBible: active ? { id: active.id, name: active.name, bookCount: active.books?.length } : null,
    }, { bibles, activeBibleId });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ---- Mobile fast path: light state + delta sync ----
// GET /api/v1/state/light — <4KB snapshot for phones (no file contents).
// GET /api/v1/sync?since=<fingerprint> — { changed: bool, fingerprint, state? }
// Phones poll /sync every few seconds as a socket fallback; when nothing
// changed the reply is ~100 bytes, so Tailscale + church Wi-Fi stay snappy.
router.get('/state/light', (req, res) => {
  try {
    const light = buildLightState(req.user);
    sendWithEtag(req, res, { success: true, ...light }, light.fingerprint);
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.get('/sync', (req, res) => {
  try {
    const since = String(req.query.since || '');
    const fingerprint = getStateFingerprint();
    const payload = since && since === fingerprint
      ? { success: true, changed: false, fingerprint, timestamp: Date.now() }
      : { success: true, changed: true, fingerprint, state: buildLightState(req.user), timestamp: Date.now() };
    sendWithEtag(req, res, payload, fingerprint);
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ---- Setlist search (ports the desktop sentence-first wins to mobile) ----
// GET /api/v1/setlist/search?q=...&experimental=true&limit=20
router.get('/setlist/search', (req, res) => {
  try {
    const q = String(req.query.q || req.query.query || '');
    const limit = Math.min(Math.max(parseInt(req.query.limit || '20', 10) || 20, 1), 50);
    const experimental = !['false', '0', 'no', 'off'].includes(String(req.query.experimental ?? 'true').toLowerCase());
    if (!q.trim()) return res.status(400).json({ success: false, error: 'q query param required' });
    const parsed = parseFileNavigatorQuery(q);
    const files = getSetlistFiles();
    const scored = [];
    for (const f of files) {
      const record = prepareNavigatorSearchRecord({
        fileName: f.originalName || f.displayName,
        relativePath: f.displayName,
        fileType: f.fileType || 'txt',
        contentText: typeof f.content === 'string' ? f.content.slice(0, 20000) : '',
      });
      const hit = experimental !== false
        ? scoreNavigatorRecordSentence(record, parsed)
        : scoreNavigatorSearchRecord(record, parsed);
      if (hit) scored.push({ file: { id: f.id, displayName: f.displayName, originalName: f.originalName, fileType: f.fileType }, score: hit.score, matchedField: hit.matchedField, sentence: Boolean(hit.sentence) });
    }
    scored.sort((a, b) => b.score - a.score);
    res.json({ success: true, query: q, count: Math.min(scored.length, limit), results: scored.slice(0, limit), experimental, totalSetlist: files.length });
  } catch (e) {
    log.error('Setlist search error:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// ---- Service run-sheet clock (scheduler) for mobile ----
router.get('/service-log/today', async (req, res) => {
  try {
    const snapshot = await todayServiceLog();
    if (!snapshot?.ok) {
      const message = snapshot?.code === 'not-initialized'
        ? 'Service verse log is not initialized yet'
        : 'Could not read today’s service log';
      return res.status(503).json({ success: false, error: message, code: snapshot?.code || 'unavailable' });
    }
    const { ok: _ok, ...rest } = snapshot;
    res.json({ success: true, ...rest, timestamp: Date.now() });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.get('/schedule', (req, res) => {
  try {
    const snapshot = getScheduleSnapshot();
    const payload = { success: true, ...snapshot, timestamp: Date.now() };
    if (snapshot?.status === 'running') {
      // Live countdown changes every tick; never serve a stale 304.
      res.setHeader('Cache-Control', 'no-store');
      return res.json(payload);
    }
    const { updatedAt: _updatedAt, ...etagSource } = snapshot || {};
    sendWithEtag(req, res, payload, etagSource);
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post('/schedule/load', (req, res) => {
  try {
    const snapshot = loadScheduleInternal(req.body);
    res.json({ success: true, ...snapshot });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/schedule/control', (req, res) => {
  try {
    const { action, ...rest } = req.body || {};
    if (!action) return res.status(400).json({ success: false, error: 'action required (start, pause, resume, stop, next, prev, replan, reconcile)' });
    const snapshot = controlScheduleInternal(String(action), rest);
    res.json({ success: true, ...snapshot });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

// ---- App configuration (settings + outputs) ----
const canReadSettings = (user) =>
  user?.permissions?.includes('settings:read')
  || user?.permissions?.includes('settings:write')
  || user?.permissions?.includes('admin:full');

const canWriteSettings = (user) =>
  user?.permissions?.includes('settings:write')
  || user?.permissions?.includes('admin:full');

router.get('/config', (req, res) => {
  try {
    if (!canReadSettings(req.user)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions' });
    }
    const config = getAppConfigSnapshot();
    const outputs = getOutputSettingsSnapshot('all');
    sendWithEtag(req, res, {
      success: true,
      config,
      outputs,
      timestamp: Date.now(),
    }, { config, outputs });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.patch('/config', (req, res) => {
  try {
    if (!canWriteSettings(req.user)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions' });
    }
    const patch = req.body?.config && typeof req.body.config === 'object' ? req.body.config : req.body;
    const result = updateAppConfigInternal(patch, { source: 'api', strict: true });
    res.json({ success: true, ...result, timestamp: Date.now() });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

router.post('/config/reset', (req, res) => {
  try {
    if (!canWriteSettings(req.user)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions' });
    }
    const section = req.body?.section || 'all';
    const result = resetAppConfigSectionInternal(String(section), { source: 'api' });
    res.json({ success: true, ...result, timestamp: Date.now() });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});

export default router;
