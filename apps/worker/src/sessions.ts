import { ApiError, base64UrlDecode, base64UrlEncode, sha256Hex, timingSafeEqual, toHex, utf8 } from '@sentinel/contracts';
import type { Db } from './db';
import { HOUR, consumeInTx, peek, windowStart } from './counters';
import type { Principal } from './service';
import { API_KEY_TOKEN_RE, apiKeyIdFor } from './api-keys';

export const SESSION_TTL_MS = HOUR;
/** Per client bucket: one IPv6 /64 or one IPv4 address (/32). */
export const SESSIONS_PER_IP_PER_HOUR = 12;
/** Per client network: one IPv6 /48 or one IPv4 /24, so no single allocation can take more than 10 % of the global cap. */
export const SESSIONS_PER_NETWORK_PER_HOUR = 60;
export const ASSESSMENTS_PER_SESSION_PER_HOUR = 30;
/**
 * Interactive live assessments (a watch start counts as one) per hour across all sessions of one client (IPv6 /64 or IPv4
 * address) and of one network (IPv6 /48 or IPv4 /24): every assessment is stored for the retention period, so one network must
 * not be able to fill the live Durable Object's storage by rotating sessions (release review SECURITY-MISSED, medium).
 */
export const ASSESSMENTS_PER_CLIENT_PER_HOUR = 60;
export const ASSESSMENTS_PER_NETWORK_PER_HOUR = 120;
export const GLOBAL_SESSIONS_PER_HOUR = 600;
/** Session rows (and the keyed bucket hash they hold) are deleted this long after the session expired. */
export const SESSION_ROW_RETENTION_MS = 24 * HOUR;
const TOKEN_RE = /^sntl_[A-Za-z0-9_-]{43}$/;
const BUCKET_RE = /^[0-9a-f]{32}$/;
const KEY_BUCKET_RE = /^key:key_[0-9a-f]{40}$/;
export const GUEST_SESSION_AUDIENCE = 'sentinel-guest-session' as const;

/** Normalizes a partner API key label (`1..64` printable ASCII) into a receipt-safe audience token (`^[\x21-\x7e]{1,128}$`). */
export function normalizeApiKeyAudience(rawLabel: string | null | undefined, fallbackId: string): string {
  const cleaned = typeof rawLabel === 'string' ? rawLabel.trim().replace(/\s+/g, '-') : '';
  if (cleaned.length > 0 && /^[\x21-\x7e]{1,128}$/.test(cleaned)) return cleaned;
  return `api-key:${fallbackId}`;
}

export function principalAudienceFor(p: Principal): string {
  if (typeof p.audience === 'string' && /^[\x21-\x7e]{1,128}$/.test(p.audience)) return p.audience;
  return p.kind === 'session' ? GUEST_SESSION_AUDIENCE : `api-key:${p.sessionId}`;
}

export function newSessionToken(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return `sntl_${base64UrlEncode(b)}`;
}

export async function sessionIdFor(token: string): Promise<string> {
  return `ses_${(await sha256Hex(`sentinel-session:${token}`)).slice(0, 40)}`;
}

// ---------- client address buckets (never stored raw) ----------

function parseIpv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((x) => x <= 255) ? o : null;
}

