import { useEffect, useState } from 'react';

// The preview and target both check the actual rendered DOM. An iframe load
// proves an HTML overlay mounted. Its visual content is reviewed by the operator.
export function checkLiveChange(patch, verifyFontSize = true) {
  if (patch.kind !== 'stream_font_size') {
    const graphic = document.querySelector('[data-live-change-ready="true"]');
    const bounds = graphic?.getBoundingClientRect();
    return Boolean(bounds?.width && bounds.height && bounds.top >= 0 && bounds.left >= 0
      && bounds.bottom <= window.innerHeight + 1 && bounds.right <= window.innerWidth + 1);
  }
  const text = document.querySelector('[data-live-change-text]');
  if (!text?.textContent?.trim() || text.dataset.fitPending === 'true') return false;
  if (verifyFontSize && Math.abs(parseFloat(getComputedStyle(text).fontSize) - patch.fontSize) > 0.5) return false;
  const outer = text.parentElement.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(text.parentElement);
  const boxes = [...range.getClientRects()];
  return outer.height > 0 && boxes.length > 0 && boxes.every((rect) =>
    rect.top >= outer.top - 1 && rect.bottom <= outer.bottom + 1
    && rect.left >= outer.left - 1 && rect.right <= outer.right + 1);
}

export function waitForLiveChangeCheck(check, report) {
  const start = performance.now();
  const timer = setInterval(() => {
    const ok = document.fonts?.status !== 'loading' && check();
    if (!ok && performance.now() - start < 2500) return;
    clearInterval(timer);
    report(ok);
  }, 100);
  return () => clearInterval(timer);
}

export function isPreviewOutput() {
  const fragmentQuery = window.location.hash.split('?')[1];
  return [window.location.search, fragmentQuery].some((query) => new URLSearchParams(query).get('preview') === 'true');
}

export function useLiveChange(socket, target, enabled, visible) {
  const [received, setReceived] = useState(null);
  const change = received?.socket === socket && received?.target === target ? received.change : null;
  useEffect(() => {
    if (!socket || !enabled) return;
    const subscribe = () => socket.emit('liveChangeRenderer', {
      target, width: window.innerWidth, height: window.innerHeight,
    });
    const clear = () => setReceived((latest) =>
      latest?.socket === socket && latest?.target === target ? null : latest);
    const receive = (update) => {
      if (!update) {
        clear();
        return;
      }
      if (update.target !== target) return;
      const clockOffset = Date.now() - update.serverTime;
      setReceived({
        socket, target,
        change: {
          ...update,
          expiresAt: update.expiresAt + clockOffset,
          endsAt: update.endsAt === undefined ? undefined : update.endsAt + clockOffset,
        },
      });
    };
    socket.on('liveChangeUpdate', receive);
    socket.on('connect', subscribe);
    socket.on('disconnect', clear);
    if (socket.connected) subscribe();
    return () => {
      socket.off('liveChangeUpdate', receive);
      socket.off('connect', subscribe);
      socket.off('disconnect', clear);
      if (socket.connected) socket.emit('liveChangeRendererLeave', target);
    };
  }, [socket, target, enabled]);

  useEffect(() => {
    if (!change) return;
    const timer = setTimeout(() => {
      setReceived((latest) => latest?.change === change ? null : latest);
    }, Math.max(0, change.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [change]);

  useEffect(() => {
    if (!change || !visible || !enabled) return;
    return waitForLiveChangeCheck(() => checkLiveChange(change.patch), (ok) => {
      socket.emit('liveChangeRendered', { id: change.id, ok });
    });
  }, [change, visible, socket, enabled]);

  return enabled && visible ? change : null;
}
