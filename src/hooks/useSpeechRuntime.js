/**
 * useSpeechRuntime.js — Live Sermon Assist Phase 4, the rail's data path.
 *
 * Four responsibilities, all in one place so a reviewer can see the whole
 * flow without opening five files:
 *
 *   1. useSpeechRuntime(enabled)   — subscribe to the engine's transcript
 *      relay (preload's `speech.onTranscript`) for as long as the feature is
 *      on. Cold by default: with `enabled === false`, or with no preload
 *      bridge (a test, a browser build), it subscribes to nothing and throws
 *      nothing.
 *   2. deriveSuggestions(...)      — pure: refuse canned output, gate the newest
 *      final segment, then produce the three lane suggestions (or nothing).
 *   3. the three SEND ACTIONS      — `sendLyricLine`, `sendVerseLive` +
 *      stage helpers, `sendSermonNote`. Every one of them is reached only by
 *      an explicit press; nothing here runs on mount, on a transcript event,
 *      or on a re-render. Each one reuses an existing store action / socket
 *      emit — no new IPC channel, no new store field, no new output code.
 *   4. useSermonAssistToggle()     — `Mod+Shift+A`, registered through the
 *      same singleton getHotkeyManager() every other app shortcut uses (the
 *      usePanicStop pattern), so it is remappable in User Preferences and
 *      survives HotkeysStore's unknown-id pruning.
 *
 * HYGIENE: no logging anywhere in this module — transcript text, note content,
 * and verse text are read as parameters and returned as values, never written
 * to the logger.
 */
import { useEffect } from 'react';
import { getHotkeyManager } from '@tanstack/hotkeys';
import useHotkeysStore from '../context/HotkeysStore';
import useSpeechStore from '../context/SpeechStore';
import useLyricsStore from '../context/LyricsStore';
import useBibleStore from '../context/BibleStore';
import useSpeechRuntimeStore, { gatePhrase } from '../context/SpeechRuntimeStore';
import { diagInfo, diagWarn } from '../utils/diagnosticsLog';
import { DEFAULT_BINDINGS } from '../constants/hotkeyBindings';
import { SPEECH_PROVIDERS } from 'shared/speech';

/**
 * The cloud lanes are not catalogue rows in SPEECH_PROVIDERS (that table holds
 * local ASR engines). Both cloud drivers report wordTimestamps:false and
 * biasSupport:false in their ready/health payloads, so give them the same
 * explicit capability object rather than letting a missing catalog row turn
 * every suggestion lane off.
 */
const CLOUD_PROVIDER_CAPABILITIES = Object.freeze({
  openai: Object.freeze({ id: 'openai', wordTimestamps: false, biasSupport: false }),
  openrouter: Object.freeze({ id: 'openrouter', wordTimestamps: false, biasSupport: false }),
});

/** Only an absolute https:// URL may be offered as an engine-remedy link. */
export function safeRuntimeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^https:\/\/[^\s<>"'`]+$/i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password
      ? trimmed
      : null;
  } catch {
    return null;
  }
}

let lastRuntimeUrl = null;
const runtimeUrlListeners = new Set();

/** The safe remedy link carried by the most recent engine error, if any. */
export const getLastRuntimeUrl = () => lastRuntimeUrl;

/** Subscribe to remedy-link changes (used by the rail's error banner). */
export function subscribeRuntimeUrl(listener) {
  if (typeof listener !== 'function') return () => {};
  runtimeUrlListeners.add(listener);
  return () => runtimeUrlListeners.delete(listener);
}

export function setLastRuntimeUrl(raw) {
  const next = safeRuntimeUrl(raw);
  if (next === lastRuntimeUrl) return;
  lastRuntimeUrl = next;
  for (const listener of runtimeUrlListeners) {
    try {
      listener(next);
    } catch {
      // One bad subscriber must not break the error path.
    }
  }
}

/**
 * Confirmed erase, renderer half. Main deletes files on disk but cannot reach
 * the renderer's microphone tracks, its WebSocket, or its stores. Call this
 * BEFORE reporting erase success so no audio keeps streaming to a remote
 * engine and no stale health/error/link/transcript state survives the erase.
 * `clearBenchmarkResults()` is called by the erase card itself (which owns the
 * honesty check on persisted benchmark rows).
 */
export function teardownSpeechSessionForErase() {
  stopAllSpeechCapture();
  const store = useSpeechStore.getState();
  store.setStatus('idle');
  store.setHealth(null);
  store.setLastError(null);
  store.setVad(null);
  store.setNetworkToken(null);
  store.setBenchmarkRunning(null);
  store.consumeAutoStart();
  useSpeechRuntimeStore.getState().reset();
  setLastRuntimeUrl(null);
}

