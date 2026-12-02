import { AGENT_LIMITS } from './limits';

export type ParsedModelJson = { ok: true; value: Record<string, unknown> } | { ok: false; detail: string };

/**
 * Parse the model's JSON object. Tolerates a surrounding code fence or leading/trailing prose (some
 * models add it despite JSON mode) but requires exactly one top-level object.
 */
export function parseModelJson(text: string): ParsedModelJson {
  if (typeof text !== 'string') return { ok: false, detail: 'output is not text' };
  if (text.length > AGENT_LIMITS.maxOutputChars) return { ok: false, detail: 'output too large' };
  let s = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence && fence[1] !== undefined) s = fence[1].trim();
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
