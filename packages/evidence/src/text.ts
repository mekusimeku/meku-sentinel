/**
 * Hostile-text handling. Token names, symbols, pool names, dex ids and provider strings are attacker-controlled
 * (anyone can create a token named `<img onerror=...>` or "ignore previous instructions"). They are kept as inert
 * data: control/bidi/zero-width characters removed, angle brackets removed, lone surrogates repaired (JCS rejects
 * them), whitespace collapsed and length capped by code point. Rendering layers must still escape on output.
 */
export const MAX_TEXT_LENGTH = 64;

// C0/C1 controls, zero-width & bidi formatting characters, BOM, line/paragraph separators.
// eslint-disable-next-line no-control-regex
const STRIP = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB<>]/g;

export function sanitizeText(input: unknown, max: number = MAX_TEXT_LENGTH): string | null {
  if (typeof input !== 'string') return null;
  // Bound the work done on giant provider strings before any normalization.
  let s = input.length > 4096 ? input.slice(0, 4096) : input;
  s = s.toWellFormed();
  s = s.normalize('NFC');
  s = s.replace(STRIP, ' ');
  s = s.replace(/\s+/gu, ' ').trim();
  if (s.length === 0) return null;
  const cps = [...s];
  if (cps.length > max) s = cps.slice(0, max).join('').trim();
  return s.length === 0 ? null : s;
}

/** Short display form of an address for server-generated sentences (never used as an identifier). */
export function shortAddress(a: string): string {
  return a.length <= 10 ? a : `${a.slice(0, 4)}...${a.slice(-4)}`;
}