const STATUS_REASON_SENTENCES = Object.freeze({
  'crash-loop': 'The speech engine crashed repeatedly and was stopped. Set up Sermon Assist again before resuming.',
  'health-lost': 'The speech engine stopped responding. Stop and resume Sermon Assist to reconnect.',
  'resource-limit': 'The speech engine exceeded this computer’s resource limits. Check available memory and try again.',
  'incompatible-api': 'The speech engine’s protocol does not match this app. Set up Sermon Assist again.',
  'respawn-failed': 'The speech engine could not be restarted. Set up Sermon Assist again.',
  'startup-failed': 'The speech engine failed to start. Set up Sermon Assist again.',
  'startup-timeout': 'The speech engine took too long to start. Stop and resume Sermon Assist to try again.',
  'remote-stopped': 'The speech engine stopped. Resume Sermon Assist to reconnect.',
});

const isHumanSentence = (text) =>
  typeof text === 'string' && text.trim().length > 0 && /[.!?]/.test(text);

/**
 * Turn a `speech:status` reason into a sentence the operator can act on.
 * Main emits machine tokens ('resource-limit', 'crash-loop', 'health-lost',
 * 'remote-stopped'); rendering one verbatim clobbers the human remedy sentence
 * already delivered on `speech:error` (e.g. the VC++ runtime download link).
 */
export function errorSentenceFromStatus(reason, existingError = null) {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  const preserved = isHumanSentence(existingError) ? existingError.trim() : null;
  if (isHumanSentence(trimmed)) return trimmed;
  return preserved ?? STATUS_REASON_SENTENCES[trimmed] ?? 'The speech engine reported a problem.';
}
import { getBibleVerseText } from 'shared/bible';
import { stopAllSpeechCapture } from './useAudioCapture';
import { onRemoteEngineMessage } from '../speech/engineTransport';
import { recordTuningEvent } from '../speech/tuningData.js';
import { splitBibleTextIntoSlides, resolveBibleGeometry } from '../utils/bibleSplitter';
import {
  clearsSuggestionFloor,
  detectVerseFromSegment,
  findLane,
  gateSegment,
  isRealEngine,
  lanesForCapabilities,
  lanesWithQuote,
  rankNextLyric,
  segmentWeight,
  toFreeNoteDraft,
} from '../speech';

// ---------------------------------------------------------------------------
// 1. transcript in
// ---------------------------------------------------------------------------

/**
 * Subscribe to the engine's transcript relay for the lifetime of the caller.
 *
 * Payload shape (main/speechIpc.js relays the whole engine message):
 *   { t: 'partial'|'final', sessionId, text, tStartMs, tEndMs, confidence, ... }
 *
 * Partials are provisional and settle nothing but the partial slot; a final
 * settles the tail and clears the partial. The subscription is torn down on
 * unmount and when the feature is switched off, so a disabled feature listens
 * to nothing.
 *
 * @param {boolean} enabled SpeechStore's `enabled`
 */
