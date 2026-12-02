import { ApiError, base64UrlEncode, sha256Hex } from '@sentinel/contracts';
import type { Db } from './db';
import { HOUR, tryConsume } from './counters';
import type { Principal } from './service';

export const SESSION_TTL_MS = HOUR;
export const SESSIONS_PER_IP_PER_HOUR = 12;
export const ASSESSMENTS_PER_SESSION_PER_HOUR = 30;
export const GLOBAL_SESSIONS_PER_HOUR = 600;
const TOKEN_RE = /^sntl_[A-Za-z0-9_-]{43}$/;

export function newSessionToken(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return `sntl_${base64UrlEncode(b)}`;
}

export async function sessionIdFor(token: string): Promise<string> {
  return `ses_${(await sha256Hex(`sentinel-session:${token}`)).slice(0, 40)}`;
}

export async function createSession(db: Db, ipHash: string, now: number): Promise<{ sessionToken: string; sessionId: string; expiresAt: number }> {
  if (!tryConsume(db, `rl:sess:ip:${ipHash}`, 1, SESSIONS_PER_IP_PER_HOUR, now, HOUR)) throw new ApiError('RATE_LIMITED', 'too many sessions from this network; try again later', 600);
  if (!tryConsume(db, 'rl:sess:global', 1, GLOBAL_SESSIONS_PER_HOUR, now, HOUR)) throw new ApiError('RATE_LIMITED', 'demo capacity reached; try again later', 600);
  const sessionToken = newSessionToken();
  const sessionId = await sessionIdFor(sessionToken);
  const expiresAt = now + SESSION_TTL_MS;
  db.run('INSERT INTO sessions (id, created_at, expires_at, ip_hash) VALUES (?, ?, ?, ?)', sessionId, now, expiresAt, ipHash);
  db.run('DELETE FROM sessions WHERE expires_at < ?', now - 24 * HOUR);
  return { sessionToken, sessionId, expiresAt };
}

export async function authenticateToken(db: Db, token: string | null, now: number): Promise<Principal | null> {
  if (!token || !TOKEN_RE.test(token)) return null;
  const id = await sessionIdFor(token);
  const r = db.first<{ expires_at: number; revoked: number }>('SELECT expires_at, revoked FROM sessions WHERE id = ?', id);
  if (!r || r.revoked || r.expires_at <= now) return null;
  return { kind: 'session', sessionId: id };
}

export function bearer(req: Request): string | null {
  const h = req.headers.get('authorization');
  if (!h || h.length > 200) return null;
  const m = /^Bearer ([A-Za-z0-9_-]+)$/.exec(h);
  return m ? m[1]! : null;
}
