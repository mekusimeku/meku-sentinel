# SENTINEL v1 — normative internal interfaces (frozen for Wave 1/2)

Owner: lead. Lanes MUST code against these signatures; changes go through the lead.
All shared types live in `@sentinel/contracts` (`packages/contracts/src/types.ts`). Never redefine them.

## Global engineering rules
- TypeScript strict, ESM, no runtime dependencies in any package that ships in the Worker
  (`contracts, policy, evidence, receipts, agent, apps/worker, apps/web`). Use WebCrypto, fetch, bigint.
  Dev-only deps (vitest, @solana/spl-token for constant cross-checks) are fine. Bundle size matters:
  the Worker + UI is deployed through hash-verified chunks, target < 150 KB minified total.
- No JS float for money, supply, ratios, prices or reserves: use `Rational`/`parseDecimal`/`parseProviderDecimal`/`parseRawAmount`.
- Clocks are injected (`Clock`). No `Date.now()` in policy/evidence/receipts/agent logic.
- Never log, return, or embed secrets (API keys, signing keys, admin token, session tokens).
- External text (token names, symbols, CG descriptions, model output) is hostile data.
- Every test file states what environment it represents (unit / fixture / integration). Live tests are opt-in
  (`SENTINEL_LIVE_TESTS=1`) and never counted as unit passes.

## @sentinel/policy (`packages/policy`)
```ts
export const DEMO_CONSERVATIVE_V1: PolicyConfig;           // published, versioned config
export function getPolicy(id: string): PolicyConfig | null; // only known ids
export const EXTENSION_NAMES: Readonly<Record<number, string>>; // Token-2022 ExtensionType -> name
export function evaluatePolicy(intent: NormalizedIntent, evidence: PolicyEvidence, policy: PolicyConfig, nowMs: number): PolicyResult;
```
Pure: no network, no LLM, no storage, no Date.now. Deterministic given inputs. Reasons sorted by
`REASON_CODES` order then field. BLOCK > REVIEW > ALLOW; a verified BLOCK stays BLOCK with missing data.

## @sentinel/evidence (`packages/evidence`)
```ts
export interface EvidenceDeps {
  fetch: FetchLike; clock: Clock; budget: BudgetGate; priority: BudgetPriority;
  coingecko: { baseUrl: string; apiKey: string | null };   // key sent only as x-cg-pro-api-key header
  solana: { rpcUrl: string };
  limits?: { timeoutMs?: number; maxBodyBytes?: number; maxRetries?: number; collectionBudgetMs?: number };
}
// collectionBudgetMs (additive, optional; evidence review fix): overall budget on the injected clock for one
// collectMandatoryEvidence / runOptionalTool call. Requests not started before it ends become ERROR fields
// ('not started: evidence collection deadline reached'); attempt timeouts and retries are clamped to it.
export interface PoolCandidate { address: string; orientation: 'BASE'|'QUOTE'; counterpartMint: string; reserveUsd: string; dex: string|null; name: string|null }
export interface EvidenceBundle {
  mint: string;
  facts: NormalizedFact[];         // all facts incl. derived ones
  evidence: PolicyEvidence;        // policy input; findings: [] ; conditions: []
  pools: PoolCandidate[];          // eligible pools (eligible counterpart, active in the last hour), sorted (reserve desc, address asc)
  calls: ProviderCallRecord[];
  context: { symbol: string | null; name: string | null };  // hostile text, for display/model data only
}
export function collectMandatoryEvidence(deps: EvidenceDeps, mint: string, policy: PolicyConfig): Promise<EvidenceBundle>;
export interface ToolSpec { name: string; description: string; args: Record<string, { type: 'pool' | 'enum'; values?: string[] }>; costUnits: number }
export const OPTIONAL_TOOLS: readonly ToolSpec[];
export interface ToolRunResult { facts: NormalizedFact[]; findings: ChallengeFinding[]; calls: ProviderCallRecord[]; summary: Record<string, string> }
export function runOptionalTool(deps: EvidenceDeps, bundle: EvidenceBundle, tool: string, args: Record<string, string>): Promise<ToolRunResult>;
export interface SyntheticParams { reserveUsd: string | null; priceStale: boolean; unknownExtension: boolean; priceDivergence: string; removePrice?: boolean }
export function buildSyntheticBundle(mint: string, params: SyntheticParams, nowMs: number): Promise<EvidenceBundle>; // REPLAY_FIXTURE facts
```
Mandatory collection: CG `GET /onchain/networks/solana/tokens/{mint}?include=top_pools`, `GET /onchain/networks/solana/pools/{pool}/trades`
for the selected pool and the second eligible pool (if any), `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=1&limit=10&currency=usd&token={base|quote}`;
Solana RPC `getGenesisHash`, `getAccountInfo(base64, commitment confirmed)`, `getTokenSupply`, `getTokenLargestAccounts`.
Fixed hosts/paths only; mint/pool are validated base58 before encoding; no redirects; bounded body and timeout;
<= 2 retries with jitter honoring Retry-After; budget reserved before every attempt (retries included).

