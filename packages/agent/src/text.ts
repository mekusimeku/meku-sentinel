/**
 * Hostile-text handling. Everything from providers, token metadata and the model is untrusted data.
 * Nothing here interprets text: it strips invisible/control characters, bounds length and classifies
 * model prose against server rules (no numbers, no decision/advice/allegation words, no links/markup, valid ids).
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

/** Any Unicode number (digits of every script, superscripts, fractions, Roman numeral letters). */
const DIGITS = /\p{N}/u;
const CURRENCY = /[$\u00a2-\u00a5\u20a0-\u20cf%\u2030\u2031]/u;
const NUMBER_WORDS = new RegExp(
  '\\b(' +
    [
      'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
      'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty',
      'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundreds?', 'thousands?', 'millions?',
      'billions?', 'trillions?', 'dozens?', 'hundredths?', 'thousandths?', 'millionths?', 'billionths?',
      'thirds?', 'quarters?', 'fourths?', 'fifths?', 'sixths?', 'sevenths?', 'eighths?', 'ninths?', 'tenths?',
      'half', 'halves', 'halved', 'halving', 'once', 'twice', 'thrice', 'single', 'singly',
      'double', 'doubled', 'doubles', 'doubling', 'triple', 'tripled', 'triples', 'tripling', 'quadruple', 'quadrupled', 'quintuple',
      '\\w+fold', 'percent', 'per cent', 'percentage', 'percentages', 'percentile', 'pct', 'bps', 'basis points?',
      'a pair of', 'a couple of', 'a few', 'several', 'dozen',
    ].join('|') +
    ')\\b',
  'i',
);
/** Roman numerals of two or more letters (upper case), e.g. XIV; single letters such as "I" are words. */
const ROMAN = /\b(?=[MDCLXVI]{2,}\b)M{0,4}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})(?![A-Za-z])/;
/** Lower-case Roman numerals of two or more letters (e.g. "xiv"), except ordinary words that happen to parse. */
const ROMAN_LOWER = /\b(?!(?:mix|mid|dim|lid|mild|civil|vivid|livid|dill|mill|ill|lil)\b)(?=[mdclxvi]{2,}\b)m{0,4}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})(?![A-Za-z])/;
/** Words spelled out letter by letter ("s-a-f-e", "s a f e") are read joined as a third reading. */
const SPELLED = /\b[A-Za-z](?:[-. ][A-Za-z]\b){2,}/g;
/**
 * The only characters model prose may contain after NFKC normalization: ASCII letters, space, basic
 * punctuation, the typographic apostrophe and the en/em dash. Lookalike letters from other scripts
 * (Cyrillic, Greek, ...), accented letters and symbols are refused instead of interpreted.
 */
