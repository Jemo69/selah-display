/**
 * The entry point for the splitter benchmark.
 *
 * One button, one module. Clicking it opens `SplittingBenchmarkModal`; nothing
 * else in the app loads or shows benchmark data until that happens. Wiring the
 * button into several surfaces (Bible panel, User Preferences) is fine — the
 * module behind it stays the single implementation.
 */
import React, { Suspense, useState } from 'react';
import { createPortal } from 'react-dom';
import { BarChart3 } from 'lucide-react';

// Loaded on first open, so a panel that merely has this button does not pull
// the whole benchmark (or the splitter) into its module graph.
const SplittingBenchmarkModal = React.lazy(() => import('./SplittingBenchmarkModal'));

export const SPLITTING_BENCHMARK_LABEL = 'Benchmark split methods';

export default function SplittingBenchmarkButton({
  darkMode = false,
  compact = false,
  className = '',
}) {
  const [open, setOpen] = useState(false);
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
        <Suspense fallback={null}>
          <SplittingBenchmarkModal isOpen={open} onClose={() => setOpen(false)} darkMode={darkMode} />
        </Suspense>,
        document.body,
      )}
    </>
  );
}
