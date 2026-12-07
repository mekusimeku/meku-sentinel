/** SQLite schema for the SentinelCore Durable Object (one instance per environment: live | replay). */
export const SCHEMA_VERSION = 1;

export const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS keys (kid TEXT PRIMARY KEY, private_jwk TEXT NOT NULL, public_x TEXT NOT NULL, status TEXT NOT NULL,
     created_at INTEGER NOT NULL, not_before INTEGER NOT NULL, not_after INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ip_hash TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS circuits (provider TEXT PRIMARY KEY, open_until INTEGER NOT NULL DEFAULT 0, consecutive_failures INTEGER NOT NULL DEFAULT 0, last_status INTEGER, reason TEXT)`,
  `CREATE TABLE IF NOT EXISTS provider_health (provider TEXT PRIMARY KEY, last_success_at INTEGER, last_failure_at INTEGER, last_outcome TEXT)`,
  `CREATE TABLE IF NOT EXISTS idempotency (principal TEXT NOT NULL, request_id TEXT NOT NULL, intent_hash TEXT NOT NULL, assessment_id TEXT NOT NULL,
     created_at INTEGER NOT NULL, PRIMARY KEY (principal, request_id))`,
  `CREATE TABLE IF NOT EXISTS subjects (subject_key TEXT PRIMARY KEY, principal TEXT NOT NULL, intent_hash TEXT NOT NULL, revision INTEGER NOT NULL,
     current_receipt_id TEXT)`,
  `CREATE TABLE IF NOT EXISTS assessments (id TEXT PRIMARY KEY, principal TEXT NOT NULL, created_at INTEGER NOT NULL, subject_key TEXT NOT NULL,
     revision INTEGER NOT NULL, decision TEXT NOT NULL, watch_id TEXT, body TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, subject_key TEXT NOT NULL, revision INTEGER NOT NULL, decision TEXT NOT NULL,
     issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, policy_hash TEXT NOT NULL, payload TEXT NOT NULL, signature TEXT NOT NULL,
     revoked_at INTEGER, revoked_reason TEXT, superseded_by TEXT, UNIQUE (subject_key, revision))`,
  `CREATE TABLE IF NOT EXISTS watches (id TEXT PRIMARY KEY, principal TEXT NOT NULL, subject_key TEXT NOT NULL, intent TEXT NOT NULL, intent_hash TEXT NOT NULL,
     mint TEXT NOT NULL, lifecycle TEXT NOT NULL, degraded INTEGER NOT NULL DEFAULT 0, degraded_reasons TEXT NOT NULL DEFAULT '[]',
     created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_check_at INTEGER, next_check_at INTEGER, checks INTEGER NOT NULL DEFAULT 0,
     stopped_at INTEGER, replay_state TEXT)`,
  `CREATE INDEX IF NOT EXISTS watches_active ON watches (lifecycle, next_check_at)`,
  `CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, watch_id TEXT NOT NULL, type TEXT NOT NULL, at INTEGER NOT NULL,
     revision INTEGER NOT NULL, data TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS events_watch ON events (watch_id, seq)`,
  `CREATE TABLE IF NOT EXISTS stream_obs (mint TEXT PRIMARY KEY, price TEXT, pool TEXT, observed_at INTEGER, received_at INTEGER NOT NULL, reserve TEXT)`,
  // Additive (ops review fix): the keyed client bucket that started each watch, for per-client watch limits and budget shares.
  `CREATE TABLE IF NOT EXISTS watch_owners (watch_id TEXT PRIMARY KEY, bucket TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS watch_owners_bucket ON watch_owners (bucket)`,
  // Additive (commercial convergence): revocable partner API keys stored strictly by SHA-256-derived id (never plaintext secrets).
  `CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, prefix TEXT NOT NULL, label TEXT NOT NULL, scope TEXT NOT NULL, tier TEXT NOT NULL,
     created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER, assessments_per_hour INTEGER NOT NULL, max_watches INTEGER NOT NULL)`,
];

export type Row = Record<string, SqlStorageValue>;

export class Db {
  constructor(readonly sql: SqlStorage, readonly storage: DurableObjectStorage) {}

  /**
   * Additive column migrations (SQLite has no ADD COLUMN IF NOT EXISTS): [table, column, declaration]. Existing rows get
   * NULL, which every reader treats as "unknown".
   * - subjects.evidence_at: evidence time of the subject's current decision (release review CORRECTNESS-3).
   * - sessions.net_hash, watch_owners.network: keyed hash of the client network (IPv6 /48 or IPv4 /24) for the per-network
   *   watch and budget totals (ops follow-up to SECURITY-2 / SECURITY-3). NULL on older rows: they count as their own network.
   */
  static readonly ADDED_COLUMNS: ReadonlyArray<readonly [string, string, string]> = [
    ['subjects', 'evidence_at', 'INTEGER'],
    ['sessions', 'net_hash', 'TEXT'],
    ['watch_owners', 'network', 'TEXT'],
    ['provider_health', 'last_core_failure_at', 'INTEGER'],
    ['provider_health', 'last_core_success_at', 'INTEGER'],
  ];

  /** Indexes on added columns (created after the columns exist). */
  static readonly ADDED_INDEXES: readonly string[] = ['CREATE INDEX IF NOT EXISTS watch_owners_network ON watch_owners (network)'];

  migrate(): void {
    for (const s of SCHEMA) this.sql.exec(s);
    for (const [table, column, decl] of Db.ADDED_COLUMNS) {
      if (!this.hasColumn(table, column)) this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
    }
    for (const s of Db.ADDED_INDEXES) this.sql.exec(s);
    const v = this.getMeta('schema_version');
    if (v === null) this.setMeta('schema_version', String(SCHEMA_VERSION));
  }

  hasColumn(table: string, column: string): boolean {
    return this.all<{ name: string }>(`PRAGMA table_info(${table})`).some((r) => r.name === column);
  }

  all<T extends Row = Row>(q: string, ...b: SqlStorageValue[]): T[] {
    return this.sql.exec<T>(q, ...b).toArray();
  }

  first<T extends Row = Row>(q: string, ...b: SqlStorageValue[]): T | null {
    const rows = this.sql.exec<T>(q, ...b).toArray();
    return rows[0] ?? null;
  }

  run(q: string, ...b: SqlStorageValue[]): number {
    return this.sql.exec(q, ...b).rowsWritten;
  }

  tx<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  getMeta(key: string): string | null {
    const r = this.first<{ value: string }>('SELECT value FROM meta WHERE key = ?', key);
    return r ? r.value : null;
  }

  setMeta(key: string, value: string): void {
    this.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }
}
