/**
 * Same-origin client for the SENTINEL REST API v1 (docs/API.md). The guest session token lives
 * only in memory and sessionStorage, is sent only as `Authorization: Bearer`, and is never
 * rendered, logged or placed in a URL.
 */
import type { Assessment, Environment, FetchLike, Intent, KeySet, PolicyConfig, ReceiptStatus, SignedReceipt, WatchEvent, WatchState } from '@sentinel/contracts';
import type { ServerClock } from './clock';
import type { StorageLike } from './dom';
import {
  GuardError, SAFE_ID_RE, check, list, readAssessment, readDemoMints, readHealth, readKeySet, readPolicy, readReceipt,
  readReceiptStatus, readSession, readWatch, readWatchEvent, type DemoMint, type Health, type SessionInfo,
} from './guards';

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId: string | null = null,
    readonly retryable = false,
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
  }
}

const SESSION_KEY = 'sentinel.guestSession.v1';
const MAX_BODY_CHARS = 4_000_000;
const INIT = { cache: 'no-store', credentials: 'omit', redirect: 'error' } as const;

export interface ApiDeps {
  fetch: FetchLike;
  clock: ServerClock;
  storage: StorageLike | null;
}

export type ReplayChange = 'LOWER_RESERVE' | 'REMOVE_PRICE' | 'STALE_PRICE' | 'DIVERGE_PRICE' | 'RESTORE';
type Body = Record<string, unknown>;
type WatchPair = { watch: WatchState; assessment: Assessment };

const base = (env: Environment): string => (env === 'replay' ? '/api/v1/replay' : '/api/v1');
const pair = (b: Body): WatchPair => ({ watch: readWatch(b.watch), assessment: readAssessment(b.assessment) });

function idSeg(id: string): string {
  if (!SAFE_ID_RE.test(id)) throw new ApiFailure(0, 'INVALID_ID', 'Malformed identifier.');
  return encodeURIComponent(id);
}

export class Api {
  private session: SessionInfo | null;
  private pending: Promise<SessionInfo> | null = null;
  constructor(private readonly deps: ApiDeps) {
    this.session = this.load();
  }

  health = (): Promise<Health> => this.call('GET', '/api/v1/health', (b) => readHealth(b));
  demoMints = (): Promise<DemoMint[]> => this.call('GET', '/api/v1/demo/mints', (b) => readDemoMints(b));
  policy = (): Promise<{ config: PolicyConfig; hash: string }> => this.call('GET', '/api/v1/policies/demo-conservative-v1', (b) => readPolicy(b));
  keyset = (env: Environment): Promise<KeySet> => this.call('GET', this.keysetPath(env), (b) => readKeySet(b));
  keysetPath = (env: Environment): string => (env === 'replay' ? '/replay/.well-known/sentinel-keys.json' : '/.well-known/sentinel-keys.json');
  statusPath = (env: Environment) => (id: string): string => `${base(env)}/receipts/${idSeg(id)}/status`;
  receiptStatus = (id: string, env: Environment): Promise<ReceiptStatus> => this.call('GET', this.statusPath(env)(id), (b) => readReceiptStatus(b));

  async assess(intent: Intent): Promise<{ assessment: Assessment; replayed: boolean }> {
    let replayed = false;
    const assessment = await this.call('POST', '/api/v1/assessments', (b: Body, hd) => {
      replayed = hd.get('idempotent-replay') === 'true';
      return readAssessment(b.assessment);
    }, intent, true);
    return { assessment, replayed };
  }

  startWatch = (intent: Intent, durationSec: number): Promise<WatchPair> => this.call('POST', '/api/v1/watches', pair, { intent, durationSec }, true);
  replayStart = (): Promise<WatchPair> => this.call('POST', '/api/v1/replay/watches', pair, { scenario: 'baseline-pass' }, true);
  stopWatch = (id: string, env: Environment = 'live'): Promise<WatchState> => this.call('DELETE', `${base(env)}/watches/${idSeg(id)}`, (b: Body) => readWatch(b.watch), undefined, true);

  getWatch = (id: string, env: Environment = 'live'): Promise<{ watch: WatchState; currentReceipt: SignedReceipt | null; events: WatchEvent[] }> =>
    this.call('GET', `${base(env)}/watches/${idSeg(id)}`, (b: Body) => {
      check(b.events, list('o', 200), 'events');
      return { watch: readWatch(b.watch), currentReceipt: b.currentReceipt == null ? null : readReceipt(b.currentReceipt), events: (b.events as unknown[]).map((e) => readWatchEvent(e)) };
    }, undefined, true);

  replayInject = (id: string, change: ReplayChange): Promise<WatchPair & { previousReceiptStatus: ReceiptStatus | null }> =>
    this.call('POST', `/api/v1/replay/watches/${idSeg(id)}/inject`, (b: Body) => ({ ...pair(b), previousReceiptStatus: b.previousReceiptStatus == null ? null : readReceiptStatus(b.previousReceiptStatus) }), { change }, true);

