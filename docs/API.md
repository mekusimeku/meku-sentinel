# SENTINEL REST / SSE / MCP API — v1 (normative)

Base URL: the deployment origin (e.g. `https://meku-sentinel.mekusi-team.workers.dev`). JSON only (`Content-Type: application/json`),
request bodies <= 8 KiB, unknown fields rejected. Auth: `Authorization: Bearer <sessionToken>` (never in query strings).
Errors: `{"error":{"code","message","requestId","retryable"}}` with 400/401/403/404/405/409/413/415/429(+Retry-After)/503. No stack traces.
The SSE routes use the same envelope for their errors. A 405 carries an `Allow` header listing the path's methods.
Every response carries `x-request-id`, `cache-control: no-store` for dynamic data, and security headers (CSP, nosniff, frame-ancestors 'none').
Methods: every REST `GET` route also answers `HEAD` (same status and headers, no body), except the SSE event streams. `OPTIONS` on
any REST path answers `204` with `Allow` and no CORS headers: the API is same-origin only, so cross-origin preflights fail by design.
`/mcp` keeps its own transport rules (POST only; anything else is 405 with `Allow: POST`).

## Sessions (bounded guest demo principal)
`POST /api/v1/sessions` with no body or body exactly `{}` (any field -> 400; a non-JSON body -> 415; chunked bodies are read too)
-> 201 `{ sessionToken, expiresAt, limits: { assessmentsPerHour, maxActiveWatches, maxWatchSec, sessionTtlSec,
maxActiveWatchesPerClient, aiDailyUnitsPerClient, coingeckoDailyCallsPerClient, maxActiveWatchesPerNetwork, aiDailyUnitsPerNetwork,
coingeckoDailyCallsPerNetwork, assessmentsPerHourPerClient, assessmentsPerHourPerNetwork } }` (the `...PerNetwork` fields and
`assessmentsPerHourPerClient` are additive).
Opaque random token, stored only as SHA-256; TTL 60 min. No signup and no account data.
Creation limits per hour (fixed windows, all-or-nothing, 429 with `Retry-After` = seconds to the next window): 12 per client
(one IPv6 /64, or one IPv4 address), 60 per client network (one IPv6 /48, or one IPv4 /24), 600 in total.
Client addresses: the Worker passes `cf-connecting-ip` to the Durable Object, which keeps only keyed hashes of the client bucket
and of its network (HMAC-SHA-256 under a random pepper that is replaced every UTC day). SENTINEL never stores the raw address and
its code never logs it; note that Cloudflare Workers Logs (`observability` in wrangler.jsonc) may record request metadata, including
headers, for that service's own retention period. The hashes are kept with the session until the first hourly purge 24 h after the
session expires (so for at most about 25 h), with a watch's owner record only while the watch is active (deleted in the transaction
that stops or expires it), and in rate-limit and share counters until the first purge after their window (an hour, a minute or a UTC
day) has ended (within an hour of its end).
A "client" in the limits below is that bucket (one IPv6 /64, or one IPv4 address), across all of its sessions; a "network" is
every client of one IPv6 /48 or IPv4 /24 together, so many /64s of one allocation count as one network.

## Health
`GET /api/v1/health` -> `{ service, status: 'ok'|'degraded', buildSha, environment: 'live', time, liveEnabled, killSwitch, accessEndsAt,
  policy: { id, version, hash }, ai: { state, provider, model, lastSuccessAt }, providers: { coingeckoRest, coingeckoWs, solanaRpc } each { state: 'UNKNOWN'|'OK'|'DEGRADED'|'DOWN'|'DISABLED', lastSuccessAt },
  budget: { restMinuteUsed, restMinuteCap, restDailyUsed, restDailyCap, aiDailyUnitsUsed, aiDailyUnitsCap, wsDailyMessages, wsDailyMessagesCap }, watches: { active, max },
  retention: { state: 'PENDING'|'OK'|'FAILING', retentionDays, consecutiveFailures, lastPurgeAt, nextPurgeAt },
  storage: { state: 'OK'|'HIGH'|'FULL', usedPercent, lab: { state: 'OK'|'HIGH'|'FULL'|'UNKNOWN', usedPercent } } }`
