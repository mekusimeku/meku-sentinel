export interface Clock { now(): number }
export const systemClock: Clock = { now: () => Date.now() };
export function fixedClock(ms: number): Clock & { set(ms: number): void; advance(ms: number): void } {
  let t = ms;
  return { now: () => t, set: (v) => { t = v; }, advance: (d) => { t += d; } };
}

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** Strict RFC 3339 parse to epoch ms. Returns null when invalid. */
export function parseRfc3339(s: unknown): number | null {
  if (typeof s !== 'string' || s.length > 40) return null;
  const m = RFC3339.exec(s);
  if (!m) return null;
  const [, y, mo, d, h, mi, se] = m;
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31 || Number(h) > 23 || Number(mi) > 59 || Number(se) > 59) return null;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  const check = new Date(Date.UTC(Number(y), month - 1, day));
  if (check.getUTCDate() !== day) return null;
  return ms;
}

/** UTC RFC 3339 with millisecond precision and Z suffix. */
export function toRfc3339(ms: number): string {
  if (!Number.isFinite(ms)) throw new RangeError('invalid time');
  return new Date(ms).toISOString();
}

/** Unix seconds (provider) to ms with validation. */
export function unixSecondsToMs(v: unknown): number | null {
  const n = typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n * 1000;
}
