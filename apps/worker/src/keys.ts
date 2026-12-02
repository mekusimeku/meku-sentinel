import type { Environment, KeySet } from '@sentinel/contracts';
import { KID_RE, generateSigningKey, importSigningKey, kidForPublicKey, publicKeyEntry, type SigningKey } from '@sentinel/receipts';
import type { Db } from './db';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
export const KEY_LIFETIME_MS = 90 * DAY_MS;
/**
 * After a rotation the previous key stays published as 'retiring' and valid for this long, so receipts it signed (TTL
 * <= 30 s) and keysets cached by consumers (max-age 60 s) keep verifying through the switch. Its private half is wiped.
 */
export const ROTATION_OVERLAP_MS = HOUR_MS;
/** A Durable-Object-generated key is replaced this long before its notAfter, so no key ever signs past its validity. */
export const ROTATE_BEFORE_EXPIRY_MS = 7 * DAY_MS;
/** Keys whose validity ended longer ago than this are no longer published; at most KEYSET_MAX_KEYS keys are published. */
const PUBLISH_EXPIRED_FOR_MS = 30 * DAY_MS;
const KEYSET_MAX_KEYS = 8;

interface KeyRow { kid: string; private_jwk: string; public_x: string; status: string; created_at: number; not_before: number; not_after: number }

/**
 * Per-environment Ed25519 application signing key (not a Solana wallet key). The private key never leaves server storage.
 *
 * Live key source and rotation (ops review fix SECURITY-6):
 *  - SENTINEL_SIGNING_KEY provisioned: that key is the live signing key. When it differs from the stored active key
 *    (first boot, or the operator provisioned a new secret), SENTINEL rotates: the previous active key becomes 'retiring'
 *    with a ROTATION_OVERLAP_MS validity overlap, stays in the keyset, and its private half is deleted. A provisioned
 *    key that this keyset lists as 'revoked' is refused (no signing). A provisioned key is never replaced automatically:
 *    once its notAfter (90 days after it was first used) has passed, SENTINEL stops signing until a new secret is set.
 *  - No secret: the Durable Object generates and stores its own key and rotates it ROTATE_BEFORE_EXPIRY_MS before notAfter.
 * The rotation check runs on the first signing or keyset read after each Durable Object start (setting a secret
 * redeploys the Worker, which restarts the object) and whenever the cached key approaches its rotation time.
 */
export class KeyRing {
  private active: { key: SigningKey; notAfter: number; pinned: boolean } | null = null;
  private loading: Promise<SigningKey> | null = null;
  constructor(private readonly db: Db, private readonly environment: Environment, private readonly secretJwk: string | undefined) {}

  async signingKey(now: number): Promise<SigningKey> {
    const a = this.active;
    if (a && (a.pinned ? now < a.notAfter : now < a.notAfter - ROTATE_BEFORE_EXPIRY_MS)) return a.key;
    this.loading ??= this.load(now).finally(() => { this.loading = null; });
    return this.loading;
  }

  private newestActive(): KeyRow | null {
    return this.db.first<KeyRow & Record<string, SqlStorageValue>>("SELECT * FROM keys WHERE status = 'active' ORDER BY created_at DESC LIMIT 1");
  }

  private async load(now: number): Promise<SigningKey> {
    this.active = null;
    if (this.environment === 'live' && this.secretJwk) return this.loadProvisioned(now);
    const row = this.newestActive();
    if (row && now < row.not_after - ROTATE_BEFORE_EXPIRY_MS) {
      const key = await importSigningKey(JSON.parse(row.private_jwk) as JsonWebKey, row.kid, this.environment, new Date(row.created_at).toISOString());
      this.active = { key, notAfter: row.not_after, pinned: false };
      return key;
    }
    const { key, privateJwk } = await generateSigningKey(this.environment, now);
    this.activate(key.kid, JSON.stringify(privateJwk), key.publicX, now, null);
    this.active = { key, notAfter: now + KEY_LIFETIME_MS, pinned: false };
    return key;
  }

