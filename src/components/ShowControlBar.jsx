import React from 'react';
import { MonitorPlay, Eraser, MonitorOff, Home } from 'lucide-react';

export const SHOW_STATES = ['LIVE', 'CLEAR', 'BLACKOUT', 'LOGO'];

const STATE_DEFS = [
  {
    state: 'LIVE',
    label: 'Live',
    hint: 'Project lyrics normally',
    hotkey: 'Mod+Shift+1',
    Icon: MonitorPlay,
  },
  {
    state: 'CLEAR',
    label: 'Clear',
    hint: 'Hide lyrics — keep background',
    hotkey: 'Mod+Shift+2',
    Icon: Eraser,
  },
  {
    state: 'BLACKOUT',
    label: 'Blackout',
    hint: 'All outputs full black',
    hotkey: 'Mod+Shift+3',
    Icon: MonitorOff,
  },
  {
    state: 'LOGO',
    label: 'Logo',
    hint: 'House slide on all outputs',
    hotkey: 'Mod+Shift+4',
    Icon: Home,
  },
];

/**
 * Show-control state buttons (feature #18).
 * Dark-mode-first, label + icon on every button (never color alone),
 * aria-pressed for the active state, visible focus rings.
 */
const ShowControlBar = ({
  showState = 'LIVE',
  onSelect,
  darkMode = false,
  compact = false,
  disabled = false,
}) => {
  const active = (showState || 'LIVE').toUpperCase();

  return (
    <div
      role="group"
      aria-label="Show control: live, clear, blackout, or logo"
      className={`grid ${compact ? 'grid-cols-4 gap-1.5' : 'grid-cols-2 gap-2'}`}
    >
      {STATE_DEFS.map(({ state, label, hint, hotkey, Icon }) => {
        const isActive = active === state;
        return (
          <button
            key={state}
            type="button"
            onClick={() => onSelect?.(state)}
            disabled={disabled}
            aria-pressed={isActive}
            title={`${hint} (${hotkey})`}
            className={[
              'flex items-center justify-center gap-1.5 rounded-lg border font-semibold transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1',
              compact ? 'px-2 py-1.5 text-[11px]' : 'px-3 py-2 text-xs',
              disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
              isActive
                ? 'border-primary bg-primary/15 text-primary shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.35)]'
                : 'border-border bg-card text-foreground hover:bg-secondary',
            ].join(' ')}
          >
            <Icon className={compact ? 'h-3.5 w-3.5 shrink-0' : 'h-4 w-4 shrink-0'} aria-hidden="true" />
            <span className="truncate">{label}</span>
            {isActive && (
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
                aria-hidden="true"
              />
            )}
          </button>
        );
      })}
    </div>
  );
};

export default ShowControlBar;