export function useSpeechRuntime(enabled = false) {
  useEffect(() => {
    if (!enabled) return undefined;
    const bridge = typeof window === 'undefined' ? null : window.electronAPI?.speech;

    const handleTranscript = (message) => {
      if (!message || typeof message !== 'object') return;
      const store = useSpeechRuntimeStore.getState();
      if (message.t === 'final') {
        store.pushSegment(message);
        // A final is proof the engine recovered; a stale error banner and its
        // remedy link must not outlive the condition they described.
        useSpeechStore.getState().setLastError(null);
        setLastRuntimeUrl(null);
        diagInfo('sermon-assist', 'final received', {
          sessionId: message.sessionId,
          tStartMs: message.tStartMs,
          tEndMs: message.tEndMs,
          textChars: typeof message.text === 'string' ? message.text.length : 0,
          tailSize: store.segments.length,
        });
      } else if (message.t === 'partial') store.setPartial(message.text);
    };

    const detach = [];
    if (bridge && typeof bridge.onTranscript === 'function') {
      const unsubscribe = bridge.onTranscript(handleTranscript);
      if (typeof unsubscribe === 'function') detach.push(unsubscribe);
    }
    // A trusted-LAN engine has no forked supervisor to mirror its bus over
    // speech:transcript. The transport fans its validated remote messages
    // out here; the SAME handler keeps the rail's rules in one place.
    detach.push(onRemoteEngineMessage(handleTranscript));

    return () => {
      for (const off of detach) off();
    };
  }, [enabled]);

  // Engine errors. Before this, `speech:error` was broadcast to a channel no
  // speech component listened to, so a failed segment (missing VC++ runtime,
  // unreadable model, timeout) left the rail saying LISTENING with an empty
  // transcript and no explanation. Fatal errors also flip the status so the
  // rail cannot keep claiming to listen after the engine gave up.
  useEffect(() => {
    if (!enabled) return undefined;
    const bridge = typeof window === 'undefined' ? null : window.electronAPI?.speech;

    const handleError = (payload) => {
      if (!payload || typeof payload !== 'object') return;
      const store = useSpeechStore.getState();
      store.setLastError(
        typeof payload.message === 'string' && payload.message
          ? payload.message
          : 'The speech engine reported a problem.'
      );
      // A probe failure carries a safe remediation link (e.g. the VC++
      // Redistributable download). Keep it beside the sentence, never in it.
      setLastRuntimeUrl(payload.runtimeUrl ?? null);
      if (payload.fatal === true) store.setStatus('error');
      if (payload.sessionId) {
        recordTuningEvent(payload.sessionId, { type: 'engine_error', code: payload.code });
      }
      diagWarn('sermon-assist', 'engine error received', {
        code: payload.code,
        fatal: payload.fatal === true,
      });
    };

    const detach = [];
    if (bridge && typeof bridge.onError === 'function') {
      const unsubscribe = bridge.onError(handleError);
      if (typeof unsubscribe === 'function') detach.push(unsubscribe);
    }
    detach.push(
      onRemoteEngineMessage((message) => {
        if (message?.t === 'error') handleError(message);
      })
    );

    return () => {
      for (const off of detach) off();
    };
  }, [enabled]);

  // Voice activity: the engine reports whether the last 100 ms frame carried
  // speech. It is the only feedback available before the first final (the
  // real engine emits no partials), so the rail can distinguish "hearing you,
  // waiting for a pause" from "hearing nothing at all".
  useEffect(() => {
    if (!enabled) return undefined;
    const bridge = typeof window === 'undefined' ? null : window.electronAPI?.speech;

    const handleVad = (payload) => {
      if (!payload || typeof payload !== 'object') return;
      const previous = useSpeechStore.getState().vad?.state ?? null;
      useSpeechStore.getState().setVad(payload);
      const next = useSpeechStore.getState().vad?.state ?? null;
      // Transitions only: the engine emits every 100ms, and a per-frame log
      // line would bury every other entry in the journal.
      if (next !== previous) diagInfo('sermon-assist', 'voice activity changed', { from: previous, to: next });
    };

    const detach = [];
    if (bridge && typeof bridge.onVad === 'function') {
      const unsubscribe = bridge.onVad(handleVad);
      if (typeof unsubscribe === 'function') detach.push(unsubscribe);
    }
    detach.push(
      onRemoteEngineMessage((message) => {
        if (message?.t === 'vad') handleVad(message);
      })
    );

    return () => {
      for (const off of detach) off();
    };
  }, [enabled]);

  // Engine health, in the same effect as the transcript and off the same
  // switch: `speech:health` carries the `backend` field that decides whether
  // the running engine is real or the contract-conformant fake. The store's
  // `health` is non-persisted runtime state, so a reload starts unknown and
  // the UI says so rather than inheriting a stale answer.
  useEffect(() => {
    if (!enabled) return undefined;
    const bridge = typeof window === 'undefined' ? null : window.electronAPI?.speech;
    if (!bridge || typeof bridge.onHealth !== 'function') return undefined;

    const speechStore = useSpeechStore.getState();
    const unsubscribe = bridge.onHealth((payload) => {
      if (!payload || typeof payload !== 'object') return;
      speechStore.setHealth(payload);
      diagInfo('sermon-assist', 'engine health received', {
        backend: payload.backend ?? null,
        model: payload.model ?? null,
      });
    });

    return typeof unsubscribe === 'function' ? unsubscribe : undefined;
  }, [enabled]);

  // Supervisor lifecycle (`speech:status`). The IPC relay can announce that the
  // engine stopped, respawned, or errored even while the renderer's local
  // `status` still says 'listening' and PCM frames are being dropped. Surface
  // that disconnect instead of leaving a green Listening chip on a dead engine.
  useEffect(() => {
    if (!enabled) return undefined;
    const bridge = typeof window === 'undefined' ? null : window.electronAPI?.speech;
    const detach = [];

    const handleStatus = (payload) => {
      if (!payload || typeof payload !== 'object') return;
      const store = useSpeechStore.getState();
      const status = payload.status;
      const reason = typeof payload.reason === 'string' ? payload.reason : '';
      if (status === 'error') {
        store.setStatus('error');
        store.setLastError(errorSentenceFromStatus(reason, store.lastError));
        useSpeechRuntimeStore.getState().reset();
      } else if (status === 'idle' && /remote-connected/i.test(reason)) {
        // A remote engine connected after an earlier failed start: the old
        // error banner and its remedy link described a different attempt.
        store.setStatus('idle');
        store.setLastError(null);
        setLastRuntimeUrl(null);
      } else if (status === 'idle' && /stopped|erased|disconnected|failed/i.test(reason)) {
        // A bare 'idle' during the start handshake is normal and must not
        // clobber a live listening state; a stop/disconnect reason is not.
        const previousError = store.lastError;
        store.setStatus('idle');
        store.setLastError(errorSentenceFromStatus(reason, previousError));
        store.setHealth(null);
        // A preserved human sentence (e.g. the VC++ runtime remedy) keeps its
        // link beside it; a machine-token/generic sentence gets no stale link.
        if (!isHumanSentence(previousError)) setLastRuntimeUrl(null);
        useSpeechRuntimeStore.getState().reset();
      } else if (status === 'starting' && store.status === 'error') {
        store.setStatus('starting');
        store.setLastError(null);
        setLastRuntimeUrl(null);
      } else if (status === 'listening' || status === 'transcribing') {
        store.setStatus(status);
      }
    };

    if (bridge && typeof bridge.onStatus === 'function') {
      const unsubscribe = bridge.onStatus(handleStatus);
      if (typeof unsubscribe === 'function') detach.push(unsubscribe);
    }
    if (!bridge || typeof bridge.onHealth !== 'function') {
      // Remote engines have no supervisor IPC; their WS status is carried in
      // validated contract messages (error / ready / stats).
      detach.push(
        onRemoteEngineMessage((message) => {
          if (message?.t === 'error') {
            handleStatus({ status: 'error', reason: message.message });
          }
        })
      );
    }

    return () => {
      for (const off of detach) off();
    };
  }, [enabled]);

  // A transcript tail belongs to ONE engine session. Discard it when capture
  // stops, when the feature is turned off, or when the engine/mode/location
  // changes — otherwise canned TEST segments survive a TEST→Live switch and
  // surface as verse suggestions attributed to the real engine.
  useEffect(() => {
    if (!enabled) {
      useSpeechRuntimeStore.getState().reset();
      return undefined;
    }
    let previous = useSpeechStore.getState();
    const unsubscribe = useSpeechStore.subscribe((state) => {
      const liveStatus = ['starting', 'listening', 'transcribing'];
      const stopped = liveStatus.includes(previous.status) && !liveStatus.includes(state.status);
      const configChanged =
        previous.engineMode !== state.engineMode ||
        previous.providerId !== state.providerId ||
        previous.where !== state.where ||
        previous.cloudProviderId !== state.cloudProviderId;
      if (stopped || configChanged) {
        useSpeechRuntimeStore.getState().reset();
      }
      previous = state;
    });
    return () => {
      unsubscribe();
      useSpeechRuntimeStore.getState().reset();
    };
  }, [enabled]);
}