## @sentinel/receipts (`packages/receipts`)
```ts
export interface SigningKey { kid: string; environment: Environment; privateKey: CryptoKey; publicX: string; createdAt: string }
export function generateSigningKey(environment: Environment, nowMs: number): Promise<{ key: SigningKey; privateJwk: JsonWebKey }>;
export function importSigningKey(privateJwk: JsonWebKey, kid: string, environment: Environment, createdAt: string): Promise<SigningKey>;
export function buildReceiptPayload(a: { receiptId: string; issuer: string; audience: string; environment: Environment; intentHash: string; policyHash: string; evidenceDigest: string; revision: number; decision: Decision; issuedAtMs: number; expiresAtMs: number; kid: string }): ReceiptPayload;
export function signReceipt(payload: ReceiptPayload, key: SigningKey): Promise<SignedReceipt>; // Ed25519 over UTF-8 JCS(payload)
export function verifyReceiptSignature(r: SignedReceipt, keyset: KeySet, nowMs: number): Promise<{ ok: boolean; reason: string | null }>;
export function publicKeyEntry(key: SigningKey, status: PublicKeyEntry['status'], notBeforeMs: number, notAfterMs: number): PublicKeyEntry;
```
kid format: `${environment}-${yyyymmdd}-${8 base64url chars}`. Live and replay keys never share a kid prefix.

## @sentinel/client (`packages/client`) — independent consumer
```ts
export interface VerifierConfig { issuer: string; audience: string; keysetUrl: string; statusUrl: (receiptId: string) => string; fetch: FetchLike; clock: Clock; expectedPolicyHash: string | null; maxTtlSec: number }
export type RefusalCode = 'SCHEMA' | 'ALG' | 'UNKNOWN_KID' | 'REVOKED_KEY' | 'BAD_SIGNATURE' | 'WRONG_ISSUER' | 'WRONG_AUDIENCE' | 'NOT_LIVE' | 'INTENT_MISMATCH' | 'POLICY_MISMATCH' | 'POLICY_NO_LONGER_CURRENT' | 'NOT_YET_VALID' | 'EXPIRED' | 'TTL_TOO_LONG' | 'STATUS_UNAVAILABLE' | 'STATUS_NOT_CURRENT' | 'REVISION_MISMATCH' | 'NOT_ALLOW' | 'KEYSET_UNAVAILABLE';
export function verifyForAction(receipt: unknown, expectedIntent: NormalizedIntent, cfg: VerifierConfig): Promise<{ proceed: boolean; refusals: RefusalCode[]; checkedAt: string }>;
```
Fail closed on any network error. Never trades: no swap/sendTransaction/wallet code anywhere in the repo.

