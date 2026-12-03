/**
 * Independent in-browser receipt verifier.
 *
 * Shares no code with the server's signer (`packages/receipts`) or the reference consumer
 * (`packages/client`): it uses only the frozen contracts (JCS, base64url, SHA-256, receipt shape)
 * and the browser's WebCrypto Ed25519. A receipt is accepted for a hypothetical action only when
 * every check passes; network failures, unsupported crypto and malformed documents fail closed.
 */
import type { Clock, Environment, FetchLike, KeySet, NormalizedIntent, PublicKeyEntry, ReceiptStatus, SignedReceipt } from '@sentinel/contracts';
// Runtime values that live in app.js come through the first-paint ABI (shared.ts -> "./app.js").
import {
  base64UrlDecode, canonDecimal, canonicalize, intentHash, parseRfc3339, readKeySet, readReceipt, readReceiptStatus, safeText, toRfc3339, utf8,
} from './shared';

export { canonDecimal };

/** Refusal vocabulary of the reference consumer (docs/INTERFACES.md) plus two browser-local codes. */
export type RefusalCode =
  | 'SCHEMA' | 'ALG' | 'UNKNOWN_KID' | 'REVOKED_KEY' | 'BAD_SIGNATURE' | 'WRONG_ISSUER' | 'WRONG_AUDIENCE' | 'NOT_LIVE'
  | 'INTENT_MISMATCH' | 'POLICY_MISMATCH' | 'POLICY_NO_LONGER_CURRENT' | 'NOT_YET_VALID' | 'EXPIRED' | 'TTL_TOO_LONG'
  | 'STATUS_UNAVAILABLE' | 'STATUS_NOT_CURRENT' | 'REVISION_MISMATCH' | 'NOT_ALLOW' | 'KEYSET_UNAVAILABLE'
  | 'ENVIRONMENT_MISMATCH' | 'VERIFIER_UNSUPPORTED';

export interface Check {
  id: string;
  label: string;
  outcome: 'PASS' | 'FAIL' | 'INFO';
  detail: string;
  refusal: RefusalCode | null;
}

export interface BrowserVerifierConfig {
  consumer: string; // human label, e.g. "Live consumer"
  environment: Environment; // the only environment this consumer accepts
  keysetUrl: string;
  statusUrl: (receiptId: string) => string;
  /** null pins the issuer published by the keyset at keysetUrl (same-origin trust anchor). */
  expectedIssuer: string | null;
  expectedAudience: string | null;
  expectedPolicyHash: string | null;
  expectedIntent: NormalizedIntent | null;
  maxTtlSec: number | null;
  maxClockSkewSec: number;
  requireAllow: boolean;
  fetch: FetchLike;
  clock: Clock;
}

export interface VerificationReport {
  consumer: string;
  environment: Environment;
  proceed: boolean;
  refusals: RefusalCode[];
  checks: Check[];
  checkedAt: string;
  status: ReceiptStatus | null;
  keyset: KeySet | null;
  signatureValid: boolean | null;
}

const LABEL: Record<string, string> = {
  schema: 'Receipt schema', alg: 'Algorithm pinned to Ed25519', env: 'Environment', keyset: 'Public keyset', issuer: 'Issuer',
  kid: 'Signing key published', keyparams: 'Key parameters', keyvalid: 'Key valid at issuance', sig: 'Ed25519 signature over JCS payload',
  aud: 'Audience', intent: 'Intent hash matches the action', policy: 'Policy hash pinned', nbf: 'Not issued in the future', exp: 'Not expired',
  ttl: 'Lifetime within max TTL', status: 'Status is CURRENT', rev: 'Latest revision', polcur: 'Policy still current', decision: 'Decision permits the action',
};

