/**
 * Data-retention policy (ops review fix SECURITY-10 / CLAIMS-10 / SECURITY-9), run from the Durable Object alarm.
 *
 * - Assessments (incl. their CoinGecko-derived evidence facts), receipts, idempotency records, finished watches and their
 *   events, and subjects whose receipts are gone: deleted RETENTION_DAYS after they were created / expired / ended; in the
 *   Challenge Lab (replay, synthetic data only) REPLAY_RETENTION_MS (1 day) after.
 * - CoinGecko WebSocket last-price rows (stream_obs, written for diagnostics only): deleted after STREAM_OBS_RETENTION_MS.
 * - Guest sessions (and the keyed client and network hashes they hold): deleted by the first purge 24 h after the session expired
 *   (so within 25 h; PURGE_INTERVAL_MS).
 * - Watch owner records (a watch's copy of those keyed hashes): deleted when the watch ends (SentinelCore.finishWatch); the
 *   purge also removes any record whose watch is no longer active.
 * - Rate-limit and per-client / per-network share counters (keyed by those hashes or by the session): deleted by the first purge
 *   after their window (an hour, a minute or a UTC day) has ended.
 * Global budget counters, circuits, provider health, signing keys and meta hold no personal or provider data and are kept.
 */
import type { Db } from './db';
import { DAY, HOUR, MINUTE, windowStart } from './counters';
import { SESSION_ROW_RETENTION_MS } from './sessions';
import { API_KEY_AUDIT_RETENTION_MS } from './api-keys';

export const RETENTION_DAYS = 7;
export const RETENTION_MS = RETENTION_DAYS * DAY;
/**
 * Challenge Lab (replay Durable Object): its assessments, receipts, watches and events are synthetic, so they are kept only one
 * day (release review SECURITY-2); live data keeps RETENTION_DAYS.
 */
export const REPLAY_RETENTION_MS = DAY;
export function retentionMsFor(environment: 'live' | 'replay'): number {
  return environment === 'replay' ? REPLAY_RETENTION_MS : RETENTION_MS;
}
export const STREAM_OBS_RETENTION_MS = DAY;
/** The purge runs at most this often (alarm-driven); so data is gone at most RETENTION_MS + PURGE_INTERVAL_MS after its time. */
export const PURGE_INTERVAL_MS = HOUR;
export const NEXT_PURGE_META = 'next_purge_at';
/** Consecutive failed purges (meta); a failure retries with exponential backoff and never blocks the scheduler pass. */
export const PURGE_FAILURES_META = 'purge_failures';
/** Time (ms) of the last successful purge (meta); reported coarsely in /api/v1/health under `retention`. */
export const LAST_PURGE_META = 'last_purge_at';

export interface PurgeCounts { assessments: number; receipts: number; idempotency: number; watches: number; events: number; subjects: number; sessions: number; counters: number; streamObs: number }

function count(db: Db, q: string, ...b: SqlStorageValue[]): number {
  return db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM (${q})`, ...b)?.n ?? 0;
}

/**
 * Deletes everything past its retention period (`retentionMs`: RETENTION_MS for live, REPLAY_RETENTION_MS for the Challenge Lab).
 * Atomic; returns how many rows of each kind were deleted.
 */
export function purgeExpired(db: Db, now: number, retentionMs: number = RETENTION_MS): PurgeCounts {
  const cutoff = now - retentionMs;
  return db.tx((): PurgeCounts => {
    const oldWatch = 'SELECT id FROM watches WHERE expires_at < ? OR (stopped_at IS NOT NULL AND stopped_at < ?)';
    const oldEvents = `SELECT seq FROM events WHERE at < ? OR watch_id IN (${oldWatch})`;
    const c: PurgeCounts = {
      watches: count(db, oldWatch, cutoff, cutoff),
      events: count(db, oldEvents, cutoff, cutoff, cutoff),
      assessments: count(db, 'SELECT id FROM assessments WHERE created_at < ?', cutoff),
      receipts: count(db, 'SELECT id FROM receipts WHERE expires_at < ?', cutoff),
      idempotency: count(db, 'SELECT request_id FROM idempotency WHERE created_at < ?', cutoff),
      sessions: count(db, 'SELECT id FROM sessions WHERE expires_at < ?', now - SESSION_ROW_RETENTION_MS),
      streamObs: count(db, 'SELECT mint FROM stream_obs WHERE received_at < ?', now - STREAM_OBS_RETENTION_MS),
      subjects: 0,
      counters: 0,
    };
    db.run(oldEvents.replace('SELECT seq FROM', 'DELETE FROM'), cutoff, cutoff, cutoff);
    // Owner records (keyed client and network hashes) are needed only while their watch is ACTIVE; finishing a watch deletes
    // its record at once. This also removes any record whose watch ended without it (e.g. rows from before that change).
    db.run("DELETE FROM watch_owners WHERE watch_id NOT IN (SELECT id FROM watches WHERE lifecycle = 'ACTIVE' AND expires_at > ?)", now);
    db.run(oldWatch.replace('SELECT id FROM', 'DELETE FROM'), cutoff, cutoff);
    db.run('DELETE FROM assessments WHERE created_at < ?', cutoff);
    db.run('DELETE FROM receipts WHERE expires_at < ?', cutoff);
    db.run('DELETE FROM idempotency WHERE created_at < ?', cutoff);
    // A subject whose current receipt is gone has no receipts left (older revisions expired earlier); its session ended
    // days ago, so no new commit can target it.
    const orphan = 'SELECT subject_key FROM subjects WHERE current_receipt_id IS NULL OR current_receipt_id NOT IN (SELECT id FROM receipts)';
    c.subjects = count(db, orphan);
    db.run(orphan.replace('SELECT subject_key FROM', 'DELETE FROM'));
    db.run('DELETE FROM sessions WHERE expires_at < ?', now - SESSION_ROW_RETENTION_MS);
    // Active API keys are never auto-purged; prune soft-revoked or expired rows only after API_KEY_AUDIT_RETENTION_MS (90 d).
    const keyCutoff = now - API_KEY_AUDIT_RETENTION_MS;
    db.run('DELETE FROM api_keys WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR (revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at < ?)', keyCutoff, keyCutoff);
    db.run('DELETE FROM stream_obs WHERE received_at < ?', now - STREAM_OBS_RETENTION_MS);
    // Counters keyed by a client bucket or session: drop once their fixed window has ended.
    const ended = "(key LIKE 'rl:%' AND window_start < ?) OR (key LIKE 'share:%:minute:%' AND window_start < ?) OR (key LIKE 'share:%:day:%' AND window_start < ?)";
    const b: SqlStorageValue[] = [windowStart(now, HOUR), windowStart(now, MINUTE), windowStart(now, DAY)];
    c.counters = count(db, `SELECT key FROM counters WHERE ${ended}`, ...b);
    db.run(`DELETE FROM counters WHERE ${ended}`, ...b);
    return c;
  });
}

/** True while anything that the purge will eventually delete is stored (keeps the purge alarm alive only when needed). */
export function hasRetainedData(db: Db): boolean {
  for (const t of ['assessments', 'receipts', 'idempotency', 'watches', 'events', 'sessions', 'stream_obs', 'subjects']) {
    if (db.first(`SELECT 1 AS x FROM ${t} LIMIT 1`)) return true;
  }
  return db.first("SELECT 1 AS x FROM counters WHERE key LIKE 'rl:%' OR key LIKE 'share:%' LIMIT 1") !== null;
}