## @sentinel/agent (`packages/agent`)
```ts
export interface ModelProvider { readonly provider: string; readonly model: string;
  complete(req: { system: string; user: string; jsonSchema: Record<string, unknown>; maxTokens: number; timeoutMs: number }): Promise<{ text: string; inputTokens: number | null; outputTokens: number | null }> }
export function workersAiProvider(ai: { run(model: string, input: unknown): Promise<unknown> }, model: string): ModelProvider;
export interface AgentToolPort { specs(): readonly ToolSpec[]; run(tool: string, args: Record<string, string>): Promise<ToolRunResult> }
export interface AgentInput { intent: NormalizedIntent; bundle: EvidenceBundle; provisional: PolicyResult; maxToolCalls: number; maxRounds: number; deadlineMs: number; clock: Clock }
export function runPlanner(provider: ModelProvider | null, tools: AgentToolPort, input: AgentInput): Promise<{ trace: AgentTrace; facts: NormalizedFact[]; findings: ChallengeFinding[]; calls: ProviderCallRecord[] }>;
export function explain(provider: ModelProvider | null, a: { intent: NormalizedIntent; result: PolicyResult; facts: NormalizedFact[]; deadlineMs: number; clock: Clock; trace: AgentTrace }): Promise<AgentTrace>; // fills trace.explanation
export function serverSentences(result: PolicyResult, facts: NormalizedFact[]): AgentSentence[];
```
The model may only pick tools from `specs()` with typed args (pool must be one of `bundle.pools`). It never returns
or influences decisions, signing, budgets, URLs or policy. Model prose containing any digit, unknown evidence id,
or decision words is rejected; numbers are always server-generated. Failure/timeout => deterministic fallback
(no optional tools, server sentences only, status DEGRADED/TIMEOUT/...). Findings are downgrade-only.
`deadlineMs` (runPlanner and explain) is an absolute Clock time in milliseconds, never a duration; the worker passes
`t0 + 20 s` to runPlanner and `t0 + 25 s` to explain (t0 = assessment start, so evidence collection counts; see docs/AI_PROVIDER.md). `explain` never calls the model when the incoming trace status is BLOCKED or DISABLED. When no
optional read-only check finished OK, `runPlanner` appends `NO_OPTIONAL_CHECK_NOTE` to `trace.note` (additive export).
Prose rules in detail: docs/AI_PROVIDER.md ("Model prose rules").

## Server pipeline (apps/worker)
validate -> session/quota/idempotency -> collectMandatoryEvidence -> provisional evaluatePolicy -> runPlanner (optional tools, findings)
-> final evaluatePolicy(evidence+findings) -> explain -> evidenceDigest -> sign receipt -> atomic persist (assessment, receipt, subject revision,
supersede/revoke old, outbox event) -> respond. Decision can only stay equal or get more conservative after findings.
Release-review additions (additive): global conditions are re-read before every signing attempt; the persist step refuses an ALLOW while
the kill switch is on and refuses a decision whose evidence is older than the subject's current one (`subjects.evidence_at`, added column;
the engine then collects again once). `ProviderCallRecord.outcome` gains `'DISABLED'` (provider switched off / not configured);
`WatchState` gains optional `currentReceiptState` and `currentDecision` is non-null only for a CURRENT receipt of an ACTIVE watch;
`DECISION_CHANGED` data gains `direction`, `basis`, `note`, `origin`, and `ASSESSMENT_ISSUED` / `NO_CHANGE` gain `origin`.
Further release-review additions:
- `ReceiptStatus.payloadHash` (SHA-256 of the JCS of the stored signed payload) is sent on every status. `@sentinel/client` refuses a
  mismatch as `STATUS_NOT_CURRENT`. Strict status parsers built before this change reject the new field. See docs/API.md for the
  compatibility note.
- `Principal.bucket` (keyed client bucket) is internal to the Worker. `POST /api/v1/sessions` `limits` gains
  `maxActiveWatchesPerClient`, `aiDailyUnitsPerClient` and `coingeckoDailyCallsPerClient`. `GET /api/v1/ready` gains `reasons[]` and
  answers 503 when not ready.