async function getJson(f: FetchLike, url: string): Promise<unknown> {
  const res = await f(url, { method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store', credentials: 'omit', redirect: 'error' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > 1_000_000) throw new Error('too large');
  return JSON.parse(text);
}

const bytes = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

/** Ed25519 over the UTF-8 JCS payload. null when this browser's WebCrypto lacks Ed25519. */
export async function verifyEd25519(r: SignedReceipt, key: PublicKeyEntry): Promise<boolean | null> {
  let pub: Uint8Array, sig: Uint8Array, ck: CryptoKey;
  try {
    pub = base64UrlDecode(key.x);
    sig = base64UrlDecode(r.signature);
  } catch {
    return false;
  }
  if (pub.length !== 32 || sig.length !== 64) return false;
  try {
    ck = await crypto.subtle.importKey('raw', bytes(pub), { name: 'Ed25519' }, false, ['verify']);
  } catch (e) {
    return e instanceof Error && e.name === 'NotSupportedError' ? null : false;
  }
  try {
    return await crypto.subtle.verify({ name: 'Ed25519' }, ck, bytes(sig), utf8(canonicalize(r.payload)));
  } catch {
    return false;
  }
}

async function sha256HexOf(b: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', b as Uint8Array<ArrayBuffer>));
  return Array.from(d, (x) => x.toString(16).padStart(2, '0')).join('');
}

export async function verifyReceiptInBrowser(receipt: unknown, cfg: BrowserVerifierConfig): Promise<VerificationReport> {
  const checks: Check[] = [];
  /** refusal null => informational row. */
  const add = (id: string, pass: boolean, detail: string, refusal: RefusalCode | null): void => {
    // Details quote receipt, keyset and status strings: neutralise control, bidi and invisible characters.
    checks.push({ id, label: LABEL[id] ?? id, outcome: refusal === null ? 'INFO' : pass ? 'PASS' : 'FAIL', detail: safeText(detail, 400), refusal: pass ? null : refusal });
  };
  let status: ReceiptStatus | null = null;
  let keyset: KeySet | null = null;
  let signatureValid: boolean | null = null;
  const done = (): VerificationReport => {
    const refusals = [...new Set(checks.flatMap((c) => (c.refusal ? [c.refusal] : [])))];
    return { consumer: cfg.consumer, environment: cfg.environment, proceed: refusals.length === 0, refusals, checks, checkedAt: toRfc3339(cfg.clock.now()), status, keyset, signatureValid };
  };

  let r: SignedReceipt;
  try {
    r = readReceipt(receipt);
    add('schema', true, 'Exact receipt v1 fields and types.', 'SCHEMA');
  } catch (e) {
    add('schema', false, e instanceof Error ? e.message : 'malformed receipt', 'SCHEMA');
    return done();
  }
  const p = r.payload;
  const short = (x: string): string => `${x.slice(0, 16)}…`;

  // Keyset and live status are fetched in parallel; both fail closed. A receipt of another environment (or key namespace)
  // is refused on that alone, so its status is never requested from this consumer's status route: that route cannot know
  // the receipt and would answer 404, which the browser logs as a console error (release review HOSTED-13).
  const otherEnvironment = p.environment !== cfg.environment || !p.kid.startsWith(`${cfg.environment}-`);
  const [ks, st] = await Promise.allSettled([
    getJson(cfg.fetch, cfg.keysetUrl).then((x) => readKeySet(x)),
    otherEnvironment ? Promise.reject(new Error('not requested')) : getJson(cfg.fetch, cfg.statusUrl(p.receiptId)).then((x) => readReceiptStatus(x)),
  ]);

  add('alg', p.alg === 'Ed25519', `alg ${p.alg}`, 'ALG');
  add('env', p.environment === cfg.environment, `receipt environment "${p.environment}"; this consumer accepts only "${cfg.environment}"`, cfg.environment === 'live' ? 'NOT_LIVE' : 'ENVIRONMENT_MISMATCH');
  if (ks.status === 'fulfilled' && ks.value.environment === cfg.environment) keyset = ks.value;
  add('keyset', keyset !== null, keyset ? `${cfg.keysetUrl} · ${keyset.keys.length} key(s)` : `${cfg.keysetUrl} unavailable, malformed or for another environment`, 'KEYSET_UNAVAILABLE');
  const issuer = cfg.expectedIssuer ?? keyset?.issuer ?? null;
  add('issuer', issuer !== null && p.issuer === issuer, `expected ${issuer ?? '(none trusted)'}; receipt says ${p.issuer}`, 'WRONG_ISSUER');

  const key = keyset?.keys.find((k) => k.kid === p.kid) ?? null;
  add('kid', key !== null && p.kid.startsWith(`${cfg.environment}-`), `kid ${p.kid}${key ? '' : ' is not in this consumer’s keyset'}`, 'UNKNOWN_KID');
  if (key) {
    const iat = parseRfc3339(p.issuedAt)!;
    const params = key.kty === 'OKP' && key.crv === 'Ed25519' && key.alg === 'Ed25519' && key.use === 'sig';
    add('keyparams', params, `${key.kty} ${key.crv} ${key.alg} ${key.use}`, 'ALG');
    add('keyvalid', key.status !== 'revoked' && iat >= parseRfc3339(key.notBefore)! && iat <= parseRfc3339(key.notAfter)!, `${key.status}, valid ${key.notBefore} → ${key.notAfter}`, 'REVOKED_KEY');
    if (params) {
      signatureValid = await verifyEd25519(r, key);
      if (signatureValid === null) add('sig', false, 'This browser lacks WebCrypto Ed25519 — use the CLI verifier.', 'VERIFIER_UNSUPPORTED');
      else add('sig', signatureValid, signatureValid ? 'Verifies with the published key.' : 'Does not verify: payload or signature altered, or wrong key.', 'BAD_SIGNATURE');
    }
  } else add('sig', false, 'Not checked: no trusted key for this kid.', 'UNKNOWN_KID');

  if (cfg.expectedAudience === null) add('aud', true, `${p.audience} (not pinned by this browser consumer)`, null);
  else add('aud', p.audience === cfg.expectedAudience, `expected ${cfg.expectedAudience}; receipt says ${p.audience}`, 'WRONG_AUDIENCE');
  const ei = cfg.expectedIntent;
  const want = ei ? await intentHash({ chain: ei.chain, mint: ei.mint, side: ei.side, usdNotional: canonDecimal(ei.usdNotional), policyId: ei.policyId }) : null;
  add('intent', want === p.intentHash, want ? `expected ${short(want)}; receipt binds ${short(p.intentHash)}` : 'No intent submitted from this page to compare against.', 'INTENT_MISMATCH');
  const ph = cfg.expectedPolicyHash;
  add('policy', ph === p.policyHash, ph ? `expected ${short(ph)}; receipt binds ${short(p.policyHash)}` : 'No published policy hash available.', 'POLICY_MISMATCH');

  const now = cfg.clock.now();
  const iat = parseRfc3339(p.issuedAt)!;
  const exp = parseRfc3339(p.expiresAt)!;
  add('nbf', iat - cfg.maxClockSkewSec * 1000 <= now, `issuedAt ${p.issuedAt}`, 'NOT_YET_VALID');
  add('exp', now < exp, `expiresAt ${p.expiresAt}; server-time now ${toRfc3339(now)}`, 'EXPIRED');
  add('ttl', cfg.maxTtlSec !== null && exp > iat && exp - iat <= cfg.maxTtlSec * 1000, `${Math.round((exp - iat) / 1000)} s; maximum ${cfg.maxTtlSec ?? 'unknown'} s`, 'TTL_TOO_LONG');

  if (st.status === 'fulfilled') {
    const s = (status = st.value);
    // payloadHash (when the issuer sends it): SHA-256 of the JCS payload, binding the status to this exact signed payload. Only an
    // absent field means "no binding" (older issuer); readReceiptStatus already refuses null, and anything else must match.
    const payloadBound = s.payloadHash === undefined || s.payloadHash === (await sha256HexOf(utf8(canonicalize(p))));
    const same = s.receiptId === p.receiptId && s.environment === p.environment && s.decision === p.decision && s.issuedAt === p.issuedAt && s.expiresAt === p.expiresAt && payloadBound;
    add('status', same && s.state === 'CURRENT', same ? `${s.state}${s.revokedReason ? ` (${s.revokedReason})` : ''} at ${s.checkedAt}` : 'Status document does not describe this receipt.', 'STATUS_NOT_CURRENT');
    add('rev', s.revision === p.revision && s.currentRevision === p.revision, `receipt revision ${p.revision}; current ${s.currentRevision}`, 'REVISION_MISMATCH');
    add('polcur', s.policyCurrent && s.policyHash === p.policyHash, s.policyCurrent ? 'Bound policy is current.' : 'Bound policy is no longer current.', 'POLICY_NO_LONGER_CURRENT');
  } else if (otherEnvironment) {
    add('status', false, `Not requested: a ${p.environment} receipt has no status on the ${cfg.environment} status route — refuse (fail closed).`, 'STATUS_UNAVAILABLE');
  } else add('status', false, 'Status endpoint unreachable or malformed — refuse (fail closed).', 'STATUS_UNAVAILABLE');

  add('decision', !cfg.requireAllow || p.decision === 'ALLOW', `decision ${p.decision}`, cfg.requireAllow ? 'NOT_ALLOW' : null);
  return done();
}
