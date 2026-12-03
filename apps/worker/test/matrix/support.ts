/**
 * Shared support for the workerd verification-matrix suites (watch_race, authorization, budget).
 *
 * Environment: the REAL Worker (src/index.ts) and SentinelCore Durable Object (src/core.ts, Durable Object SQLite) in local
 * workerd via @cloudflare/vitest-plugin. Providers are the SYNTHETIC fakes of test/fake-providers.mjs (never live data).
 *
 * Test seams (documented, used only where named in a suite):
 *  - `inDo()` runs a callback inside a Durable Object instance (runInDurableObject) so a case can read SQLite, call the real
 *    store/engine/budget objects, or make a watch due by setting next_check_at (time cannot be advanced in workerd).
 *  - `withEngineFetch()` temporarily wraps the instance's engine fetch (the provider transport) to add latency, hold a request
 *    behind a gate, inject a provider fault or record requests. The engine, evidence collector, budget and store are unchanged.
 *  - `attachFakeStream()` swaps the WebSocket transport for an in-memory socket (Miniflare's outbound cannot serve upgrades).
 */
import { env, runInDurableObject } from 'cloudflare:test';
import type { Environment, FetchLike, KeySet, NormalizedIntent, SignedReceipt } from '@sentinel/contracts';
import { verifyForAction, type RefusalCode } from '@sentinel/client';
import matrixJson from '../../../../tests/verification_matrix.json';
import type { SentinelCore, RpcResult } from '../../src/core';
import type { Db } from '../../src/db';
import type { Store } from '../../src/store';
import type { KeyRing } from '../../src/keys';
import type { SqlBudget } from '../../src/budget';
import type { StreamSupervisor, StreamDeps } from '../../src/stream';
import type { Settings } from '../../src/env';
import type { EngineContext, StreamObservation } from '../../src/engine';
import type { Principal } from '../../src/service';

export const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
export const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
/** Primary pool served by the fake CoinGecko (test/fake-providers.mjs FIXTURE.POOL1). */
export const POOL1 = 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg';

export interface MatrixCase {
  id: string;
  family: string;
  seed: number;
  variant: string;
  parameters: { delayMs: number; attempts: number; revision: number };
  expectedInvariant: string;
}

export function loadFamily(family: string): MatrixCase[] {
  return (matrixJson as unknown as { cases: MatrixCase[] }).cases.filter((c) => c.family === family);
}

/** 32-bit finalizer (murmur3 fmix32): deterministic per-case choices derived from the case seed. */
export function fmix32(seed: number): number {
  let h = seed >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The SentinelCore RPC surface used by the Worker (src/index.ts), typed as on the class. */
export type CoreApi = Pick<SentinelCore,
  'sessionCreate' | 'authenticate' | 'assess' | 'getAssessment' | 'startWatch' | 'getWatch' | 'stopWatch' | 'receiptStatus' | 'keyset' |
  'verifierInfo' | 'health' | 'replayStart' | 'replayInject' | 'adminKillSwitch' | 'streamStatus'>;

export interface CaseCore { stub: DurableObjectStub; api: CoreApi; name: string }

/** A fresh SentinelCore instance (own SQLite, alarms, keys, counters) for one case: cases cannot interfere with each other. */
export function caseCore(prefix: string, caseId: string, suffix = ''): CaseCore {
  const name = `matrix-${prefix}-${caseId}${suffix}`;
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(name));
  return { stub, api: stub as unknown as CoreApi, name };
}

/** The replay (Challenge Lab) instance the Worker routes to (src/index.ts core(env, 'replay')). */
export function replayCore(): CaseCore {
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-replay-v1'));
  return { stub, api: stub as unknown as CoreApi, name: 'sentinel-replay-v1' };
}

/** The live instance the Worker routes to (src/index.ts core(env, 'live')). */
export function liveCore(): CaseCore {
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-live-v1'));
  return { stub, api: stub as unknown as CoreApi, name: 'sentinel-live-v1' };
}

export async function ok<T>(p: Promise<RpcResult<T>>): Promise<T> {
  const r = await p;
  if (!r.ok) throw new Error(`RPC failed: ${r.error.code} ${r.error.message}`);
  return r.value;
}

export async function rpcError<T>(p: Promise<RpcResult<T>>): Promise<{ code: string; message: string; retryAfterSec: number | null }> {
  const r = await p;
  if (r.ok) throw new Error('expected an RPC error, got success');
  return r.error;
}