/** The display half of the runtime state (segments + the provisional partial). */
export const transcriptOf = (state) => ({
  segments: Array.isArray(state?.segments) ? state.segments : [],
  partial: typeof state?.partial === 'string' ? state.partial : '',
});

// ---------------------------------------------------------------------------
// 2. suggestions out (pure)
// ---------------------------------------------------------------------------

/**
 * Capability gating: which engine is in play, mapped onto the three lanes.
 *
 * `where` picks the axis (local engine vs cloud provider); an unknown id
 * yields `null`, which `lanesForCapabilities` reports as "no provider
 * capabilities reported" with every lane off and a stated reason — never
 * silently off (decision D11).
 *
 * @param {{where?: string, providerId?: string, cloudProviderId?: string,
 *          quoteProviderId?: string, quoteConsented?: boolean,
 *          quoteKeyReady?: boolean}} speech
 * @param {object|null} [health] latest `speech:health` payload; explicit boolean
 *   capabilities reported by the live engine override the static catalog.
 * @returns {Array<{id, enabled, degraded, reason}>}
 */
export function capabilitiesForProviderId(speech = {}, health = speech?.health ?? null) {
  const { where, providerId, cloudProviderId, quoteProviderId, quoteConsented, quoteKeyReady } = speech;
  // 'local' AND 'network' both run a local/remote ASR provider; only 'cloud'
  // selects from the cloud-provider table.
  const id = where === 'cloud' ? cloudProviderId : providerId;
  const catalogProvider = where === 'cloud'
    ? CLOUD_PROVIDER_CAPABILITIES[id] ?? null
    : id
      ? SPEECH_PROVIDERS.find((candidate) => candidate && candidate.id === id) ?? null
      : null;
  const provider = catalogProvider
    ? {
        ...catalogProvider,
        ...(typeof health?.wordTimestamps === 'boolean'
          ? { wordTimestamps: health.wordTimestamps }
          : {}),
        ...(typeof health?.biasSupport === 'boolean'
          ? { biasSupport: health.biasSupport }
          : {}),
      }
    : null;
  // The quote lane is composed on rather than folded into
  // `lanesForCapabilities`, because whether it runs is a CONSENT question and
  // not a provider-capability one. See the comment there.
  return lanesWithQuote(provider, {
    providerId: quoteProviderId,
    consented: quoteConsented,
    providerReady: quoteKeyReady,
  });
}

