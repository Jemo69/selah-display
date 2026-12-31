import React, { useEffect, useRef, useState } from 'react';
import useToast from '../hooks/useToast';
import { useControlSocket } from '../context/ControlSocketProvider';

function PreviewPair({ entry, onResult }) {
  const before = useRef(null);
  const after = useRef(null);
  const { width, height } = entry.viewport;
  const scale = Math.min(1, 405 / width, 260 / height);
  const src = import.meta.env.MODE === 'development' ? '/live-change-preview' : '#/live-change-preview';

  useEffect(() => {
    const views = [before.current?.contentWindow, after.current?.contentWindow];
    const results = [];
    const endsAt = Date.now() + (entry.patch.seconds ?? 0) * 1000;
    const receive = (event) => {
      if (event.origin !== window.location.origin || !event.source) return;
      const index = views.indexOf(event.source);
      if (index < 0) return;
      if (event.data?.type === 'selah-live-change-preview-ready') {
        const { id, target, patch, snapshot } = entry;
        event.source.postMessage({
          type: 'selah-live-change-preview', id, target, patch, snapshot, endsAt, candidate: index === 1,
        }, event.origin);
      } else if (event.data?.type === 'selah-live-change-preview-result' && event.data.id === entry.id) {
        results[index] = event.data;
        if (results[0] && results[1]) {
          onResult({
            id: entry.id, before: results[0].ok,
            after: results[1].ok && results[0].text === results[1].text,
            clear: results[1].clear, blackout: results[1].blackout,
          });
        }
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [entry.id, onResult]);

  return (
    <div className="flex flex-wrap gap-4">
      {[[before, 'Current output'], [after, 'Proposed output']].map(([ref, title]) => (
        <figure key={title}>
          <figcaption className="mb-1 text-sm">{title}</figcaption>
          <div className="overflow-hidden border border-neutral-500 bg-neutral-800" style={{ width: width * scale + 2, height: height * scale + 2 }}>
            <iframe ref={ref} title={title} src={src} className="block border-0"
              style={{ width, height, transform: `scale(${scale})`, transformOrigin: 'top left' }} />
          </div>
        </figure>
      ))}
    </div>
  );
}

export default function LiveChangesPanel() {
  const { socket, isConnected } = useControlSocket();
  const { showToast } = useToast();
  const toast = useRef(showToast);
  useEffect(() => { toast.current = showToast; }, [showToast]);
  const [entries, setEntries] = useState([]);
  const [id, setId] = useState(null);
  const [peek, setPeek] = useState(true);
  const [hovered, setHovered] = useState(false);
  const dialog = useRef(null);

  // The "Live · name" pill is a confirmation, not a chore: once every entry
  // is confirmed there is nothing to act on, so the panel steps aside after
  // a short read window. It returns the moment anything needs the operator
  // or the pointer comes back to the corner.
  const needsAttention = entries.some((entry) =>
    ['preview', 'verified', 'approved', 'applying'].includes(entry.state));
  useEffect(() => {
    if (needsAttention || hovered || !entries.length) {
      setPeek(true);
      return undefined;
    }
    const timer = setTimeout(() => setPeek(false), 8000);
    return () => clearTimeout(timer);
  }, [needsAttention, hovered, entries.length]);

  useEffect(() => {
    if (!socket || !isConnected) {
      setEntries([]);
      return;
    }
    const reportFailure = ({ id, name, reason }) => toast.current({ title: name, message: reason, variant: 'warn', dedupeKey: id });
    socket.on('liveChangeList', setEntries);
    socket.on('liveChangeEnded', reportFailure);
    socket.emit('liveChangeSubscribe');
    return () => {
      socket.off('liveChangeList', setEntries);
      socket.off('liveChangeEnded', reportFailure);
      if (socket.connected) socket.emit('liveChangeUnsubscribe');
    };
  }, [socket, isConnected]);

  const reportPreview = React.useCallback((result) => socket?.emit('liveChangePreviewResult', result), [socket]);
  const selected = isConnected && entries.find((entry) => entry.id === id);
  useEffect(() => {
    if (selected && dialog.current && !dialog.current.open) dialog.current.showModal();
    else if (!selected && dialog.current?.open) dialog.current.close();
  }, [selected]);

  if (!isConnected || !entries.length) return null;
  return (
    <>
      <div
        className={`fixed bottom-0 right-0 z-30 h-10 w-44 ${peek ? 'pointer-events-none' : ''}`}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        aria-label="Show live changes"
      />
      <aside
        className="fixed bottom-4 right-4 z-40 rounded-lg border border-neutral-500 bg-neutral-900 p-2 text-white shadow-lg"
        style={peek ? undefined : { display: 'none' }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
      {entries.map((entry) => (
        <div key={entry.id} className="flex items-center gap-3 p-1 text-sm">
          <button type="button" className="rounded px-2 py-1 hover:bg-neutral-700" onClick={() => setId(entry.id)}>
            {entry.state === 'confirmed' ? 'Live' : 'Review'} · {entry.name}
          </button>
          {['applying', 'confirmed'].includes(entry.state) && (
            <button type="button" className="rounded px-2 py-1 hover:bg-neutral-700"
              onClick={() => socket.emit('liveChangeUndo', { id: entry.id })}>Undo</button>
          )}
          {entry.state === 'confirmed' && (
            <button type="button" className="rounded px-2 py-1 hover:bg-neutral-700"
              title={entry.hidden === true ? 'Show it on the outputs again' : 'Hide it from the outputs'}
              onClick={() => socket.emit('liveChangeToggle', { id: entry.id })}>
              {entry.hidden === true ? 'Show' : 'Hide'}
            </button>
          )}
        </div>
      ))}
      <dialog ref={dialog} onClose={() => setId(null)}
        className="m-auto max-h-[90vh] w-max max-w-[95vw] space-y-3 overflow-auto rounded-xl border border-neutral-500 bg-neutral-900 p-5 text-white backdrop:bg-black/60"
        aria-label="Live change review">
        {selected && (
          <>
            <h2 className="text-lg font-semibold">{selected.name}</h2>
            <p className="text-sm">{selected.goal} · {selected.target}</p>
            <p className="select-all break-all text-xs text-neutral-300">{selected.id}</p>
            {['preview', 'verified', 'approved'].includes(selected.state) && (
              <PreviewPair key={selected.id} entry={selected} onResult={reportPreview} />
            )}
            <p className="text-sm" role="status">
              {selected.state === 'verified' && (selected.kind === 'stream_font_size'
                ? `Text fits with the change. Before: ${selected.preview.before ? 'fits' : 'clipped'}. CLEAR and BLACKOUT passed.`
                : 'The graphic rendered in preview. CLEAR and BLACKOUT hide it.')}
              {selected.state === 'preview' && (selected.preview ? 'Preview checks failed. Discard this change or try a new proposal.' : 'Checking the preview…')}
              {selected.state === 'approved' && 'Approved. Waiting for the agent to apply the change.'}
              {selected.state === 'applying' && 'Waiting for the output to confirm…'}
              {selected.state === 'confirmed' && 'Output confirmed. This change is temporary.'}
            </p>
            <div className="flex justify-end gap-3 text-sm">
              <button type="button" onClick={() => dialog.current.close()}>Close</button>
              <button type="button" onClick={() => socket.emit('liveChangeUndo', { id: selected.id })}>
                {['applying', 'confirmed'].includes(selected.state) ? 'Undo' : 'Discard'}
              </button>
              {selected.state === 'verified' && (
                <button type="button" className="rounded bg-blue-600 px-3 py-1"
                  onClick={() => socket.emit('liveChangeApprove', { id: selected.id })}>Approve this preview</button>
              )}
            </div>
          </>
        )}
      </dialog>
      </aside>
    </>
  );
}