let ipSeq = 0;
/**
 * A distinct client address per call (benchmarking range 198.18.0.0/15), each in its own /24, so sessions never share a
 * per-client or per-network (/24) rate-limit bucket: 512 networks before the sequence repeats an address.
 */
export function nextClientIp(): string {
  const n = ipSeq++;
  return `198.${18 + ((n >> 8) & 1)}.${n & 255}.${((n >> 9) % 254) + 1}`;
}

/** Guest session through the real session code (rate limits, hashed token); returns the bearer token and its principal. */
export async function guest(api: CoreApi, clientIp: string = nextClientIp()): Promise<{ token: string; principal: Principal }> {
  const s = await ok(api.sessionCreate('live', clientIp));
  const p = await ok(api.authenticate('live', s.sessionToken));
  if (!p) throw new Error('fresh session did not authenticate');
  return { token: s.sessionToken, principal: p };
}

let reqSeq = 0;
export function intentInput(o: Record<string, unknown> = {}): Record<string, unknown> {
  return { chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_matrix_${Date.now()}_${reqSeq++}`, ...o };
}

export function normalized(i: Record<string, unknown>): NormalizedIntent {
  return { chain: 'solana', mint: String(i.mint), side: 'ACQUIRE', usdNotional: String(i.usdNotional), policyId: 'demo-conservative-v1' };
}

/** Private members of SentinelCore that the harness reads or drives (TypeScript `private` is compile-time only). */
export interface CoreInternals {
  db: Db;
  store: Store;
  keys: KeyRing;
  budget: SqlBudget;
  stream: StreamSupervisor | null;
  cfg: Settings;
  obs: Map<string, StreamObservation>;
  environment: Environment | null;
  engine(): EngineContext;
  alarm(): Promise<void>;
}

export function inDo<R>(core: CaseCore, fn: (c: CoreInternals, state: DurableObjectState) => R | Promise<R>): Promise<R> {
  return runInDurableObject(core.stub, (instance: unknown, state: DurableObjectState) => fn(instance as CoreInternals, state));
}

/**
 * Wrap the instance's provider transport for the duration of `body` (always restored). `wrap` receives the real fetch.
 * Only the transport changes: every request still goes through the real evidence collector, budget gate and fake providers.
 */
export async function withEngineFetch<R>(c: CoreInternals, wrap: (real: FetchLike) => FetchLike, body: () => Promise<R>): Promise<R> {
  const own = Object.prototype.hasOwnProperty.call(c, 'engine');
  const original = c.engine;
  const bound = original.bind(c) as (...a: unknown[]) => EngineContext;
  (c as { engine: (...a: unknown[]) => EngineContext }).engine = (...a: unknown[]) => {
    const ctx = bound(...a); // arguments (if any) are passed through unchanged
    return { ...ctx, fetch: wrap(ctx.fetch) };
  };
  try {
    return await body();
  } finally {
    if (own) (c as { engine: () => EngineContext }).engine = original;
    else delete (c as Partial<CoreInternals>).engine;
  }
}

/** A gate: `wait()` resolves once `open()` was called. */
export function gate(): { wait: () => Promise<void>; open: () => void; opened: () => boolean } {
  let release!: () => void;
  let isOpen = false;
  const p = new Promise<void>((r) => { release = r; });
  return { wait: () => p, open: () => { isOpen = true; release(); }, opened: () => isOpen };
}

export function hostOf(input: unknown): string {
  try { return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url).hostname; } catch { return 'unparseable'; }
}

/** Independent consumer check (@sentinel/client verifyForAction) against this instance's published keyset and live status. */
export async function verifyAgainst(core: CaseCore, receipt: SignedReceipt, intent: NormalizedIntent, nowMs?: number): Promise<{ proceed: boolean; refusals: RefusalCode[] }> {
  const info = await ok(core.api.verifierInfo('live'));
  const shim = async (u: string): Promise<Response> => {
    const url = new URL(u);
    if (url.origin !== info.issuer) return new Response('wrong origin', { status: 400 });
    if (url.pathname === info.keysetPath) return Response.json(await ok<KeySet>(core.api.keyset('live')));
    const m = /^\/api\/v1\/receipts\/([A-Za-z0-9_-]{16,128})\/status$/.exec(url.pathname);
    if (m) {
      const r = await core.api.receiptStatus('live', m[1]!);
      return r.ok ? Response.json(r.value) : Response.json({ error: r.error }, { status: 404 });
    }
    return new Response('not found', { status: 404 });
  };
  const r = await verifyForAction(receipt, intent, {
    issuer: info.issuer, audience: info.audience, keysetUrl: `${info.issuer}${info.keysetPath}`,
    statusUrl: (id) => `${info.issuer}/api/v1/receipts/${encodeURIComponent(id)}/status`,
    fetch: shim as unknown as FetchLike, clock: { now: () => nowMs ?? Date.now() }, expectedPolicyHash: info.policyHash, maxTtlSec: info.maxTtlSec,
  });
  return { proceed: r.proceed, refusals: [...r.refusals] };
}

// ---------- WebSocket transport seam ----------

export class FakeSocket extends EventTarget {
  sent: string[] = [];
  closed = false;
  send(s: string): void { if (this.closed) throw new Error('socket closed'); this.sent.push(s); }
  close(): void { this.closed = true; }
  accept(): void { /* server-side accept: no-op */ }
  /** A closed socket delivers nothing more (as a real WebSocket after close()). */
  emit(obj: unknown): void { if (this.closed) return; this.dispatchEvent(new MessageEvent('message', { data: typeof obj === 'string' ? obj : JSON.stringify(obj) })); }
  drop(code: number): void { this.dispatchEvent(Object.assign(new Event('close'), { code })); }
  error(): void { this.dispatchEvent(new Event('error')); }
  /** The documented CoinGecko handshake up to `confirm_subscription` (docs/PROVIDER_NOTES.md). */
  handshake(): void {
    this.emit({ code: 3000, message: 'Connection established' });
    this.emit({ type: 'welcome', sid: 'synthetic' });
    this.emit({ type: 'confirm_subscription', identifier: '{"channel":"OnchainSimpleTokenPrice"}' });
  }
  /** A G1 OnchainSimpleTokenPrice update (synthetic numbers). */
  price(mint: string, price: string, observedAtSec: number, pool = POOL1): void {
    this.emit({ c: 'G1', n: 'solana', ta: mint, p: price, t: String(observedAtSec), pa: pool, r: '1646298.18' });
  }
}

/**
 * Turn the stream on for this ONE instance and replace its WebSocket transport with in-memory sockets. Everything else stays
 * the real wiring built in SentinelCore.init(): allowed() (provider gate), countMessage() (persisted WS budget),
 * onObservation (early recheck scheduling) and onStateChange (STREAM_DEGRADED / STREAM_RESTORED events).
 */
export function attachFakeStream(c: CoreInternals): { sockets: FakeSocket[] } {
  if (!c.stream) throw new Error('live instance has no stream supervisor');
  c.cfg.wsEnabled = true;
  const deps = (c.stream as unknown as { deps: StreamDeps & { __sockets?: FakeSocket[] } }).deps;
  const sockets: FakeSocket[] = deps.__sockets ?? [];
  deps.__sockets = sockets;
  deps.connect = async () => {
    const s = new FakeSocket();
    sockets.push(s);
    return s as unknown as WebSocket;
  };
  return { sockets };
}

/** The in-memory sockets opened so far on an instance prepared with attachFakeStream (newest last). */
export function fakeSockets(c: CoreInternals): FakeSocket[] {
  const deps = (c.stream as unknown as { deps: { __sockets?: FakeSocket[] } } | null)?.deps;
  if (!deps?.__sockets) throw new Error('fake stream not attached');
  return deps.__sockets;
}

/** Skip the reconnect backoff wait (real time cannot be advanced in workerd). */
export function skipReconnectBackoff(c: CoreInternals): void {
  (c.stream as unknown as { nextReconnectAt: number | null }).nextReconnectAt = null;
}

// ---------- reports ----------

export interface CaseReport {
  id: string;
  seed: number;
  variant: string;
  parameters: MatrixCase['parameters'];
  expectedInvariant: string;
  pass: boolean;
  [k: string]: unknown;
}

export function newReport(c: MatrixCase): CaseReport {
  return { id: c.id, seed: c.seed, variant: c.variant, parameters: c.parameters, expectedInvariant: c.expectedInvariant, pass: false };
}

/** Send the family's rows to the Node-side sink (test/matrix/report-sink.ts), which writes test-results/matrix-<family>.json. */
export async function postReport(family: string, environment: string, cases: CaseReport[], extra: Record<string, unknown> = {}): Promise<void> {
  const r = await fetch(`https://matrix-report.test/${family}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ environment, extra, cases }) });
  if (r.status !== 200) throw new Error(`matrix report sink refused ${family}: ${r.status} ${await r.text()}`);
}

export const WORKERD_ENVIRONMENT =
  'workerd (local, @cloudflare/vitest-plugin): real Worker + SentinelCore Durable Object with SQLite; SYNTHETIC fake providers (test/fake-providers.mjs); no live provider calls';