/**
 * Turn the transcript into the three lane suggestions — or into nothing.
 *
 * ORDER IS THE POINT: the hallucination gates run FIRST, on the newest final
 * segment. A failing gate returns `null` for all three lanes plus a text-free
 * `gateReason` phrase, so a segment the model flagged as noise can never reach
 * a card no matter how clean its match looks. Partials never reach here: the
 * caller passes the settled tail only.
 *
 * THEN THE FLOOR: every lane's confidence is the segment-weighted one
 * (`combine(matchConfidence, segmentWeight(segment))`, applied inside the
 * engine), and `clearsSuggestionFloor` is the last word on whether a card
 * renders at all. Below it the lane reports no suggestion — not a degraded
 * card, not a warning card: nothing.
 *
 * @param {object} input
 * @param {Array<object>} input.segments settled segments (newest last)
 * @param {Array<string|object>} input.lyrics useLyricsStore().lyrics
 * @param {number|null} input.selectedIndex the operator's current line
 * @param {Array} input.lanes lanesForCapabilities() / capabilitiesForProviderId()
 * @param {Array<string>} input.dismissed dismissed verse references
 * @param {object|null} input.note the running sermon-note draft
 * @param {object|null} [input.health] latest `speech:health` payload
 * @returns {{lyric: object|null, verse: object|null, note: object|null,
 *            gateReason: string}}
 */
export function deriveSuggestions({
  segments = [],
  lyrics = [],
  selectedIndex = null,
  lanes = [],
  dismissed = [],
  // Phase 7: dismissed QUOTES, kept apart from dismissed verse references so
  // dismissing one can never suppress the other.
  dismissedQuotes = [],
  // Phase 7: the already-validated quote candidate, or null.
  quote = null,
  note = null,
  health = null,
  // Phase 1: detector 3's pre-scored candidates from the off-thread worker.
  // Empty when the worker has not answerd yet, which is the common case while
  // a preacher is mid-sentence — detectors 1 and 2 do not need it.
  searchResults = [],
  // Phase 3: UI locale, so the spoken citation vocabulary is the language the
  // congregation actually speaks. `null` means "use English", which is the
  // previous behaviour and a safe default.
  locale = null,
} = {}) {
  const latest = segments.length > 0 ? segments[segments.length - 1] : null;
  const gate = latest ? gateSegment(latest) : { ok: true, reason: '' };
  const gateReason = gate.ok ? '' : gatePhrase(gate.reason);

  // Gate failure blanks every lane — that is the whole contract.
  if (!gate.ok) return { lyric: null, verse: null, note: null, quote: null, gateReason };

  // Canned OR unproven engine output may never become a sendable card. The
  // fake engine ignores the audio bytes and replays a fixed sentence, but it
  // passes every downstream gate cleanly — it is not noisy, not repetitive,
  // and its confidence is the number the fake engine chose. Failing closed on
  // absent/unknown health too means a session whose engine has not proved a
  // real backend cannot put a card one tap from the sanctuary screens.
  //
  // `gateReason` stays '' here on purpose: nothing about this segment was
  // rejected by a hallucination gate. The UI reports the engine itself, via
  // engineModeLabel(), not a fabricated gate phrase.
  if (!isRealEngine(health)) return { lyric: null, verse: null, note: null, quote: null, gateReason };

  const transcript = latest && typeof latest.text === 'string' ? latest.text : '';
  // Verse detection needs the recent TAIL, not only the newest sentence. A
  // preacher says "Isaiah chapter 45 verse 2" and then reads the verse; by the
  // next final the reference is no longer in `latest`, so using `latest` alone
  // made the card unreachable exactly when the reading started. The worker
  // already searches this same tail; this keeps detectors 1/2 aligned with it.
  // Only segments that cleared the hallucination gates may feed detection.
  // A gate-discarded sentence ("Thank you. Thank you. Thank you.") that
  // happened to contain a reference must not resurrect as a verse card on the
  // next passing segment through the tail.
  const detectionTail = segments
    .filter((segment) => segment && gateSegment(segment).ok)
    .map((segment) => (typeof segment.text === 'string' ? segment.text : ''))
    .join(' ')
    .slice(-600);
  const lyricLane = findLane(lanes, 'lyric');
  const verseLane = findLane(lanes, 'verse');
  const noteLane = findLane(lanes, 'note');

  const ranked = lyricLane && lyricLane.enabled && transcript
    ? rankNextLyric(lyrics, transcript, {
        selectedIndex,
        segmentConfidence: segmentWeight(latest),
      })
    : null;
  const lyric =
    ranked && ranked.match && clearsSuggestionFloor(ranked.match.confidence) ? ranked : null;

  // THE TWO-STAGE ORDER (Phase 1). Detectors 1 and 2 are regex-and-table
  // lookups and cost microseconds. Run them WITHOUT the worker's results first:
  // a reference said out loud resolves there and must never wait on a
  // 30,000-verse scan. Only when both miss do we fall through to detector 3,
  // which is the verbatim-reading case the inverted index exists to serve.
  //
  // So the worker is consulted only if the cheap path produced nothing — it is
  // never on the critical path of a spoken reference.
  const detectionSegment = latest ? { ...latest, text: detectionTail || transcript } : null;
  const cheap = verseLane && verseLane.enabled && detectionSegment && detectionSegment.text
    ? detectVerseFromSegment(detectionSegment, { locale })
    : null;
  const detected = cheap || (
    verseLane && verseLane.enabled && detectionSegment && detectionSegment.text && searchResults.length > 0
      ? detectVerseFromSegment(detectionSegment, { searchResults, locale })
      : null
  );
  const reference = detected && detected.verse ? detected.verse.reference : null;
  const verse =
    detected && reference && clearsSuggestionFloor(detected.confidence) && !dismissed.includes(reference)
      ? detected
      : null;

  const noteOut = noteLane && noteLane.enabled &&
    note && typeof note.content === 'string' && note.content.trim().length > 0
    ? note
    : null;

  // The quote lane (Phase 7). Off unless the operator CONSENTED, and it can only
  // ever produce a card that sends to Free Note — there is no output path for
  // it anywhere in the codebase, asserted by a source-level test on the card.
  //
  // `quote` arrives from the caller already through `validateQuoteResponse()`;
  // nothing downstream re-trusts the model's shape.
  const quoteLane = findLane(lanes, 'quote');
  const quoteOut = quoteLane && quoteLane.enabled &&
    quote && typeof quote.content === 'string' && quote.content.trim().length > 0 &&
    !dismissedQuotes.includes(quote.content)
      ? quote
      : null;

  return { lyric, verse, note: noteOut, quote: quoteOut, gateReason };
}

