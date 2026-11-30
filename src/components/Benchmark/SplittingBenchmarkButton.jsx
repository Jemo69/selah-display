/**
 * The entry point for the splitter benchmark.
 *
 * One button, one module. Clicking it opens `SplittingBenchmarkModal`; nothing
 * else in the app loads or shows benchmark data until that happens. Wiring the
 * button into several surfaces (Bible panel, User Preferences) is fine — the
 * module behind it stays the single implementation.
 */
import React, { Suspense, useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { BarChart3 } from 'lucide-react';

// Loaded on first open: the corpus reader, runner and results table stay out
// of any panel that merely renders this button.
const SplittingBenchmarkModal = React.lazy(() => import('./SplittingBenchmarkModal'));

export const SPLITTING_BENCHMARK_LABEL = 'Benchmark split methods';

/**
 * A failed chunk load says so, and can be dismissed. `React.lazy` caches a
 * rejected import, so retrying in place cannot work — the honest instruction
 * is a reload, not a button that fails again.
 */
class BenchmarkLoadBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const { darkMode, onDismiss } = this.props;
    return (
      <div
        role="alert"
        className={`fixed bottom-6 left-1/2 z-[2000] flex max-w-md -translate-x-1/2 items-start gap-3 rounded-lg border px-4 py-3 text-sm shadow-xl ${darkMode ? 'border-rose-500/40 bg-gray-900 text-rose-300' : 'border-rose-300 bg-white text-rose-700'}`}
      >
        <span className="flex-1">
          Benchmark failed to load. Reload the app to try again.
        </span>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss benchmark load error"
          className={`rounded px-2 py-0.5 text-xs font-semibold ${darkMode ? 'hover:bg-gray-800' : 'hover:bg-rose-50'}`}
        >
          Dismiss
        </button>
      </div>
    );
  }
}

export default function SplittingBenchmarkButton({
  darkMode = false,
  compact = false,
  className = '',
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const icon = <BarChart3 className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} />;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={SPLITTING_BENCHMARK_LABEL}
        aria-label={SPLITTING_BENCHMARK_LABEL}
        data-testid="splitting-benchmark-open"
        className={
          compact
            ? `inline-flex items-center justify-center rounded-md p-1.5 transition-colors ${darkMode ? 'text-gray-400 hover:bg-gray-800 hover:text-white' : 'text-gray-500 hover:bg-gray-100 hover:text-gray-800'} ${className}`
            : `inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors ${darkMode ? 'border-gray-700 text-gray-200 hover:bg-gray-800' : 'border-gray-300 text-gray-700 hover:bg-gray-100'} ${className}`
        }
      >
        {icon}
        {!compact && <span>{SPLITTING_BENCHMARK_LABEL}</span>}
      </button>
      {open && createPortal(
        <BenchmarkLoadBoundary darkMode={darkMode} onDismiss={close}>
          <Suspense
            fallback={(
              <div
                className={`fixed bottom-6 left-1/2 z-[2000] -translate-x-1/2 rounded-lg border px-4 py-2 text-sm shadow-xl ${darkMode ? 'border-gray-700 bg-gray-900 text-gray-300' : 'border-gray-200 bg-white text-gray-600'}`}
              >
                Loading benchmark…
              </div>
            )}
          >
            <SplittingBenchmarkModal isOpen={open} onClose={close} darkMode={darkMode} />
          </Suspense>
        </BenchmarkLoadBoundary>,
        document.body,
      )}
    </>
  );
}