- `@sentinel/evidence` also exports `requestJson`, `defaultSleep`, `defaultRandom` and `CG_API_KEY_HEADER`, with the `HttpEnv` /
  `HttpRequest` / `HttpResult` types, so demo-catalog calls use the same hardened transport.
- A concurrent duplicate of an in-flight `requestId` joins the running assessment and gets 200 with the same assessment, as the
  idempotency contract requires. The CoinGecko WebSocket stays closed once its daily message budget is spent (`WS_DAILY_MESSAGES`).
- `@sentinel/agent`:
  - exports `NO_USABLE_TOOL_NOTE`; PLAN is skipped when no offered tool could run;
  - PLAN and EXPLAIN each make one bounded repair attempt for an empty or malformed output;
  - `workersAiProvider` takes optional hedge options;
  - an EXPLAIN citation-count violation is rejected as `SCHEMA`.
- Worker follow-ups (additive, round 2):
  - `Principal.network` (keyed /48 or /24 network hash) is internal to the Worker, next to `Principal.bucket`; a principal without
    one is its own network. `POST /api/v1/sessions` `limits` also gains `maxActiveWatchesPerNetwork`, `aiDailyUnitsPerNetwork` and
    `coingeckoDailyCallsPerNetwork`.
  - `GET /api/v1/health`: `providers.coingeckoWs.reason` (why the stream may not run, or `null`), `budget.wsDailyMessagesCap`, and
    `retention: { state, retentionDays, consecutiveFailures, lastPurgeAt, nextPurgeAt }`.
  - `GET /api/v1/stream/status` gains `reason` (same values as health `providers.coingeckoWs.reason`).
  - `ProviderCallRecord.outcome` `'CIRCUIT_OPEN'` on an agent tool call is treated like a budget refusal (the call never ran; no
    further PLAN rounds).
  - Within one scheduler pass, an evidence bundle with a `BUDGET_DENIED` call is never reused for another watch of the same mint.

## Final-review fixes (policy lane, 2026-12-03)
Breaking contract changes (`@sentinel/contracts`):
- `REASON_CODES`: `ISSUER_ADMINISTERED_ASSET` is renamed `PROVIDER_LISTED_ADMIN_CAPABILITY` (same position in the canonical
  order, severity REVIEW). A consumer that matches the old string must match the new one.
- `PolicyConfig.administrativeCapabilityContext`: the only accepted value is now `'PROVIDER_LISTED_SELECTS_REVIEW'` (was
  `'ESTABLISHED_ISSUER_SELECTS_REVIEW'`); `validatePolicyConfig` refuses the old value. The published policy hash changes to
  `3fb6309ade1f7681409cbd4345e972a3c01e493744bb6822997c7d8fe4a7ebf3` (id and version unchanged).

Behaviour changes (stricter or more accurate only):
- `@sentinel/policy`: TransferFeeConfig with a zero fee and a live `transferFeeConfigAuthority` is latent (REVIEW, never
  ALLOW); an undecoded fee authority is REVIEW. `CapabilityAssessment.controller` is set for TRANSFER_FEE, MINT_CLOSE_AUTHORITY,
  CONFIDENTIAL_TRANSFERS, CONFIDENTIAL_TRANSFER_FEES, INTEREST_BEARING, SCALED_UI_AMOUNT, PAUSABLE and PERMISSIONED_BURN.
  Metadata / group types (18-23) use the policy's rule for their type and add its reason code when not ALLOW. Basis texts
  and the `ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION` message are reworded (provider listing, not vetting; who holds which
  power). `IssuerContextView.established` is replaced by `providerListed`, `listedOnCoinGecko` and `gtVerified` (internal).
- `@sentinel/agent`: `checkProse` refuses allegation wording as `POLICY_OVERRIDE`. The EXPLAIN system prompt gains rule 6,
  and the EXPLAIN user JSON gains `capabilities[]` (`name`, `class`, `disposition`, `active`, `evidence_ids`) for the
  capabilities that are not ALLOW (additive).
