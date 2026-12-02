# Evidence ledger

Statuses: PASS / FAIL / BLOCKED / NOT_RUN. Environments: unit, fixture, integration (local workerd), live (real provider from the
build container), hosted (deployed Worker, external check), device. A matrix case is only counted when it executed through the
actual implementation. Raw sponsor responses are never stored in this repo.


## Acceptance gate status (G01–G40)
Status at integration `ed61a2b`, deployed `7039975`. It is updated at every release-relevant change. PARTIAL means part of the gate has
evidence and the named remainder does not. BLOCKED means waiting on a founder action. NOT_RUN means no evidence yet.

| Gate | Status | Evidence / what is missing |
|---|---|---|
| G01 | PASS | standalone repository, new work from 2026-12-02; scope and secret review in the release review at 38f9727 (security and claims dimensions) |
| G02 | PASS | G02 row; docs/RULES_DELTA.md |
| G03 | PARTIAL | the key worked in the original container session (G03, G03b, 12:08Z). **BLOCKED** in the current environment and on the Worker (G03-env: 401; health `coingeckoRest: DISABLED`) |
| G04 | BLOCKED | only the network id was confirmed live (G04a); market lookup needs the key |
| G05 | PASS | G05 (container, 0054bb2), G05-hosted (c608177); public-RPC refusals on hosted are recorded (G05-rpc-refusals) |
| G06 | BLOCKED | two live mints including a long-tail one need market data (key); chain-only runs on JUP, PYUSD and BONK are recorded |
| G07 | PASS | policy (600) and numeric (50) matrices; metrics reproduced deterministically from evidence |
| G08 | PASS | numeric matrix, boundary and hostile tests (packages/policy/test) |
| G09 | PASS | policy and provider-fault matrices; G09-live (PYUSD BLOCK precedence) |
| G10 | BLOCKED | WebSocket implemented and tested against fakes; a live connection needs the key |
| G11 | PARTIAL | degraded/reconnect tested against fakes (apps/worker/test/stream.test.ts); live disconnect evidence BLOCKED on the key |
| G12 | PASS | G12-hosted and G12-expiry (c608177 → e67aabb); re-run at the release commit pending |
| G13 | PASS | G13-hosted (c608177); re-run at the release commit pending |
| G14 | PASS | G-replay-hosted (fd42751) |
| G15 | PARTIAL | revision CAS and supersede are tested (worker and receipt tests); the `watch_race` matrix family is being added (release-review CLAIMS-1) |
| G16 | PARTIAL | real model calls with explanation, model, status and timing PASS (G16-20b, G16-fixed); **tool results BLOCKED** on the key |
| G17 | PASS | agent matrix and prose/injection tests (packages/agent/test) |
| G18 | PASS | G18/G20-hosted (CLI), G36-ui-full (in-browser verifier) |
| G19 | PASS | receipt-mutation matrix (50) and client tests |
| G20 | PASS | environment matrix (50), G18/G20-hosted |
| G21 | PASS | worker integration tests; hosted error-envelope probes in the release review (hosted dimension) |
| G22 | PASS | G22-hosted (e67aabb); re-run at the release commit pending |
| G23 | PARTIAL | auth, quotas and owner scoping hold (release review); quota-bypass findings SECURITY-1/2/3 are being fixed |
| G24 | PASS | provider-fault matrix (50); circuit and budget tests |
| G25 | PARTIAL | G25-persist; the `budget` matrix family is being added |
| G26 | PARTIAL | tree, history, dist and deployed-asset scans clean (release review, 38f9727); final scan at the release commit pending; public repo not created |
| G27 | PASS | injection, XSS and SSRF tested (agent, web and evidence tests; release-review security probes). Dependency audit (AUDIT-1): production 0 known vulnerabilities; dev-only test tooling has 2 high and 4 moderate advisories, none shipped |
| G28 | PASS | environment matrix; G-replay-hosted; release-review isolation probes |
| G29 | PASS | Playwright at desktop and mobile widths (a11y, overflow, focus and contrast tests); hosted UI at 1280 and 360 px (release review) |
| G30 | NOT_RUN | no iPhone hardware test; browser emulation only |
| G31 | PARTIAL | attribution shown with market evidence and in the footer; data-retention documentation is being added (release-review CLAIMS-10) |
| G32 | PARTIAL | public demo with guest sessions and no wallet works; real market data BLOCKED on the key |
| G33 | PARTIAL | documented commands and `.env.example`; CI on the same SHA BLOCKED (no GitHub repository yet) |
| G34 | PARTIAL | 850 of 1,000 matrix cases execute (6 of 9 families); `watch_race`, `authorization` and `budget` (150) are being added |
| G35 | PARTIAL | lane reviews (6 lanes, 2 rounds for web) and the release review are done; release-review fixes are being retested |
| G36 | PARTIAL | G36-ui-full at 7039975 (exact SHA, UI, assessment, in-browser verification, health); monitor and MCP evidence is from older commits and pending re-run |
| G37 | BLOCKED | no public repository yet; RUNBOOK covers deploy and rollback |
| G38 | PASS | no trading, wallet or signing code (package hygiene tests); `ALLOW` wording is not advice |
| G39 | NOT_RUN | video and screenshots are founder steps (docs/VIDEO_SCRIPT.md); screenshots wait for live market data |
| G40 | NOT_RUN | founder submits (docs/SUBMISSION.md) |

