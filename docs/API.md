# SENTINEL REST / SSE / MCP API — v1 (normative)

Base URL: the deployment origin (e.g. `https://meku-sentinel.mekusi-team.workers.dev`). JSON only (`Content-Type: application/json`),
request bodies <= 8 KiB, unknown fields rejected. Auth: `Authorization: Bearer <sessionToken>` (never in query strings).
Errors: `{"error":{"code","message","requestId","retryable"}}` with 400/401/403/404/405/409/413/415/429(+Retry-After)/503. No stack traces.
Every response carries `x-request-id`, `cache-control: no-store` for dynamic data, and security headers (CSP, nosniff, frame-ancestors 'none').

## Sessions (bounded guest demo principal)
`POST /api/v1/sessions` body `{}` -> 201 `{ sessionToken, expiresAt, limits: { assessmentsPerHour, maxActiveWatches, maxWatchSec } }`
Opaque random token, stored only as SHA-256; TTL 60 min; per-IP (hashed) creation rate limit. No signup, no PII.

## Health
`GET /api/v1/health` -> `{ service, status: 'ok'|'degraded', buildSha, environment: 'live', time, liveEnabled, accessEndsAt,
  policy: { id, version, hash }, ai: { state, provider, model, lastSuccessAt }, providers: { coingeckoRest, coingeckoWs, solanaRpc } each { state: 'UNKNOWN'|'OK'|'DEGRADED'|'DOWN'|'DISABLED', lastSuccessAt },
  budget: { restMinuteUsed, restMinuteCap, restDailyUsed, restDailyCap, aiDailyUnitsUsed, aiDailyUnitsCap }, watches: { active, max } }`
Coarse timestamps only; no keys, internal paths or raw provider errors. `GET /api/v1/ready` -> 200/503 readiness.

## Policy and demo catalog
`GET /api/v1/policies/demo-conservative-v1` -> `{ config: PolicyConfig, hash }`
`GET /api/v1/demo/mints` -> `{ mints: [{ mint, label, selection }] }` curated exact addresses (selection = how it was chosen from live data).

