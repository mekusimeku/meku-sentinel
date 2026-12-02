import { AGENT_LIMITS } from './limits';

export type ParsedModelJson = { ok: true; value: Record<string, unknown> } | { ok: false; detail: string };

const FENCE = '```';

/**
 * Strip one surrounding Markdown code fence with plain string operations (linear time; no regex, so a
 * hostile or looping reply such as a fence followed by thousands of newlines cannot cause backtracking).
 * An unclosed fence only loses its opening marker; the object scan below handles the rest.
 */
function stripFence(s: string): string {
  if (!s.startsWith(FENCE)) return s;
  const start = s.slice(FENCE.length, FENCE.length + 4).toLowerCase() === 'json' ? FENCE.length + 4 : FENCE.length;
  const end = s.length - start >= FENCE.length && s.endsWith(FENCE) ? s.length - FENCE.length : s.length;
  return s.slice(start, end).trim();
}

/**
 * Parse the model's JSON object. Tolerates a surrounding code fence or leading/trailing prose (some
 * models add it despite JSON mode) but requires exactly one top-level object. Every step is linear in
 * the (bounded) input length.
 */
export function parseModelJson(text: string): ParsedModelJson {
  if (typeof text !== 'string') return { ok: false, detail: 'output is not text' };
  if (text.length > AGENT_LIMITS.maxOutputChars) return { ok: false, detail: 'output too large' };
  let s = stripFence(text.trim());
  if (!s.startsWith('{')) {
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return { ok: false, detail: 'no JSON object in output' };
    s = s.slice(a, b + 1);
  }
  let v: unknown;
  try {
    v = JSON.parse(s);
  } catch {
    return { ok: false, detail: 'malformed JSON' };
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { ok: false, detail: 'top level is not an object' };
  return { ok: true, value: v as Record<string, unknown> };
}
