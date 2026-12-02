/**
 * Ed25519 signing keys for SENTINEL receipts (WebCrypto only, no runtime dependencies).
 *
 * A signing key is generated once (or provisioned by the operator), persisted as a private JWK in the issuer's private
 * server storage (the Worker keeps it in its Durable Object; see apps/worker/src/keys.ts for provisioning and rotation)
 * and re-imported as a NON-extractable CryptoKey for use. Only the public half (`x`) is ever published.
 */
import { base64UrlDecode, base64UrlEncode, parseRfc3339, toRfc3339, utf8, type Environment, type PublicKeyEntry } from '@sentinel/contracts';

export interface SigningKey {
  kid: string;
  environment: Environment;
  privateKey: CryptoKey;
  publicX: string;
  createdAt: string;
}

/** Generation format produced by generateSigningKey: `${environment}-${yyyymmdd}-${8 base64url chars}`. */
export const KID_RE = /^(live|replay)-\d{8}-[A-Za-z0-9_-]{8}$/;
/**
 * Accepted on import and in keysets: exactly the frozen format. An operator-provisioned key gets a kid derived from
 * its own public key (see kidForPublicKey), so two different keys can never share a kid.
 */
export const KID_ACCEPT_RE = KID_RE;

/** Deterministic frozen-format kid for existing key material: `${environment}-${yyyymmdd}-${b64u(sha256(x))[0..8]}`. */
export async function kidForPublicKey(environment: Environment, publicX: string, nowMs: number): Promise<string> {
  assertEnvironment(environment);
  const x = decodeCanonicalB64u(publicX, 32);
  if (x === null) throw new TypeError('public key x must be 32 bytes of canonical base64url');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(x)));
  const day = toRfc3339(nowMs).slice(0, 10).replace(/-/g, '');
  return `${environment}-${day}-${base64UrlEncode(digest).slice(0, 8)}`;
}

const ED25519 = { name: 'Ed25519' } as const;

/** Strict canonical base64url check: decodes and re-encodes to the identical string. */
export function decodeCanonicalB64u(s: unknown, expectedBytes: number): Uint8Array | null {
  if (typeof s !== 'string' || s.length === 0 || s.length > 200) return null;
  try {
    const b = base64UrlDecode(s);
    if (b.length !== expectedBytes || base64UrlEncode(b) !== s) return null;
    return b;
  } catch {
    return null;
  }
}

/** True when `kid` is well formed AND bound to `environment` by its prefix. */
export function isKidFor(kid: unknown, environment: Environment): kid is string {
  if (typeof kid !== 'string') return false;
  const m = KID_ACCEPT_RE.exec(kid);
  return m !== null && m[1] === environment;
}

function newKid(environment: Environment, nowMs: number): string {
  const day = toRfc3339(nowMs).slice(0, 10).replace(/-/g, '');
  const rnd = new Uint8Array(6); // 6 bytes -> exactly 8 base64url chars
  crypto.getRandomValues(rnd);
  return `${environment}-${day}-${base64UrlEncode(rnd)}`;
}

function assertEnvironment(e: unknown): asserts e is Environment {
  if (e !== 'live' && e !== 'replay') throw new TypeError('environment must be live|replay');
}

/** Generates an extractable Ed25519 keypair; returns the persisted private JWK and a non-extractable in-memory signing key. */
export async function generateSigningKey(environment: Environment, nowMs: number): Promise<{ key: SigningKey; privateJwk: JsonWebKey }> {
  assertEnvironment(environment);
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) throw new RangeError('nowMs must be a positive integer epoch ms');
  const pair = (await crypto.subtle.generateKey(ED25519, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
  if (typeof jwk.d !== 'string' || typeof jwk.x !== 'string') throw new Error('Ed25519 JWK export failed');
  const privateJwk: JsonWebKey = { kty: 'OKP', crv: 'Ed25519', d: jwk.d, x: jwk.x };
  const key = await importSigningKey(privateJwk, newKid(environment, nowMs), environment, toRfc3339(nowMs));
  return { key, privateJwk };
}

/**
 * Imports a persisted private JWK as a non-extractable signing key. Rejects malformed JWKs, kids not bound to
 * `environment`, and JWKs whose `x` does not belong to `d` (checked by a sign/verify self-test).
 */
export async function importSigningKey(privateJwk: JsonWebKey, kid: string, environment: Environment, createdAt: string): Promise<SigningKey> {
  assertEnvironment(environment);
  if (!isKidFor(kid, environment)) throw new TypeError(`kid must be ${environment}-YYYYMMDD- followed by 8 base64url characters`);
  if (parseRfc3339(createdAt) === null) throw new TypeError('createdAt must be RFC3339');
  const j = privateJwk as Record<string, unknown>;
  if (typeof j !== 'object' || j === null || j.kty !== 'OKP' || j.crv !== 'Ed25519') throw new TypeError('private JWK must be an OKP Ed25519 key');
  const d = decodeCanonicalB64u(j.d, 32);
  const x = decodeCanonicalB64u(j.x, 32);
  if (!d || !x) throw new TypeError('private JWK must carry canonical 32-byte d and x');
  if (j.alg !== undefined && j.alg !== 'Ed25519' && j.alg !== 'EdDSA') throw new TypeError('private JWK alg must be Ed25519');
  const publicX = j.x as string;
  let privateKey: CryptoKey;
  try {
    privateKey = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', d: j.d as string, x: publicX }, ED25519, false, ['sign']);
  } catch {
    throw new TypeError('private JWK rejected by WebCrypto');
  }
  // Self-test: the published x must verify signatures made with d.
  const probe = utf8(`sentinel-key-self-test:${kid}`);
  const sig = new Uint8Array(await crypto.subtle.sign(ED25519, privateKey, probe));
  const pub = await crypto.subtle.importKey('raw', x as Uint8Array<ArrayBuffer>, ED25519, false, ['verify']);
  if (!(await crypto.subtle.verify(ED25519, pub, sig, probe))) throw new TypeError('private JWK x does not match d');
  return { kid, environment, privateKey, publicX, createdAt: toRfc3339(parseRfc3339(createdAt) as number) };
}

/** Public keyset entry for a signing key. Validity window is [notBefore, notAfter). */
export function publicKeyEntry(key: SigningKey, status: PublicKeyEntry['status'], notBeforeMs: number, notAfterMs: number): PublicKeyEntry {
  if (status !== 'active' && status !== 'retiring' && status !== 'revoked') throw new TypeError('invalid key status');
  if (!isKidFor(key.kid, key.environment)) throw new TypeError('signing key kid/environment mismatch');
  if (!decodeCanonicalB64u(key.publicX, 32)) throw new TypeError('signing key publicX invalid');
  if (!Number.isSafeInteger(notBeforeMs) || !Number.isSafeInteger(notAfterMs) || notAfterMs <= notBeforeMs) {
    throw new RangeError('key validity window must satisfy notBefore < notAfter');
  }
  return {
    kid: key.kid,
    kty: 'OKP',
    crv: 'Ed25519',
    alg: 'Ed25519',
    x: key.publicX,
    use: 'sig',
    status,
    notBefore: toRfc3339(notBeforeMs),
    notAfter: toRfc3339(notAfterMs),
  };
}
