/**
 * Revocable partner API keys (`sntk_<43 base64url>`).
 * Keys are stored ONLY as their SHA-256-derived `key_<40 hex>` identifier plus non-secret metadata
 * (short prefix, label, scope, tier, timestamps, limits). Plaintext secrets are returned once at creation and never stored.
 */
import { ApiError, base64UrlEncode, exactKeys, isPlainObject, parseRfc3339, sha256Hex, toRfc3339 } from '@sentinel/contracts';
import type { Db } from './db';
import type { ApiKeyScope, ApiKeyTier } from './service';

export const API_KEY_TOKEN_RE = /^sntk_[A-Za-z0-9_-]{43}$/;
export const API_KEY_ID_RE = /^key_[0-9a-f]{40}$/;
export const SESSION_ID_RE = /^ses_[0-9a-f]{40}$/;

export const API_KEY_SCOPES: readonly ApiKeyScope[] = ['full', 'assess'];
export const API_KEY_TIERS: readonly ApiKeyTier[] = ['preview', 'partner', 'founding'];

export const DEFAULT_KEY_ASSESSMENTS_PER_HOUR = 120;
export const MAX_KEY_ASSESSMENTS_PER_HOUR = 600;
export const DEFAULT_KEY_MAX_WATCHES = 3;
export const MAX_KEY_MAX_WATCHES = 10;
export const MIN_KEY_TTL_SEC = 60;
export const MAX_KEY_TTL_SEC = 365 * 86_400;
/** Maximum number of concurrently ACTIVE (non-revoked, non-expired) partner API keys. */
export const MAX_API_KEYS = 500;
/** Maximum total rows retained in `api_keys` (active + inactive audit history); oldest inactive rows are pruned above this. */
export const MAX_TOTAL_API_KEY_ROWS = 2000;
/** Inactive (revoked or expired) API key rows are eligible for retention pruning this long after revocation/expiry. */
export const API_KEY_AUDIT_RETENTION_MS = 90 * 86_400_000;

const LABEL_RE = /^[\x20-\x7e]{1,64}$/;

export interface ApiKeyRow {
  id: string;
  prefix: string;
  label: string;
  scope: string;
  tier: string;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  assessments_per_hour: number;
  max_watches: number;
}

export interface ApiKeyMetadata {
  keyId: string;
  prefix: string;
  label: string;
  scope: ApiKeyScope;
  tier: ApiKeyTier;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  active: boolean;
  limits: {
    assessmentsPerHour: number;
    maxWatches: number;
  };
}

export function newApiKeyToken(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return `sntk_${base64UrlEncode(b)}`;
}

export async function apiKeyIdFor(token: string): Promise<string> {
  return `key_${(await sha256Hex(`sentinel-api-key:${token}`)).slice(0, 40)}`;
}

/** Non-secret display prefix (`sntk_` + 6 chars = 36 bits, leaving 220 bits of entropy unrevealed). */
export function apiKeyPrefixFor(token: string): string {
  return token.slice(0, 11);
}

export function toApiKeyMetadata(row: ApiKeyRow, now: number): ApiKeyMetadata {
  const scope: ApiKeyScope = row.scope === 'assess' ? 'assess' : 'full';
  const tier: ApiKeyTier = row.tier === 'preview' || row.tier === 'founding' ? row.tier : 'partner';
  const active = row.revoked_at === null && (row.expires_at === null || row.expires_at > now);
  return {
    keyId: row.id,
    prefix: row.prefix,
    label: row.label,
    scope,
    tier,
    createdAt: toRfc3339(row.created_at),
    expiresAt: row.expires_at === null ? null : toRfc3339(row.expires_at),
    revokedAt: row.revoked_at === null ? null : toRfc3339(row.revoked_at),
    active,
    limits: {
      assessmentsPerHour: row.assessments_per_hour,
      maxWatches: row.max_watches,
    },
  };
}

