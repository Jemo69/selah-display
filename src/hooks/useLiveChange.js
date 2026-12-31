import { useEffect, useState } from 'react';

// The preview and target both check the actual rendered DOM. An iframe load
// proves an HTML overlay mounted. Its visual content is reviewed by the operator.
export function checkLiveChange(kind) {
  if (kind !== 'stream_font_size') {
    const graphic = document.querySelector('[data-live-change-ready="true"]');
    const bounds = graphic?.getBoundingClientRect();
    return Boolean(bounds?.width && bounds.height && bounds.top >= 0 && bounds.left >= 0
      && bounds.bottom <= window.innerHeight + 1 && bounds.right <= window.innerWidth + 1);
  }
  const text = document.querySelector('[data-live-change-text]');
  if (!text?.textContent?.trim() || text.dataset.fitPending === 'true') return false;
  const outer = text.parentElement.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(text.parentElement);
  const boxes = [...range.getClientRects()];
  return outer.height > 0 && boxes.length > 0 && boxes.every((rect) =>
    rect.top >= outer.top - 1 && rect.bottom <= outer.bottom + 1
    && rect.left >= outer.left - 1 && rect.right <= outer.right + 1);
}

export function isPreviewOutput() {
  const fragmentQuery = window.location.hash.split('?')[1];
  return [window.location.search, fragmentQuery].some((query) => new URLSearchParams(query).get('preview') === 'true');
}

export function useLiveChange(socket, target, enabled, visible) {
  const [change, setChange] = useState(null);
  useEffect(() => {
    if (!socket || !enabled) return;
    const subscribe = () => socket.emit('liveChangeRenderer', {
      target, width: window.innerWidth, height: window.innerHeight,
    });
    const clear = () => setChange(null);
    socket.on('liveChangeUpdate', setChange);
    socket.on('connect', subscribe);
    socket.on('disconnect', clear);
    if (socket.connected) subscribe();
    return () => {
      socket.off('liveChangeUpdate', setChange);
      socket.off('connect', subscribe);
      socket.off('disconnect', clear);
    };
  }, [socket, target, enabled]);

  useEffect(() => {
    if (!change) return;
    const timer = setTimeout(() => setChange(null), Math.max(0, change.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [change]);

  useEffect(() => {
    if (!change || !visible || !enabled) return;
    const start = performance.now();
    const timer = setInterval(() => {
      const ok = checkLiveChange(change.patch.kind);
      if (!ok && performance.now() - start < 2500) return;
      clearInterval(timer);
      socket.emit('liveChangeRendered', { id: change.id, ok });
    }, 100);
    return () => clearInterval(timer);
  }, [change, visible, socket, enabled]);

  return enabled && visible ? change : null;
}
