import React from 'react';
import { Eye, MonitorPlay, Send } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import useLyricsStore from '../context/LyricsStore';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('PreviewSafetyBar');

/**
 * Preview-mode toggle + PREVIEW vs LIVE badges (feature #02).
 *
 * Default OFF preserves current single-click-projects behavior.
 * Badges use text + shape (dashed ▢ vs solid ●), never color alone.
 * Dark-mode-first, visible focus, reduced-motion safe.
 */
export function PreviewBadge({ lineIndex = null, darkMode = true }) {
  return (
    <span
      role="status"
      aria-label={lineIndex === null || lineIndex === undefined ? 'Preview ready' : `Previewing line ${lineIndex + 1}, not yet on screen`}
      className={`motion-reduce:transition-none inline-flex shrink-0 items-center gap-1 rounded-md border border-dashed px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
        darkMode
          ? 'border-primary/70 bg-primary/15 text-primary'
          : 'border-primary/70 bg-primary/10 text-primary'
      }`}
    >
      <span aria-hidden="true">▢</span>
      <span>Preview</span>
    </span>
  );
}

export function LiveBadge({ lineIndex = null, darkMode = true }) {
  return (
    <span
      role="status"
      aria-label={lineIndex === null || lineIndex === undefined ? 'Live on screen' : `Live on screen: line ${lineIndex + 1}`}
      className={`motion-reduce:transition-none inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${
        darkMode
          ? 'border-emerald-400/60 bg-emerald-950/80 text-emerald-300'
          : 'border-emerald-600/40 bg-emerald-600 text-white'
      }`}
    >
      <span aria-hidden="true">●</span>
      <span>Live</span>
    </span>
  );
}

export default function PreviewSafetyBar({ darkMode = true, onFirePreview = null }) {
  logger.info('PreviewSafetyBar mounted');
  const previewMode = useLyricsStore((s) => s.previewMode ?? false);
  const setPreviewMode = useLyricsStore((s) => s.setPreviewMode);
  const previewSelectedLine = useLyricsStore((s) => s.previewSelectedLine ?? null);
  const selectedLine = useLyricsStore((s) => s.selectedLine ?? null);
  const isOutputOn = useLyricsStore((s) => s.isOutputOn);

  const pendingLine = previewSelectedLine === null || previewSelectedLine === undefined ? null : previewSelectedLine + 1;

  return (
    <section
      aria-label="Preview safety"
      className={`motion-reduce:transition-none flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border px-3 py-1.5 ${
        darkMode ? 'border-border bg-secondary/40' : 'border-border bg-secondary/50'
      }`}
    >
      <label htmlFor="preview-mode-toggle" className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
        <Switch
          id="preview-mode-toggle"
          checked={!!previewMode}
          onCheckedChange={(v) => setPreviewMode?.(!!v)}
          aria-label="Preview mode: single click previews, Enter projects to screen"
        />
        <span className="min-w-0">
          <span className="block text-xs font-semibold text-foreground">
            Preview mode {previewMode ? 'on' : 'off'}
          </span>
          <span className="block text-[11px] text-muted-foreground">
            {previewMode
              ? 'Click previews — double-click or Enter projects'
              : 'Click projects immediately'}
          </span>
        </span>
      </label>

      <span className="flex items-center gap-1.5" aria-hidden={false}>
        {previewMode ? (
          <PreviewBadge lineIndex={previewSelectedLine} darkMode={darkMode} />
        ) : (
          <span
            className="motion-reduce:transition-none inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-muted-foreground"
          >
            <span aria-hidden="true">○</span>
            <span>Direct</span>
          </span>
        )}
        {isOutputOn && selectedLine !== null && selectedLine !== undefined ? (
          <LiveBadge lineIndex={selectedLine} darkMode={darkMode} />
        ) : (
          <span
            role="status"
            aria-label="Display hidden — nothing on screen"
            className="motion-reduce:transition-none inline-flex shrink-0 items-center gap-1 rounded-md border border-dotted border-border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-muted-foreground"
          >
            <span aria-hidden="true">◇</span>
            <span>Hidden</span>
          </span>
        )}
      </span>

      {previewMode && previewSelectedLine !== null && previewSelectedLine !== undefined && (
        <button
          type="button"
          onClick={() => onFirePreview?.(previewSelectedLine)}
          title="Project the previewed line to the screen (Enter)"
          className="motion-reduce:transition-none inline-flex items-center gap-1.5 rounded-md border border-emerald-500/60 bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-300 transition-colors hover:bg-emerald-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
        >
          <Send className="h-3.5 w-3.5" aria-hidden="true" />
          Project line {pendingLine} (Enter)
        </button>
      )}

      <span className="flex items-center gap-1 text-[11px] text-muted-foreground whitespace-nowrap">
        {isOutputOn ? (
          <>
            <MonitorPlay className="h-3.5 w-3.5" aria-hidden="true" />
            Safety lock armed
          </>
        ) : (
          <>
            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
            Display hidden
          </>
        )}
      </span>
    </section>
  );
}
