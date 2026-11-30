// Keyboard shortcuts for Bible verse stepping live in the app-wide hotkey
// registry (src/constants/hotkeyBindings.js), but the slide/verse stepping
// logic lives inside BibleControlPanel, next to the split geometry that decides
// what "next" means. These two functions are the seam between them: the hook
// dispatches, the mounted panel listens. Same pattern as
// dispatchOpenBibleChapterEditor, and it degrades to a no-op when the panel is
// not mounted (the panel only mounts while the Bible tab is active).

export const BIBLE_NAVIGATE_EVENT = 'bible-navigate';

/**
 * @param {'next'|'previous'} direction
 */
export function dispatchBibleNavigate(direction) {
  window.dispatchEvent(new CustomEvent(BIBLE_NAVIGATE_EVENT, { detail: { direction } }));
}