// ---------------------------------------------------------------------------
// 3. verse resolution — a detected reference, made real against an install
// ---------------------------------------------------------------------------

const normalizeBookName = (name) =>
  String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Resolve a canonical book name (or an ambiguous candidate list) inside one
 * installed translation.
 *
 * @param {object} bible a BibleStore bible ({ books: [{ number, name, chapters }] })
 * @param {string|string[]} bookNames tried in order
 * @returns {{number, name, chapters}|null}
 */
export function findBibleBook(bible, bookNames = []) {
  if (!bible || !Array.isArray(bible.books)) return null;
  const wanted = (Array.isArray(bookNames) ? bookNames : [bookNames])
    .map(normalizeBookName)
    .filter(Boolean);
  for (const name of wanted) {
    const hit = bible.books.find((book) => book && normalizeBookName(book.name) === name);
    if (hit) return hit;
  }
  return null;
}

/**
 * The verse numbers a detection covers: `16` -> [16], `16-18` -> [16,17,18].
 * @param {{verse?: number, endVerse?: number}} verse
 * @returns {number[]}
 */
export function verseNumberList(verse) {
  const first = Number(verse?.verse);
  if (!Number.isFinite(first) || first < 1) return [];
  const last = Number(verse?.endVerse);
  const out = [first];
  if (Number.isFinite(last) && last > first) {
    for (let n = first + 1; n <= last; n += 1) out.push(n);
  }
  return out;
}

/**
 * "John 3:16" / "John 3:16-18" — the label every surface shows and sends.
 * @param {string} bookName
 * @param {number|string} chapter
 * @param {number[]} numbers from verseNumberList()
 */
export function formatVerseReference(bookName, chapter, numbers = []) {
  const head = `${bookName ?? ''} ${chapter ?? ''}`.trim();
  if (numbers.length === 0) return head;
  const first = numbers[0];
  const last = numbers[numbers.length - 1];
  return `${head}:${first}${last !== first ? `-${last}` : ''}`;
}

/**
 * Every installed translation that actually contains this verse, ACTIVE ONE
 * FIRST, each carrying its own resolved text.
 *
 * Pure: pass the BibleStore state in. The async wrapper below (`listVerseTranslations`)
 * is what touches the store, and it only ever calls the store's own
 * `loadAllBibles()` — an IndexedDB read, no network, no spawn.
 *
 * @param {{book, chapter, verse, endVerse}} verse a detection's `verse`
 * @param {object} bibleState
 * @param {string[]} [bookNames] candidates (ambiguous aliases) tried per bible
 * @returns {Array<{bibleId, bibleName, bookNumber, text}>}
 */
export function translationOptionsFor(verse, bibleState = {}, bookNames = []) {
  const numbers = verseNumberList(verse);
  if (!verse || numbers.length === 0) return [];

  const metadata = bibleState.bibleMetadata ?? {};
  const bibles = bibleState.bibles ?? {};
  const ids = [...new Set([...Object.keys(metadata), ...Object.keys(bibles)])];
  const chapter = String(Number(verse.chapter));

  const options = [];
  for (const id of ids) {
    const bible = bibles[id];
    if (!bible) continue; // metadata-only: not resident, cannot be resolved here
    const book = findBibleBook(bible, [verse.book, ...bookNames]);
    if (!book) continue;
    const text = getBibleVerseText(bible, { book: book.number, chapters: [chapter] }, [numbers]);
    if (!text || !text.trim()) continue;
    options.push({
      bibleId: id,
      bibleName: bible.name || metadata[id]?.name || id,
      bookNumber: book.number,
      text,
    });
  }

  const activeId = bibleState.activeBibleId;
  return options.sort((a, b) => Number(b.bibleId === activeId) - Number(a.bibleId === activeId));
}

/**
 * Store-aware resolution: load whatever metadata promises, then list the
 * translations that carry the verse. Never throws — a partially loaded library
 * degrades to fewer options, and an empty list means "not in any translation".
 *
 * @param {object} verse a detection's `verse`
 * @param {string[]} [bookNames]
 */
