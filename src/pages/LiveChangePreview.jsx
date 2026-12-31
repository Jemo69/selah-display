import React, { useEffect, useState } from 'react';
import RegularOutput from './RegularOutput';
import StageOutput from './StageOutput';
import { checkLiveChange } from '../hooks/useLiveChange';

export default function LiveChangePreview() {
  const [request, setRequest] = useState(null);
  const [showState, setShowState] = useState('LIVE');

  useEffect(() => {
    if (window.parent === window) return;
    const receive = (event) => {
      if (event.origin === window.location.origin && event.source === window.parent
        && event.data?.type === 'selah-live-change-preview') setRequest(event.data);
    };
    window.addEventListener('message', receive);
    window.parent.postMessage({ type: 'selah-live-change-preview-ready' }, window.location.origin);
    return () => window.removeEventListener('message', receive);
  }, []);

  useEffect(() => {
    if (!request) return;
    const { id, candidate, patch } = request;
    const reply = { type: 'selah-live-change-preview-result', id, candidate };
    let timer;
    let frame;
    const inspectHidden = (state, next) => {
      setShowState(state);
      frame = requestAnimationFrame(() => {
        timer = setTimeout(() => {
          reply[state.toLowerCase()] = Boolean(document.querySelector(`[data-show-state="${state}"]`))
            && !document.querySelector('[data-live-change-ready], [data-live-change-text]');
          next();
        }, 50);
      });
    };
    timer = setTimeout(async () => {
      await document.fonts?.ready;
      // The preview frame may have closed while a font was loading.
      if (cancelled) return;
      reply.ok = patch.kind === 'stream_font_size'
        ? checkLiveChange(patch.kind)
        : candidate ? checkLiveChange(patch.kind) : !document.querySelector('[data-live-change-ready]');
      reply.text = document.querySelector('[data-live-change-text]')?.textContent;
      const send = () => {
        setShowState('LIVE');
        window.parent.postMessage(reply, window.location.origin);
      };
      if (candidate) inspectHidden('CLEAR', () => inspectHidden('BLACKOUT', send));
      else send();
    }, 900);
    let cancelled = false;
    return () => {
      cancelled = true;
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
  }, [request]);

  if (!request) return null;
  const { id, target, snapshot, candidate, patch } = request;
  const Output = snapshot.type === 'stage' ? StageOutput : RegularOutput;
  return <Output outputKey={target} displayName={snapshot.name} preview={snapshot} previewState={showState}
    previewChange={candidate ? { id, patch, endsAt: request.endsAt } : null} />;
}