Coarse timestamps only; no keys, internal paths or raw provider errors. `retention` (additive) reports the automatic data-retention
purge of this environment: `FAILING` while its latest attempts failed (they retry with backoff; docs/RUNBOOK.md "Data retention").
`storage` (additive) reports the live storage guard: `FULL` while the live Durable Object's storage is at or above its guard (4 GB by
default), so new assessments and watch starts get 503 `BUDGET_EXHAUSTED` until the retention purge frees space; `HIGH` from 80 %;
`usedPercent` is the share of the guard in 10 % steps (no byte counts, so it says nothing about any one session's activity). `status`
is `degraded` while it is `FULL`. `storage.lab` (additive) reports the Challenge Lab's own guard the same way (a separate Durable
Object, 1 GB by default): `FULL` there means Challenge Lab starts and injections get 503 `BUDGET_EXHAUSTED`; it does not change
`status`, and it reads `UNKNOWN` with `usedPercent: null` if the Lab object did not answer.
`providers.coingeckoWs` also carries `reason` (additive): why the WebSocket may not run, or `null` while it may (its `state` is then
`CONNECTED`, `CONNECTING`, `DEGRADED` while reconnecting, or `DISCONNECTED` when no watch needs it; also `DISCONNECTED` after a
Durable Object start until CoinGecko REST has accepted the key, normally one recheck, 30 s, and while `providers.coingeckoRest.reason`
is `KEY_REJECTED` or `WRONG_KEY_TYPE`, for every `COINGECKO_API_PLAN`). Values: `KILL_SWITCH`,
`LIVE_DISABLED` (`SENTINEL_LIVE_ENABLED` is not `true`), `NO_API_KEY`, `ACCESS_ENDED`, `PLAN_NOT_SUPPORTED` (the CoinGecko plan in
use is Demo, which has no WebSocket access; additive 2026-12-03), `WS_DISABLED` (operator switch
`COINGECKO_WS_ENABLED`), `DAILY_MESSAGE_BUDGET_SPENT` (the day's `wsDailyMessagesCap` messages are used; the stream reopens after the
UTC day rolls over) and `NOT_LIVE`. A non-null `reason` always comes with `state: 'DISABLED'`.
`providers.coingeckoRest` also carries (additive, 2026-12-03): `plan` (`'pro'` = any paid plan, root `pro-api.coingecko.com`;
`'demo'` = Demo, root `api.coingecko.com`; `null` without a key), `planSource` (`'config'` = fixed by `COINGECKO_API_PLAN`,
`'detected'` = learned from CoinGecko's wrong-root error code under `auto` and stored, `'default'` = `auto` before any detection;
`null` without a key) and `reason`: `null` when nothing is known to be wrong, else `NOT_LIVE`, `KILL_SWITCH`, `LIVE_DISABLED`,
`NO_API_KEY`, `ACCESS_ENDED`, `KEY_REJECTED` (CoinGecko refused the key, e.g. error 10002), `WRONG_KEY_TYPE` (the key belongs to the
other plan while `COINGECKO_API_PLAN` fixes the plan: 10010 / 10011) or `CIRCUIT_OPEN` (paused after rate limiting or repeated
failures). The two key reasons stay until the next successful CoinGecko call. `budget.restMinuteCap` and `budget.restDailyCap` are the
caps in force for the plan in use (under Demo at most 30 and 300). The key and CoinGecko's error messages never appear.
`GET /api/v1/ready` -> 200 `{ ready: true, status, reasons: [] }` when the live service accepts assessments and may call providers
(`SENTINEL_LIVE_ENABLED=true` and the kill switch off); otherwise 503 `{ ready: false, status, reasons: ['KILL_SWITCH' | 'LIVE_DISABLED'] }`
with `Retry-After`. Degraded or disabled providers do not make it unready (they yield REVIEW, a valid answer); `status` reports them.
`GET /api/v1/stream/status` (no auth) -> `{ stream: { state, connectedAt, lastMessageAt, lastObservationAt, messagesReceived, observations,
subscriptions, reconnectAttempts, nextReconnectAt, lastError, handshake: { connectionEstablished, welcome, subscriptionConfirmed,
tokensAcknowledged }, observedMessageKinds, reason } }` (CoinGecko WebSocket diagnostics; `lastError` is server-generated text). `state`
is the same value as health `providers.coingeckoWs.state` and every live `WatchState.stream`: `DISABLED` whenever the stream may not
run (no key, live disabled, kill switch, access ended, a Demo plan, operator switch, or the day's message budget spent); `reason` (additive) is the
same value as health `providers.coingeckoWs.reason`.

## Policy and demo catalog
`GET /api/v1/policies/demo-conservative-v1` -> `{ config: PolicyConfig, hash }`
`GET /api/v1/demo/mints` -> `{ mints: [{ mint, label, selection }] }` curated exact addresses (selection = how it was chosen from live data).
No auth. The live long-tail sample is cached for 15 min and refreshed single-flight: at most one CoinGecko call per refresh, however many
requests arrive; while it runs, every other request gets the previous (stale) list, or only the liquid reference when nothing is cached.

## Assessments
`POST /api/v1/assessments` (auth) body = `Intent` (contracts/intent schema). `requestId` is the idempotency key, scoped to the session:
same requestId + same normalized intent -> 200 with the stored assessment (`idempotent-replay: true` header); different intent -> 409.
This also holds while the first request is still running: a concurrent duplicate (e.g. a client retry after a timeout) waits for it and
gets the same assessment with 200, so one requestId never yields two assessments, receipts or quota units.
-> 201 `{ assessment: Assessment }`. Data gaps are returned as REVIEW assessments (not errors). 503 only when no safe envelope can be produced
(e.g. kill switch, budget exhausted before any evidence).
Limits per hour (fixed windows, all-or-nothing, a watch start counts as one): 30 per session, 60 per client (all of its sessions) and
120 per network (all clients of one IPv6 /48 or IPv4 /24); above any of them -> 429 `QUOTA_EXCEEDED` with `Retry-After: 600`. A
refused request consumes nothing; an idempotent replay of an earlier `requestId` is not a new assessment and is always answered.
The network's 120 also count the early re-checks that CoinGecko WebSocket price moves pull forward for its watches (see Watches), at
most 60 of them an hour, so its interactive assessments always keep at least 60.
Storage guard: while this environment's Durable Object storage is at its guard (`storage.state: FULL` in health) -> 503
`BUDGET_EXHAUSTED` with `Retry-After: 3600` (release review SECURITY-MISSED; docs/RUNBOOK.md "Abuse limits").
`GET /api/v1/assessments/:assessmentId` (auth, owner only; others get 404) -> `{ assessment }`.
`assessment.providerCalls[].outcome` names the real cause of a call that was not made: `DISABLED` (provider switched off or not
configured: no CoinGecko key, live calls disabled, kill switch, access ended), `CIRCUIT_OPEN`, or `BUDGET_DENIED` (minute/daily
cap exhausted). The jsonParsed supply cross-check is recorded as `RPC getAccountInfo(jsonParsed) [host]`.
Subject ordering: the session's live assessments and watches of one intent share a subject (`subject.revision`); every Challenge Lab
watch has a subject of its own (see Replay below). Its current decision is
ordered by evidence time, not commit time: an assessment whose evidence is older than the current decision's (e.g. it awaited the
model while a watch re-check committed) collects the mandatory evidence again before signing (the AI trace note says so) instead of
superseding newer evidence; a second such race in one request gives `409 CONFLICT` (retryable).
Kill switch (Admin below; response `{ live: { killSwitch, revoked } }`, live environment only): turning it on revokes, in the same
transaction, **every** current unexpired ALLOW receipt (interactive assessments included, not only watch receipts) and every active
watch's current receipt (`revokedReason: KILL_SWITCH`, `RECEIPT_REVOKED` on the watches). While it is on no ALLOW can be committed: an
assessment already in flight re-reads the conditions before signing and the commit itself refuses an ALLOW, so it signs REVIEW (release
review CORRECTNESS-1). Receipts revoked by it stay revoked when it is turned off.