## Evidence rows

| ID | UTC | SHA | Environment | Command / procedure | Expected | Actual | Status | Evidence |
|---|---|---|---|---|---|---|---|---|
| G03 | 2026-12-02T12:08:21Z | pre-repo | live | `curl -H "x-cg-pro-api-key: <proxy-injected>" https://pro-api.coingecko.com/api/v3/ping` | 200 | 200 `{"gecko_says":"(V3) To the Moon!"}` | PASS | key injected by the session proxy; value never seen |
| G03b | 2026-12-02T12:08:34Z | pre-repo | live | `GET /api/v3/key` | plan + limits | 500 rpm, 500,000 monthly credits | PASS | docs/PROVIDER_NOTES.md |
| G04a | 2026-12-02T12:08:21Z | pre-repo | live | `GET /onchain/networks` | network id for Solana | `solana` | PASS | docs/PROVIDER_NOTES.md |
| CAL-1 | 2026-12-02T12:10:17Z | pre-repo | live | 7-token latency sample (JUP + first 3 trending + first 3 new pools) | measure | newest-trade age 4.4–166.7 s active, 52,512 s inactive | PASS (measurement) | docs/PROVIDER_NOTES.md |
| G02 | 2026-12-02T12:3xZ | 04c56ae | docs | official listing read + mapped | rules mapped | docs/RULES_DELTA.md | PASS | |
| WS-DOCS | 2026-12-02T12:2xZ | 8dcb219 | docs | CoinGecko WebSocket docs read | URL/auth/envelope/payload | verified, docs/PROVIDER_NOTES.md | PASS | |
| U-contracts | 2026-12-02T12:19Z | 967a029 | unit | `npx vitest run --project unit` | pass | 17/17 | PASS | |
| U-stream | 2026-12-02T12:39Z | see git | unit/fixture | `npx vitest run --project unit` | pass | 23/23 (incl. 6 stream) | PASS | |
| SCAN-0 | 2026-12-02T12:36Z | 8a7e271 | repo | `node scripts/secret-scan.mjs` (+ canary positive control) | 0 findings; canary caught | 0; canary caught (2 rules) | PASS | |
| CAL-2 | 2026-12-02T12:46Z | see git | live | 4 pools × 6 rounds newest-trade age | measure | p50 25.7 s, p90 563 s, 16/24 ≤60 s | PASS (measurement) | docs/PROVIDER_NOTES.md |
| G05a | 2026-12-02T12:50:36Z | see git | live (container) | raw JSON-RPC probe: getGenesisHash/getAccountInfo/getTokenSupply/getTokenLargestAccounts | mainnet + mint layouts | genesis OK; JUP/USDC SPL 82 B, PYUSD Token-2022 866 B; supply OK; largest-accounts 429 | PASS (feasibility; decoder run pending) | docs/PROVIDER_NOTES.md |
| G03-env | 2026-12-02T12:50:11Z | see git | live (container) | pro-api ping after moving to env meku-sentinel | 200 | 401 (key not yet saved on the new environment) | BLOCKED (owner adds network secret) | |
| G05 | 2026-12-02T13:08:46Z | 0054bb2 | live (container) | `NODE_USE_ENV_PROXY=1 SENTINEL_LIVE_TESTS=1 npx vitest run --project unit tests/live/chain.live.test.ts` (real collectMandatoryEvidence + evaluatePolicy) | mainnet genesis; owner, layout, decimals, supply, authorities, extensions, slot | JUP SPL 82 B no authorities slot 476579855; PYUSD Token-2022 866 B, 8 extensions decoded, both authorities | PASS | docs/evidence/live-chain-2026-12-02T1308Z.json |
| G09-live | 2026-12-02T13:08:46Z | 0054bb2 | live (container) | same run | verified BLOCK holds despite missing market data | PYUSD BLOCK (DISALLOWED_EXTENSION: permanent delegate) with pool/price ERROR; JUP REVIEW (coverage 3/7) | PASS | same file |
| DEPLOY-1 | 2026-12-02T13:27Z | b39552b | hosted | relay deploy (manifest-authorized chunks, sandbox hash verification) | bundle hash match, DO migration v1 | deployed, bundle 498d82e0…, migration v1 applied | PASS | scripts/deploy |
| G36a | 2026-12-02T13:27:37Z | b39552b | hosted (external, build container) | `GET /api/v1/health`, `/.well-known/sentinel-keys.json`, headers | buildSha = deployed SHA; public keys only; CSP/HSTS/XFO | buildSha b39552b…; live Ed25519 key live-20261202-O5c5_NNW; CSP/HSTS/XFO present | PASS | |
| G18/G20-hosted | 2026-12-02T13:28:11Z | b39552b | hosted (external) | `node packages/client/src/cli.ts verify --origin <hosted>` on a hosted REVIEW receipt | valid signature/issuer/audience/status; refuse non-ALLOW | REFUSE with only NOT_ALLOW; exit 1 | PASS | |
| RPC-HOSTED | 2026-12-02T13:27:52Z | b39552b | hosted | hosted assessment JUP + PYUSD | live chain evidence from Workers | api.mainnet-beta.solana.com HTTP 403 to Workers egress on all methods → fail-closed REVIEW (0/7); circuit opened | FAIL → fixed (ordered failover, cfbda73) | |
| G25-persist | 2026-12-02T13:33Z | cfbda73 | hosted | redeploy then assess | persisted circuit survives deploy | RPC circuit opened by previous version still enforced after redeploy (CIRCUIT_OPEN, 0 calls) | PASS | |
| G05-hosted | 2026-12-02T13:48:57Z | c608177 | hosted (Cloudflare egress) | POST /api/v1/assessments JUP, PYUSD | mainnet genesis, mint decode, supply cross-check from the hosted runtime | genesis OK (PublicNode); JUP SPL mint slot 476591030; PYUSD Token-2022 slot 476591113; supply cross-check via RPC jsonParsed parser (getTokenSupply refused 403/429 on public endpoints); largest accounts refused (429/403) | PASS (chain) | |
| C5-hosted | 2026-12-02T13:49:13Z | c608177 | hosted | PYUSD assessment | capability model live | PERMANENT_DELEGATE active → BLOCK (no CoinGecko issuer context available: key not yet set); TRANSFER_HOOK/TRANSFER_FEE reported inactive; confidential extensions REVIEW; INFO ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION | PASS | |
| G16-hosted | 2026-12-02T13:44Z/13:48:57Z | ac1e36b/c608177 | hosted (Workers AI binding) | interactive assessment | real model call: plan, tool selection, validated explanation, model/status/timing | gpt-oss-120b PLAN ok 6.9–7.4 s, EXPLAIN ok 5.1–7.4 s; planner chose cg_token_info_crosscheck → refused by server budget gate (OVER_BUDGET, CoinGecko key absent); 6 MODEL sentences digit-free with valid evidence ids | PARTIAL: model call, plan and explanation PASS; tool results BLOCKED (CoinGecko key absent) | |
| PERF-1 | 2026-12-02T13:48–13:49Z | c608177 | hosted | 2 interactive assessments | p95 ≤ 20 s | 17.4 s, 15.6 s (AI ~12–14 s of it). Exceedances in the same period: the MCP transcript at e67aabb recorded 21.3 s for `sentinel_assess` and `sentinel_watch_start` (gpt-oss-120b, since replaced) | MEASUREMENT only (n=2): p95 not established; the 10-attempt sample (`scripts/perf-sample.mjs`) is pending the CoinGecko key | |
| G13-hosted | 2026-12-02T13:50:16Z | c608177 | hosted (external) | GET /api/v1/receipts/rcpt_gKA8…/status 49.6 s after expiry (~80 s after issue; the full receipt id was not recorded) | EXPIRED without any scheduler tick | state EXPIRED (expiresAt 13:49:27.238Z, checkedAt 13:50:16.882Z) | PASS (re-run at the release commit pending) | |
| G12-hosted | 2026-12-02T13:50:17Z–13:52:22Z | c608177 | hosted | POST /api/v1/watches (JUP, 600 s), then one GET after 2 min, no client connected | autonomous rechecks, ≥2 UTC observations, monotonic revisions, supersede | 5 assessments at 13:50:35/50:57/51:20/51:50/52:20Z, revisions 1→5, RECEIPT_SUPERSEDED for each older receipt | PASS | events seq 1–15 |
| G22-hosted | 2026-12-02T14:01:32Z–14:02:26Z | e67aabb | hosted (external, official client) | `node scripts/mcp-client-transcript.mjs` with `@modelcontextprotocol/client@2.4.0`, legacy era (negotiated 2025-11-25) and auto/modern era (negotiated 2026-07-28) | initialize, tools/list, assess, receipt verify, watch start/status/stop, verify after stop refused | both eras `ok: true`. After stop, verification refuses with STATUS_NOT_CURRENT | PASS | docs/evidence/mcp-hosted-2026-12-02T1401Z-legacy.json, …1402Z-modern.json |
| G12-expiry | 2026-12-02T13:50:17Z–14:00:43Z | c608177 → e67aabb (3 redeploys during the watch) | hosted | the same 600 s JUP watch (wch_fbRs…), no client connected, read at 14:00:42Z | autonomous rechecks survive deploys; at expiry the current receipt is revoked | 20 rechecks, revisions 1→20, every older receipt SUPERSEDED. At 14:00:17.658Z: RECEIPT_REVOKED(WATCH_EXPIRED) + WATCH_EXPIRED. Status of rcpt__59-… at 14:00:43Z: `REVOKED`, `revokedReason: WATCH_EXPIRED` | PASS | events seq 1–62 |
| G16-timeout | 2026-12-02T14:15:26Z | f8026a0 | hosted (Workers AI binding) | interactive assessment, PYUSD | AI either completes or reports honestly | gpt-oss-120b `PLAN TIMEOUT 8,838 ms`, `EXPLAIN TIMEOUT 9,000 ms`. Trace status TIMEOUT, server sentences only. Decision unaffected (BLOCK, verified PermanentDelegate without issuer context) | PASS (honest degradation) → model revised | docs/AI_PROVIDER.md "Choice" |
| AI-latency | 2026-12-02T14:16Z–14:20Z | n/a | Cloudflare REST `ai/run`, identical captured request bodies | PLAN + EXPLAIN latency per model | fit the 9 s per-call cap | 120b: PLAN 10,273 ms, EXPLAIN 11,943 ms. 20b: PLAN 3,018–3,444 ms, EXPLAIN 2,088–3,473 ms. 20b needs the explicit JSON shape (1 of 2 PLAN outputs malformed) | PASS (measurement) | docs/AI_PROVIDER.md |
| G16-20b-first | 2026-12-02T14:24:06Z | c902c41 | hosted (Workers AI binding) | first interactive assessment after the switch, JUP | AI completes or reports honestly | gpt-oss-20b `PLAN TIMEOUT 8,850 ms` (once), EXPLAIN ok 3,018 ms. Three consecutive WORKERS_AI failures (2 earlier 120b timeouts + this one) opened the 30 s circuit, so the next request (PYUSD, 14:24) was `BUDGET_EXHAUSTED` with server sentences only | PASS (honest degradation); latency outlier recorded | |
| G16-20b | 2026-12-02T14:32:07Z / 14:32:16Z | fd42751 | hosted (Workers AI binding) | interactive assessments, JUP and PYUSD | real AI plan + validated explanation inside the 20 s target | gpt-oss-20b PLAN ok 2,668 / 2,166 ms, EXPLAIN ok 2,592 / 2,344 ms. Planner chose `cg_token_info_crosscheck` (budget-denied: CoinGecko key absent). MODEL sentences validated. End-to-end 10.97 s / 8.76 s | PASS | |
| G36-ui | 2026-12-02T14:14Z | f8026a0 | hosted (external) | `GET /`, `/app.js` | full web UI (no slice fallback), security headers, official attribution | 200 text/html with CSP `default-src 'self'` … `frame-ancestors 'none'`, HSTS, nosniff, DENY, no-referrer. "On-chain data provided by GeckoTerminal · Powered by CoinGecko API" present. Capability panel in app.js. Manifest `sliceFallbacks: []` | PASS | |
| G05-rpc-refusals | 2026-12-02T14:32:07Z | fd42751 | hosted (Cloudflare egress) | assessment call records, which now name the endpoint host | chain evidence, or fail closed with the reason recorded | PublicNode genesis 200 but getAccountInfo/getTokenSupply 429 and getTokenLargestAccounts 403. OnFinality genesis 429 (×3), Omnia 429 (×3), Solana Foundation 403. Decision REVIEW (JUP, coverage 1/7). PYUSD still BLOCK: its mint decoded on the first attempt (verified BLOCK holds) | PASS (fail-closed) / chain coverage BLOCKED on a keyed RPC | docs/FOUNDER_STEPS.md B2 |
| G-replay-hosted | 2026-12-02T14:34:31Z–14:34:46Z | fd42751 | hosted (external) | `POST /api/v1/replay/watches {scenario: baseline-pass}` → `GET` replay status → live CLI verify on the replay receipt → `POST …/inject {change: LOWER_RESERVE}` → replay status | REPLAY ALLOW with a separate key and issuer; live verifier refuses it; an adverse change revokes it | replay ALLOW, kid `replay-20261202-…`, issuer `<origin>/replay`. Live CLI: REFUSE [UNKNOWN_KID, WRONG_ISSUER, NOT_LIVE, STATUS_UNAVAILABLE]. Inject → revision 2 BLOCK (RESERVE_BELOW_MINIMUM). Old receipt `REVOKED`, `revokedReason: ADVERSE_RECHECK`. Watch then stopped | PASS | synthetic fixtures (REPLAY_FIXTURE), labeled REPLAY |
| G-sse-hosted | 2026-12-02T14:35:06Z–14:36:33Z | fd42751 | hosted (external) | `POST /api/v1/watches` (JUP, 120 s), then `curl -N …/watches/:id/events` (Authorization header, 75 s), then `DELETE` | live `text/event-stream` delivery of autonomous rechecks with ids, keepalives, supersede chain | `: connected 14:35:19Z`, keepalives every 16 s. Events 75–84 (WATCH_STARTED; 3× ASSESSMENT_ISSUED / NO_CHANGE / RECEIPT_SUPERSEDED). Rechecks at 14:35:41Z and 14:36:11Z arrived while the stream was connected. Revisions 3→5 continue the same principal\|intent subject. Watch STOPPED afterwards | PASS | chain evidence REVIEW (public RPC refusals, see G05-rpc-refusals) |
| G16-timeouts-2 | 2026-12-02T15:41:15Z–15:46:13Z | 678e28b | hosted (Workers AI binding) | 3 interactive assessments (BONK, PYUSD, JUP) | AI completes or reports honestly | PLAN `TIMEOUT` 8,500 / 8,596 / 8,935 ms on all three; EXPLAIN ok 2,728 / 3,597 ms, one EXPLAIN `TIMEOUT` 9,000 ms. Decisions unaffected | PASS (honest degradation) → investigated | docs/AI_PROVIDER.md "Runaway hidden reasoning" |
| AI-runaway | 2026-12-02T15:44Z–15:50Z | n/a | Cloudflare REST `ai/run`, real captured bodies | identical PLAN/EXPLAIN bodies, repeated | find the cause of the timeouts | Fixture PLAN 3.0–3.9 s (6/6). PYUSD EXPLAIN 2.3–3.4 s (4/4). Real no-pool PLAN: 3.5 s, 3.2 s, then **14.9 s, `finish_reason: length` at 1,900 tokens, no content** (runaway reasoning over unusable pool tools) | PASS (root cause found) | |
| G16-fixed | 2026-12-02T15:59:53Z–16:00:17Z | 2856890 | hosted (Workers AI binding) | 3 interactive assessments (BONK, PYUSD, JUP) after the fixes (satisfiable tools only, PLAN skipped when none, 800-token cap, repair attempts, 4 s hedge) | AI inside the 20 s target | EXPLAIN ok 2,246 / 3,510 / 2,896 ms; end to end 5.99 / 7.52 / 6.73 s. PLAN skipped with `NO_USABLE_TOOL_NOTE` (no CoinGecko access). 3 budget units, no hedge needed | PASS | chain coverage still limited by public RPC refusals (JUP 0/7 at 16:00:17Z) |
| G36-ui-full | 2026-12-02T16:19:50Z | 7039975 | hosted (external Chromium via Playwright) | open `#/`, `#/watch`, `#/lab`, `#/developers`; Assess JUP $250 through the UI; Verify receipt in the browser | full UI with SRI-checked lazy chunks; honest decision; in-browser verifier refuses a non-ALLOW | all 4 screens render with no console errors; every static file fetched exactly once (app.js/app.css/index.html `no-cache`); decision REVIEW after 7.4 s, coverage 3/7, AI OK (gpt-oss-20b, PLAN skipped with `NO_USABLE_TOOL_NOTE`); browser consumer REFUSE [NOT_ALLOW] with schema/alg/environment/keyset/issuer checks PASS | PASS | screenshots in the session scratchpad (not committed) |
| AUDIT-1 | 2026-12-02T17:09Z | ed61a2b | build container | `pnpm audit --prod`; `pnpm audit --json` | no known vulnerabilities in shipped dependencies | `--prod`: "No known vulnerabilities found". Full tree: high `bigint-buffer` and moderate `uuid`/`stream-json` ×3 via `@solana/spl-token` (devDependency used only to cross-check the mint decoder in tests); high `ws` via `miniflare` (test runner). None are in the Worker bundle or the web assets | PASS (documented) | |
