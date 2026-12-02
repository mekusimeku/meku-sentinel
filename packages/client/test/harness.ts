/**
 * Test harness (fixture environment): an in-process fake SENTINEL deployment serving the PUBLIC endpoints only
 * (`/.well-known/sentinel-keys.json`, `/replay/.well-known/sentinel-keys.json`, `/api/v1/receipts/:id/status`,
 * `/api/v1/replay/receipts/:id/status`) with injectable faults. Receipts are genuinely signed with real Ed25519 keys
 * via @sentinel/receipts. All data is synthetic; nothing here touches a real network.
 */
import {
  POLICY_ID,
  base64UrlEncode,
  fixedClock,
  intentHash,
  sha256Hex,
  toRfc3339,
  type FetchLike,
  type KeySet,
  type NormalizedIntent,
  type ReceiptStatus,
  type SignedReceipt,
} from '@sentinel/contracts';
import { buildReceiptPayload, generateSigningKey, publicKeyEntry, signReceipt, type SigningKey } from '@sentinel/receipts';
import { liveEndpoints, type VerifierConfig } from '@sentinel/client';

export const ORIGIN = 'https://sentinel.test';
export const AUDIENCE = 'sentinel-consumer-v1';
export const DAY = 86_400_000;
export const BASE_MS = Date.UTC(2026, 11, 2, 12, 0, 0);
/** Synthetic intent (a syntactically valid mainnet address; no market data is involved in receipt tests). */
export const INTENT: NormalizedIntent = { chain: 'solana', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', side: 'ACQUIRE', usdNotional: '250', policyId: POLICY_ID };

export type Fault =
  | 'throw'
  | 'timeout'
  | 'slow'
  | 'hang-ignore-abort'
  | 'http503'
  | 'http500'
  | 'http404'
  | 'redirect'
  | 'invalid-json'
  | 'html'
  | 'oversize'
  | 'bad-utf8'
  | 'stale-status'
  | 'other-receipt'
  | 'replay-env-status';

export interface RecordedRequest { url: string; method: string; cache: string | undefined; redirect: string | undefined; hasSignal: boolean }

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(rnd: () => number, xs: readonly T[]): T {
  return xs[Math.floor(rnd() * xs.length) % xs.length] as T;
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
}

function abortable(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_, reject) => {
    if (!signal) return; // never settles
    if (signal.aborted) reject(new DOMException('aborted', 'AbortError'));
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
}

export interface IssueOptions {
  key?: SigningKey;
  environment?: 'live' | 'replay';
  issuer?: string;
  audience?: string;
  decision?: 'ALLOW' | 'REVIEW' | 'BLOCK';
  revision?: number;
  issuedAtMs?: number;
  expiresAtMs?: number;
  intentHash?: string;
  policyHash?: string;
  evidenceDigest?: string;
  receiptId?: string;
  /** Register a matching CURRENT status on the fake server (default true). */
  register?: boolean;
}

export type World = Awaited<ReturnType<typeof makeWorld>>;

export async function makeWorld(baseMs: number = BASE_MS) {
  const clock = fixedClock(baseMs);
  const keys = {
    retiring: (await generateSigningKey('live', baseMs - 30 * DAY)).key,
    active: (await generateSigningKey('live', baseMs - DAY)).key,
    revoked: (await generateSigningKey('live', baseMs - 10 * DAY)).key,
    expired: (await generateSigningKey('live', baseMs - 60 * DAY)).key,
    stranger: (await generateSigningKey('live', baseMs - DAY)).key,
    replay: (await generateSigningKey('replay', baseMs - DAY)).key,
  };
  const liveKeyset: KeySet = {
    issuer: ORIGIN,
    environment: 'live',
    keys: [
      publicKeyEntry(keys.retiring, 'retiring', baseMs - 30 * DAY, baseMs + DAY),
      publicKeyEntry(keys.active, 'active', baseMs - DAY, baseMs + 90 * DAY),
      publicKeyEntry(keys.revoked, 'revoked', baseMs - 10 * DAY, baseMs + 90 * DAY),
      publicKeyEntry(keys.expired, 'active', baseMs - 60 * DAY, baseMs - DAY),
    ],
  };
  const replayKeyset: KeySet = { issuer: `${ORIGIN}/replay`, environment: 'replay', keys: [publicKeyEntry(keys.replay, 'active', baseMs - DAY, baseMs + 90 * DAY)] };
  const policyHash = await sha256Hex('synthetic policy config v1 (test fixture)');
  const newPolicyHash = await sha256Hex('synthetic policy config v2 (test fixture)');
  const evidenceDigest = await sha256Hex('synthetic evidence bundle (test fixture)');
  const expectedIntentHash = await intentHash(INTENT);

  const server = {
    requests: [] as RecordedRequest[],
    live: new Map<string, ReceiptStatus>(),
    replay: new Map<string, ReceiptStatus>(),
    liveKeysetBody: liveKeyset as unknown,
    keysetFault: null as Fault | null,
    /** Fault for the n-th status request (0-based), or a fixed fault. */
    statusFault: null as Fault | ((n: number) => Fault | null) | null,
    hangMs: 50,
    /** 'slow' fault: abort-aware delay before the normal response. */
    slowMs: 50,
    statusRequests: 0,
    /** Offset applied to checkedAt on normal status responses (simulates a cached or clock-skewed status). */
    statusCheckedAtOffsetMs: 0,
  };

  const faultResponse = async (fault: Fault, init: RequestInit | undefined, status: ReceiptStatus | undefined): Promise<Response | null> => {
    switch (fault) {
      case 'throw': throw new TypeError('fake network: connection reset');
      case 'timeout': return abortable(init?.signal);
      case 'slow': {
        await Promise.race([new Promise((r) => setTimeout(r, server.slowMs)), abortable(init?.signal)]);
        return null; // fall through to the normal response
      }
      case 'hang-ignore-abort': await new Promise((r) => setTimeout(r, server.hangMs)); return status ? json({ ...status, checkedAt: toRfc3339(clock.now()) }) : json(server.liveKeysetBody);
      case 'http503': return json({ error: { code: 'PROVIDER_UNAVAILABLE', message: 'unavailable', requestId: 'req_x', retryable: true } }, 503, { 'retry-after': '1' });
      case 'http500': return json({ error: { code: 'INTERNAL', message: 'internal', requestId: 'req_x', retryable: true } }, 500);
      case 'http404': return json({ error: { code: 'NOT_FOUND', message: 'not found', requestId: 'req_x', retryable: false } }, 404);
      case 'redirect': return new Response(null, { status: 302, headers: { location: 'https://evil.example/status' } });
      case 'invalid-json': return new Response('{"receiptId": ', { status: 200, headers: { 'content-type': 'application/json' } });
      case 'html': return new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      case 'oversize': return new Response(`{"pad":"${'x'.repeat(200_000)}"}`, { status: 200, headers: { 'content-type': 'application/json' } });
      case 'bad-utf8': return new Response(new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0x31, 0x7d]), { status: 200, headers: { 'content-type': 'application/json' } });
      case 'stale-status': return status ? json({ ...status, checkedAt: toRfc3339(clock.now() - 10 * 60_000) }) : null;
      case 'other-receipt': return status ? json({ ...status, receiptId: `${status.receiptId.slice(0, -1)}${status.receiptId.endsWith('A') ? 'B' : 'A'}`, checkedAt: toRfc3339(clock.now()) }) : null;
      case 'replay-env-status': return status ? json({ ...status, environment: 'replay', checkedAt: toRfc3339(clock.now()) }) : null;
    }
  };

  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    server.requests.push({ url: input, method: init?.method ?? 'GET', cache: init?.cache, redirect: init?.redirect, hasSignal: !!init?.signal });
    if (url.origin !== ORIGIN) throw new TypeError('fake network: unknown host');
    if (url.search || url.hash) return json({ error: 'unexpected query' }, 400);
    if (url.pathname === '/.well-known/sentinel-keys.json') {
      if (server.keysetFault) return (await faultResponse(server.keysetFault, init, undefined)) ?? json(server.liveKeysetBody);
      return json(server.liveKeysetBody);
    }
    if (url.pathname === '/replay/.well-known/sentinel-keys.json') return json(replayKeyset);
    const live = /^\/api\/v1\/receipts\/([^/]+)\/status$/.exec(url.pathname);
    const rep = /^\/api\/v1\/replay\/receipts\/([^/]+)\/status$/.exec(url.pathname);
    if (live || rep) {
      const n = server.statusRequests++;
      const id = decodeURIComponent(((live ?? rep) as RegExpExecArray)[1] as string);
      const status = (live ? server.live : server.replay).get(id);
      const fault = typeof server.statusFault === 'function' ? server.statusFault(n) : server.statusFault;
      if (fault) {
        const r = await faultResponse(fault, init, status);
        if (r) return r;
      }
      if (!status) return json({ error: { code: 'NOT_FOUND', message: 'unknown receipt', requestId: 'req_x', retryable: false } }, 404);
      return json({ ...status, checkedAt: toRfc3339(clock.now() + server.statusCheckedAtOffsetMs) });
    }
    return json({ error: { code: 'NOT_FOUND' } }, 404);
  };

  const statusFor = (r: SignedReceipt, over: Partial<ReceiptStatus> = {}): ReceiptStatus => ({
    receiptId: r.payload.receiptId,
    environment: r.payload.environment,
    state: 'CURRENT',
    decision: r.payload.decision,
    revision: r.payload.revision,
    currentRevision: r.payload.revision,
    issuedAt: r.payload.issuedAt,
    expiresAt: r.payload.expiresAt,
    checkedAt: toRfc3339(clock.now()),
    policyHash: r.payload.policyHash,
    policyCurrent: true,
    revokedReason: null,
    ...over,
  });

  const register = (r: SignedReceipt, over: Partial<ReceiptStatus> = {}) => {
    (r.payload.environment === 'live' ? server.live : server.replay).set(r.payload.receiptId, statusFor(r, over));
  };

  const issue = async (o: IssueOptions = {}): Promise<SignedReceipt> => {
    const key = o.key ?? keys.active;
    const rid = new Uint8Array(16);
    crypto.getRandomValues(rid);
    const now = clock.now();
    const payload = buildReceiptPayload({
      receiptId: o.receiptId ?? `rct_${base64UrlEncode(rid)}`,
      issuer: o.issuer ?? (key.environment === 'replay' ? `${ORIGIN}/replay` : ORIGIN),
      audience: o.audience ?? AUDIENCE,
      environment: o.environment ?? key.environment,
      intentHash: o.intentHash ?? expectedIntentHash,
      policyHash: o.policyHash ?? policyHash,
      evidenceDigest: o.evidenceDigest ?? evidenceDigest,
      revision: o.revision ?? 1,
      decision: o.decision ?? 'ALLOW',
      issuedAtMs: o.issuedAtMs ?? now - 1_000,
      expiresAtMs: o.expiresAtMs ?? now + 60_000,
      kid: key.kid,
    });
    const r = await signReceipt(payload, key);
    if (o.register !== false) register(r);
    return r;
  };

  const ep = liveEndpoints(ORIGIN);
  const cfg = (over: Partial<VerifierConfig> = {}): VerifierConfig => ({
    issuer: ep.issuer,
    audience: AUDIENCE,
    keysetUrl: ep.keysetUrl,
    statusUrl: ep.statusUrl,
    fetch,
    clock,
    expectedPolicyHash: policyHash,
    maxTtlSec: 120,
    ...over,
  });

  return { clock, keys, liveKeyset, replayKeyset, policyHash, newPolicyHash, evidenceDigest, expectedIntentHash, server, fetch, statusFor, register, issue, cfg };
}
