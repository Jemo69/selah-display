import { useCallback, useEffect, useRef } from 'react';
import { createLogger } from '../utils/logger';
import useLyricsStore from '../context/LyricsStore';
import { useControlSocket } from '../context/ControlSocketProvider';
import useToast from './useToast';
import { detectArtistFromFilename } from '../utils/artistDetection';

const log = createLogger('SetlistAdd');

// Shared with useMultipleFileUpload so a file is one size wherever it enters.
export const MAX_FILE_SIZE_MB = 2;
export const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

// One sentence for "the setlist is full", wherever the capacity check fires.
export const SETLIST_FULL_MESSAGE = 'The setlist holds 50 songs. Remove one before adding another.';

// The server compares setlist names after stripping the lyrics extension and
// lowercasing (normalizeSetlistName in server/events.js) and rejects a name it
// already holds. Checking the same way here turns a repeat load into a calm
// note instead of the red "Setlist Error" that rejection would raise.
export function normalizeSetlistName(name) {
  return String(name || '').trim().replace(/\.(txt|lrc)$/i, '').toLowerCase();
}

export function stripLyricsExtension(name) {
  return String(name || '').trim().replace(/\.(txt|lrc)$/i, '');
}

// Not every producer sends fileType — main's load-lyrics-file does not — so
// the file's own suffix decides first, then fileType, then .txt, matching the
// server's isLrc test (server/events.js) that sets the stored fileType.
export function resolveLyricsExtension(fileName, fileType) {
  const name = String(fileName || '').trim().toLowerCase();
  if (name.endsWith('.lrc')) return '.lrc';
  if (name.endsWith('.txt')) return '.txt';
  return String(fileType || '').toLowerCase() === 'lrc' ? '.lrc' : '.txt';
}

// A lyrics file already read into memory — OS file association, file
// navigator, File ▸ Open — shaped as the entry addSetlistFilesInternal
// expects. Files still sitting on disk go through useMultipleFileUpload,
// which parses them first.
export function buildSetlistEntry({ content, fileName, filePath = null, fileType, lastModified = Date.now() }) {
  const extension = resolveLyricsExtension(fileName, fileType);
  // Keep a name that already carries an extension of its own: the file
  // navigator opens .docx/.md/.rtf too, and the server strips only .txt/.lrc.
  const rawName = String(fileName || '').trim();
  const name = /\.[a-z0-9]{2,5}$/i.test(rawName)
    ? rawName
    : `${stripLyricsExtension(rawName) || 'lyrics'}${extension}`;
  const displayName = stripLyricsExtension(name);
  const detected = detectArtistFromFilename(displayName);
  return {
    name,
    content: typeof content === 'string' ? content : '',
    lastModified,
    metadata: {
      title: detected.title || displayName,
      artists: detected.artist ? [detected.artist] : [],
      album: null,
      year: null,
      origin: extension === '.lrc' ? 'Local (.lrc)' : 'Local (.txt)',
      filePath,
    },
  };
}

// The one seam every "load a file into the setlist" path goes through: size,
// duplicate and capacity checks, the emit, then the confirmation. Returns
// whether the setlist now holds the entries.
export const useSetlistAdd = () => {
  const { emitSetlistAdd } = useControlSocket();
  const { showToast } = useToast();
  // Held in a ref: this callback is keyed by IPC effects in useElectronListeners,
  // so its identity must not depend on how the toast hook builds its function.
  const showToastRef = useRef(showToast);
  useEffect(() => {
    showToastRef.current = showToast;
  }, [showToast]);

  const addToSetlist = useCallback(async (entries) => {
    if (!Array.isArray(entries) || entries.length === 0) return false;

    // Read the setlist at call time. Tracking it in the deps would rebuild this
    // callback on every add/remove, and useElectronListeners would tear down and
    // re-register the OS file-open IPC listener each time (preload.js clears the
    // channel on both subscribe and cleanup).
    const { setlistFiles, getAvailableSetlistSlots } = useLyricsStore.getState();

    // The server rejects an entry with no content, which would land as a red
    // "Setlist Error" right after a green confirmation. Say it here instead.
    const empty = entries.find((entry) => typeof entry.content !== 'string' || entry.content.length === 0);
    if (empty) {
      showToastRef.current({ title: 'Empty file', message: stripLyricsExtension(empty.name), variant: 'warn' });
      return false;
    }

    const oversized = entries.find(
      (entry) => new TextEncoder().encode(entry.content || '').length > MAX_FILE_SIZE_BYTES
    );
    if (oversized) {
      showToastRef.current({
        title: 'File too large',
        message: `Max ${MAX_FILE_SIZE_MB} MB allowed: ${stripLyricsExtension(oversized.name)}`,
        variant: 'error',
      });
      return false;
    }

    const held = new Set(setlistFiles.map((file) => normalizeSetlistName(file.displayName ?? file.originalName)));
    const seen = new Set();
    let duplicate = null;
    let duplicateIsInSetlist = false;
    for (const entry of entries) {
      const key = normalizeSetlistName(entry.name);
      // The server checks only the list it already holds, so two files sharing
      // one name in a single drop would both land without the batch check.
      if (held.has(key)) {
        duplicate = entry;
        duplicateIsInSetlist = true;
        break;
      }
      if (seen.has(key)) {
        duplicate = entry;
        break;
      }
      seen.add(key);
    }
    if (duplicate) {
      showToastRef.current({
        title: duplicateIsInSetlist ? 'Already in setlist' : 'Duplicate file in selection',
        message: stripLyricsExtension(duplicate.name),
        variant: 'info',
      });
      return false;
    }

    const available = getAvailableSetlistSlots();
    if (available < entries.length) {
      showToastRef.current({
        title: 'Setlist full',
        message: available === 0
          ? SETLIST_FULL_MESSAGE
          : `Only ${available} of the ${entries.length} songs fit — the limit is 50.`,
        variant: 'error',
      });
      return false;
    }

    if (!emitSetlistAdd(entries)) {
      showToastRef.current({
        title: 'Failed to add to setlist',
        message: 'Unable to add files. Check your connection and try again.',
        variant: 'error',
      });
      return false;
    }

    // Optimistic by design: emitSetlistAdd reports that the socket took the
    // payload, not that the server accepted it. The server stays the authority —
    // a permission rejection arrives as permissionError and a concurrent
    // duplicate as setlistError, and AuthStatusIndicator toasts both, correcting
    // this confirmation.
    // It fires before the recents write: addRecentFile is an async IPC round
    // trip, so waiting on it could let a fast server rejection land first and
    // leave this confirmation standing as the last word.
    // Multi-file adds already report through the shared setlist-add-success
    // listener, which only speaks when more than one file landed.
    if (entries.length === 1) {
      showToastRef.current({ title: 'Added to setlist', message: stripLyricsExtension(entries[0].name), variant: 'success' });
    }

    for (const entry of entries) {
      const filePath = entry.metadata?.filePath;
      if (!filePath || !window?.electronAPI?.addRecentFile) continue;
      try {
        await window.electronAPI.addRecentFile(filePath);
      } catch { /* recents are a convenience, never a failure */ }
    }

    log.info(`Added ${entries.length} file(s) to the setlist`);
    return true;
  }, [emitSetlistAdd]);

  return addToSetlist;
};
