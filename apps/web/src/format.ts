/**
 * Display formatting. Money, supplies, prices and ratios arrive as decimal strings and are only
 * re-grouped as strings here — never converted to JS numbers. Durations (milliseconds) are plain
 * numbers because they are not financial values.
 */
import { isSolanaAddress, parseRfc3339, type FactValue, type Unit } from '@sentinel/contracts';
import { factValueOk } from './guards';

/** Same pattern as the API contract (contracts USD_NOTIONAL_RE). */
export const USD_RE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/;

/** Groups the integer part of a decimal string with narrow spaces: "1234567.5" -> "1 234 567.5". */
export const groupDecimal = (s: string): string =>
  /^-?\d+(\.\d+)?$/.test(s) ? s.replace(/^(-?)(\d+)/, (_, sign: string, i: string) => sign + i.replace(/\B(?=(\d{3})+$)/g, ' ')) : s;

export const fmtUsd = (s: string): string => (/^\d+(\.\d+)?$/.test(s) ? `$${groupDecimal(s)}` : s);

type V = { ok: true; value: string } | { ok: false; error: string };

/** Same rule as the API: ^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$ and strictly positive. */
export function validateUsd(raw: string): V {
  const v = raw.trim();
  if (!USD_RE.test(v)) return { ok: false, error: 'Enter a plain decimal: up to 12 whole digits and 6 decimals, no commas, signs or exponents.' };
  if (!/[1-9]/.test(v)) return { ok: false, error: 'The amount must be greater than zero.' };
  return { ok: true, value: v };
}

export function validateMint(raw: string): V {
  const v = raw.trim();
  return isSolanaAddress(v) ? { ok: true, value: v } : { ok: false, error: 'Paste an exact base58 Solana mint address (32 bytes). Tickers and names are not accepted.' };
}

const iso = (s: string | null | undefined): string | null => {
  const ms = s ? parseRfc3339(s) : null;
  return ms === null ? null : new Date(ms).toISOString();
};
/** "2026-12-02T12:34:56.789Z" -> "2026-12-02 12:34:56 UTC" (locale-free). */
export const fmtUtc = (s: string | null | undefined): string => {
  const x = iso(s);
  return x ? `${x.slice(0, 10)} ${x.slice(11, 19)} UTC` : '—';
};
export const fmtTime = (s: string | null | undefined): string => {
  const x = iso(s);
  return x ? `${x.slice(11, 19)} UTC` : '—';
};

/** Duration in ms -> "850 ms", "4.2 s", "3 min 05 s". */
export function fmtDuration(ms: number): string {
  const a = Math.abs(ms);
  const s = a < 1000 ? `${Math.round(a)} ms` : a < 60_000 ? `${(Math.floor(a / 100) / 10).toFixed(1)} s` : `${Math.floor(a / 60_000)} min ${String(Math.floor((a % 60_000) / 1000)).padStart(2, '0')} s`;
  return ms < 0 ? `-${s}` : s;
}

/** Countdown "mm:ss" (or "h:mm:ss"), floored, never negative. */
export function fmtCountdown(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  const p = (n: number): string => String(n).padStart(2, '0');
  const mmss = `${p(Math.floor((t % 3600) / 60))}:${p(t % 60)}`;
  return t >= 3600 ? `${Math.floor(t / 3600)}:${mmss}` : mmss;
}

/** Age relative to a server-time "now": "12.0 s ago", "in 3 min 05 s". */
export function fmtAge(s: string | null | undefined, nowMs: number): string {
  const t = s ? parseRfc3339(s) : null;
  if (t === null) return '—';
  return t <= nowMs ? `${fmtDuration(nowMs - t)} ago` : `in ${fmtDuration(t - nowMs)}`;
}

export const shortHash = (h: string, n = 12): string => (h.length > n + 1 ? `${h.slice(0, n)}…` : h);

const UNIT: Partial<Record<Unit, string>> = { USD_PER_TOKEN: 'USD / token', RAW_BASE_UNITS: 'raw base units', DECIMALS: 'decimals', RATIO: 'ratio', SECONDS: 's', SLOT: 'slot', COUNT: 'count' };

/**
 * Characters that can disguise text on screen, by Unicode property: every control (Cc), format (Cf:
 * soft hyphen, bidi marks/embeddings/overrides/isolates, zero-width characters, word joiner and invisible
 * operators, BOM, interlinear annotation, tag characters, Arabic/Syriac/Kaithi/Egyptian/shorthand/musical
 * format controls, …), line separator (Zl), paragraph separator (Zp) and lone surrogate (Cs) code point;
 * plus invisible characters of other categories: combining grapheme joiner, Hangul fillers, Khmer
 * inherent vowels, Mongolian free variation selectors, variation selectors (incl. supplement), and the
 * unassigned slots of the invisible-operator and tag blocks; and every Default_Ignorable_Code_Point (assigned or not,
 * e.g. U+FFF0-FFF8 and the rest of the tag/variation-selector planes), which browsers draw at zero width.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Default_Ignorable_Code_Point}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2060-\u206f\u3164\ufe00-\ufe0f\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

/** Hostile provider, model or receipt text: bounded, control/bidi/invisible characters made visible, never parsed. */
export function safeText(s: string, max = 160): string {
  const c = String(s).replace(INVISIBLE, '\ufffd');
  return c.length > max ? `${c.slice(0, max)}…` : c;
}

/** Canonical decimal (strip leading/trailing zeros) — local, so intent hashes are recomputed independently. */
export function canonDecimal(s: string): string {
  const m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(s);
  if (!m) return s;
  const i = m[1]!.replace(/^0+(?=\d)/, '');
  const f = (m[2] ?? '').replace(/0+$/, '');
  return f ? `${i}.${f}` : i;
}

/** Display string for a fact value; addresses are returned separately for copy controls. */
export function fmtFactValue(v: FactValue | null, unit: Unit | null): { text: string; address: string | null } {
  const u = unit ? UNIT[unit] : undefined;
  const t = (text: string): { text: string; address: null } => ({ text, address: null });
  if (v === null) return t('no value');
  // A malformed or unknown value type degrades this one fact, never the whole assessment.
  if (!factValueOk(v)) return t(`unrenderable value (malformed ${typeof (v as { type?: unknown }).type === 'string' ? safeText((v as { type: string }).type, 24) : 'type'})`);
  switch (v.type) {
    case 'decimal':
    case 'u64':
      return t(unit === 'USD' ? fmtUsd(v.value) : `${groupDecimal(v.value)}${u ? ` ${u}` : ''}`);
    case 'integer':
      return t(`${v.value}${u ? ` ${u}` : ''}`);
    case 'address':
      return v.value === null ? t('none (null)') : { text: v.value, address: v.value };
    case 'boolean':
      return t(String(v.value));
    case 'timestamp':
      return t(fmtUtc(v.value));
    case 'enum':
      return t(safeText(v.value, 80));
    case 'text':
      return t(`“${safeText(v.value)}”`);
    case 'extensions':
      return t(v.value.length ? v.value.map((e) => `${safeText(e.name, 40)} (#${e.type}${e.known ? '' : ', unknown'})`).join(', ') : 'none');
  }
}
