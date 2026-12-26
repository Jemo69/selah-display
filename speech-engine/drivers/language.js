/**
 * speech-engine/drivers/language.js — narrow BCP-47 reduction at driver edges.
 *
 * The transport preserves the full validated culture (`fr-CA`, `de-DE`) so
 * osdevice's PowerShell recognizer can ask for that exact recognizer. Only
 * drivers whose wire/CLI interface takes a primary subtag reduce here.
 */

/** Return the primary subtag for a whisper/OpenAI language value, or 'auto'. */
export function primaryLanguageSubtag(value) {
  if (typeof value !== 'string' || !value) return 'auto';
  if (value.toLowerCase() === 'auto') return 'auto';
  return value.split('-')[0].toLowerCase();
}
