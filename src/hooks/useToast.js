import { useCallback, useContext } from 'react';
import { ToastContext } from '@/components/toast/ToastProvider';
import { playTone } from '@/utils/toastSounds';

export default function useToast() {
  const ctx = useContext(ToastContext);
  const show = ctx?.show;
  // Memoized: a fresh closure on every render rebuilds every effect that lists
  // showToast in its deps, and several of those register IPC listeners.
  const showToast = useCallback((opts) => show?.({ playTone, ...opts }), [show]);
  if (!ctx) {
    return { showToast, removeToast: () => { } };
  }
  const { remove, muted, toggleMute } = ctx;
  return { showToast, removeToast: remove, muted, toggleMute };
}
