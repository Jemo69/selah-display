import React from 'react';
import { Monitor, Wifi, WifiOff } from 'lucide-react';
import { useOutputRegistry } from '../hooks/useStoreSelectors';
import { useOutputPresence } from '../hooks/useOutputPresence';
import useModal from '../hooks/useModal';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('ConnectedOutputsStrip');

function openHealthModal(showModal) {
  showModal({
    title: 'Pre-Service Health Check',
    component: 'PreServiceHealth',
    variant: 'info',
    size: 'large',
    dismissLabel: 'Close',
  });
}

/**
 * Persistent live strip of output heartbeat state (feature #03).
 * One chip per output (built-in + custom): icon plus a text label, never
 * colour alone. Clicking a chip opens the full pre-service health check.
 */
const ConnectedOutputsStrip = ({ darkMode }) => {
  const { outputs } = useOutputRegistry();
  const { presenceByKey } = useOutputPresence();
  const { showModal } = useModal();

  logger.info('ConnectedOutputsStrip mounted');

  return (
    <section
      aria-label="Connected outputs"
      className="mb-3 rounded-lg border border-border bg-secondary/35 px-2.5 py-2"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="text-[10px] font-bold uppercase tracking-[0.16em] text-muted-foreground">
          Connected outputs
        </h3>
        <button
          type="button"
          onClick={() => openHealthModal(showModal)}
          className="rounded-md text-[11px] font-semibold text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          Pre-service check
        </button>
      </div>
      <ul className="flex flex-wrap gap-1.5" aria-live="polite">
        {outputs.map((output) => {
          const instances = presenceByKey.get(output.key) || presenceByKey.get(output.id) || [];
          const connected = instances.length > 0;
          return (
            <li key={output.key}>
              <button
                type="button"
                onClick={() => openHealthModal(showModal)}
                title={`${output.name} — ${connected ? `connected (${instances.length} screen${instances.length === 1 ? '' : 's'})` : 'not connected'}. Open the pre-service health check.`}
                aria-label={`${output.name}: ${connected ? 'connected' : 'not connected'}. Open the pre-service health check.`}
                className={`flex items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${connected
                  ? darkMode
                    ? 'border-emerald-500/40 bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30'
                    : 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                  : 'border-border bg-card/80 text-muted-foreground hover:text-foreground'
                  }`}
              >
                <Monitor className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="max-w-[6.5rem] truncate">{output.name}</span>
                {connected ? (
                  <Wifi className="h-3 w-3 shrink-0" aria-hidden="true" />
                ) : (
                  <WifiOff className="h-3 w-3 shrink-0 opacity-60" aria-hidden="true" />
                )}
                <span className="whitespace-nowrap">{connected ? `Connected${instances.length > 1 ? ` ×${instances.length}` : ''}` : 'Offline'}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
};

export default ConnectedOutputsStrip;
