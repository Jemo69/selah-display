import { parseScheduleDocument } from '../../../shared/scheduleMath.js';

// What a file chosen from the hidden picker becomes: a saved setlist to load,
// a run-sheet for the scheduler, or lyrics for the setlist. Extracted from
// LyricDisplayApp so the routing decision is testable without rendering the
// control panel. Returns which branch it took.
export async function routePickedFile(file, { loadSetlist, addFiles, showToast }) {
  const name = (file?.name || '').toLowerCase();

  if (name.endsWith('.ldset')) {
    await loadSetlist(file);
    return 'setlist';
  }

  // Run-sheet files (.ldsch) go to the scheduler panel, not the lyric loader.
  if (name.endsWith('.ldsch')) {
    try {
      const parsed = parseScheduleDocument(await file.text());
      if (parsed.ok) {
        window.dispatchEvent(new CustomEvent('schedule-file-load', { detail: { parsed } }));
      } else {
        showToast({ title: 'Run-sheet not loaded', message: parsed.error, variant: 'error' });
      }
    } catch {
      showToast({ title: 'Run-sheet not loaded', message: 'Could not read that .ldsch file.', variant: 'error' });
    }
    return 'schedule';
  }

  // Same destination as a dropped file: the setlist, not the stage.
  await addFiles([file]);
  return 'add';
}