- Round 2 (same day, after the lane's adversarial verification): the allegation vocabulary covers close variants (stems
  anchored at a word start; the exact list is in docs/AI_PROVIDER.md rule 6). In the EXPLAIN input, the capability
  `PROVIDER_HONEYPOT_FLAG` is named "provider reported transfer restrictions" instead of its enum label. In
  `@sentinel/policy`, `CapabilityAssessment.controller` is a decoded authority only when it is a valid Solana address other
  than the all-zero key (a malformed value gives `null`). Where the activation reads that authority (transfer fee config
  authority, transfer hook authority while no program is set, permanent delegate) the basis also says it was not decoded
  and the capability is not ALLOW; for the other capabilities the policy rule applies unchanged (mint close stays ALLOW).
  Stricter or more accurate only; no decision changes and no policy hash change.
- Test harness: a matrix run stamp counts untracked, non-ignored files as `dirty` (tests/matrix/run-stamp.ts); policy and
  numeric matrix rows record `pass` only after every assertion of the case ran.
- Round 3 (same day): `@sentinel/agent` `checkProse` also refuses character and accusation synonyms as allegation wording
  (evil, sinister, suspicious, untrustworthy, corrupt, bad faith, abuse, seize, fleece, malware, backdoor, fake, liar, hack,
  rigged, con man, rip off, trick, sketchy, dodgy, fishy, shifty and their listed forms; docs/AI_PROVIDER.md rule 6).
  Stricter only: a refused model sentence is dropped, decisions never depend on model prose.

## Final-review fixes (worker), 2026-12-03
Contract and behaviour changes of the worker lane's final-review fixes (all additive for clients unless noted):
- Challenge Lab subjects (DELTA-1): every Lab watch commits to its own subject, `replaySubjectKey(principal, watchId, intentHash)`
  (engine export); `AssessOptions.subjectKey` (internal) selects it. Live subjects are unchanged. A Lab re-check, injection or stop
  never supersedes, revokes or is announced on another Lab watch. The web Lab keeps Start disabled while its watch is active
  (re-enabled at expiry, End, or an injection answered 409 / 404).
- Privacy (DELTA-3 / SECURITY-4 / CLAIMS-8): a watch's `watch_owners` row (its keyed client and network hashes) is deleted in the
  transaction that stops or expires the watch; the purge deletes any owner row whose watch is not active. (Deleted rather than
  nulled: `watch_owners.bucket` is NOT NULL.)
- `GET /api/v1/demo/mints` refreshes its long-tail sample single-flight (SECURITY-1); `staticAsset` serves only its own entries
  (`Object.hasOwn`, SECURITY-5), so `/constructor`, `/__proto__` ... get the JSON 404.
- Hourly limits, all-or-nothing, 429 `QUOTA_EXCEEDED` with `Retry-After: 600` (SECURITY-2, SECURITY-MISSED): live assessments and
  watch starts 30 per session (unchanged), 60 per client, 120 per network; Lab starts 60 / 120 / 240 and Lab injections
  60 / 120 / 240 (session / client / network). `POST /api/v1/sessions` `limits` gains `assessmentsPerHourPerClient` and
  `assessmentsPerHourPerNetwork`. `counters.ts` exports `consumeAllInTx`.
- Event streams (SECURITY-3): at most 2 open per session and 4 per client per environment; one more gets 429 `QUOTA_EXCEEDED` with
  `Retry-After: 30` and the REST envelope. The Worker forwards the session's keyed client hash to the Durable Object as the internal
  header `x-sentinel-bucket`.
- Storage guard (SECURITY-MISSED, medium): `Settings.storageGuardBytes` (env `SENTINEL_STORAGE_GUARD_MB`, default 4096, and
  `SENTINEL_REPLAY_STORAGE_GUARD_MB`, default 1024; 64..8192). At the guard, `assess`, `startWatch`, `replayStart` and
  `replayInject` answer 503 `BUDGET_EXHAUSTED` with `Retry-After: 3600` (an existing error code). `GET /api/v1/health` gains
  `storage: { state: 'OK'|'HIGH'|'FULL', usedPercent }` (10 % steps) and reads `degraded` while `FULL`.