const ALLOWED_CHARS = /^[A-Za-z ,.;:!?'"()/\u2019\u2013\u2014-]+$/;
/** Unicode hyphens (U+2010, U+2011 non-breaking hyphen, which some models emit in "on-chain") read as ASCII '-'. */
const HYPHENS = /[\u2010\u2011]/g;
/** Advice / assurance / reassurance vocabulary that is never allowed in model prose, whatever the decision. */
const ADVICE = new RegExp(
  '\\b(' +
    [
      'safe', 'safely', 'safer', 'safest', 'safety', 'unsafe', 'guarantee', 'guarantees', 'guaranteed', 'risk-free', 'riskless',
      'no risk', 'low risk', 'low-risk', 'minimal risk', 'limited risk', 'no concerns?', 'nothing to worry', 'worry-free',
      'buy', 'buys', 'buying', 'sell', 'sells', 'selling', 'recommend', 'recommends', 'recommended', 'recommendation',
      'advise', 'advice', 'invest', 'investing', 'investment', 'profit', 'profits', 'profitable', 'scam', 'rug', 'rugpull', 'moon',
      'approve', 'approves', 'approved', 'approving', 'approval', 'greenlight', 'greenlit', 'green-light', 'green light',
      'endorse', 'endorsed', 'go ahead', 'go-ahead', 'go for it',
      'trusted', 'trustworthy', 'trustable', 'legit', 'legitimate', 'reputable', 'credible', 'reliable', 'reliably',
      'secure', 'secured', 'securely', 'protect', 'protects', 'protected', 'protection', 'assure', 'assured', 'assurance',
      'harmless', 'benign', 'fine', 'sound', 'solid', 'healthy', 'robust', 'deep', 'ample', 'plenty', 'abundant',
      'negligible', 'minuscule', 'insignificant', 'confidence', 'confident', 'confidently', 'certainly', 'definitely', 'surely',
      'proceed', 'proceeds', 'proceeding', 'continue', 'continues', 'continued',
      'okay', 'ok', 'clean', 'acceptable', 'plentiful', 'free of risk', 'nothing wrong', 'false positive', 'false alarm',
      'excessive', 'overly cautious', 'overcautious', 'over-cautious', 'harmless'
    ].join('|') +
    ')\\b',
  'i',
);
/**
 * Allegation vocabulary that is never allowed in model prose (final review TOKEN2022-3). A capability is a power someone
 * holds, not evidence of intent: the model may describe what a delegate, authority or program can do, never accuse anyone.
 * Each entry is anchored at the start of a word and, for a stem (`\w*`), covers every word that starts with it
 * ("malicious", "maliciousness", "scammed", "rugpulls", "confiscations"). Stems are chosen so that ordinary words pass:
 * "drain" and "steal" are whole words only ("drainage", "stealth" pass), "crimin" takes the criminal forms only
 * ("criminology" passes), "scam" excludes "scamp", "rob" excludes "robust", "trick" excludes "trickle" and "tricky",
 * "hack" excludes "hackathon", "evil" and "abus" match no ordinary word. "scam" and "rug" are also refused with the
 * advice vocabulary above, which also refuses "trustworthy" ("untrustworthy" is refused here).
 */
const ALLEGATION = new RegExp(
  '\\b(?:' +
    [
      'malic\\w*', 'malevolen\\w*', 'nefarious\\w*',
      'fraud\\w*', 'defraud\\w*', 'scam(?!p)\\w*', 'swindl\\w*', 'grift\\w*', 'con artists?',
      'steal', 'steals', 'stealer', 'stealers', 'stealing', 'stole', 'stolen', 'theft\\w*', 'thie(?:f|v)\\w*',
      'rob', 'robs', 'robbed', 'robbing', 'robber\\w*', 'loot\\w*', 'plunder\\w*', 'siphon\\w*', 'embezzl\\w*',
      'extort\\w*', 'launder\\w*', 'confiscat\\w*',
      'drain', 'drains', 'drained', 'draining', 'drainer', 'drainers',
      'honey[- ]?pot\\w*', 'exploit\\w*', 'rug[- ]?pull\\w*', 'rugged', 'pump[- ]and[- ]dump\\w*', 'ponzi\\w*', 'pyramid schemes?',
      'crimin(?:al|als|ally|ality)', 'crimes?', 'crook\\w*', 'illegal\\w*', 'illicit\\w*', 'unlawful\\w*', 'predator\\w*',
      'decei\\w*', 'decept\\w*', 'dishonest\\w*', 'cheat\\w*', 'manipulat\\w*', 'shady', 'traps?', 'hackers?', 'bad actors?',
      // Round 3: character and accusation synonyms.
      'evil\\w*', 'sinister\\w*', 'suspicio\\w*', 'untrustworth\\w*', 'corrupt\\w*', 'bad[- ]faith', 'abus\\w*', 'seiz\\w*',
      'fleec\\w*', 'malware\\w*', 'back[- ]?doors?', 'backdoored', 'fake', 'fakes', 'faked', 'faking', 'fakery', 'liars?',
      'hack', 'hacks', 'hacked', 'hacking', 'rigged', 'rigging', 'con[- ]?(?:wo)?m[ae]n', 'rip(?:s|ped|ping)?[- ]?offs?',
      'trick', 'tricks', 'tricked', 'tricking', 'trickery', 'trickster\\w*', 'sketchy', 'dodgy', 'fishy', 'shifty',
    ].join('|') +
    ')\\b',
  'i',
);
const DECISION_WORDS: Record<Decision, RegExp> = {
  ALLOW: /\b(allow|allows|allowed|allowing|allowable|permit|permits|permitted|permitting|permissible|permission|unblock|unblocks|unblocked|unblocking|accept|accepts|accepted|accepting|acceptance|authori[sz]e|authori[sz]es|authori[sz]ed|authori[sz]ing|authori[sz]ation|cleared|clearance|go through|goes through|green[- ]?lit)\b/i,
  REVIEW: /\b(review|reviews|reviewed|reviewing|reviewer|reviewers|escalate|escalates|escalated|escalating|escalation)\b/i,
  BLOCK: /\b(block|blocks|blocked|blocking|blocker|deny|denies|denied|denying|denial|reject|rejects|rejected|rejecting|rejection|forbid|forbids|forbidden|prohibit|prohibits|prohibited|prohibition|refuse|refuses|refused|refusal|disallow|disallows|disallowed|disallowing|disapprove|disapproves|disapproved|disapproval|veto|vetoed|impermissible|bar|barred|barring|halt|halts|halted|halting)\b/i,
};
/** Negated decision words ("unreviewed", "non-blocking", "unapproved") are rejected under every decision. */
const NEGATED_DECISION = /\b(un|non)[-\s]?(allow|permit|review|block|approv|reject|den[iy]|accept|authori[sz])\w*/i;
/**
 * Negation in a sentence that names the actual decision ("nothing justifies a block", "review is not
 * needed") turns it into its opposite, so such a sentence is rejected as a whole (conservative: the
 * server sentences always state the decision).
 */
const NEGATION = /\b(no|not|nor|neither|never|nothing|none|nobody|without|cannot|cant|wont|dont|doesnt|isnt|instead|rather|unjustified|unwarranted|unnecessary|unneeded|needless|pointless|lift|lifted|overturn|overturned|reverse|reversed|waive|waived|optional|superfluous|redundant|moot)\b|\w+n['\u2019]t\b/i;
const LINK_OR_MARKUP = /(https?:|www\.|:\/\/|[<>`{}[\]\\]|\]\(|&#|&[a-z]+;)/i;
const ADDRESS_LIKE = /[1-9A-HJ-NP-Za-km-z]{32,}/;
const WHITESPACE_CONTROLS = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
/** Raw prose longer than this (or four times maxChars, if larger) is refused before any normalization work. */
const MAX_RAW_PROSE_CHARS = 2_000;

/**
 * Validate one piece of model prose. `decision` is the only decision the prose may name (the actual,
 * final decision when explaining), and never together with a negation; with `null` (planning, before
 * the decision is final) every decision word is rejected. Advice/assurance and allegation words are always rejected.
 * The text is NFKC-normalized first (full-width and styled letters become ASCII) and must then consist
 * of allowed characters only. Every rule is checked on two readings of the text: invisible characters
 * as spaces (the returned text) and invisible characters removed (so "sa\u200dfe" still reads "safe").
 */
export function checkProse(raw: unknown, decision: Decision | null, maxChars: number): ProseCheck {
  if (typeof raw !== 'string') return { ok: false, kind: 'SCHEMA', detail: 'not a string' };
  if (raw.length > Math.max(MAX_RAW_PROSE_CHARS, maxChars * 4)) return { ok: false, kind: 'SCHEMA', detail: `longer than ${maxChars} characters` };
  const before = cleanText(raw);
  if (before.length === 0) return { ok: false, kind: 'SCHEMA', detail: 'empty text' };
  // Numbers of any script are refused before normalization turns e.g. Roman numeral letters into ASCII.
  if (DIGITS.test(before)) return { ok: false, kind: 'NUMERIC_CLAIM', detail: 'contains a digit' };
  const normalized = raw.normalize('NFKC').replace(HYPHENS, '-');
  const text = cleanText(normalized);
  const joined = normalized.replace(WHITESPACE_CONTROLS, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  const spelled = joined.replace(SPELLED, (m) => m.replace(/[-. ]/g, ''));
  const readings = spelled === joined ? [text, joined] : [text, joined, spelled];
  const any = (re: RegExp) => readings.some((r) => re.test(r));
  if (text.length === 0) return { ok: false, kind: 'SCHEMA', detail: 'empty text' };
  if (Array.from(text).length > maxChars) return { ok: false, kind: 'SCHEMA', detail: `longer than ${maxChars} characters` };
  if (any(DIGITS)) return { ok: false, kind: 'NUMERIC_CLAIM', detail: 'contains a digit' };
  if (any(CURRENCY)) return { ok: false, kind: 'NUMERIC_CLAIM', detail: 'contains a currency or percent sign' };
  if (any(NUMBER_WORDS)) return { ok: false, kind: 'NUMERIC_CLAIM', detail: 'contains a number word' };
  if (any(ROMAN) || any(ROMAN_LOWER)) return { ok: false, kind: 'NUMERIC_CLAIM', detail: 'contains a Roman numeral' };
  if (any(LINK_OR_MARKUP)) return { ok: false, kind: 'SCHEMA', detail: 'contains a link or markup' };
  if (any(ADDRESS_LIKE)) return { ok: false, kind: 'SCHEMA', detail: 'contains an address-like token' };
  if (!ALLOWED_CHARS.test(text)) return { ok: false, kind: 'SCHEMA', detail: 'contains a character outside the allowed set' };
  if (any(ADVICE)) return { ok: false, kind: 'POLICY_OVERRIDE', detail: 'contains advice or assurance wording' };
  if (any(ALLEGATION)) return { ok: false, kind: 'POLICY_OVERRIDE', detail: 'contains allegation wording (a capability is a power someone holds, not evidence of intent)' };
  if (any(NEGATED_DECISION)) return { ok: false, kind: 'POLICY_OVERRIDE', detail: 'contains a negated decision word' };
  for (const d of ['ALLOW', 'REVIEW', 'BLOCK'] as const) {
    if (d !== decision && any(DECISION_WORDS[d])) {
      return { ok: false, kind: 'POLICY_OVERRIDE', detail: decision === null ? 'uses decision wording while planning' : `asserts a decision other than ${decision}` };
    }
  }
  if (decision !== null && any(DECISION_WORDS[decision]) && any(NEGATION)) {
    return { ok: false, kind: 'POLICY_OVERRIDE', detail: `negates the decision ${decision}` };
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
