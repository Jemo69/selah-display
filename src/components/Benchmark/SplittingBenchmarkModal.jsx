/**
 * SplittingBenchmarkModal — the in-app splitter benchmark.
 *
 * This is the same measurement the CLI runs (`scripts/benchmark-splitting.mjs`)
 * but pointed at the Bible the volunteer actually imported, and with the
 * slides rendered as they will appear so the numbers are not abstract. It is
 * its own module on purpose: nothing here occupies space in the Bible panel
 * until someone opens it.
 *
 * The rule the panel follows: every number on screen was measured on this
 * machine in this session. No cached "typical" results, no spinner pretending
 * to be a table. Before a run the table shows an em-dash and says why.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, Loader2, Play, X } from 'lucide-react';
import useBibleStore from '../../context/BibleStore';
import { versesFromBible, DEMO_SOURCE } from '../../benchmark/corpus';
import {
  BENCHMARK_CONFIGS,
  BREAK_KIND_LABELS,
  METHOD_LABELS,
  previewSplits,
  runBibleSplittingBenchmark,
  sampleRows,
} from '../../benchmark/splittingBenchmark';

const DASH = '—';

const SAMPLE_CHOICES = [
  { id: 250, label: '250 verses (quick)' },
  { id: 1000, label: '1,000 verses' },
  { id: 'all', label: 'Every verse' },
];

const pct = (value) => (Number.isFinite(value) ? `${value.toFixed(1)}%` : DASH);
const fixed = (value, digits = 2) => (Number.isFinite(value) ? value.toFixed(digits) : DASH);

/** Fights are the rows that make a volunteer wince; colour them, don't hide them. */
const fightsTone = (pctValue, darkMode) => {
  if (!Number.isFinite(pctValue)) return '';
  if (pctValue <= 2) return darkMode ? 'text-emerald-400' : 'text-emerald-600';
  if (pctValue <= 15) return darkMode ? 'text-amber-400' : 'text-amber-600';
  return darkMode ? 'text-rose-400' : 'text-rose-600';
};

/** Green: a reader would stop here. Amber: readable but not ideal. Rose: a fight. */
const breakTone = (kind, darkMode) => {
  if (kind === 'sentence' || kind === 'clause') {
    return darkMode ? 'bg-emerald-500/15 text-emerald-400' : 'bg-emerald-100 text-emerald-700';
  }
  if (kind === 'bare' || kind === 'nameGap') {
    return darkMode ? 'bg-amber-500/15 text-amber-400' : 'bg-amber-100 text-amber-700';
  }
  return darkMode ? 'bg-rose-500/15 text-rose-400' : 'bg-rose-100 text-rose-700';
};