## Watches (autonomous monitoring)
`POST /api/v1/watches` (auth) body `{ intent: Intent, durationSec?: 60..3600 (default 900) }` -> 201 `{ watch: WatchState, assessment: Assessment }`.
Limits (429 `QUOTA_EXCEEDED`): per session 2 active, per client 3 active (all of its sessions), per network 3 active (all clients of
one /48 or /24; 4 before the final-review follow-up, which bounds one network's stored re-checks), global
10 active. A start uses one unit of the hourly assessment limits (session, client and network; see
Assessments), and only when it is accepted: capacity is checked first, in the same transaction, so a start refused for capacity
spends nothing. At the storage guard a start gets 503 `BUDGET_EXHAUSTED`; watches already running keep their re-checks. Rechecks: every 30 s
(dedup per mint), a CoinGecko WebSocket price move of at least 0.25 % triggers an earlier recheck (never sooner than 15 s after the
watch's previous one, `RECHECK_TRIGGERED`), and expiry is enforced logically at read time. Each such early recheck stores one more
assessment, so it uses one unit of the hourly assessment limit of the watch owner's network, and only while fewer than 60 of that
network's 120 are used this hour; otherwise the price move pulls nothing (no event) and the watch keeps its 30 s schedule.
Budget shares: provider and AI calls made for a client (its assessments, watch starts and its watches' rechecks) may use at most 20 % of
the daily Workers AI cap and of the daily CoinGecko REST cap, and at most half of the CoinGecko REST per-minute cap; all clients of one
network together may use at most 35 % of each of those daily caps and 75 % of the REST per-minute cap. The last 20 % of each daily cap
is kept for clients that have used less than 4 AI units / 15 CoinGecko calls that day. A spent share (the client's or its network's)
degrades honestly: the calls are recorded as `BUDGET_DENIED`, the AI trace says `BUDGET_EXHAUSTED`, and the deterministic decision is
REVIEW (never ALLOW) when required evidence could not be collected. Other clients and networks are unaffected.
`GET /api/v1/watches/:watchId` (auth, owner) -> `{ watch, currentReceipt: SignedReceipt | null, events: WatchEvent[] (last 25) }`
A watch reports its subject's latest receipt: `watch.currentReceiptId` names it whatever its state, `watch.currentReceiptState`
(`CURRENT | SUPERSEDED | REVOKED | EXPIRED | null`, same rule as the receipt status route) gives its read-time state, and
`watch.currentDecision` / `currentReceipt` are non-null only while the watch is `ACTIVE` and that receipt is `CURRENT`. A receipt revoked
by the kill switch, an adverse re-check or a stop, or one that expired (e.g. while re-checks fail), is never presented as current.
Any commit on the subject (this watch's re-check, an interactive assessment of the same intent, another watch of it) becomes the watch's
current receipt and is announced on every ACTIVE watch of the subject: `ASSESSMENT_ISSUED`, then `DECISION_CHANGED` or `NO_CHANGE`,
then `RECEIPT_REVOKED` / `RECEIPT_SUPERSEDED` for the previous receipt; the first two carry `origin: THIS_WATCH | OTHER_WATCH | INTERACTIVE`
(only `THIS_WATCH` advances `checks`). Challenge Lab (replay) watches never share a subject, so they only ever announce their own
commits (`THIS_WATCH`; see Replay below). Stopping a watch revokes the subject's current receipt; the subject's other active watches get
`RECEIPT_REVOKED` with `byWatchId`. The same holds for a receipt that a re-check of the watch committed after the stop (the re-check was
already in flight): it is revoked at once (`WATCH_STOPPED`), the stopped watch gets `RECEIPT_REVOKED` with reason
`STOPPED_DURING_RECHECK`, and the other active watches get `RECEIPT_REVOKED` with `byWatchId`.
`DECISION_CHANGED` data: `{ from, to, reasons, direction: STRICTER | LESS_STRICT, basis: EVIDENCE_CHANGED | EVIDENCE_UNAVAILABLE, note, origin }`.
`basis: EVIDENCE_UNAVAILABLE` means the new decision is a REVIEW with incomplete coverage: e.g. a BLOCK followed by such a REVIEW
was **not re-verified** (the note says so); it is not a clearance, and REVIEW still bars autonomous action.
`DELETE /api/v1/watches/:watchId` (auth, owner) -> 200 `{ watch }`; stops monitoring, revokes the current receipt, idempotent.
WebSocket budget: the stream counts every price message against a daily cap (20,000 per UTC day). Once the day's budget is spent the
stream closes and stays closed (no reconnects; `stream` reads `DISABLED`, and health / stream status give `reason:
DAILY_MESSAGE_BUDGET_SPENT`; watches keep their `STREAM_DEGRADED` reason) until the next UTC day; re-checks continue every 30 s over REST.
`GET /api/v1/watches/:watchId/events` (auth, owner) -> `text/event-stream`. Each event: `id: <seq>`, `event: <WatchEventType>`, `data: <WatchEvent JSON>`.
Resume with the `Last-Event-ID` header or `?after=<seq>` (events with a greater seq follow; when both are sent the header wins).
Keepalive comment every 15 s; connection TTL 300 s; if the requested seq is older than the
retained window the server sends `event: reset` and the client must re-fetch `GET /watches/:id`. Disconnecting does not stop the watch.
Unknown, foreign or malformed watch ids -> 404 with the REST error envelope and `cache-control: no-store`. No `HEAD`.
Open streams are limited per environment (live and Challenge Lab count separately), over all of a session's watches: 2 per session
and 4 per client (keyed IPv6 /64 or IPv4 address, across all of its sessions); one more -> 429 `QUOTA_EXCEEDED` with
`Retry-After: 30` and the REST error envelope. A stream's slot is freed as soon as it ends (TTL, server restart), its client
disconnects or a write to it fails (release review SECURITY-3).
Browsers use `fetch()` streaming (so the Authorization header is sent), not `EventSource`.

## Receipts
`GET /api/v1/receipts/:receiptId/status` -> `ReceiptStatus` (no-store). The receiptId (128-bit random) is the capability; unknown ids -> 404.
`state` is CURRENT only if not revoked, not superseded, not expired at `checkedAt`. `policyCurrent` false => consumers refuse with POLICY_NO_LONGER_CURRENT.
`payloadHash` (additive) = lowercase hex SHA-256 of the UTF-8 RFC 8785 JCS of the signed payload SENTINEL stored for this receipt id. It
binds the status to the exact payload (intentHash, evidenceDigest, audience, ...): consumers (`@sentinel/client`, the in-browser
verifier, MCP `sentinel_receipt_verify`) refuse with STATUS_NOT_CURRENT when it differs from the receipt they hold, so a receipt
re-signed under a genuine receipt id (e.g. with a stolen key, for another intent) never verifies. Every status this Worker serves carries it.
A status that omits it (an older issuer) gives no payload binding; `null` or anything other than 64 lowercase hex is malformed
(STATUS_UNAVAILABLE) in `@sentinel/client` and in the in-browser verifier alike.
**Breaking change of the status contract (payloadHash).** Although the field is additive in the type, `@sentinel/client` parses the
status strictly (exact key set) and treats any unknown field as STATUS_UNAVAILABLE. A `@sentinel/client` build (library or CLI) made
before `payloadHash` was introduced therefore refuses every receipt of a Worker that sends it, with STATUS_UNAVAILABLE. That fails
closed (never a proceed), but nothing verifies until the consumer is rebuilt from the current sources. No `@sentinel/client` has been
published, and the other consumers move with the Worker: the hosted pages ship their own verifier with the same deployment, the hosted
MCP `sentinel_receipt_verify` uses the client bundled into the Worker, and the stdio bridge delegates verification to the hosted
`/mcp`. An in-browser verifier page from before the change ignores the field (its status guard is not exact), so it keeps working
without the binding. Rule from here on: `ReceiptStatus` is a closed contract for strict consumers; a new field is a breaking change
and ships either together with a client release or behind an explicit opt-in request parameter.
Receipts and their status are deleted with the other assessment data after 7 days (Challenge Lab: 1 day; see Data retention); an
unknown id is 404, which
consumers treat as STATUS_UNAVAILABLE (refuse).
`GET /.well-known/sentinel-keys.json` -> live `KeySet` (public keys only; `cache-control: public, max-age=60`). Replay keys:
`GET /replay/.well-known/sentinel-keys.json`. A rotated-out key stays listed as `retiring` (valid for a 1 h overlap); see docs/RUNBOOK.md.
`GET /.well-known/sentinel-verifier.json` -> `{ issuer, audience, policyHash, keysetPath, maxTtlSec }`: the live verification
configuration consumers pin (`maxTtlSec` 60 is the verifier's TTL ceiling; SENTINEL itself issues receipts of at most 30 s).

## Replay / Challenge Lab (environment = replay; separate Durable Object, storage, signing key, issuer path, UI banner)
`POST /api/v1/replay/watches` (auth) body `{ scenario: 'baseline-pass' }` -> 201 `{ watch, assessment }` built from synthetic fixtures (REPLAY_FIXTURE facts).
Every Lab watch is its own subject (revision chain starting at 1, its own receipts), although all Lab watches assess the same fixed
replay intent: each has its own synthetic world, so a re-check, injection or stop of one Lab watch never supersedes, revokes or is
announced on another Lab watch of the same session (release review DELTA-1).
Capacity: the Challenge Lab has its own watch capacity (separate Durable Object), which live watches can never consume: 40 active in
total, 8 per network, 4 per client, 2 per session, 900 s each; starts per hour: 60 per session, 120 per client, 240 per network
(all-or-nothing; a start refused for capacity does not count). Replay spends no provider or AI budget. The Lab has its own storage
guard (1 GB by default; health `storage.lab`): at it, Lab starts and injections get 503 `BUDGET_EXHAUSTED`. A Lab watch's background
re-check that does not change its decision stores only a compact record of its assessment (Lab assessment bodies are not served by any
route).
`POST /api/v1/replay/watches/:id/inject` (auth, owner) body `{ change: 'LOWER_RESERVE' | 'REMOVE_PRICE' | 'STALE_PRICE' | 'DIVERGE_PRICE' | 'RESTORE' }`
-> 200 `{ watch, assessment, previousReceiptStatus }` (old receipt is superseded/revoked; new revision issued).
Each injection signs and stores one assessment, so injections are limited per hour, all-or-nothing (a refused injection counts
nowhere and changes nothing): 60 per session, 120 per client (keyed IPv6 /64 or IPv4 address, across all of its sessions) and 240 per
network (keyed IPv6 /48 or IPv4 /24); above any of them -> 429 `QUOTA_EXCEEDED` with `Retry-After: 600` (release review SECURITY-2).
Reading, stopping and the watch's own re-checks are not limited by it.
`GET /api/v1/replay/watches/:id`, `DELETE /api/v1/replay/watches/:id`, `GET /api/v1/replay/receipts/:id/status` mirror the live routes.
Replay receipts have `environment: "replay"`, issuer `<origin>/replay`, kid prefix `replay-`; live verifiers must refuse them.

## Admin
`POST /api/v1/admin/kill-switch` body `{ enabled: boolean }` with `Authorization: Bearer <SENTINEL_ADMIN_TOKEN>` (server secret; if unset, admin is disabled).
The admin token may be any 24..512 printable ASCII characters without spaces (0x21-0x7E, e.g. `openssl rand -base64 32` or `openssl rand -hex 32`);
both sides are compared as SHA-256 digests in constant time. A secret outside that charset disables admin (403), like an unset one.
Kill switch forces REVIEW (`KILL_SWITCH_ACTIVE`), stops provider calls and revokes current watch receipts.

## Deploy staging relay (operator tooling, not an application API)
`PUT /__stage/<sha256 hex>` (body: one chunk of the build; header `x-stage-token`: the per-deploy token) -> 204 only when the token
matches the unexpired record `{ hashes, until, token }` that an authenticated Cloudflare API call wrote beforehand, the hash is on
its list and the body hashes to the path; otherwise 404 (no or malformed token, checked before any storage read; no current record,
or one without a token; unlisted hash), 403 (wrong token), 400 (body does not match) or 413 (above 64 KiB). The record, or its
absence, is cached per isolate for 30 s, and a chunk stored less than 23 h ago is not written again (release review SECURITY-6; its
KV copy lives 24 h, so an older one is written again and outlives the deploy that needs it). It stores
content-addressed chunks of `dist/worker.js` for the hash-verified deploy path (docs/RUNBOOK.md). It cannot change the running Worker.

## Data retention
Stored only in the Durable Objects' private SQLite storage, and deleted automatically by the Durable Object alarm (purge at most
hourly, so deletion happens within 1 h of the limit):
- assessments (including their CoinGecko- and RPC-derived evidence facts), receipts and their status, idempotency records, finished
  watches and their events: 7 days after creation / expiry / end; in the Challenge Lab (replay Durable Object, synthetic data
  only) 1 day;
- CoinGecko WebSocket last-price rows (diagnostics only): 1 day;
- guest sessions and their keyed client and network hashes: 24 h after the session expired;
- a watch's owner record (its copy of those keyed hashes, used only for the active-watch limits, the owner's budget shares and the
  network's hourly count of WebSocket-pulled re-checks):
  when the watch stops or expires, in the same transaction;
- rate-limit and per-client / per-network share counters: when their window has ended.
A purge that fails (e.g. a storage error) is retried with backoff (5 min, doubling, at most hourly); it never delays watch expiry or
re-checks, which run first in every scheduler pass.
Global budget counters, circuit breakers, provider health, signing keys (public halves, plus the private half of the active key) and
configuration hold no personal or provider data and are kept.

## MCP (Streamable HTTP)
`POST /mcp` JSON-RPC 2.0. Legacy era: `initialize` (protocol versions 2025-03-26, 2025-06-18, 2025-11-25; negotiated),
`notifications/initialized`, `ping`, `tools/list`, `tools/call`. Modern era (2026-07-28): no handshake; each request carries the
`params._meta` envelope, and `server/discover` describes the server. Era rules, headers and error codes: docs/MCP.md. `GET /mcp` -> 405. Tools (same auth as REST via the Authorization header):
`sentinel_assess`, `sentinel_get_assessment`, `sentinel_watch_start`, `sentinel_watch_status`, `sentinel_watch_stop`, `sentinel_receipt_verify`.
No signing or trading tool exists. Results include `structuredContent` plus a text summary and provider provenance.
A stdio MCP server built on the official `@modelcontextprotocol/server` SDK (`packages/mcp-stdio`) bridges to this REST API for local agents.