## Assessments
`POST /api/v1/assessments` (auth) body = `Intent` (contracts/intent schema). `requestId` is the idempotency key, scoped to the session:
same requestId + same normalized intent -> 200 with the stored assessment (`idempotent-replay: true` header); different intent -> 409.
This also holds while the first request is still running: a concurrent duplicate (e.g. a client retry after a timeout) waits for it and
gets the same assessment with 200, so one requestId never yields two assessments, receipts or quota units.
-> 201 `{ assessment: Assessment }`. Data gaps are returned as REVIEW assessments (not errors). 503 only when no safe envelope can be produced
(e.g. kill switch, budget exhausted before any evidence).
`GET /api/v1/assessments/:assessmentId` (auth, owner only; others get 404) -> `{ assessment }`.
`assessment.providerCalls[].outcome` names the real cause of a call that was not made: `DISABLED` (provider switched off or not
configured: no CoinGecko key, live calls disabled, kill switch, access ended), `CIRCUIT_OPEN`, or `BUDGET_DENIED` (minute/daily
cap exhausted). The jsonParsed supply cross-check is recorded as `RPC getAccountInfo(jsonParsed) [host]`.
Subject ordering: the session's assessments and watches of one intent share a subject (`subject.revision`). Its current decision is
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
Limits: per session 2 active, global 10 active. Rechecks: every 30 s (dedup per mint), CoinGecko WebSocket price updates trigger an
earlier recheck (debounced per mint), and expiry is enforced logically at read time.
`GET /api/v1/watches/:watchId` (auth, owner) -> `{ watch, currentReceipt: SignedReceipt | null, events: WatchEvent[] (last 25) }`
A watch reports its subject's latest receipt: `watch.currentReceiptId` names it whatever its state, `watch.currentReceiptState`
(`CURRENT | SUPERSEDED | REVOKED | EXPIRED | null`, same rule as the receipt status route) gives its read-time state, and
`watch.currentDecision` / `currentReceipt` are non-null only while the watch is `ACTIVE` and that receipt is `CURRENT`. A receipt revoked
by the kill switch, an adverse re-check or a stop, or one that expired (e.g. while re-checks fail), is never presented as current.
Any commit on the subject (this watch's re-check, an interactive assessment of the same intent, another watch of it) becomes the watch's
current receipt and is announced on every ACTIVE watch of the subject: `ASSESSMENT_ISSUED`, then `DECISION_CHANGED` or `NO_CHANGE`,
then `RECEIPT_REVOKED` / `RECEIPT_SUPERSEDED` for the previous receipt; the first two carry `origin: THIS_WATCH | OTHER_WATCH | INTERACTIVE`
(only `THIS_WATCH` advances `checks`). Stopping a watch revokes the subject's current receipt; the subject's other active watches get
`RECEIPT_REVOKED` with `byWatchId`.
`DECISION_CHANGED` data: `{ from, to, reasons, direction: STRICTER | LESS_STRICT, basis: EVIDENCE_CHANGED | EVIDENCE_UNAVAILABLE, note, origin }`.
`basis: EVIDENCE_UNAVAILABLE` means the new decision is a REVIEW with incomplete coverage: e.g. a BLOCK followed by such a REVIEW
was **not re-verified** (the note says so); it is not a clearance, and REVIEW still bars autonomous action.
`DELETE /api/v1/watches/:watchId` (auth, owner) -> 200 `{ watch }`; stops monitoring, revokes the current receipt, idempotent.
WebSocket budget: the stream counts every price message against a daily cap (20,000 per UTC day). Once the day's budget is spent the
stream closes and stays closed (no reconnects, `stream` is not `CONNECTED`, watches keep their `STREAM_DEGRADED` reason) until the next
UTC day; re-checks continue every 30 s over REST.
`GET /api/v1/watches/:watchId/events` (auth, owner) -> `text/event-stream`. Each event: `id: <seq>`, `event: <WatchEventType>`, `data: <WatchEvent JSON>`.
Resume with `Last-Event-ID` header (or `?after=<seq>`). Keepalive comment every 15 s; connection TTL 300 s; if the requested seq is older than the
retained window the server sends `event: reset` and the client must re-fetch `GET /watches/:id`. Disconnecting does not stop the watch.
Browsers use `fetch()` streaming (so the Authorization header is sent), not `EventSource`.

## Receipts
`GET /api/v1/receipts/:receiptId/status` -> `ReceiptStatus` (no-store). The receiptId (128-bit random) is the capability; unknown ids -> 404.
`state` is CURRENT only if not revoked, not superseded, not expired at `checkedAt`. `policyCurrent` false => consumers refuse with POLICY_NO_LONGER_CURRENT.
`GET /.well-known/sentinel-keys.json` -> live `KeySet` (public keys only). Replay keys: `GET /replay/.well-known/sentinel-keys.json`.

## Replay / Challenge Lab (environment = replay; separate Durable Object, storage, signing key, issuer path, UI banner)
`POST /api/v1/replay/watches` (auth) body `{ scenario: 'baseline-pass' }` -> 201 `{ watch, assessment }` built from synthetic fixtures (REPLAY_FIXTURE facts).
`POST /api/v1/replay/watches/:id/inject` (auth, owner) body `{ change: 'LOWER_RESERVE' | 'REMOVE_PRICE' | 'STALE_PRICE' | 'DIVERGE_PRICE' | 'RESTORE' }`
-> 200 `{ watch, assessment, previousReceiptStatus }` (old receipt is superseded/revoked; new revision issued).
`GET /api/v1/replay/watches/:id`, `DELETE /api/v1/replay/watches/:id`, `GET /api/v1/replay/receipts/:id/status` mirror the live routes.
Replay receipts have `environment: "replay"`, issuer `<origin>/replay`, kid prefix `replay-`; live verifiers must refuse them.

## Admin
`POST /api/v1/admin/kill-switch` body `{ enabled: boolean }` with `Authorization: Bearer <SENTINEL_ADMIN_TOKEN>` (server secret; if unset, admin is disabled).
Kill switch forces REVIEW (`KILL_SWITCH_ACTIVE`), stops provider calls and revokes current watch receipts.

## MCP (Streamable HTTP)
`POST /mcp` JSON-RPC 2.0. Supports `initialize` (protocol versions 2025-03-26, 2025-06-18, 2025-11-25; negotiated), `notifications/initialized`,
`ping`, `tools/list`, `tools/call`. `GET /mcp` -> 405. Tools (same auth as REST via the Authorization header):
`sentinel_assess`, `sentinel_get_assessment`, `sentinel_watch_start`, `sentinel_watch_status`, `sentinel_watch_stop`, `sentinel_receipt_verify`.
No signing or trading tool exists. Results include `structuredContent` plus a text summary and provider provenance.
A stdio MCP server built on the official `@modelcontextprotocol/server` SDK (`packages/mcp-stdio`) bridges to this REST API for local agents.