- Retention (SECURITY-2): the replay Durable Object keeps its data 1 day (`REPLAY_RETENTION_MS`, `retentionMsFor`);
  `purgeExpired(db, now, retentionMs = RETENTION_MS)`. Live keeps 7 days.
- Compact Lab re-checks (SECURITY-MISSED, low): `CommitInput.compactUnchanged` (additive). A replay background re-check whose
  decision equals the previous one stores `{ compact: 'NO_CHANGE_RECHECK', assessmentId, receiptId, decision, revision }` as its
  assessment body; `Store.assessment()` returns null for it. No route serves replay assessment bodies.
- Deploy relay (SECURITY-6): `PUT /__stage/<sha256>` requires header `x-stage-token` matching the record
  `expected = { hashes, until, token }` (no or malformed token: 404 before any KV call; wrong token: 403; a record without a token
  is refused); the record is cached per isolate for 30 s; a stored chunk is not rewritten while it is younger than 23 h (round 2).
  `scripts/deploy/stage.mjs` reads the token from `STAGE_TOKEN`. The relay deployed at a909f00 ignores `token`, so the same record works for it.
- Tests: the worker vitest project runs its files one at a time (`fileParallelism: false`), because all files share the fake
  providers' scenario and the named Durable Objects.
- Round 2 (verifier follow-ups, 2026-12-03):
  - Live watches per network: 3 (was 4; `WATCHES_PER_NETWORK.live`, `limits.maxActiveWatchesPerNetwork`). With the CoinGecko
    WebSocket a watch can be re-checked every 15 s (240 stored re-checks an hour); 3 keep one network's worst case over the 7-day
    retention (about 3.98 GB) below the default live storage guard (4,096 MiB). Clients: a fourth live watch from one /48 or /24
    gets 429 `QUOTA_EXCEEDED` (unchanged code and message). (That bound used an under-measured re-check size; corrected in round 3.)
  - Deploy relay: a chunk is written with KV metadata `{ at }`, and a PUT of a chunk already stored skips the write only while that
    copy is younger than `CHUNK_TRUST_MS` (23 h; its TTL is `CHUNK_TTL_S`, 1 day); an older copy, or one without metadata (written
    by the relay at a909f00), is written again, renewing its TTL. Before, an isolate that lived longer than a day answered 204 for a chunk whose KV
    copy had expired.
- Round 3 (verifier follow-ups, 2026-12-03):
  - WebSocket-pulled live re-checks: `STREAM_EARLY_RECHECKS_PER_NETWORK_PER_HOUR` (60, `core.ts`). A material CoinGecko price move
    pulls a watch's re-check forward only by using one unit of its owner network's hourly assessment counter (`rl:assess:net:<network>`,
    cap 120), and only while that counter is below 60; otherwise nothing changes (no `RECHECK_TRIGGERED` event; the 30 s schedule
    stays). Clients: fewer `RECHECK_TRIGGERED` events while prices move a lot, and a network whose watches used early re-checks has
    fewer interactive assessments left that hour (always at least 60 of its 120; then 429 `QUOTA_EXCEEDED`, unchanged code and
    message). One network then stores at most 480 items an hour (3 x 120 re-checks + 120 counter units): about 4.00 GB over 185 h at
    45,056 B per item (measured with every provider call OK: 42.3 to 43.3 KB), below the 4,096 MiB live guard. Round 2's 24.8 KB per
    re-check came from re-checks whose provider calls were refused for budget.
  - `GET /api/v1/health` gains `storage.lab: { state: 'OK'|'HIGH'|'FULL'|'UNKNOWN', usedPercent: number | null }` (additive): the
    Challenge Lab's storage guard, read from the replay Durable Object through the new RPC `SentinelCore.storageGuard(environment)`
    (type `StorageState`). It does not change `status`; `UNKNOWN` when the Lab object does not answer.
  - `scripts/deploy/bootstrap-worker.js` follows the chunk rule of `src/staging.ts` (metadata `{ at }`; a copy that is absent, has
    no metadata or is 23 h old is written again).
  - The daily key change lets one network appear as two for up to 2 h (a session created just before 00:00 can start a 1 h watch at
    its end), not 1 h; docs/RUNBOOK.md and docs/THREAT_MODEL.md now say so, and the storage bounds count it.