export async function listVerseTranslations(verse, bookNames = []) {
  const before = useBibleStore.getState();
  const promised = Object.keys(before.bibleMetadata ?? {}).length;
  const resident = Object.keys(before.bibles ?? {}).length;
  if (promised > resident) {
    try {
      await before.loadAllBibles();
    } catch {
      // IndexedDB unavailable or a failed read: keep whatever is resident.
    }
  }
  return translationOptionsFor(verse, useBibleStore.getState(), bookNames);
}

/**
 * Turn one translation's raw verse text into the exact payload
 * `useLyricsStore.loadBibleVerse()` (and therefore the server's
 * `bibleVerseLoaded` fan-out) expects: slides split by the operator's own
 * Bible settings, one line per slide with the reference appended, plus the
 * structured fields the send action needs.
 *
 * Returns `null` when nothing usable comes out — never a payload with empty
 * slides (an empty slide is a reference-only screen).
 *
 * @param {{verse, option, bookName?, bibleState?, lyricsState?}} input
 * @returns {object|null}
 */
export function buildVersePayload({ verse, option, bookName, bibleState = null, lyricsState = null }) {
  if (!verse || !option || typeof option.text !== 'string' || !option.text.trim()) return null;

  const bstate = bibleState ?? useBibleStore.getState();
  const lstate = lyricsState ?? useLyricsStore.getState();
  const split = bstate.settings ?? {};
  const geometry = resolveBibleGeometry(lstate.output1Settings ?? {});

  const slides = splitBibleTextIntoSlides(option.text, {
    splitLongVerses: Boolean(split.splitLongVerses),
    method: split.splitMethod || 'nearest-punctuation',
    maxChars: Number(split.longVersesChars || 100),
    tolerance: Number(split.longVersesTolerance || 0),
    geometry,
  })
    .map((slide) => String(slide ?? ''))
    .filter((slide) => slide.trim().length > 0);

  if (slides.length === 0) return null;

  const numbers = verseNumberList(verse);
  const reference = formatVerseReference(bookName || option.bookName || verse.book, Number(verse.chapter), numbers);
  const lines = slides.map((slide) => `${slide}\n\n${reference}`);

  return {
    bibleId: option.bibleId,
    bible: option.bibleName,
    book: bookName || verse.book,
    chapter: Number(verse.chapter),
    verses: numbers,
    reference,
    text: slides[0],
    fullText: option.text,
    slides,
    lines,
    rawText: lines.join('\n\n'),
    slideIndex: 0,
  };
}

// ---------------------------------------------------------------------------
// 3b. the three send actions (explicit presses only)
// ---------------------------------------------------------------------------

/**
 * The control socket context — the established pattern (useLyricsHotReload,
 * useLyricsLoader, UserPreferencesModal) for emitting without another
 * `useControlSocket()` subscription at every call site.
 */
const controlSocket = () =>
  (typeof window === 'undefined' ? null : window.__controlSocketContext) ?? null;

/**
 * SEND 1 — next lyric line.
 *
 * Mechanism: `useLyricsStore().selectLine(index)` — the store action every
 * "project this line" path in the app uses (LyricsList's click handler,
 * `navigateLine` on ArrowDown/j) — followed by the same existing
 * `emitLineUpdate` those paths use. Output windows are separate renderers fed
 * by socket events, so the selection alone would move the control window's
 * preview and leave the sanctuary screens where they were; announcing the line
 * is the existing code, not new output machinery.
 *
 * @param {number} index the matched lyric line
 * @returns {boolean} whether the action ran
 */
export function sendLyricLine(index) {
  if (!Number.isInteger(index) || index < 0) return false;
  useLyricsStore.getState().selectLine(index);

  const socket = controlSocket();
  let via = 'none';
  if (socket && typeof socket.emitLineUpdate === 'function') { socket.emitLineUpdate(index); via = 'control-socket'; }
  else if (socket?.socket?.connected) { socket.socket.emit('lineUpdate', { index }); via = 'socket'; }
  diagInfo('outputs', 'lyric line sent live', { index, via });
  return true;
}

/**
 * SEND 2a — Bible verse, live.
 *
 * Mechanism: `useLyricsStore().loadBibleVerse(payload)` (atomic: contentMode
 * 'bible', lyrics, selectedLine via reduceLoadBibleVerse) + `selectLine(0)`,
 * then the existing `emitBibleVerseLoaded` on the control socket. The server
 * fans lyricsLoad / lineUpdate / fileNameUpdate / contentModeUpdate out of that
 * ONE event itself, which is why this emits nothing else.
 *
 * @param {object|null} payload from buildVersePayload()
 * @returns {boolean}
 */
