/**
 * ModelBenchmarkPanel.jsx — the measured comparison table (plan section 9.4).
 *
 * "This is what turns the model catalog from a list into a decision the user
 * can actually make." Every other answer about which model to use is a guess
 * dressed as a recommendation; this runs the real candidates on the real
 * machine and shows what happened.
 *
 * ## WHY THE TABLE CAN BE MOSTLY EMPTY, ON PURPOSE
 *
 * The only engine that runs today is the canned one, which cannot measure
 * anything. So the honest default state is: full table structure, every number
 * column showing an em-dash, and one clear line saying why. NOT a spinner, and
 * certainly not a table of plausible invented numbers — a confident fabricated
 * WER is the single most damaging thing this panel could render, because the
 * whole point of the benchmark is to replace guesses with measurements.
 *
 * The structure is shown rather than collapsed to a sentence so an operator
 * can see what they will get; the panel is ready the moment a real engine
 * exists and needs no further change.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import useSpeechStore from '../../context/SpeechStore';
import { loadBenchmarkClip } from '../../speech/benchmarkClip.js';
import { modelsForProvider } from '../../../shared/speech/index.js';
import {
  recommendModel,
  gatedResults,
  sortByWer,
  passesRtfGate,
  assessResult,
  THRESHOLDS,
} from '../../speech/benchmark.js';
import { modelGuidance } from '../../speech/modelGuidance.js';

/** The bridge, or null in a browser/test with no preload. Cold on purpose. */
const bridge = () => (typeof window === 'undefined' ? null : window.electronAPI?.speech ?? null);

/** Shown for a metric that was not measured — never a 0, never a blank cell. */
const DASH = '—';

const percent = (fraction) =>
  typeof fraction === 'number' && Number.isFinite(fraction) ? `${(fraction * 100).toFixed(1)}%` : DASH;

const seconds = (ms) =>
  typeof ms === 'number' && Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : DASH;

const speed = (rtf) =>
  typeof rtf === 'number' && Number.isFinite(rtf) ? `${rtf.toFixed(2)}x` : DASH;

/** A stable-ish id for a result row, used as a React key and test handle. */
const rowId = (result) => result.modelId;

/** Main may answer `stopped` as a boolean or as an object from a cancel probe. */
const wasStopped = (stopped) =>
  stopped !== false && !(stopped && typeof stopped === 'object' && stopped.ok === false);

/**
 * Auto-selection runs in the MAIN process, outliving any single settings-panel
 * mount. A module-scoped flag (with subscribers) is the only honest source of
 * "is it running?" across unmount/remount — otherwise a remount shows the idle
 * button while main is still measuring models.
 */
let autoSelectInFlight = false;
const autoSelectListeners = new Set();
const setAutoSelectInFlight = (running) => {
  autoSelectInFlight = running;
  for (const listener of autoSelectListeners) {
    try {
      listener(running);
    } catch {
      /* one bad subscriber must not break the run */
    }
  }
};
const subscribeAutoSelect = (listener) => {
  autoSelectListeners.add(listener);
  return () => autoSelectListeners.delete(listener);
};
const getAutoSelectInFlight = () => autoSelectInFlight;

