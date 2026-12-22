import React from 'react';
import { sanitizeTickerStyle, hasVisibleTickerText } from '../../../shared/showControl.js';
import { sanitizeOutputText } from '../../utils/sanitizeOutput.js';

const TICKER_CSS = `
@keyframes ld-ticker-scroll {
  0% { transform: translateX(100%); }
  100% { transform: translateX(-100%); }
}
.ld-ticker-track {
  display: inline-block;
  white-space: nowrap;
  will-change: transform;
}
@media (prefers-reduced-motion: no-preference) {
  .ld-ticker-track-animate {
    animation: ld-ticker-scroll 18s linear infinite;
  }
}
`;

let tickerCssInjected = false;
function ensureTickerCss() {
  if (tickerCssInjected || typeof document === 'undefined') return;
  tickerCssInjected = true;
  const style = document.createElement('style');
  style.setAttribute('data-ld-ticker', 'true');
  style.textContent = TICKER_CSS;
  document.head.appendChild(style);
}

/**
 * Lower-third announcement overlay for output surfaces (feature #18).
 * Renders the active ticker item assigned to this output over the current
 * lyric without disturbing it. Hidden when there is no active item. Motion
 * is disabled under prefers-reduced-motion (static readable bar instead of
 * scrolling).
 */
const TickerOverlay = ({ item, reduceMotion = false, testId = 'ticker-overlay' }) => {
  React.useEffect(() => {
    ensureTickerCss();
  }, []);

  if (!item || !item.text) return null;

  // Extension-provided text is untrusted: keep it as a React text node and
  // strip control characters at the same boundary lyrics and Bible text use.
  const text = sanitizeOutputText(item.text);
  if (!hasVisibleTickerText(text)) return null;

  const long = String(text).length > 80;
  // Per-announcement text controls, normalized so legacy items (no style)
  // render exactly as before. Sanitizing here too keeps a hand-rolled
  // socket payload or a restored snapshot from breaking the overlay.
  const style = sanitizeTickerStyle(item.style);
  const sizeClass = style.fontSize === 'sm'
    ? 'text-base md:text-lg'
    : style.fontSize === 'lg'
      ? 'text-2xl md:text-4xl'
      : 'text-xl md:text-2xl';
  const colorClass = style.color === 'amber'
    ? 'text-amber-200'
    : style.color === 'sky'
      ? 'text-sky-200'
      : style.color === 'lime'
        ? 'text-lime-200'
        : 'text-white';
  const alignClass = style.align === 'left'
    ? 'text-left'
    : style.align === 'right'
      ? 'text-right'
      : 'text-center';

  return (
    <div
      data-testid={testId}
      role="status"
      aria-live="polite"
      aria-label={`Announcement: ${text}`}
      className="pointer-events-none absolute inset-x-0 bottom-0 z-30 flex justify-center px-6 pb-6"
    >
      <div
        className="flex max-w-4xl items-center gap-3 overflow-hidden rounded-xl border-2 border-amber-300/80 bg-black/85 px-5 py-3 shadow-2xl"
      >
        <span
          className="shrink-0 rounded bg-amber-400 px-2 py-0.5 text-xs font-black uppercase tracking-widest text-black"
          aria-hidden="true"
        >
          Notice
        </span>
        <span
          data-testid="ticker-overlay-text"
          className={`min-w-0 flex-1 overflow-hidden ${alignClass} ${sizeClass} ${style.bold ? 'font-bold' : 'font-medium'} ${style.italic ? 'italic' : ''} ${colorClass}`}>
          {long && !reduceMotion ? (
            <span key={item.id} className="ld-ticker-track ld-ticker-track-animate">
              {text}
            </span>
          ) : (
            <span key={item.id}>{text}</span>
          )}
        </span>
      </div>
    </div>
  );
};

export default TickerOverlay;