  /** Opens the SSE stream with fetch() so the Authorization header is sent (EventSource cannot). */
  async openWatchEvents(id: string, lastEventId: string | null, signal: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = { accept: 'text/event-stream', authorization: `Bearer ${(await this.ensureSession()).token}` };
    if (lastEventId !== null && /^[0-9]{1,16}$/.test(lastEventId)) headers['last-event-id'] = lastEventId;
    const c = this.deps.clock;
    const sent = c.localNow();
    const res = await this.deps.fetch(`/api/v1/watches/${idSeg(id)}/events`, { ...INIT, method: 'GET', headers, signal });
    c.observeDateHeader(res.headers.get('date'), sent, c.localNow());
    if (res.status === 401) this.dropSession();
    return res;
  }

  /** Request + JSON + contract check. Authenticated calls retry once with a fresh guest session on 401. */
  private async call<T>(method: string, path: string, reader: (b: Body, h: Headers) => T, body?: unknown, auth = false): Promise<T> {
    try {
      try {
        return await this.request(method, path, reader, body, auth);
      } catch (e) {
        if (!auth || !(e instanceof ApiFailure) || e.status !== 401) throw e;
        this.dropSession();
        return await this.request(method, path, reader, body, auth);
      }
    } catch (e) {
      if (e instanceof GuardError) throw new ApiFailure(0, 'INVALID_RESPONSE', `The server response did not match the API contract (${e.message}).`);
      throw e;
    }
  }

  private async request<T>(method: string, path: string, reader: (b: Body, h: Headers) => T, body: unknown, auth: boolean): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (auth) headers.authorization = `Bearer ${(await this.ensureSession()).token}`;
    const c = this.deps.clock;
    const sent = c.localNow();
    let res: Response;
    try {
      res = await this.deps.fetch(path, { ...INIT, method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new ApiFailure(0, 'NETWORK_ERROR', 'The SENTINEL server could not be reached.', null, true);
    }
    c.observeDateHeader(res.headers.get('date'), sent, c.localNow());
    const rid = res.headers.get('x-request-id');
    const text = await res.text();
    let data: unknown = null;
    try {
      if (text.length > MAX_BODY_CHARS) throw 0;
      if (text) data = JSON.parse(text);
    } catch {
      throw new ApiFailure(res.status, 'INVALID_RESPONSE', `Unexpected response body (HTTP ${res.status}).`, rid);
    }
    if (!res.ok) {
      const ra = res.headers.get('retry-after');
      const e = (data as { error?: Record<string, unknown> } | null)?.error;
      const code = typeof e?.code === 'string' && /^[A-Z_]{2,40}$/.test(e.code) ? e.code : 'HTTP_ERROR';
      const msg = typeof e?.message === 'string' ? e.message.slice(0, 300) : `HTTP ${res.status}`;
      throw new ApiFailure(res.status, code, msg, typeof e?.requestId === 'string' ? e.requestId.slice(0, 80) : rid, e?.retryable === true || res.status === 429 || res.status >= 500, ra && /^[0-9]{1,6}$/.test(ra) ? Number(ra) : null);
    }
    check(data, 'o', 'body');
    return reader(data as Body, res.headers);
  }

  async ensureSession(): Promise<SessionInfo> {
    const s = this.session;
    if (s && Date.parse(s.expiresAt) - this.deps.clock.now() > 60_000) return s;
    this.pending ??= this.request('POST', '/api/v1/sessions', (b) => readSession(b), {}, false)
      .then((info) => {
        this.session = info;
        try {
          this.deps.storage?.setItem(SESSION_KEY, JSON.stringify({ sessionToken: info.token, expiresAt: info.expiresAt }));
        } catch {
          /* storage unavailable: in-memory only */
        }
        return info;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  dropSession(): void {
    this.session = null;
    try {
      this.deps.storage?.removeItem(SESSION_KEY);
    } catch {
      /* ignore */
    }
  }

  private load(): SessionInfo | null {
    try {
      const raw = this.deps.storage?.getItem(SESSION_KEY);
      return raw && raw.length < 4096 ? readSession(JSON.parse(raw)) : null;
    } catch {
      return null;
    }
  }
}

export function describeFailure(e: unknown): { title: string; detail: string } {
  if (!(e instanceof ApiFailure)) return { title: 'UNEXPECTED_ERROR', detail: 'Something failed in the browser. Nothing was executed; reload to try again.' };
  const retry = e.retryAfterSec !== null ? ` Retry after ${e.retryAfterSec} s.` : e.retryable ? ' You can retry.' : '';
  return { title: `${e.code}${e.status ? ` (HTTP ${e.status})` : ''}`, detail: `${e.message}${retry}${e.requestId ? ` Request id: ${e.requestId}.` : ''}` };
}
