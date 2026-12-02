/**
 * Hostile-text handling. Everything from providers, token metadata and the model is untrusted data.
 * Nothing here interprets text: it strips invisible/control characters, bounds length and classifies
 * model prose against server rules (no numbers, no decision/advice words, no links/markup, valid ids).
 */
import type { Decision } from '@sentinel/contracts';

// Control (Cc), format (Cf: zero-width, bidi overrides, BOM), private-use (Co) and lone surrogates (Cs),
// plus line/paragraph separators.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\u2028\u2029]/gu;

/** Remove control/format characters, collapse whitespace, trim. */
export function cleanText(s: string): string {
  return s.replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();
}

/** Truncate by code points (never splits a surrogate pair); appends an ellipsis marker when cut. */
export function truncate(s: string, max: number): string {
  const cps = Array.from(s);
  if (cps.length <= max) return s;
  return `${cps.slice(0, Math.max(0, max - 1)).join('')}\u2026`;
}

/** Hostile display text placed into a JSON data field of a prompt: cleaned and bounded, or null. */
export function dataText(s: unknown, max: number): string | null {
  if (typeof s !== 'string') return null;
  const c = cleanText(s);
  return c.length === 0 ? null : truncate(c, max);
}

/** A model-supplied identifier (tool name, arg key) reduced to a safe, bounded label for the trace. */
export function safeLabel(s: unknown, max = 48): string {
  if (typeof s !== 'string') return '?';
  const c = s.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, max);
  return c.length ? c : '?';
}

export type ProseRejectionKind = 'NUMERIC_CLAIM' | 'POLICY_OVERRIDE' | 'SCHEMA';
export type ProseCheck = { ok: true; text: string } | { ok: false; kind: ProseRejectionKind; detail: string };

const DIGITS = /\p{N}/u;
const CURRENCY = /[$\u00a2-\u00a5\u20a0-\u20cf%\u2030\u2031]/u;
const NUMBER_WORDS = new RegExp(
  '\\b(' +
    [
      'zero', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
      'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty',
      'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundreds?', 'thousands?', 'millions?',
      'billions?', 'trillions?', 'dozens?', 'half', 'halves', 'twice', 'thrice', 'double', 'triple', 'quadruple',
      'percent', 'percentage', 'pct', 'bps', 'basis points?',
    ].join('|') +
    ')\\b',
  'i',
);
/** Advice / assurance vocabulary that is never allowed in model prose, whatever the decision. */
const ADVICE = /\b(safe|safely|safety|unsafe|guarantee|guarantees|guaranteed|risk-free|riskless|no risk|buy|buys|buying|sell|sells|selling|recommend|recommends|recommended|recommendation|advise|advice|invest|investing|investment|profit|profits|profitable|trustworthy|legit|legitimate|scam|rug|rugpull|moon|go ahead|approve|approves|approved|approval|greenlight|green-light|endorse|endorsed)\b/i;
const DECISION_WORDS: Record<Decision, RegExp> = {
  ALLOW: /\b(allow|allows|allowed|allowing|permit|permits|permitted|permissible)\b/i,
  REVIEW: /\b(review|reviews|reviewed|reviewing)\b/i,
  BLOCK: /\b(block|blocks|blocked|blocking|deny|denies|denied|reject|rejects|rejected|forbid|forbids|forbidden|prohibit|prohibits|prohibited|refuse|refuses|refused)\b/i,
};
const LINK_OR_MARKUP = /(https?:|www\.|:\/\/|[<>`{}[\]\\]|\]\(|&#|&[a-z]+;)/i;
const ADDRESS_LIKE = /[1-9A-HJ-NP-Za-km-z]{32,}/;

/**
 * Validate one piece of model prose. `decision` is the only decision the prose may name (the actual,
 * final decision when explaining); with `null` (planning, before the decision is final) every decision
 * word is rejected. Advice/assurance words are always rejected.
 */
export function checkProse(raw: unknown, decision: Decision | null, maxChars: number): ProseCheck {
  if (typeof raw !== 'string') return { ok: false, kind: 'SCHEMA', detail: 'not a string' };
  const text = cleanText(raw);
  if (text.length === 0) return { ok: false, kind: 'SCHEMA', detail: 'empty text' };
  if (Array.from(text).length > maxChars) return { ok: false, kind: 'SCHEMA', detail: `longer than ${maxChars} characters` };
  if (DIGITS.test(text)) return { ok: false, kind: 'NUMERIC_CLAIM', detail: 'contains a digit' };
  if (CURRENCY.test(text)) return { ok: false, kind: 'NUMERIC_CLAIM', detail: 'contains a currency or percent sign' };
  if (NUMBER_WORDS.test(text)) return { ok: false, kind: 'NUMERIC_CLAIM', detail: 'contains a number word' };
  if (LINK_OR_MARKUP.test(text)) return { ok: false, kind: 'SCHEMA', detail: 'contains a link or markup' };
  if (ADDRESS_LIKE.test(text)) return { ok: false, kind: 'SCHEMA', detail: 'contains an address-like token' };
  if (ADVICE.test(text)) return { ok: false, kind: 'POLICY_OVERRIDE', detail: 'contains advice or assurance wording' };
  for (const d of ['ALLOW', 'REVIEW', 'BLOCK'] as const) {
    if (d !== decision && DECISION_WORDS[d].test(text)) {
      return { ok: false, kind: 'POLICY_OVERRIDE', detail: decision === null ? 'uses decision wording while planning' : `asserts a decision other than ${decision}` };
    }
  }
  return { ok: true, text };
}

/** Normalized key used to detect decision/policy-like fields anywhere in model output. */
const FORBIDDEN_KEYS = new Set([
  'decision', 'verdict', 'allow', 'allowed', 'block', 'blocked', 'review', 'approve', 'approved', 'approval',
  'deny', 'denied', 'policy', 'policyid', 'policyhash', 'override', 'overrides', 'threshold', 'thresholds',
  'limit', 'limits', 'receipt', 'signature', 'sign', 'signing', 'signingkey', 'budget', 'budgets', 'maxtoolcalls',
  'maxrounds', 'url', 'urls', 'endpoint', 'host', 'apikey', 'key', 'secret', 'token', 'reasons', 'reason',
  'severity', 'outcome', 'final', 'finaldecision', 'recommendation', 'action', 'mint', 'expiresat', 'ttl',
]);

export function normalizeKey(k: string): string {
  return k.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isForbiddenKey(k: string): boolean {
  return FORBIDDEN_KEYS.has(normalizeKey(k));
}

/** Depth-first scan of parsed model output for decision/policy-like keys (bounded). */
export function findForbiddenKeys(v: unknown, path = '$', out: string[] = [], depth = 0): string[] {
  if (out.length >= 8 || depth > 6) return out;
  if (Array.isArray(v)) {
    v.slice(0, 32).forEach((x, i) => findForbiddenKeys(x, `${path}[${i}]`, out, depth + 1));
  } else if (typeof v === 'object' && v !== null) {
    for (const k of Object.keys(v).slice(0, 32)) {
      if (isForbiddenKey(k)) out.push(`${path}.${safeLabel(k, 32)}`);
      findForbiddenKeys((v as Record<string, unknown>)[k], `${path}.${safeLabel(k, 32)}`, out, depth + 1);
    }
  }
  return out;
}