export function sendVerseLive(payload) {
  if (!payload || !payload.reference) return false;
  const lyrics = useLyricsStore.getState();
  lyrics.loadBibleVerse(payload);
  lyrics.selectLine(0);

  const socket = controlSocket();
  const announcement = {
    reference: payload.reference,
    bible: payload.bible || '',
    slideIndex: 0,
    slides: payload.slides,
    text: payload.text,
  };
  let via = 'none';
  if (socket && typeof socket.emitBibleVerseLoaded === 'function') { socket.emitBibleVerseLoaded(announcement); via = 'control-socket'; }
  else if (socket?.socket?.connected) { socket.socket.emit('bibleVerseLoaded', announcement); via = 'socket'; }
  // Reference only: the verse text rides the announcement, never the log.
  diagInfo('outputs', 'verse sent live', { reference: payload.reference, bible: payload.bible || '', via });
  return true;
}

/**
 * SEND 2b — Bible verse, staged only.
 *
 * Mechanism, byte-for-byte the store calls behind
 * `BibleControlPanel.stageVerseSelection` (the app's Alt-click "stage WITHOUT
 * sending to output" path): reference + selection in the Bible panel, and the
 * Stage output routed on. It never emits `bibleVerseLoaded` and never touches
 * contentMode / lyrics / selectedLine / isOutputOn / output1 / output2, so
 * nothing on a main output moves.
 *
 * Verified at implementation time: `bibleVerseLoaded` is a broadcast
 * (`io.emit`) — content cannot be aimed at one window — so `individualOutputToggle`
 * (server/events.js) is the only per-output routing there is, and the Stage
 * output is what gets touched here.
 *
 * @param {object} verse a detection's `verse`
 * @param {string[]} [bookNames] ambiguous alias candidates
 * @returns {boolean} false when the verse cannot be staged (no such book here)
 */
export function stageVerseInPanel(verse, bookNames = []) {
  const numbers = verseNumberList(verse);
  if (!verse || numbers.length === 0) return false;

  const state = useBibleStore.getState();
  const bible = state.bibles?.[state.activeBibleId] ?? null;
  const book = findBibleBook(bible, [verse.book, ...bookNames]);
  if (!book) return false;

  state.setReference({
    id: state.activeBibleId,
    book: book.number,
    chapters: [String(Number(verse.chapter))],
    verses: [numbers],
  });
  state.setSelectedVerses([numbers]);
  return true;
}

/** Route the Stage output on — the second half of the stage press. */
export function enableStageOutput() {
  useLyricsStore.getState().setStageEnabled(true);
  const socket = controlSocket();
  const announcement = { output: 'stage', enabled: true };
  if (socket && typeof socket.emitIndividualOutputToggle === 'function') {
    socket.emitIndividualOutputToggle(announcement);
  } else if (socket?.socket?.connected) {
    socket.socket.emit('individualOutputToggle', announcement);
  }
  return true;
}

/**
 * SEND 3 — sermon note.
 *
 * Mechanism: `toFreeNoteDraft(note)` -> the existing
 * `useLyricsStore().saveFreeNoteDraft()` (upserts into `freeNotesDrafts` by
 * id). It writes a draft the operator opens when they want it; it never
 * switches contentMode and never emits anything to an output.
 *
 * @param {object|null} note the running draft
 * @returns {boolean}
 */
export function sendSermonNote(note) {
  const draft = toFreeNoteDraft(note);
  if (!draft || !draft.id) return false;
  useLyricsStore.getState().saveFreeNoteDraft(draft);
  return true;
}

// ---------------------------------------------------------------------------
// 4. Mod+Shift+A — the rail toggle
// ---------------------------------------------------------------------------

/**
 * Live binding with the shipped default as fallback (a partially rehydrated
 * hotkeys store must never leave the rail key unbound).
 *
 * @param {Record<string, string>|undefined} bindings
 * @returns {string} a TanStack hotkey combo string
 */
export const resolveToggleCombo = (bindings) =>
  bindings && typeof bindings.toggleSermonAssist === 'string' && bindings.toggleSermonAssist.length > 0
    ? bindings.toggleSermonAssist
    : DEFAULT_BINDINGS.toggleSermonAssist;

/**
 * Register the rail toggle for the lifetime of the calling component and
 * return the combo currently bound (for display).
 *
 * What it may NOT do: arm, enable, start, or display anything. The handler
 * flips `ui.railCollapsed` and only while `enabled` is already true — with the
 * feature off, the key is a no-op, because a keystroke that turns the feature
 * on would violate "off by default, cold by default".
 */
export function useSermonAssistToggle() {
  const combo = useHotkeysStore((state) => resolveToggleCombo(state.bindings));

  useEffect(() => {
    const manager = getHotkeyManager();
    const handle = manager.register(
      combo,
      () => {
        const speech = useSpeechStore.getState();
        if (!speech.enabled) return;
        const collapsed = speech.ui?.railCollapsed === true;
        speech.setUI({ railCollapsed: !collapsed });
      },
      // 'allow': a second mount (or a test) registering the same combo is
      // idempotent — every handler does the same flip.
      { conflictBehavior: 'allow' }
    );
    return () => handle.unregister();
  }, [combo]);

  return combo;
}

export default useSpeechRuntime;