export default function SplittingBenchmarkModal({ isOpen, onClose, darkMode = false }) {
  const bibles = useBibleStore((state) => state.bibles);
  const bibleMetadata = useBibleStore((state) => state.bibleMetadata);
  const ensureBiblesLoaded = useBibleStore((state) => state.ensureBiblesLoaded);
  const activeBibleId = useBibleStore((state) => state.activeBibleId);
  const defaultBibleId = useBibleStore((state) => state.defaultBibleId);
  const splitMethod = useBibleStore((state) => state.settings?.splitMethod);

  const installed = useMemo(() => Object.values(bibleMetadata || {}), [bibleMetadata]);
  const initialSource = useMemo(() => {
    if (activeBibleId && bibleMetadata?.[activeBibleId]) return activeBibleId;
    if (defaultBibleId && bibleMetadata?.[defaultBibleId]) return defaultBibleId;
    return installed[0]?.id || null;
  }, [activeBibleId, defaultBibleId, installed, bibleMetadata]);

  const [sourceId, setSourceId] = useState(initialSource ?? undefined);
  const [sampleSize, setSampleSize] = useState(250);
  const [status, setStatus] = useState('idle'); // idle | running | done | error
  const [progress, setProgress] = useState({ fraction: 0, label: '' });
  const [error, setError] = useState(null);
  const [results, setResults] = useState(null);
  const [configId, setConfigId] = useState('default-output');
  const [openMethod, setOpenMethod] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewError, setPreviewError] = useState(null);
  const cancelRef = useRef({ cancelled: false });
  const runTokenRef = useRef(0);
  const previewTokenRef = useRef(0);

  /**
   * Closing the module cancels the run. A detached benchmark must not keep
   * splitting tens of thousands of verses after the dialog is gone.
   */
  const handleClose = useCallback(() => {
    cancelRef.current.cancelled = true;
    runTokenRef.current += 1;
    previewTokenRef.current += 1;
    onClose?.();
  }, [onClose]);

  // Pick a Bible once metadata arrives. An explicit "" is the built-in
  // sample — never overwrite it with the first imported translation.
  useEffect(() => {
    if (sourceId === undefined && initialSource) setSourceId(initialSource);
  }, [initialSource, sourceId]);

  useEffect(() => {
    if (!isOpen) return undefined;
    // Capture phase: ModalProvider (User Preferences) also listens for Escape
    // on window. Without stopping it here, one Escape would close both.
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      handleClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isOpen, handleClose]);

  useEffect(() => () => {
    cancelRef.current.cancelled = true;
  }, []);

  const sourceLabel = useMemo(() => {
    if (!sourceId) return DEMO_SOURCE.label;
    return bibleMetadata?.[sourceId]?.name || sourceId;
  }, [sourceId, bibleMetadata]);

  /**
   * Load the chosen corpus. Never substitutes the demo silently: numbers are
   * only ever labelled with the corpus that produced them.
   */
  const loadCorpus = useCallback(async () => {
    if (!sourceId) return { rows: DEMO_SOURCE.rows, label: DEMO_SOURCE.label };
    let bible = bibles[sourceId];
    if (!bible) {
      const loaded = await ensureBiblesLoaded?.([sourceId]);
      bible = loaded?.[sourceId];
    }
    const rows = versesFromBible(bible);
    if (!rows.length) {
      throw new Error(
        `Could not read any verses from ${sourceLabel}. The translation may be missing from disk, `
        + 'or it may use a script this benchmark cannot measure. Pick the built-in sample instead.',
      );
    }
    return { rows, label: sourceLabel };
  }, [bibles, ensureBiblesLoaded, sourceId, sourceLabel]);

  const run = useCallback(async () => {
    const token = ++runTokenRef.current;
    // A new run invalidates any older one via the token; its own flag only
    // controls this session's Stop button.
    const session = { cancelled: false };
    cancelRef.current = session;
    const current = () => token === runTokenRef.current && !session.cancelled;
    setStatus('running');
    setError(null);
    setResults(null);
    previewTokenRef.current += 1;
    setOpenMethod(null);
    setPreview(null);
    setPreviewError(null);
    setProgress({ fraction: 0, label: 'reading the corpus' });
    try {
      const { rows, label } = await loadCorpus();
      if (!current()) return;
      const size = sampleSize === 'all' ? rows.length : Math.min(sampleSize, rows.length);
      const data = await runBibleSplittingBenchmark({
        translations: [{ id: sourceId || 'demo', label, rows }],
        sampleSize: size,
        idealSample: Math.min(200, size),
        configIds: [configId],
        onProgress: (next) => { if (current()) setProgress(next); },
        isCancelled: () => !current(),
      });
      if (!current()) return;
      setResults(data);
      setStatus('done');
    } catch (err) {
      if (!current()) return;
      setError(err?.message || 'Benchmark failed');
      setStatus('error');
    }
  }, [configId, loadCorpus, sampleSize, sourceId]);

  const cancel = useCallback(() => {
    cancelRef.current.cancelled = true;
    setStatus('idle');
    setProgress({ fraction: 0, label: '' });
    previewTokenRef.current += 1;
    setOpenMethod(null);
    setPreview(null);
    setPreviewError(null);
  }, []);

  const translationResult = results ? Object.values(results.translations)[0] : null;
  const config = translationResult?.configs?.[configId] || null;

  /** Any change to the corpus or sample invalidates the table on screen. */
  const clearResults = useCallback(() => {
    setResults(null);
    setStatus('idle');
    setError(null);
    previewTokenRef.current += 1;
    setOpenMethod(null);
    setPreview(null);
    setPreviewError(null);
  }, []);

  const togglePreview = useCallback(async (method) => {
    if (openMethod === method) {
      setOpenMethod(null);
      setPreview(null);
      setPreviewError(null);
      return;
    }
    const token = ++previewTokenRef.current;
    setOpenMethod(method);
    setPreview(null);
    setPreviewError(null);
    try {
      const { rows } = await loadCorpus();
      if (token !== previewTokenRef.current) return;
      const activeConfig = BENCHMARK_CONFIGS.find((c) => c.id === configId);
      // Preview the same sample the table measured, not the head of a 31k
      // corpus the numbers never saw.
      const size = sampleSize === 'all' ? rows.length : Math.min(sampleSize, rows.length);
      setPreview(previewSplits(sampleRows(rows, size), method, activeConfig, 6));
    } catch (err) {
      if (token !== previewTokenRef.current) return;
      setPreviewError(err?.message || 'Could not read the corpus');
    }
  }, [configId, loadCorpus, openMethod, sampleSize]);

  if (!isOpen) return null;

  const panel = darkMode
    ? 'border-gray-700 bg-gray-900 text-gray-100'
    : 'border-gray-200 bg-white text-gray-900';
  const muted = darkMode ? 'text-gray-400' : 'text-gray-500';
  const border = darkMode ? 'border-gray-800' : 'border-gray-200';
  const headerCell = `text-left text-[11px] font-semibold uppercase tracking-wider ${muted}`;

  return (
    <div
      className="fixed inset-0 z-[2000] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="splitting-benchmark-title"
      data-testid="splitting-benchmark-modal"
    >
      <div className="absolute inset-0 bg-black/60" onClick={handleClose} aria-hidden="true" />
      <div className={`relative flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border shadow-2xl ${panel}`}>
        <div className={`flex items-start justify-between gap-3 border-b px-5 py-4 ${border}`}>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <BarChart3 className="h-4 w-4 shrink-0 opacity-60" />
              <h2 id="splitting-benchmark-title" className="truncate text-base font-semibold">
                Splitter benchmark
              </h2>
            </div>
            <p className={`mt-1 text-xs leading-relaxed ${muted}`}>
              Runs the split methods for the chosen output geometry over verses from your Bible and
              counts the breaks a reader would stumble on. Same measurement as{' '}
              <code>benchmark:display</code>, on this machine. The reader model is tuned for English
              text, so treat other languages as indicative only.
            </p>
          </div>
          <button
            onClick={handleClose}
            aria-label="Close (Esc)"
            className={`rounded-md p-1.5 transition-colors ${darkMode ? 'text-gray-400 hover:bg-gray-800 hover:text-white' : 'text-gray-500 hover:bg-gray-100 hover:text-gray-800'}`}
            title="Close (Esc)"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className={`flex flex-wrap items-end gap-3 border-b px-5 py-3 ${border}`}>
          <label className="flex min-w-[180px] flex-col gap-1">
            <span className={`text-[11px] font-semibold uppercase tracking-wider ${muted}`}>Bible</span>
            <select
              value={sourceId || ''}
              onChange={(event) => {
                setSourceId(event.target.value || null);
                clearResults();
              }}
              disabled={status === 'running'}
              data-testid="splitting-benchmark-source"
              className={`rounded-lg border px-2.5 py-1.5 text-sm ${darkMode ? 'border-gray-700 bg-gray-800 text-gray-100' : 'border-gray-200 bg-white text-gray-900'}`}
            >
              {installed.map((meta) => (
                <option key={meta.id} value={meta.id}>{meta.name || meta.id}</option>
              ))}
              <option value="">{DEMO_SOURCE.label}</option>
            </select>
          </label>

          <label className="flex min-w-[170px] flex-col gap-1">
            <span className={`text-[11px] font-semibold uppercase tracking-wider ${muted}`}>Sample</span>
            <select
              value={String(sampleSize)}
              onChange={(event) => {
                const value = event.target.value;
                setSampleSize(value === 'all' ? 'all' : Number(value));
                clearResults();
              }}
              disabled={status === 'running'}
              data-testid="splitting-benchmark-sample"
              className={`rounded-lg border px-2.5 py-1.5 text-sm ${darkMode ? 'border-gray-700 bg-gray-800 text-gray-100' : 'border-gray-200 bg-white text-gray-900'}`}
            >
              {SAMPLE_CHOICES.map((choice) => (
                <option key={choice.id} value={String(choice.id)}>{choice.label}</option>
              ))}
            </select>
          </label>

          <label className="flex min-w-[190px] flex-col gap-1">
            <span className={`text-[11px] font-semibold uppercase tracking-wider ${muted}`}>Output geometry</span>
            <select
              value={configId}
              onChange={(event) => {
                setConfigId(event.target.value);
                clearResults();
              }}
              disabled={status === 'running'}
              data-testid="splitting-benchmark-config"
              className={`rounded-lg border px-2.5 py-1.5 text-sm ${darkMode ? 'border-gray-700 bg-gray-800 text-gray-100' : 'border-gray-200 bg-white text-gray-900'}`}
            >
              {BENCHMARK_CONFIGS.map((option) => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
            </select>
          </label>

          <div className="ml-auto flex items-center gap-2">
            {status === 'running' ? (
              <button
                type="button"
                onClick={cancel}
                className={`rounded-lg border px-3 py-1.5 text-sm ${darkMode ? 'border-gray-700 text-gray-300 hover:bg-gray-800' : 'border-gray-300 text-gray-700 hover:bg-gray-100'}`}
              >
                Stop
              </button>
            ) : (
              <button
                type="button"
                onClick={run}
                autoFocus
                data-testid="splitting-benchmark-run"
                className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-sm font-medium transition-colors ${darkMode ? 'bg-[#7DDBD3] text-gray-900 hover:bg-[#9be7e0]' : 'bg-teal-600 text-white hover:bg-teal-700'}`}
              >
                <Play className="h-4 w-4" />
                Run benchmark
              </button>
            )}
          </div>
        </div>

        {status === 'running' && (
          <div className={`border-b px-5 py-3 ${border}`} data-testid="splitting-benchmark-progress">
            <div className={`flex items-center gap-2 text-xs ${muted}`}>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span className="truncate">{progress.label || 'measuring'}</span>
              <span className="ml-auto tabular-nums">{Math.round((progress.fraction || 0) * 100)}%</span>
            </div>
            <div className={`mt-2 h-1.5 overflow-hidden rounded-full ${darkMode ? 'bg-gray-800' : 'bg-gray-200'}`}>
              <div
                className="h-full rounded-full bg-[#7DDBD3] transition-[width] duration-200"
                style={{ width: `${Math.round((progress.fraction || 0) * 100)}%` }}
              />
            </div>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {status === 'error' && (
            <div className={`rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm ${darkMode ? 'text-rose-300' : 'text-rose-700'}`}>
              {error}
            </div>
          )}

          {status !== 'done' && status !== 'running' && status !== 'error' && (
            <div className={`rounded-xl border px-4 py-8 text-center text-sm ${border} ${muted}`}>
              Pick a Bible and press <span className="font-semibold">Run benchmark</span>. Nothing runs
              until you ask, and no result is invented when you don&apos;t.
            </div>
          )}

          {status === 'running' && !results && (
            <div className={`rounded-xl border px-4 py-8 text-center text-sm ${border} ${muted}`}>
              Measuring {sourceLabel}…
            </div>
          )}

          {status === 'done' && config && (
            <div className="space-y-4">
              <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 text-xs ${muted}`}>
                <span>
                  <span className={darkMode ? 'text-gray-200' : 'text-gray-800'}>{translationResult.label}</span>
                  {' · '}{translationResult.verses} of {translationResult.totalVerses} verses
                  {' · '}{config.label}
                </span>
                <span>{fixed(results.elapsedMs / 1000, 1)} s measured now</span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] border-collapse text-sm">
                  <thead>
                    <tr className={`border-b ${border}`}>
                      <th className={headerCell}>Method</th>
                      <th className={`${headerCell} text-right`}>Slides / verse</th>
                      <th className={`${headerCell} text-right`}>Clean breaks</th>
                      <th className={`${headerCell} text-right`}>Bare / name gaps</th>
                      <th className={`${headerCell} text-right`}>Fights</th>
                      <th className={`${headerCell} text-right`}>Fits screen</th>
                      <th className={`${headerCell} text-right`}>ms / 1k</th>
                      <th className={`${headerCell} text-right`} />
                    </tr>
                  </thead>
                  <tbody>
                    {config.methodIds.map((method) => {
                      const stats = config.methods[method];
                      const isCurrent = method === splitMethod;
                      return (
                        <React.Fragment key={method}>
                          <tr className={`border-b ${border} align-top`}>
                            <td className="py-2 pr-3">
                              <div className="flex items-center gap-2">
                                <span className={darkMode ? 'text-gray-100' : 'text-gray-900'}>
                                  {METHOD_LABELS[method] || method}
                                </span>
                                {isCurrent && (
                                  <span className="rounded-full bg-teal-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-teal-400">
                                    In use
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-2 text-right tabular-nums">{fixed(stats.slidesPerVerse)}</td>
                            <td className="py-2 text-right tabular-nums">{stats.boundaries ? pct(stats.logicalPct) : DASH}</td>
                            <td className="py-2 text-right tabular-nums">{stats.boundaries ? pct(stats.barePct) : DASH}</td>
                            <td className={`py-2 text-right tabular-nums font-medium ${stats.boundaries ? fightsTone(stats.fightingPct, darkMode) : ''}`}>
                              {stats.boundaries ? pct(stats.fightingPct) : DASH}
                            </td>
                            <td className="py-2 text-right tabular-nums">{pct(100 - stats.lineOverflowPct)}</td>
                            <td className="py-2 text-right tabular-nums">{fixed(stats.msPer1k, 0)}</td>
                            <td className="py-2 pl-3 text-right">
                              <button
                                type="button"
                                onClick={() => togglePreview(method)}
                                className={`rounded-md px-2 py-1 text-xs transition-colors ${darkMode ? 'text-gray-300 hover:bg-gray-800' : 'text-gray-600 hover:bg-gray-100'}`}
                              >
                                {openMethod === method ? 'Hide' : 'See it split'}
                              </button>
                            </td>
                          </tr>
                          {openMethod === method && (
                            <tr className={`border-b ${border}`}>
                              <td colSpan={8} className={`px-1 pb-3 pt-1 ${darkMode ? 'bg-gray-800/40' : 'bg-gray-50'}`}>
                                {previewError ? (
                                  <div className={`px-2 py-2 text-xs ${darkMode ? 'text-rose-300' : 'text-rose-700'}`}>
                                    {previewError}
                                  </div>
                                ) : !preview ? (
                                  <div className={`flex items-center gap-2 px-2 py-2 text-xs ${muted}`}>
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> splitting sample verses…
                                  </div>
                                ) : (
                                  <div className="space-y-3 px-2 pt-2">
                                    {preview.map((entry, index) => (
                                      <div key={index} className="space-y-1.5">
                                        <div className={`text-[11px] ${muted}`}>
                                          {entry.reference ? `${entry.reference} · ` : ''}
                                          {entry.text.length} chars · {entry.slides.length} slide{entry.slides.length === 1 ? '' : 's'}
                                          {entry.mapped === false && ' · breaks could not be mapped for this verse'}
                                        </div>
                                        <div className="flex flex-wrap items-center gap-1.5">
                                          {entry.slides.map((slide, slideIndex) => (
                                            <React.Fragment key={slideIndex}>
                                              {slideIndex > 0 && entry.breaks[slideIndex - 1] && (
                                                <span
                                                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${breakTone(entry.breaks[slideIndex - 1].kind, darkMode)}`}
                                                >
                                                  {BREAK_KIND_LABELS[entry.breaks[slideIndex - 1].kind]}
                                                </span>
                                              )}
                                              <span className={`rounded-lg border px-2 py-1 text-xs ${darkMode ? 'border-gray-700 bg-gray-900' : 'border-gray-200 bg-white'}`}>
                                                {slide}
                                              </span>
                                            </React.Fragment>
                                          ))}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <p className={`text-[11px] leading-relaxed ${muted}`}>
                <span className="font-semibold">Clean breaks</span> end a sentence or clause.{' '}
                <span className="font-semibold">Bare / name gaps</span> fall between words with no punctuation, or
                inside a name like “Jesus Christ”.{' '}
                <span className="font-semibold">Fights</span> are dangling words, orphaned quotes,
                split brackets or mid-word cuts. <span className="font-semibold">Fits screen</span> counts
                slides that fit the output at {(config.geometry || config.lineBudget)?.charsPerLine || 0} chars per line ×
                {' '}{(config.geometry || config.lineBudget)?.linesCount || 0} lines.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
