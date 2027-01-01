import { useEffect } from 'react';
import useSetlistLoader from '../SetlistModal/useSetlistLoader';
import { useSetlistAdd, buildSetlistEntry } from '../useSetlistAdd';
import { createLogger, logDebug, logError } from '../../utils/logger';

const log = createLogger('ElectronListeners');

export const useElectronListeners = ({
  processLoadedLyrics,
  showToast,
  setEasyWorshipModalOpen,
  setPresentationModalOpen,
  setlistFiles,
  setSetlistFiles,
  emitSetlistAdd,
  emitSetlistClear
}) => {
  const loadSetlist = useSetlistLoader({ setlistFiles, setSetlistFiles, emitSetlistAdd, emitSetlistClear });
  const addToSetlist = useSetlistAdd();

  // A file opened from outside the app lands in the setlist. It never takes
  // over the stage: the operator picks the moment to click it up.
  useEffect(() => {
    if (!window?.electronAPI?.onOpenLyricsFromPath) return;
    const off = window.electronAPI.onOpenLyricsFromPath(async (payload) => {
      await addToSetlist([buildSetlistEntry(payload || {})]);
    });
    return () => { try { off?.(); } catch { } };
  }, [addToSetlist]);

  useEffect(() => {
    if (!window?.electronAPI?.onOpenLyricsFromPathError) return;
    const off = window.electronAPI.onOpenLyricsFromPathError(({ filePath }) => {
      showToast({
        title: 'File not found',
        message: `The file could not be opened. It may have been moved or deleted.\n${filePath || ''}`,
        variant: 'error'
      });
    });
    return () => { try { off?.(); } catch { } };
  }, [showToast]);

  useEffect(() => {
    const listener = (e) => {
      const payload = e?.detail || {};
      // A search hit — with or without a matched line — opens on the control
      // panel; only a plain open builds the setlist.
      if (payload.searchJump || payload.fromSearch) {
        processLoadedLyrics(payload);
        return;
      }
      addToSetlist([buildSetlistEntry(payload)]);
    };
    window.addEventListener('lyrics-opened', listener);
    return () => window.removeEventListener('lyrics-opened', listener);
  }, [processLoadedLyrics, addToSetlist]);

  useEffect(() => {
    const handler = () => setEasyWorshipModalOpen(true);
    let off;

    try {
      if (window?.electronAPI?.onOpenEasyWorshipImport) {
        off = window.electronAPI.onOpenEasyWorshipImport(handler);
      }
    } catch { }

    window.addEventListener('open-easyworship-import', handler);

    return () => {
      try {
        if (typeof off === 'function') off();
      } catch { }
      window.removeEventListener('open-easyworship-import', handler);
    };
  }, [setEasyWorshipModalOpen]);

  useEffect(() => {
    if (typeof setPresentationModalOpen !== 'function') return;
    const handler = () => setPresentationModalOpen(true);
    window.addEventListener('open-presentation-import', handler);
    return () => {
      window.removeEventListener('open-presentation-import', handler);
    };
  }, [setPresentationModalOpen]);

  useEffect(() => {
    if (!window?.electronAPI?.onOpenSetlistFromPath) return;

    const handleOpenSetlistFromPath = async (payload) => {
      const { filePath } = payload;
      logDebug('[ElectronListeners] Opening setlist from path:', filePath);

      try {
        const result = await window.electronAPI.setlist.loadFromPath(filePath);

        if (result.success && result.setlistData) {
          const blob = new Blob([JSON.stringify(result.setlistData)], { type: 'application/json' });
          const file = new File([blob], 'setlist.ldset', { type: 'application/json' });

          await loadSetlist(file);
        } else {
          showToast({
            title: 'Load failed',
            message: result.error || 'Could not load setlist',
            variant: 'error',
          });
        }
      } catch (error) {
        logError('Error loading setlist from path:', error);
        showToast({
          title: 'Load failed',
          message: error.message || 'An error occurred',
          variant: 'error',
        });
      }
    };

    const cleanup = window.electronAPI.onOpenSetlistFromPath(handleOpenSetlistFromPath);
    return () => {
      try {
        if (typeof cleanup === 'function') cleanup();
      } catch { }
    };
  }, [loadSetlist, showToast]);
};