  private async loadProvisioned(now: number): Promise<SigningKey> {
    const jwk = JSON.parse(this.secretJwk!) as JsonWebKey & { kid?: string };
    const x = String(jwk.x ?? '');
    const same = this.db.first<KeyRow & Record<string, SqlStorageValue>>('SELECT * FROM keys WHERE public_x = ? ORDER BY created_at DESC LIMIT 1', x);
    if (same?.status === 'revoked') throw new Error('the provisioned live signing key is revoked in this keyset; provision a new key');
    if (same && same.status === 'active' && this.newestActive()?.kid === same.kid) {
      if (now >= same.not_after) throw new Error('the provisioned live signing key is past its notAfter; provision a new key');
      const key = await importSigningKey(jwk, same.kid, 'live', new Date(same.created_at).toISOString());
      this.active = { key, notAfter: same.not_after, pinned: true };
      return key;
    }
    // The secret differs from the stored active key (or nothing is stored): rotate to it.
    let kid = same?.kid ?? null;
    if (kid === null) {
      const wanted = typeof jwk.kid === 'string' && KID_RE.test(jwk.kid) && jwk.kid.startsWith('live-') ? jwk.kid : null;
      // The kid must never point at different key material: an operator kid already used by another key is replaced by
      // the kid derived from this key (frozen format).
      kid = wanted !== null && !this.db.first('SELECT kid FROM keys WHERE kid = ?', wanted) ? wanted : await kidForPublicKey('live', x, now);
    }
    const key = await importSigningKey(jwk, kid, 'live', new Date(same?.created_at ?? now).toISOString());
    this.activate(key.kid, JSON.stringify(jwk), key.publicX, now, same);
    const notAfter = this.db.first<{ not_after: number }>('SELECT not_after FROM keys WHERE kid = ?', key.kid)?.not_after ?? now + KEY_LIFETIME_MS;
    this.active = { key, notAfter, pinned: true };
    return key;
  }

  /** Atomically: every other active key becomes 'retiring' (overlap, private half wiped); `kid` becomes the active key. */
  private activate(kid: string, jwk: string, x: string, now: number, existing: KeyRow | null): void {
    this.db.tx(() => {
      this.db.run(
        "UPDATE keys SET status = 'retiring', not_after = MIN(not_after, ?), private_jwk = '' WHERE status = 'active' AND kid != ?",
        now + ROTATION_OVERLAP_MS, kid,
      );
      if (existing) {
        this.db.run("UPDATE keys SET status = 'active', private_jwk = ?, not_after = MAX(not_after, ?) WHERE kid = ?", jwk, now + KEY_LIFETIME_MS, kid);
      } else {
        this.db.run(
          "INSERT INTO keys (kid, private_jwk, public_x, status, created_at, not_before, not_after) VALUES (?, ?, ?, 'active', ?, ?, ?)",
          kid, jwk, x, now, now - 60_000, now + KEY_LIFETIME_MS,
        );
      }
    });
  }

  async keyset(issuer: string, now: number): Promise<KeySet> {
    try { await this.signingKey(now); } catch { /* publish what exists; signing fails closed separately */ }
    const rows = this.db.all<{ kid: string; public_x: string; status: string; created_at: number; not_before: number; not_after: number }>(
      'SELECT kid, public_x, status, created_at, not_before, not_after FROM keys WHERE not_after > ? ORDER BY created_at DESC LIMIT ?',
      now - PUBLISH_EXPIRED_FOR_MS, KEYSET_MAX_KEYS,
    ).reverse();
    return {
      issuer,
      environment: this.environment,
      keys: rows.map((r) =>
        publicKeyEntry(
          { kid: r.kid, environment: this.environment, privateKey: undefined as unknown as CryptoKey, publicX: r.public_x, createdAt: new Date(r.created_at).toISOString() },
          r.status === 'revoked' ? 'revoked' : r.status === 'retiring' ? 'retiring' : 'active',
          r.not_before,
          r.not_after,
        ),
      ),
    };
  }
}
