// Text shorthands: a trigger typed before a space expands to longer text.
// Pure helpers only — the DOM wiring lives in useShorthandExpansion.

/**
 * The single rule for what can expand. Returns the matchable entry, or null
 * when the row can never fire: blank trigger, blank expansion, or whitespace
 * inside the trigger (a trigger is one typed word). The editor asks the same
 * question to decide whether to warn, so the two cannot drift.
 */
export const isMatchableShorthand = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const trigger = String(raw.trigger ?? '').trim();
  // Trimmed at the boundary so the hook can always add exactly one space.
  const expansion = String(raw.expansion ?? '').trim();
  if (!trigger || !expansion) return null;
  if (/\s/.test(trigger)) return null;
  return { id: String(raw.id ?? trigger.toLowerCase()), trigger, expansion };
};

/**
 * Turn the persisted list into matchable entries, dropping the rows the rule
 * above rejects. Duplicates keep the first entry, so list order is the
 * operator's priority order.
 */
export const normalizeShorthands = (list) => {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const entries = [];
  for (const raw of list) {
    const entry = isMatchableShorthand(raw);
    if (!entry) continue;
    const key = entry.trigger.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(entry);
  }
  return entries;
};

/** The word being typed right before the caret, stopped by any whitespace. */
export const tokenBeforeCaret = (value, caret) => {
  if (typeof value !== 'string') return '';
  const limit = Number.isFinite(caret) ? Math.max(0, Math.min(caret, value.length)) : value.length;
  const head = value.slice(0, limit);
  const boundary = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\n'), head.lastIndexOf('\t'), head.lastIndexOf('\r'));
  return head.slice(boundary + 1);
};

/** Case-insensitive exact-token lookup. `shorthands` must be normalized. */
export const findShorthand = (token, shorthands) => {
  const needle = String(token ?? '').toLowerCase();
  if (!needle || !Array.isArray(shorthands)) return null;
  return shorthands.find((entry) => entry.trigger.toLowerCase() === needle) ?? null;
};