## CoinGecko plan support, 2026-12-03
Paid plans and the free Demo plan, selected by `COINGECKO_API_PLAN` and detected from CoinGecko's documented error codes. All
additive for clients unless noted.
- Configuration: plain var `COINGECKO_API_PLAN` = `auto` (default; `apps/worker/wrangler.jsonc`, `.env.example`) | `pro` | `demo`;
  anything else means `auto` (`parseCgPlanSetting`). Worker `Env.COINGECKO_API_PLAN?`. `Settings.coingeckoPlan: CgPlanSetting`
  **replaces** `Settings.coingeckoBase` (internal; the root now follows the effective plan).
- `@sentinel/evidence` `http.ts`: `COINGECKO_DEMO_HOST` (`api.coingecko.com`), `CG_PRO_KEY_HEADER` (`x-cg-pro-api-key`),
  `CG_DEMO_KEY_HEADER` (`x-cg-demo-api-key`); `CG_API_KEY_HEADER` stays as an alias of the paid header. `requestJson` refuses with
  `CONFIG` before any fetch: a key header for a host other than its own, more than one key header, and a key query parameter.
  `HttpRequest` gains `readProviderErrorCode?` (on 401/403 read at most 4 KiB of the body for a numeric `status.error_code`) and
  `unreportedErrors?: Array<{ status: 401 | 403; code }>` (attempts matching both the status and the code are not reported to the
  budget gate, so they open no circuit; their budget unit stays spent. Round-2 fix: was `unreportedErrorCodes?`, matched on either
  status). `HttpFailure` gains `providerErrorCode?`. A 401/403 failure detail with a code reads
  `HTTP 401 (CoinGecko error 10002)`; the provider's message is never kept.
- `@sentinel/evidence` `cgplan.ts` (new, exported): `CgPlan` (`'pro'|'demo'`), `CgPlanSetting`, `CG_ENDPOINTS` (root, host and key
  header per plan), `CG_ERROR` (10002 / 10005 / 10010 / 10011), `WRONG_ROOT_CODE`, `otherCgPlan`, `cgSession(...)`, `cgRequest(env,
  session, { route, path, maxBodyBytes, exactNumbers?, timeoutMs? }, calls)` (at most one plan switch per request, on HTTP 401 with
  the wrong-root code only: a 403 with 10010/10011 is a `WRONG_KEY_TYPE` refusal, reported; the retry reserves budget like every
  attempt), `cgFailureNote`, `cgRouteLabel`, types `CgSession`, `CgAuthFailure`, `CgAuthReason`
  (`KEY_REJECTED`|`WRONG_KEY_TYPE`), `CgRefusal` (adds `PLAN_RESTRICTED`), `CgRequest`, `CgResult`.
- `EvidenceDeps.coingecko` gains `plan?: CgPlanSetting` (default `'auto'`: it starts at `baseUrl`'s plan and may switch once per
  request on 10010/10011; pass `'pro'` to keep the old fixed behaviour), `onPlanDetected?(plan)` and `onAuthFailure?(failure)`. `baseUrl` may be either root (`normalizeCgBaseUrl` accepts exactly the two).