export async function createApiKey(db: Db, body: unknown, now: number): Promise<{ apiKey: string; key: ApiKeyMetadata }> {
  if (!isPlainObject(body)) throw new ApiError('INVALID_REQUEST', 'body must be an object');
  const errs = exactKeys(body, ['label'], ['tier', 'scope', 'ttlSec', 'expiresAt', 'assessmentsPerHour', 'maxWatches']);
  if (errs.length) throw new ApiError('INVALID_REQUEST', errs.join('; '));

  const rawLabel = typeof body.label === 'string' ? body.label.trim() : '';
  if (!LABEL_RE.test(rawLabel)) throw new ApiError('INVALID_REQUEST', 'label must be 1..64 printable ASCII characters');

  const tier = body.tier === undefined ? 'partner' : body.tier;
  if (typeof tier !== 'string' || !API_KEY_TIERS.includes(tier as ApiKeyTier)) {
    throw new ApiError('INVALID_REQUEST', `tier must be one of ${API_KEY_TIERS.join(', ')}`);
  }

  const scope = body.scope === undefined ? 'full' : body.scope;
  if (typeof scope !== 'string' || !API_KEY_SCOPES.includes(scope as ApiKeyScope)) {
    throw new ApiError('INVALID_REQUEST', `scope must be one of ${API_KEY_SCOPES.join(', ')}`);
  }

  if (body.ttlSec !== undefined && body.expiresAt !== undefined && body.expiresAt !== null) {
    throw new ApiError('INVALID_REQUEST', 'specify either ttlSec or expiresAt, not both');
  }
  let expiresAt: number | null = null;
  if (body.ttlSec !== undefined) {
    if (!Number.isSafeInteger(body.ttlSec) || (body.ttlSec as number) < MIN_KEY_TTL_SEC || (body.ttlSec as number) > MAX_KEY_TTL_SEC) {
      throw new ApiError('INVALID_REQUEST', `ttlSec must be an integer ${MIN_KEY_TTL_SEC}..${MAX_KEY_TTL_SEC}`);
    }
    expiresAt = now + (body.ttlSec as number) * 1000;
  } else if (body.expiresAt !== undefined && body.expiresAt !== null) {
    const parsed = parseRfc3339(body.expiresAt);
    if (parsed === null || parsed <= now) {
      throw new ApiError('INVALID_REQUEST', 'expiresAt must be a future RFC3339 timestamp or null');
    }
    expiresAt = parsed;
  }

  const assessmentsPerHour = body.assessmentsPerHour === undefined ? DEFAULT_KEY_ASSESSMENTS_PER_HOUR : body.assessmentsPerHour;
  if (!Number.isSafeInteger(assessmentsPerHour) || (assessmentsPerHour as number) < 1 || (assessmentsPerHour as number) > MAX_KEY_ASSESSMENTS_PER_HOUR) {
    throw new ApiError('INVALID_REQUEST', `assessmentsPerHour must be an integer 1..${MAX_KEY_ASSESSMENTS_PER_HOUR}`);
  }

  const maxWatches = body.maxWatches === undefined ? DEFAULT_KEY_MAX_WATCHES : body.maxWatches;
  if (!Number.isSafeInteger(maxWatches) || (maxWatches as number) < 0 || (maxWatches as number) > MAX_KEY_MAX_WATCHES) {
    throw new ApiError('INVALID_REQUEST', `maxWatches must be an integer 0..${MAX_KEY_MAX_WATCHES}`);
  }

  const apiKey = newApiKeyToken();
  const keyId = await apiKeyIdFor(apiKey);
  const prefix = apiKeyPrefixFor(apiKey);
  db.tx(() => {
    const active = db.first<{ n: number }>(
      'SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
      now,
    )?.n ?? 0;
    if (active >= MAX_API_KEYS) throw new ApiError('QUOTA_EXCEEDED', `at most ${MAX_API_KEYS} active API keys may exist`);
    const total = db.first<{ n: number }>('SELECT COUNT(*) AS n FROM api_keys')?.n ?? 0;
    if (total >= MAX_TOTAL_API_KEY_ROWS) {
      const excess = total - MAX_TOTAL_API_KEY_ROWS + 1;
      db.run(
        `DELETE FROM api_keys WHERE id IN (
           SELECT id FROM api_keys
           WHERE revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?)
           ORDER BY COALESCE(revoked_at, expires_at) ASC, created_at ASC
           LIMIT ?
         )`,
        now, excess,
      );
    }
    db.run(
      `INSERT INTO api_keys (id, prefix, label, scope, tier, created_at, expires_at, revoked_at, assessments_per_hour, max_watches)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      keyId, prefix, rawLabel, scope, tier, now, expiresAt, assessmentsPerHour as number, maxWatches as number,
    );
  });
  const row: ApiKeyRow = {
    id: keyId,
    prefix,
    label: rawLabel,
    scope,
    tier,
    created_at: now,
    expires_at: expiresAt,
    revoked_at: null,
    assessments_per_hour: assessmentsPerHour as number,
    max_watches: maxWatches as number,
  };
  return { apiKey, key: toApiKeyMetadata(row, now) };
}

export function listApiKeys(db: Db, now: number): ApiKeyMetadata[] {
  const rows = db.all<ApiKeyRow & Record<string, SqlStorageValue>>(
    'SELECT id, prefix, label, scope, tier, created_at, expires_at, revoked_at, assessments_per_hour, max_watches FROM api_keys ORDER BY created_at DESC, id ASC',
  ) as unknown as ApiKeyRow[];
  return rows.map((r) => toApiKeyMetadata(r, now));
}