/** Strict RFC 4291 text form (incl. `::` compression, an embedded IPv4 tail and a zone id) -> 8 groups, else null. */
export function parseIpv6(input: string): number[] | null {
  let s = input.split('%')[0]!;
  if (s.length < 2 || s.length > 45 || !/^[0-9A-Fa-f:.]+$/.test(s)) return null;
  if (s.includes('.')) {
    const i = s.lastIndexOf(':');
    const q = i < 0 ? null : parseIpv4(s.slice(i + 1));
    if (!q) return null;
    s = `${s.slice(0, i + 1)}${((q[0]! << 8) | q[1]!).toString(16)}:${((q[2]! << 8) | q[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (h: string) => (h === '' ? [] : h.split(':'));
  const a = groups(halves[0]!);
  const b = halves.length === 2 ? groups(halves[1]!) : [];
  if ([...a, ...b].some((g) => !/^[0-9A-Fa-f]{1,4}$/.test(g))) return null;
  const missing = 8 - a.length - b.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  return [...a, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...b].map((g) => parseInt(g, 16));
}

/**
 * Rate-limit buckets for a client address: `host` is the IPv6 /64 (one subscriber LAN; address rotation inside it does not
 * help) or the IPv4 address; `net` is the IPv6 /48 or the IPv4 /24. IPv4-mapped IPv6 counts as IPv4. Anything else
 * (no or malformed `cf-connecting-ip`, i.e. local development only) shares one 'unknown' bucket.
 */
export function ipBuckets(raw: string | null): { host: string; net: string } {
  const ip = (raw ?? '').trim();
  let v4 = parseIpv4(ip);
  const v6 = v4 ? null : parseIpv6(ip);
  if (v6 && v6.slice(0, 5).every((x) => x === 0) && v6[5] === 0xffff) v4 = [v6[6]! >> 8, v6[6]! & 255, v6[7]! >> 8, v6[7]! & 255];
  if (v4) return { host: `v4:${v4.join('.')}`, net: `v4:${v4.slice(0, 3).join('.')}.0/24` };
  if (v6) {
    const hex = (n: number) => n.toString(16).padStart(4, '0');
    return { host: `v6:${v6.slice(0, 4).map(hex).join(':')}::/64`, net: `v6:${v6.slice(0, 3).map(hex).join(':')}::/48` };
  }
  return { host: 'unknown', net: 'unknown' };
}

/**
 * Keyed, daily-rotated bucket hash: HMAC-SHA-256 with a random 256-bit pepper that lives only in this Durable Object's
 * storage and is replaced at the first use of each UTC day (the old pepper is overwritten, so older hashes can no
 * longer be linked to an address by anyone, operator included). 128-bit hex output.
 */
export async function keyedBucketHash(db: Db, bucket: string, now: number): Promise<string> {
  const day = new Date(now).toISOString().slice(0, 10);
  let rec: { day: string; key: string } | null = null;
  try {
    const v = JSON.parse(db.getMeta('ip_pepper') ?? 'null') as { day?: unknown; key?: unknown } | null;
    if (v && typeof v.day === 'string' && typeof v.key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v.key)) rec = { day: v.day, key: v.key };
  } catch { rec = null; }
  if (!rec || rec.day !== day) {
    const k = new Uint8Array(32);
    crypto.getRandomValues(k);
    rec = { day, key: base64UrlEncode(k) };
    db.setMeta('ip_pepper', JSON.stringify(rec));
  }
  const key = await crypto.subtle.importKey('raw', base64UrlDecode(rec.key) as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8(`sentinel-client-bucket:${bucket}`)));
  return toHex(mac).slice(0, 32);
}

function retryAfterSec(now: number): number {
  return Math.max(1, Math.ceil((windowStart(now, HOUR) + HOUR - now) / 1000));
}

/**
 * Creates a guest session. Limits (fixed hourly windows, all-or-nothing): 12 per client bucket (/64 or IPv4 address),
 * 60 per client network (/48 or /24) and 600 in total. The raw address is never stored: only the keyed hashes of the
 * client bucket and of its network, which the session carries for the per-client and per-network watch and budget limits.
 */
export async function createSession(db: Db, clientIp: string | null, now: number): Promise<{ sessionToken: string; sessionId: string; expiresAt: number; bucket: string; network: string }> {
  const b = ipBuckets(clientIp);
  const host = await keyedBucketHash(db, `host:${b.host}`, now);
  const net = await keyedBucketHash(db, `net:${b.net}`, now);
  const limits: Array<[string, number, string]> = [
    [`rl:sess:ip:${host}`, SESSIONS_PER_IP_PER_HOUR, 'too many sessions from this network; try again later'],
    [`rl:sess:net:${net}`, SESSIONS_PER_NETWORK_PER_HOUR, 'too many sessions from this network; try again later'],
    ['rl:sess:global', GLOBAL_SESSIONS_PER_HOUR, 'demo capacity reached; try again later'],
  ];
  const refused = db.tx(() => {
    for (const [key, cap, message] of limits) if (peek(db, key, now, HOUR) + 1 > cap) return message;
    for (const [key, cap] of limits) consumeInTx(db, key, 1, cap, now, HOUR);
    return null;
  });
  if (refused !== null) throw new ApiError('RATE_LIMITED', refused, retryAfterSec(now));
  const sessionToken = newSessionToken();
  const sessionId = await sessionIdFor(sessionToken);
  const expiresAt = now + SESSION_TTL_MS;
  db.run('INSERT INTO sessions (id, created_at, expires_at, ip_hash, net_hash) VALUES (?, ?, ?, ?, ?)', sessionId, now, expiresAt, host, net);
  db.run('DELETE FROM sessions WHERE expires_at < ?', now - SESSION_ROW_RETENTION_MS);
  return { sessionToken, sessionId, expiresAt, bucket: host, network: net };
}

export async function authenticateToken(db: Db, token: string | null, now: number): Promise<Principal | null> {
  if (!token) return null;
  if (TOKEN_RE.test(token)) {
    const id = await sessionIdFor(token);
    const r = db.first<{ expires_at: number; revoked: number; ip_hash: string; net_hash: string | null }>('SELECT expires_at, revoked, ip_hash, net_hash FROM sessions WHERE id = ?', id);
    if (!r || r.revoked || r.expires_at <= now) return null;
    const p: Principal = { kind: 'session', sessionId: id, audience: GUEST_SESSION_AUDIENCE };
    if (BUCKET_RE.test(r.ip_hash)) p.bucket = r.ip_hash;
    if (typeof r.net_hash === 'string' && BUCKET_RE.test(r.net_hash)) p.network = r.net_hash;
    return p;
  }
  if (API_KEY_TOKEN_RE.test(token)) {
    const id = await apiKeyIdFor(token);
    const r = db.first<{ label: string; scope: string; expires_at: number | null; revoked_at: number | null; assessments_per_hour: number; max_watches: number }>(
      'SELECT label, scope, expires_at, revoked_at, assessments_per_hour, max_watches FROM api_keys WHERE id = ?', id);
    if (!r || r.revoked_at !== null || (r.expires_at !== null && r.expires_at <= now)) return null;
    const bucket = `key:${id}`;
    return {
      kind: 'api_key',
      sessionId: id,
      bucket,
      network: bucket,
      scope: r.scope === 'assess' ? 'assess' : 'full',
      audience: normalizeApiKeyAudience(r.label, id),
      limits: { assessmentsPerHour: r.assessments_per_hour, maxWatches: r.max_watches },
    };
  }
  return null;
}

/** Quota bucket of a principal: its session's keyed client bucket, its isolated API-key bucket, else the session itself. */
export function bucketOf(p: Principal): string {
  if (typeof p.bucket === 'string' && (BUCKET_RE.test(p.bucket) || KEY_BUCKET_RE.test(p.bucket))) return p.bucket;
  return p.kind === 'api_key' ? `key:${p.sessionId}` : `ses:${p.sessionId}`;
}

/**
 * Network quota key of a principal: the keyed hash of its session's IPv6 /48 or IPv4 /24, so several /64s (or addresses) of
 * one allocation count together. Partner API keys use their own isolated `key:<id>` network bucket. A session row from before
 * the network hash was stored (at most one session TTL after a deploy) or a principal built without one falls back to its own bucket.
 */
export function networkOf(p: Principal): string {
  if (typeof p.network === 'string' && (BUCKET_RE.test(p.network) || KEY_BUCKET_RE.test(p.network))) return p.network;
  return p.kind === 'api_key' ? `key:${p.sessionId}` : `own:${bucketOf(p)}`;
}

export function bearer(req: Request): string | null {
  const h = req.headers.get('authorization');
  if (!h || h.length > 200) return null;
  const m = /^Bearer ([A-Za-z0-9_-]+)$/.exec(h);
  return m ? m[1]! : null;
}

/**
 * Extracts a caller credential from `Authorization: Bearer <token>` (guest `sntl_` or partner `sntk_`) or, when no
 * Authorization header is sent, from `X-Sentinel-API-Key: <sntk_...>`. Never falls back past a malformed Authorization header.
 */
export function extractCredential(req: Request): string | null {
  if (req.headers.has('authorization')) return bearer(req);
  const k = req.headers.get('x-sentinel-api-key');
  if (!k || k.length > 200) return null;
  return API_KEY_TOKEN_RE.test(k) ? k : null;
}

/** Accepted SENTINEL_ADMIN_TOKEN: 24..512 printable ASCII characters without spaces (0x21-0x7E). Anything else disables admin. */
export const ADMIN_TOKEN_RE = /^[\x21-\x7e]{24,512}$/;

/** Accepted SENTINEL_DEVNET_STOP_SYNC_TOKEN: least-privilege bearer token for monotonic devnet STOP-epoch sync (`sntsync_<43 base64url>`). */
export const DEVNET_STOP_SYNC_TOKEN_RE = /^sntsync_[A-Za-z0-9_-]{43}$/;

/**
 * Admin credential check. The admin bearer has its own parser (any printable ASCII, so `openssl rand -base64 32` or a
 * password-manager token works), and both sides are compared as SHA-256 digests in constant time (equal length, so the
 * comparison leaks neither content nor length). False when the secret is unset or not a valid admin token.
 */
export async function adminAuthorized(req: Request, secret: string | undefined): Promise<boolean> {
  if (typeof secret !== 'string' || !ADMIN_TOKEN_RE.test(secret)) return false;
  const h = req.headers.get('authorization');
  const m = h && h.length <= 600 ? /^Bearer ([\x21-\x7e]{1,512})$/.exec(h) : null;
  const given = m ? m[1]! : '';
  const [a, b] = await Promise.all([sha256Hex(`sentinel-admin:${given}`), sha256Hex(`sentinel-admin:${secret}`)]);
  return timingSafeEqual(a, b) && given.length > 0;
}

/**
 * Least-privilege authorization for `POST /api/v1/tx-assessments/stop-epoch`.
 * Accepts either the dedicated `SENTINEL_DEVNET_STOP_SYNC_TOKEN` (cannot touch kill-switch or API keys)
 * or `SENTINEL_ADMIN_TOKEN` (operator fallback), compared in constant time via domain-separated SHA-256.
 */
export async function devnetStopSyncAuthorized(
  req: Request,
  syncSecret: string | undefined,
  adminSecret: string | undefined,
): Promise<{ configured: boolean; authorized: boolean }> {
  const syncConfigured = typeof syncSecret === 'string' && DEVNET_STOP_SYNC_TOKEN_RE.test(syncSecret);
  const adminConfigured = typeof adminSecret === 'string' && ADMIN_TOKEN_RE.test(adminSecret);
  if (!syncConfigured && !adminConfigured) {
    return { configured: false, authorized: false };
  }
  const h = req.headers.get('authorization');
  const m = h && h.length <= 600 ? /^Bearer ([\x21-\x7e]{1,512})$/.exec(h) : null;
  const given = m ? m[1]! : '';
  if (!given) return { configured: true, authorized: false };

  let ok = false;
  if (syncConfigured) {
    const [a, b] = await Promise.all([
      sha256Hex(`sentinel-devnet-stop-sync:${given}`),
      sha256Hex(`sentinel-devnet-stop-sync:${syncSecret}`),
    ]);
    if (timingSafeEqual(a, b)) ok = true;
  }
  if (adminConfigured) {
    const [a, b] = await Promise.all([
      sha256Hex(`sentinel-admin:${given}`),
      sha256Hex(`sentinel-admin:${adminSecret}`),
    ]);
    if (timingSafeEqual(a, b)) ok = true;
  }
  return { configured: true, authorized: ok };
}