const ModelBenchmarkPanel = ({ darkMode = true, cardClass, titleClass }) => {
  const providerId = useSpeechStore((state) => state.providerId);
  const currentModelId = useSpeechStore((state) => state.modelId);
  const engineMode = useSpeechStore((state) => state.engineMode);
  const where = useSpeechStore((state) => state.where);
  const status = useSpeechStore((state) => state.status);
  const results = useSpeechStore((state) => state.benchmarkResults) ?? [];
  const runningId = useSpeechStore((state) => state.benchmarkRunningId) ?? null;

  /** Per-model failure text, kept local: transient UI, never persisted. */
  const [errors, setErrors] = useState({});
  const [notice, setNotice] = useState(null);
  const [selecting, setSelecting] = useState(false);
  const autoSelecting = useSyncExternalStore(
    subscribeAutoSelect,
    getAutoSelectInFlight,
    () => false
  );
  const [autoChoice, setAutoChoice] = useState(null);
  const [autoRefusal, setAutoRefusal] = useState(null);
  // Read-only accelerator probe. Until it answers, the conservative CPU
  // guidance applies — never a guessed GPU.
  const [gpu, setGpu] = useState(null);
  // A cancel is a REQUEST. Resolving it does not mean the run stopped, and the
  // engine says so explicitly — so we show what it reported rather than
  // pretending the work was killed.
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // A benchmark in flight is owned by the main process; unmounting the
      // settings panel must not leave a "running" claim that disables every
      // button permanently on remount. Cancel the work and clear runtime state.
      const runningId = useSpeechStore.getState().benchmarkRunningId;
      if (runningId) {
        try {
          Promise.resolve(bridge()?.benchmark?.({ modelId: runningId, cancel: true })).catch(() => {});
        } catch {
          // Bridge already torn down — clearing the flag is still required.
        }
        useSpeechStore.getState().setBenchmarkRunning(null);
      }
    };
  }, []);

  useEffect(() => {
    let alive = true;
    const speech = bridge();
    if (typeof speech?.gpuCapabilities !== 'function') return undefined;
    speech.gpuCapabilities().then((probe) => {
      if (alive && probe) setGpu(probe);
    }).catch(() => {
      // No bridge answer means no evidence; CPU guidance stays in force.
    });
    return () => { alive = false; };
  }, []);

  const models = useMemo(() => modelsForProvider(providerId), [providerId]);

  /**
   * Which rows can be compared. An unmeasured row is excluded here rather than
   * downstream, so no sort, gate, or recommendation can treat a missing number
   * as a good one.
   */
  const comparable = useMemo(() => gatedResults(results), [results]);
  const sorted = useMemo(() => sortByWer(comparable), [comparable]);
  const recommendation = useMemo(() => recommendModel(results, { gpu }), [results, gpu]);
  const guidance = useMemo(() => modelGuidance({ gpu }), [gpu]);

  /** Every reason any measured-but-excluded row was excluded. */
  const warningsFor = useCallback(
    (result) => assessResult(result, { expectedAccel: gpu?.available === true }),
    [gpu?.available]
  );

  const run = useCallback(
    async (modelId) => {
      const speech = bridge();
      if (!speech || typeof speech.benchmark !== 'function') {
        setErrors((prev) => ({
          ...prev,
          [modelId]: 'The benchmark is only available in the desktop app.',
        }));
        return;
      }
      setErrors((prev) => ({ ...prev, [modelId]: null }));
      setNotice(null);

      let clip;
      try {
        clip = await loadBenchmarkClip();
      } catch {
        setErrors((prev) => ({
          ...prev,
          [modelId]: 'The benchmark reference clip could not be loaded.',
        }));
        return;
      }

      useSpeechStore.getState().setBenchmarkRunning(modelId);
      let reply;
      try {
        reply = await speech.benchmark({ modelId, clip });
      } catch (error) {
        if (mountedRef.current) {
          setErrors((prev) => ({
            ...prev,
            [modelId]: 'The benchmark could not be run.',
          }));
        }
        return;
      } finally {
        // Always clear "running", including on a thrown rejection — a button
        // stuck on "Cancel run" for a run that already ended is its own bug.
        if (mountedRef.current) useSpeechStore.getState().setBenchmarkRunning(null);
      }
      if (!mountedRef.current) return;

      if (!reply || reply.ok === false) {
        setErrors((prev) => ({
          ...prev,
          [modelId]: reply?.message ?? 'The benchmark could not be run.',
        }));
        return;
      }
      if (reply.cancelled) {
        setNotice(
          wasStopped(reply.stopped)
            ? 'The benchmark was cancelled.'
            : 'There was no benchmark running to cancel.'
        );
        return;
      }

      // `measured: false` is a successful run that correctly declined to invent
      // numbers. Store the row AS IS so the reason survives to the table — this
      // is the case that must never be smoothed over.
      useSpeechStore.getState().recordBenchmarkResult(reply);
    },
    []
  );

  const useSuggested = useCallback(async () => {
    const speech = bridge();
    if (!speech || typeof speech.selectModel !== 'function' || !recommendation.modelId) return;
    setSelecting(true);
    try {
      const reply = await speech.selectModel({ modelId: recommendation.modelId });
      if (reply && reply.ok === false) {
        setNotice(reply.message ?? 'The suggested model could not be selected.');
      } else {
        // The bridge verified the model; commit the choice to the store too,
        // otherwise the rail keeps reporting the old model.
        useSpeechStore.getState().setModelId(recommendation.modelId);
        setNotice(`Using ${recommendation.modelId}.`);
      }
    } catch {
      if (mountedRef.current) setNotice('The suggested model could not be selected.');
    } finally {
      if (mountedRef.current) setSelecting(false);
    }
  }, [recommendation.modelId]);

  /**
   * Real matrix benchmarking. Main stops any idle engine, starts it once per
   * installed model with that model's weights, runs the same committed clip,
   * and stops it again. We only record the rows it actually returned.
   *
   * No live session may be interrupted: the engine cannot hot-swap weights,
   * and a 'model upgrade' in the middle of a sermon would be a disaster.
   */
  const autoSelect = useCallback(async () => {
    const speech = bridge();
    if (!speech || typeof speech.autoSelectModel !== 'function') {
      setAutoRefusal('Auto-selection is only available in the desktop app.');
      return;
    }
    setSelecting(false);
    setAutoRefusal(null);
    setAutoChoice(null);

    let clip;
    try {
      clip = await loadBenchmarkClip();
    } catch {
      if (mountedRef.current) {
        setAutoRefusal('The benchmark reference clip could not be loaded.');
      }
      return;
    }

    // Mark in flight before the IPC invoke: main owns the run, not this mount.
    setAutoSelectInFlight(true);

    try {
      const reply = await speech.autoSelectModel({ clip, providerId, where, engineMode });
      if (!mountedRef.current) return;

      // Persist the measured rows AS RECEIVED, including measured:false rows
      // and their reasons. A refusal is still evidence about this machine.
      for (const row of Array.isArray(reply?.results) ? reply.results : []) {
        useSpeechStore.getState().recordBenchmarkResult(row);
      }

      if (!reply || reply.ok === false) {
        setAutoRefusal(reply?.reason ?? reply?.message ?? 'Auto-selection could not be completed.');
        return;
      }
      const decision = reply.decision;
      if (!decision?.modelId) {
        setAutoRefusal(decision?.reason ?? reply.reason ?? 'No measured model passed the gates.');
        return;
      }

      useSpeechStore.getState().setModelId(decision.modelId);
      setAutoChoice({
        modelId: decision.modelId,
        reason: decision.reason,
        rtf: decision.result?.rtf ?? null,
        wer: decision.result?.wer ?? null,
      });
      setNotice(
        `Using ${decision.modelId}. The benchmark engine is stopped; arm Sermon Assist to start it.`
      );
    } catch {
      if (mountedRef.current) setAutoRefusal('Auto-selection could not be run.');
    } finally {
      setAutoSelectInFlight(false);
    }
  }, [engineMode, providerId, where]);

  const cancel = useCallback(async (modelId) => {
    const speech = bridge();
    if (!speech || typeof speech.benchmark !== 'function') return;
    let reply;
    try {
      reply = await speech.benchmark({ modelId, cancel: true });
    } catch {
      if (mountedRef.current) setNotice('The benchmark could not be cancelled.');
      return;
    }
    if (!mountedRef.current || !reply || reply.ok === false) return;
    setNotice(
      wasStopped(reply.stopped)
        ? 'Cancelling — the engine stops the work, it does not just hide the result.'
        : 'There was no benchmark running to cancel.'
    );
  }, []);

  // --- states ------------------------------------------------------------
  // A live engine owns the weights. 'error' is included: a failed session may
  // still have a process attached, and main's running check is the backstop.
  const sessionActive = status !== 'idle' || Boolean(runningId);
  const autoBlockedReason = sessionActive
    ? 'Stop the live speech session first — models cannot be hot-swapped during transcription.'
    : where !== 'local'
      ? 'Auto-selection measures models on this computer only.'
      : engineMode !== 'prod'
        ? 'The TEST engine replays canned text and cannot measure models. Switch to PROD.'
        : null;
  const nothingRun = results.length === 0;
  const nothingMeasured = !nothingRun && comparable.length === 0;
  const unmeasuredReason = results.find((r) => r.measured === false)?.reason ?? '';

  const card = cardClass ?? 'rounded-xl border p-5 space-y-4';
  const title = titleClass ?? 'text-[11px] font-bold uppercase tracking-wider';
  const muted = darkMode ? 'text-gray-400' : 'text-gray-500';
  const border = darkMode ? 'border-gray-800' : 'border-gray-200';

  return (
    <section aria-label="Model benchmark" className={card} data-testid="model-benchmark-panel">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className={title}>Benchmark</h3>
        <p className={`text-xs ${muted}`}>
          Measured on this computer, against a reference clip. Run it on the model you are
          considering — a model that cannot keep up with a live service is not a fast model, it is
          the wrong model.
        </p>
      </div>

      {/* Hardware evidence is not a speed measurement. The copy says exactly
          what the probe found and what still has to be measured. */}
      <p className={`text-xs ${muted}`} data-testid="benchmark-gpu-guidance">
        <span className="font-semibold">Backend: {guidance.label}.</span> {guidance.reason}
      </p>

      {/* The recommendation leads, and states its own reasoning so it can be
          disagreed with (plan 9.4). */}
      {recommendation.modelId ? (
        <div
          data-testid="benchmark-recommendation"
          className={`rounded-lg border p-3 text-xs leading-relaxed ${border}`}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="font-semibold">Suggested: {recommendation.modelId}</span>
            {recommendation.modelId !== currentModelId ? (
              <button
                type="button"
                data-testid="benchmark-use-suggested"
                disabled={selecting}
                onClick={useSuggested}
                className={`rounded-md border px-2 py-1 font-semibold disabled:opacity-50 ${
                  darkMode
                    ? 'border-gray-700 bg-gray-900 text-gray-200 hover:bg-gray-800'
                    : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
                }`}
              >
                {selecting ? 'Selecting…' : 'Use suggested model'}
              </button>
            ) : null}
          </div>
          <p className={`mt-1 ${muted}`}>{recommendation.reason}</p>
        </div>
      ) : (
        <div
          data-testid="benchmark-no-recommendation"
          className={`rounded-lg border p-3 text-xs leading-relaxed ${border}`}
        >
          <span className="font-semibold">Nothing recommended yet.</span>
          <p className={`mt-1 ${muted}`}>
            {recommendation.reason ||
              (unmeasuredReason
                ? unmeasuredReason
                : 'Run the benchmark on at least one model and a suggestion will appear here.')}
          </p>
        </div>
      )}

      {/* Auto-selection is the honest answer to 'which model should I use?':
          it measures every installed model by actually loading it, then picks
          the biggest one that keeps up. It states its own reasoning, and it
          refuses when nothing was measured. */}
      <div
        data-testid="benchmark-auto-select"
        className={`rounded-lg border p-3 text-xs leading-relaxed space-y-2 ${border}`}
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="font-semibold">Auto-select best model</span>
          <button
            type="button"
            data-testid="benchmark-auto-select-button"
            disabled={autoSelecting || Boolean(autoBlockedReason)}
            title={autoBlockedReason ?? undefined}
            onClick={autoSelect}
            className={`rounded-md border px-2 py-1 font-semibold disabled:opacity-50 ${
              darkMode
                ? 'border-gray-700 bg-gray-900 text-gray-200 hover:bg-gray-800'
                : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
            }`}
          >
            {autoSelecting ? 'Measuring models…' : 'Auto-select best model'}
          </button>
        </div>
        <p className={muted}>
          Benchmarks each installed model on this computer: the engine is stopped, restarted with
          that model's weights, and run against the same reference clip, then stopped again. The
          largest model under {THRESHOLDS.RTF_GATE.toFixed(1)}x real time within the{' '}
          {(THRESHOLDS.WER_MARGIN * 100).toFixed(1)} point error-rate margin wins. No measurement,
          no selection. This takes minutes and must not run during a live session.
        </p>
        {autoBlockedReason ? <p className={`${muted} italic`}>{autoBlockedReason}</p> : null}
        {autoSelecting ? (
          <p data-testid="auto-select-progress" role="status">
            Starting the engine with each installed model in turn. The engine is stopped between
            models — do not arm Sermon Assist while this runs.
          </p>
        ) : null}
        {autoChoice ? (
          <div data-testid="auto-selection-result" className="font-semibold">
            Auto-selected: {autoChoice.modelId}
            <span className={`ml-2 font-normal ${muted}`}>
              {percent(autoChoice.wer)} WER · {speed(autoChoice.rtf)} RTF
            </span>
            <p className={`mt-1 font-normal ${muted}`}>{autoChoice.reason}</p>
          </div>
        ) : null}
        {autoRefusal ? (
          <div data-testid="auto-selection-refusal" role="status" className="text-amber-400">
            Nothing selected. {autoRefusal}
          </div>
        ) : null}
      </div>

      {/* Per-model actions and results. Structure always renders, so an operator
          can see the shape of the answer even with nothing measured. */}
      <div className="space-y-2" data-testid="benchmark-model-list">
        {models.length === 0 ? (
          <p className={`text-sm ${muted}`}>No models are available for this provider.</p>
        ) : null}

        {models.map((model) => {
          const result = results.find((r) => r.modelId === model.id) ?? null;
          const isRunning = runningId === model.id;
          const canRun = model.id === currentModelId && !sessionActive;
          const notes = result?.measured ? warningsFor(result) : [];
          const gatedOut = result?.measured === true && !passesRtfGate(result);

          return (
            <div
              key={model.id}
              data-testid={`benchmark-row-${model.id}`}
              className={`rounded-lg border p-3 text-xs space-y-2 ${border}`}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-semibold">{model.displayName ?? model.id}</span>
                {isRunning ? (
                  <button
                    type="button"
                    data-testid={`benchmark-cancel-${model.id}`}
                    onClick={() => cancel(model.id)}
                    className={`rounded-md border px-2 py-1 font-semibold ${
                      darkMode
                        ? 'border-gray-700 bg-gray-900 text-gray-200 hover:bg-gray-800'
                        : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
                    }`}
                  >
                    Cancel run
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid={`benchmark-run-${model.id}`}
                    disabled={!canRun}
                    title={
                      sessionActive
                        ? 'Stop the live speech session before running a benchmark.'
                        : canRun
                          ? undefined
                          : 'Select this model first'
                    }
                    onClick={() => run(model.id)}
                    className={`rounded-md border px-2 py-1 font-semibold ${
                      darkMode
                        ? 'border-gray-700 bg-gray-900 text-gray-200 hover:bg-gray-800'
                        : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
                    }`}
                  >
                    {isRunning ? 'Cancel run' : result ? 'Re-run' : canRun ? 'Run benchmark' : 'Select first'}
                  </button>
                )}
              </div>

              {/* The honest empty state for a single model. */}
              {!result ? (
                <p className={muted} data-testid={`benchmark-pending-${model.id}`}>
                  Not measured yet.
                </p>
              ) : null}

              {result && result.measured === false ? (
                <p className={muted} data-testid={`benchmark-unmeasured-${model.id}`}>
                  <span className="font-semibold">Not measured.</span> {result.reason}
                </p>
              ) : null}

              {errors[model.id] ? (
                <p className="text-red-400" data-testid={`benchmark-error-${model.id}`}>
                  {errors[model.id]}
                </p>
              ) : null}

              {result && result.measured === true ? (
                <>
                  <dl
                    className="grid grid-cols-2 sm:grid-cols-4 gap-2"
                    data-testid={`benchmark-metrics-${model.id}`}
                  >
                    <Metric label="Error rate" value={percent(result.wer)} />
                    <Metric
                      label="Speed"
                      value={speed(result.rtf)}
                      hint={
                        typeof result.rtf === 'number' && !passesRtfGate(result)
                          ? `Too slow — needs ${result.rtf.toFixed(2)}x real time`
                          : null
                      }
                    />
                    <Metric label="First partial" value={seconds(result.firstPartialMs)} />
                    <Metric
                      label="Backend"
                      value={result.backend ?? DASH}
                      hint={
                        typeof result.backend === 'string' && /^cpu$/i.test(result.backend)
                          ? 'Ran on the CPU — the GPU may never have been used'
                          : null
                      }
                    />
                  </dl>
                  {gatedOut ? (
                    <p className="text-amber-400" data-testid={`benchmark-gated-${model.id}`}>
                      Excluded from the comparison: it cannot keep up with a live service (needs{' '}
                      {result.rtf.toFixed(2)}x real time, and anything above {THRESHOLDS.RTF_GATE}x falls
                      behind the speaker).
                    </p>
                  ) : null}
                  {notes.length > 0 ? (
                    <ul className="space-y-1" data-testid={`benchmark-warnings-${model.id}`}>
                      {notes.map((note, index) => (
                        <li key={index} className="text-amber-400">
                          {note.reason}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </>
              ) : null}
            </div>
          );
        })}
      </div>

      {nothingRun ? (
        <p className={`text-sm ${muted}`} data-testid="benchmark-nothing-run">
          Nothing has been benchmarked yet. Run one above — it takes a few minutes and it is the
          only way to find out which model this computer can actually keep up with.
        </p>
      ) : null}

      {nothingMeasured ? (
        <p className={`text-sm ${muted}`} data-testid="benchmark-nothing-measured">
          Nothing has been measured yet.{' '}
          {unmeasuredReason || 'The engine running cannot produce real measurements.'}
        </p>
      ) : null}

      {notice ? (
        <p className={`text-xs ${muted}`} role="status" data-testid="benchmark-notice">
          {notice}
        </p>
      ) : null}
    </section>
  );
};

/** One metric cell. A dash is explained rather than left blank. */
function Metric({ label, value, hint }) {
  return (
    <div>
      <dt className="text-[10px] uppercase tracking-wider opacity-70">{label}</dt>
      <dd className="font-mono text-xs">{value}</dd>
      {hint ? <p className="text-[10px] text-amber-400">{hint}</p> : null}
    </div>
  );
}

export default ModelBenchmarkPanel;
export { DASH, rowId };