- `ProviderCallRecord.route` of CoinGecko REST calls now ends with ` [<host>]` (e.g. `GET /onchain/networks/solana/tokens/{mint}
  [api.coingecko.com]`), like RPC records. Fact routes are unchanged (fact digests unaffected). Field notes for 401/403 name the
  host and the code: `HTTP 401 (CoinGecko error 10002) from pro-api.coingecko.com: CoinGecko API key missing or rejected`; other
  notes are unchanged. A 10005 refusal makes the field ERROR (`endpoint not included in this CoinGecko API plan`).
- Worker `apps/worker/src/cgplan.ts` (new): `CoinGeckoPlan` (effective plan and `source`: `config` | `detected` | `default`;
  detection stored in meta `coingecko_plan_detected`, last key refusal in meta `coingecko_auth_failure` as `{ at, reason, code }`),
  `CgPlanPort`, `DEMO_REST_CAPS` (30 / minute, 300 / day), `effectiveRestCaps`. `EngineContext.cgPlan?: CgPlanPort` (absent: the
  configured plan, `pro` under `auto`).
- `SqlBudget` constructor takes `BudgetCaps | (() => BudgetCaps)`; `caps` is a getter read at every reservation. The SentinelCore
  passes the effective caps (Demo: `min(restRpmCap, 30)`, `min(restDailyCap, 300)`); all shares apply to them. `POST /api/v1/sessions`
  `limits.coingeckoDailyCallsPerClient` / `PerNetwork` follow the effective daily cap.
- `StreamDeps.plan?: () => CgPlan`: under `demo` the stream never connects and the paid key header is never sent.
  `StreamDeps.keyConfirmed?: () => boolean` (default true; round-2 fix, widened in round 3 below): while false the stream opens no
  connection. The SentinelCore passes `CoinGeckoPlan.keyConfirmed(lastRestSuccessAt)`: only a CoinGecko REST success in this Durable
  Object instance confirms it, so after a restart a Demo key is never sent to the stream as the paid key.
  `StreamReason` gains `PLAN_NOT_SUPPORTED` (health `providers.coingeckoWs.reason`, `GET /api/v1/stream/status` `reason`), checked
  after `ACCESS_ENDED` and before `WS_DISABLED`.
- `GET /api/v1/health` `providers.coingeckoRest` gains `plan` (`'pro'|'demo'|null`), `planSource` (`'config'|'detected'|'default'|null`)
  and `reason` (`null` | `NOT_LIVE` | `KILL_SWITCH` | `LIVE_DISABLED` | `NO_API_KEY` | `ACCESS_ENDED` | `KEY_REJECTED` |
  `WRONG_KEY_TYPE` | `CIRCUIT_OPEN`; type `CoingeckoRestReason` in core.ts); `budget.restMinuteCap` / `restDailyCap` report the
  effective caps. The web guard (`apps/web/src/guards.ts`) accepts the new optional fields; the Developers screen shows the plan.
- Test seam: the fake providers (`apps/worker/test/fake-providers.mjs`) serve both CoinGecko hosts, enforce the key header per host
  (`keyPlan` in `/scenario`), and `/calls` returns `{ calls, auth }` (which header reached which host; never the key).
- Round 3 (2026-12-03, behaviour only; no field, route or enum added): `CoinGeckoPlan.keyConfirmed(lastRestSuccessAt)` is the same for
  every `COINGECKO_API_PLAN` (a pinned plan is no longer confirmed by configuration) and is false while the last key refusal
  (`KEY_REJECTED` / `WRONG_KEY_TYPE`, meta `coingecko_auth_failure`) is as new as or newer than the last CoinGecko REST success.
  While it is false `StreamSupervisor.sync()` also closes an open socket and reports `DISCONNECTED`. New `StreamSupervisor.suspend(reason)`
  (close and report `DISCONNECTED`); the SentinelCore calls it as soon as evidence collection reports a key refusal. A socket the
  supervisor has let go no longer turns its own late `close`/`error` event into `DEGRADED` with a reconnect. Health: while REST shows
  `KEY_REJECTED` or `WRONG_KEY_TYPE`, `providers.coingeckoWs` reads `DISCONNECTED` with `reason: null` (watches active).
