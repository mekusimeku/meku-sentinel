import type { Environment, KeySet } from '@sentinel/contracts';
import { KID_RE, generateSigningKey, importSigningKey, kidForPublicKey, publicKeyEntry, type SigningKey } from '@sentinel/receipts';
import type { Db } from './db';

const KEY_LIFETIME_MS = 90 * 86_400_000;

/**
 * Per-environment Ed25519 application signing key. The private key is generated inside this Durable Object
 * (or provided as the SENTINEL_SIGNING_KEY secret for live) and never leaves server storage. Not a Solana wallet key.
 */
export class KeyRing {
  private active: SigningKey | null = null;
  constructor(private readonly db: Db, private readonly environment: Environment, private readonly secretJwk: string | undefined) {}

  async signingKey(now: number): Promise<SigningKey> {
    if (this.active) return this.active;
    const row = this.db.first<{ kid: string; private_jwk: string; created_at: number }>(
      "SELECT kid, private_jwk, created_at FROM keys WHERE status = 'active' ORDER BY created_at DESC LIMIT 1",
    );
    if (row) {
      this.active = await importSigningKey(JSON.parse(row.private_jwk) as JsonWebKey, row.kid, this.environment, new Date(row.created_at).toISOString());
      return this.active;
    }
    if (this.environment === 'live' && this.secretJwk) {
      const jwk = JSON.parse(this.secretJwk) as JsonWebKey & { kid?: string };
      // The kid is derived from the key itself (frozen format), so a re-provisioned secret never reuses a kid.
      const kid = typeof jwk.kid === 'string' && KID_RE.test(jwk.kid) && jwk.kid.startsWith('live-') ? jwk.kid : await kidForPublicKey('live', String(jwk.x ?? ''), now);
      const key = await importSigningKey(jwk, kid, 'live', new Date(now).toISOString());
      this.persist(key.kid, JSON.stringify(jwk), key.publicX, now);
      this.active = key;
      return key;
    }
    const { key, privateJwk } = await generateSigningKey(this.environment, now);
    this.persist(key.kid, JSON.stringify(privateJwk), key.publicX, now);
    this.active = key;
    return key;
  }

  private persist(kid: string, jwk: string, x: string, now: number): void {
    this.db.run(
      "INSERT OR IGNORE INTO keys (kid, private_jwk, public_x, status, created_at, not_before, not_after) VALUES (?, ?, ?, 'active', ?, ?, ?)",
      kid, jwk, x, now, now - 60_000, now + KEY_LIFETIME_MS,
    );
  }

  async keyset(issuer: string, now: number): Promise<KeySet> {
    await this.signingKey(now);
    const rows = this.db.all<{ kid: string; public_x: string; status: string; created_at: number; not_before: number; not_after: number }>(
      'SELECT kid, public_x, status, created_at, not_before, not_after FROM keys ORDER BY created_at ASC',
    );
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
