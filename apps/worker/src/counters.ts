import type { Db } from './db';

/** Fixed-window counter persisted in SQLite. Returns whether `units` fit under `cap` for the window. */
export function windowStart(nowMs: number, windowMs: number): number {
  return Math.floor(nowMs / windowMs) * windowMs;
}

export function peek(db: Db, key: string, nowMs: number, windowMs: number): number {
  const ws = windowStart(nowMs, windowMs);
  const r = db.first<{ window_start: number; count: number }>('SELECT window_start, count FROM counters WHERE key = ?', key);
  return r && r.window_start === ws ? r.count : 0;
}

/** Consume without opening a transaction (caller must already be inside db.tx). */
export function consumeInTx(db: Db, key: string, units: number, cap: number, nowMs: number, windowMs: number): boolean {
  const ws = windowStart(nowMs, windowMs);
  const used = peek(db, key, nowMs, windowMs);
  if (used + units > cap) return false;
  db.run(
    'INSERT INTO counters (key, window_start, count) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count',
    key, ws, used + units,
  );
  return true;
}

export function tryConsume(db: Db, key: string, units: number, cap: number, nowMs: number, windowMs: number): boolean {
  return db.tx(() => consumeInTx(db, key, units, cap, nowMs, windowMs));
}

/**
 * All-or-nothing over several counters of one window, without opening a transaction (caller must be inside db.tx): consumes
 * `units` of every limit, or nothing when any of them is full. Returns the first full limit, or null when all were consumed.
 */
export function consumeAllInTx<T extends { key: string; cap: number }>(db: Db, limits: readonly T[], units: number, nowMs: number, windowMs: number): T | null {
  for (const l of limits) if (peek(db, l.key, nowMs, windowMs) + units > l.cap) return l;
  for (const l of limits) consumeInTx(db, l.key, units, l.cap, nowMs, windowMs);
  return null;
}

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
