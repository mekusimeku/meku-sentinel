# MEKU SI · SENTINEL

**The machine that says NO.** A live, evidence-backed decision firewall for AI agents on Solana.

> Before an AI spends, it should know what it is doing.

An AI agent states a **hypothetical** intent, for example "acquire Solana mint X for $250". SENTINEL then:

1. **Identifies** the exact mint.
2. **Gathers** **CoinGecko** onchain market evidence and **Solana mainnet** mint evidence.
3. **Challenges** the evidence with a bounded AI planner that chooses extra read-only checks (CoinGecko-backed tools).
4. **Applies** a published, deterministic policy.
5. **Returns** a short-lived, **Ed25519-signed receipt**: `ALLOW`, `REVIEW` or `BLOCK`. Every number in it links to the evidence behind it.
6. **Keeps watching** through scheduled rechecks in a Cloudflare Durable Object, plus CoinGecko WebSocket price triggers (paid CoinGecko plan).
7. **Revokes** the receipt when the evidence turns adverse, goes stale, or the watch stops.

An independent verifier refuses to act on anything that is not a current, valid, live `ALLOW`.

SENTINEL never executes trades, holds keys, connects wallets, signs transactions or moves funds. `ALLOW` means only *"passes this
configured policy at this instant"*. It is not financial advice, not a guarantee of executable liquidity, and not a spending permission.

> **Current hosted state (read this first).** The hosted Worker runs release `5bd7683` with the CoinGecko API key installed
> (paid plan): live CoinGecko onchain market data, WebSocket price triggers during watches, holder data, AI PLAN with read-only
> tools, and AI EXPLAIN. Solana reads go to the founder's keyed Helius mainnet endpoint first, with public endpoints as ordered
> fallbacks; health read `ok` at 14:01:33Z right after the deploy (ledger DEPLOY-5bd7683) and `degraded` after the 14:04:13Z
> quickstart assessment (solanaRpc DEGRADED because the last Solana RPC call had failed; QUICKSTART-5bd7683). This is the
> documented limitation HEALTH-561271e: it clears on the next successful Solana RPC call (at `561271e`, `degraded` at 12:09:49Z
> with no circuit open, then `ok` again at 12:25Z: HEALTH-561271e, QUICKSTART-e5c2b02), so health can flip between the two (see
> the Deployed commit row below). When evidence is missing, stale or conflicting,
> SENTINEL fails closed (`REVIEW`, with reasons) and never guesses. Workers AI runs under a small daily cap with per-client shares;
> when a share is used up, the decision still comes from the policy and only server sentences are shown. `GET /api/v1/health` shows
> each provider's state. The canonical URL and receipt issuer is `https://meku-sentinel.mekusi-team.workers.dev`. A forward from
> `sentinel.meku.farm`, set up by the founder, has not been verified yet (ledger DOMAIN-bb1329f, DOMAIN-561271e); use the workers.dev URL.

| | |
|---|---|
| Live app | https://meku-sentinel.mekusi-team.workers.dev |
| Repository | https://github.com/mekusimeku/meku-sentinel |
| Deployed commit | `5bd7683d815daa1547022da2f0c1998be59a71e0` (DEPLOY-5bd7683). Check: `curl -s https://meku-sentinel.mekusi-team.workers.dev/api/v1/health \| jq '{buildSha, status}'` (the UI footer shows the first 12 characters). `status` can read `degraded` between assessments when the last Solana RPC call failed (HEALTH-561271e, QUICKSTART-5bd7683). `main` can be ahead with documentation and evidence commits; `git diff --stat 5bd7683 HEAD -- apps packages` prints nothing |
| Track | Long Tail: AI Agents with CoinGecko Data (CoinGecko × Superteam, Solana) |
| New work | Repository created 2026-12-02. Every commit is new hackathon work (`git log`); no MEKU SI history or code is included |
| Evidence | [docs/EVIDENCE_LEDGER.md](docs/EVIDENCE_LEDGER.md): the dated, commit-pinned evidence behind each verified claim, and the status of every acceptance gate (PASS / PARTIAL / BLOCKED / NOT_RUN) |

## 30-second quickstart (hosted)
Needs `curl` and `jq`; the verification step also needs a clone of this repository and Node.js >= 22.18 (no `pnpm install`). Run
both blocks from the clone's root, back to back: a receipt lives at most 30 s. The files go to a temporary directory, so the clone
stays clean for `pnpm test:all` (a run with untracked files counts as dirty).
```bash
BASE=https://meku-sentinel.mekusi-team.workers.dev
Q=$(mktemp -d)   # quickstart output stays outside the clone
TOKEN=$(curl -s -X POST $BASE/api/v1/sessions -H 'content-type: application/json' -d '{}' | jq -r .sessionToken)   # guest session, no signup
curl -s -X POST $BASE/api/v1/assessments -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"chain":"solana","mint":"JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN","side":"ACQUIRE","usdNotional":"250","policyId":"demo-conservative-v1","requestId":"demo_req_0001"}' \
  > $Q/assessment.json
jq '.assessment | {decision, coverage, reasons: [.reasons[].code], ai: .agent.status, receipt: .receipt.payload.receiptId}' $Q/assessment.json
jq '.assessment.receipt' $Q/assessment.json > $Q/receipt.json
jq '.assessment.intent' $Q/assessment.json > $Q/intent.json
POLICY_HASH=$(curl -s $BASE/api/v1/policies/demo-conservative-v1 | jq -r .hash)
```
Then verify the receipt independently, within its 30 s lifetime (exit code 0 = proceed, 1 = refuse, 2 = usage or environment error):
```bash
node packages/client/src/cli.ts verify --receipt $Q/receipt.json --intent $Q/intent.json --origin $BASE \
  --policy-hash "$POLICY_HASH" --max-ttl-sec 30   # Node >= 22.18
```
SENTINEL issues receipts valid for at most 30 s. `--max-ttl-sec` is the verifier's own bound on a receipt's lifetime: the CLI defaults
to 300 s and the hosted verifier info advertises 60 s, so pin 30 if you want to accept only what SENTINEL actually issues.

Expect exit 1 most of the time: a `REVIEW` or `BLOCK` receipt is refused with `NOT_ALLOW`, and one older than 30 s with `EXPIRED`
(at `5bd7683`: JUP `REVIEW`, coverage 6/7, exit 1 `NOT_ALLOW`; QUICKSTART-5bd7683).
Exit 0 means a current live `ALLOW` (JUP sometimes gets one: HC-561271e, QUICKSTART-e5c2b02).

## What works today (actual, not planned)
The Evidence column names the test suite and the hosted ledger rows, with the commit they were observed at. The release commit
`5bd7683` is `561271e` plus one CSS line in `apps/web`; `apps/worker`, `packages/` and the tests are identical, so rows marked
`561271e` remain the hosted evidence for the Worker and the evidence pipeline, and rows marked `5bd7683` re-verify the tests, the
deploy and the web UI at the release commit. The others are earlier evidence that was not repeated at `561271e` or `5bd7683`.

| Capability | Where it lives | Evidence |
|---|---|---|
| Exact-mint evidence collection: CoinGecko onchain REST plus Solana RPC, with budgets, retries, size caps and a host allowlist | `packages/evidence` | unit, fixture and provider-fault matrix. Live chain reads (G05, container and hosted; on the keyed Helius endpoint at `561271e`, LIVE-MARKET-561271e, OVERLAP-561271e, and at `5bd7683`, QUICKSTART-5bd7683; earlier HELIUS-bb1329f). Live CoinGecko market runs on hosted: JUP and a long-tail mint picked live (ledger LIVE-MARKET-561271e; earlier LIVE-MARKET-bb1329f, LIVE-MARKET-9144faa) |
| Own SPL Token / Token-2022 mint decoder with TLV extensions | `packages/evidence/src/mint-decoder.ts` | cross-checked against `@solana/spl-token`; live PYUSD (8 extensions) |
| Deterministic policy kernel, exact bigint rationals, no floats | `packages/policy` | 600-case policy matrix and 50-case numeric matrix; independent review applied |
| Explainable, context-aware Token-2022 capability model (administrative authority ≠ allegation) | `packages/policy/src/capabilities.ts`, [docs/TOKEN_CAPABILITIES.md](docs/TOKEN_CAPABILITIES.md) | unit and property tests; live PYUSD |
| AI agent: Workers AI plans read-only challenge tools and writes cited, digit-free explanations. It can never upgrade a decision | `packages/agent`, [docs/AI_PROVIDER.md](docs/AI_PROVIDER.md) | agent matrix. Hosted `gpt-oss-20b` with the key: PLAN 1.6 s choosing 2 read-only tools that returned OK, EXPLAIN 2.0 s with 5 validated model sentences (ledger G16-KEY, HC-bc19d7f; observed at bc19d7f. `packages/agent` is identical at `561271e` and `5bd7683`; not re-run at `561271e` because the build machine's daily Workers AI share was used up: `BUDGET_DENIED`, the quota working) |
| Ed25519 receipts over RFC 8785 JCS, revision compare-and-swap, SUPERSEDED / REVOKED / EXPIRED status at read time | `packages/receipts`, `apps/worker/src/store.ts` | receipt matrix; hosted expiry and supersede/revoke at `561271e` (HC-561271e) |
| Independent verifier (library + CLI) that fails closed | `packages/client` | environment matrix; hosted CLI and in-browser verifier at `5bd7683` (QUICKSTART-5bd7683, UI-5bd7683) and `561271e` (HC-561271e, G36-561271e) |
| Autonomous monitoring: Durable Object alarms, rechecks every 30 s, supersede and revoke, SSE | `apps/worker/src/core.ts` | hosted at `561271e`: 6 assessments per watch (the start and 5 rechecks), an adverse-recheck revocation, SSE resume, revocation at expiry (HC-561271e); a CoinGecko WebSocket-triggered recheck at 9144faa, stream code unchanged at `5bd7683` (WS-LIVE-9144faa); 10-minute watch across 3 redeploys (G12-expiry) |
| Challenge Lab (REPLAY, synthetic, separate keys / issuer / storage) | `/api/v1/replay/*`, UI "Challenge Lab" | hosted at `5bd7683` (UI-5bd7683) and `561271e` (HC-561271e H7, G36-561271e): injected change revokes the ALLOW; live verifier refuses replay receipts |
| MCP server: hosted Streamable HTTP (2025-03-26, 2025-06-18, 2025-11-25 and 2026-07-28) + local stdio bridge | `apps/worker/src/mcp`, `packages/mcp-stdio`, [docs/MCP.md](docs/MCP.md) | official `@modelcontextprotocol/client` 2.4.0 against hosted, both eras, at `561271e` (G22-561271e) |
| Judge-facing web UI (no framework, strict CSP, text-node DOM only, SRI on every script and stylesheet) | `apps/web` | 52 Playwright tests at `5bd7683`, on GitHub Actions and locally with the runner's font (CI-5bd7683, TESTS-5bd7683), and web unit tests; hosted UI check 11/11 at `5bd7683` (UI-5bd7683; earlier G36-561271e) |

## How the AI agent works (and what it cannot do)
- **PLAN.** The model sees the evidence summary, the provisional policy result and a catalog of read-only tools (price cross-check
  on another eligible pool, CoinGecko token-info authority cross-check, hourly OHLCV context, pool activity). It picks at most 6 calls.
  The server validates every call: names, arguments, eligible pools, duplicates and budget. Results become new facts and, at most,
  *findings* that can only **downgrade** a decision (ALLOW → REVIEW). The policy is re-evaluated at signing time, and a guard
  rejects any upgrade.
- **EXPLAIN.** The model writes at most 6 plain-English sentences, each citing evidence ids. Sentences that contain digits, advice
  words, unknown ids or another decision word are rejected. Every number shown is written by the server, never by the model.
- **Bounded.** A 20 s interactive budget from the start of the assessment, with 5 s of extra time for EXPLAIN. One bounded repair
  attempt is allowed per phase for an empty or malformed output. A slow call gets one budget-gated hedged duplicate after 4 s. PLAN is
  skipped when no tool could run. The daily cap is 50 model requests, ≤ ~7,850 Neurons a day even in the pessimistic worst case. The trace
  records every model call, tool, rejection, timing and model id, and the UI and API show it.
- **Honest degradation.** If the model times out, is over budget or returns invalid output, the deterministic decision stands, the
  trace says so, and only server sentences are shown.

## How CoinGecko API is used
Server-side only. The key is read from the Worker secret `COINGECKO_API_KEY` (installed on the hosted Worker). It never reaches the browser, logs, call records, health output or this repo.
Both key types are supported. The paid key is verified live on hosted (plan `pro`; ledger G03, LIVE-MARKET-561271e,
HC-561271e, DEPLOY-5bd7683). The Demo path is tested offline only, against simulated CoinGecko answers (`tests/unit/cg-plan.test.ts`,
`apps/worker/test/coingecko-plan.integration.test.ts`, `packages/evidence/test/cgplan.test.ts`); no live run with a Demo key is
recorded.

| Key | REST root | Key header | WebSocket |
|---|---|---|---|
| Paid plan (Analyst and other paid plans) | `https://pro-api.coingecko.com/api/v3` | `x-cg-pro-api-key` | yes |
| Demo (free) | `https://api.coingecko.com/api/v3` | `x-cg-demo-api-key` | no (paid plans only) |

The optional plain variable `COINGECKO_API_PLAN` (`auto`, the default, `pro` or `demo`) selects the plan. Under `auto` SENTINEL starts
at the paid root and, if CoinGecko answers that the key is a Demo key (HTTP 401, error 10011), switches to the Demo root once, stores
that, and retries the same call once through the same budget gate (and symmetrically for 10010). Each header is sent only to its own
host, never both, never in a URL. `GET /api/v1/health` shows `providers.coingeckoRest.plan`, `planSource` and `reason`. Details,
error codes and sampled latencies (measured from the build container with the key) are in [docs/PROVIDER_NOTES.md](docs/PROVIDER_NOTES.md).
| Endpoint / channel | Used for |
|---|---|
| `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` | token identity and candidate pools. Only pools against recognized counterparts (WSOL, USDC, USDT) that traded in the last hour are eligible. The largest reported reserve among them is primary, the next is the cross-check, and excluded pools are counted in facts |
| `GET /onchain/networks/solana/pools/{pool}/trades` | timestamped price of the exact mint in the selected pool and in a second pool (cross-check) |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?include_empty_intervals=true` | 5-minute return (volatility guard, informational) |
| `GET /onchain/networks/solana/tokens/{mint}/info` | issuer context (listed, GeckoTerminal-verified, honeypot flag) and top-20 holder distribution (beta) |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour` | AI tool `ohlcv_context_1h` (context only) |
| `GET /onchain/networks/solana/trending_pools` | demo catalog: one long-tail sample selected by a fixed, outcome-blind rule |
| WebSocket `OnchainSimpleTokenPrice` (`wss://stream.coingecko.com/v1`) | price updates for watched mints trigger early rechecks (paid plan only; under Demo the stream stays off with reason `PLAN_NOT_SUPPORTED` and watches use scheduled rechecks; it opens only after CoinGecko REST has accepted the key since the Worker last started and stays closed while REST reports the key refused, so a Demo or refused key is never sent to it). Live on hosted: subscription confirmed and a price update triggered an early recheck (ledger WS-LIVE-9144faa, G10). Loss and backoff are tested against fakes (G11 PARTIAL) |

Budgets: 60 REST calls per minute and 5,000 per day on a paid plan, clamped to 30 per minute and 300 per day under Demo (Demo allows
100 calls per minute and 10,000 credits per month, so this keeps a hosted demo inside the month). Background work is capped at 80 %, and
per-client and per-network shares are taken of the caps in force. WebSocket messages are accounted at 0.1 credit each. A key refusal
(401/403, for example error 10002) opens a 10-minute circuit; the one-time plan switch and an endpoint outside the plan (10005) do not.
No refusal ever produces `ALLOW`: the affected evidence becomes `ERROR`. Attribution
("On-chain data provided by GeckoTerminal · Powered by CoinGecko API") appears with the market evidence in each result, with GeckoTerminal
pool links, and in the page footer.

## How Solana is used
Mainnet only, read-only, with no wallets and no transactions.
- `getGenesisHash` must equal mainnet (`5eykt4Us…`) before any data is read from an endpoint.
- `getAccountInfo` (base64): SENTINEL decodes the SPL Token / Token-2022 mint itself, including authorities and TLV extensions (transfer fee,
  transfer hook, permanent delegate, default-frozen, non-transferable, pausable, confidential transfers, and more).
- `getTokenSupply`, or the RPC node's own `jsonParsed` parser as a fallback, cross-checks supply and decimals.
- `getTokenLargestAccounts` gives top-20 **account** concentration (accounts, not owners).

Slots are recorded. Endpoints are tried in order per method, and each must prove mainnet first. Call records name the endpoint host,
never the URL or a key.

## Policy (demo-conservative-v1, hash `3fb6309a…ebf3`)
| Rule | Threshold |
|---|---|
| Notional cap | $10,000 |
| Minimum pool reserve | $50,000 |
| Exposure (notional / reported reserve) | ≤ 0.005 |
| Two-pool price divergence | ≤ 0.05 |
| Price age | ≤ 60 s |
| Market snapshot age | ≤ 60 s |
| RPC evidence age | ≤ 90 s |
| Top-20 account share | ≤ 0.75 |
| \|5 min return\| | ≤ 0.15 |
| Receipt TTL | ≤ 30 s |

Missing, stale, invalid or future-dated required evidence is never `ALLOW`. A verified `BLOCK` still wins when other data is missing. Rationale
and live calibration: [docs/POLICY_CALIBRATION.md](docs/POLICY_CALIBRATION.md). Full config: `GET /api/v1/policies/demo-conservative-v1`.

## MCP
```bash
# hosted Streamable HTTP: use $TOKEN from the quickstart; guest sessions expire after 60 min, then create a new one and re-add
claude mcp add --transport http meku-sentinel https://meku-sentinel.mekusi-team.workers.dev/mcp --header "Authorization: Bearer <SESSION_TOKEN>"
# local stdio bridge (after pnpm install; creates and renews its own guest session)
pnpm --filter @sentinel/mcp-stdio build && claude mcp add --transport stdio meku-sentinel-stdio -- node "$PWD/packages/mcp-stdio/dist/server.mjs"
```
Tools: `sentinel_assess`, `sentinel_get_assessment`, `sentinel_receipt_verify`, `sentinel_watch_start`, `sentinel_watch_status`, `sentinel_watch_stop` (see [docs/MCP.md](docs/MCP.md)).

## Run locally
Prerequisites: Node.js >= 22.18 (`engines`; the tests run TypeScript directly), pnpm 10.28.0 (`corepack enable` picks it from
`packageManager`), and a full git clone, not `--depth 1` (`pnpm scan:secrets` reads the whole history). `pnpm check` runs typecheck,
test:all, test:ui, build and scan:secrets in order.
```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test:all     # unit + 1,000-case verification matrix (9 families) + integration + workerd + web unit; synthetic providers, no network;
                  # ends with `node scripts/matrix-total.mjs`, which must print 1000/1000 (commit first: a run
                  # started with uncommitted changes counts only with --allow-dirty, for local iteration)
pnpm exec playwright install chromium   # once per machine; on Linux: pnpm exec playwright install --with-deps chromium
pnpm test:ui      # strict web build + Playwright (Chromium)
pnpm build        # dist/worker.js + deploy manifest (git SHA, bundle and chunk hashes)
pnpm scan:secrets # tree, history, dist
```
`.env.example` lists every variable the Worker reads: secrets left blank, non-secret defaults shown. Live provider tests are opt-in
and need your own key: `SENTINEL_LIVE_TESTS=1 COINGECKO_API_KEY=<your key> npx vitest run --project unit
packages/evidence/test/live.coingecko.test.ts tests/live/chain.live.test.ts` (`COINGECKO_API_PLAN=demo` pins a Demo key; the default
`auto` detects the key type).

## Screenshots and video
- Screenshots of the hosted app, taken by `scripts/hosted-ui-check.mjs` at release `9144faa`, are in [docs/screenshots](docs/screenshots).
  The web app code is unchanged at `561271e`, and `5bd7683` changes only how long unbroken tokens wrap in AI-trace sentences, so they
  remain representative. Their captions name the hosted state at capture (release `9144faa`, CoinGecko key installed).
- Demo video (≤ 3 min): recorded by the team from [docs/VIDEO_SCRIPT.md](docs/VIDEO_SCRIPT.md); the link is added here when published.

## Limitations (read before relying on it)
- Some WebSocket behaviour is tested only against fakes. Live, the stream connects, triggers rechecks and closes when the last watch ends.
  A provider-side drop and the bounded reconnect backoff were not observed live (G11 PARTIAL).
- Hosted chain evidence depends on RPC access. The keyed Helius endpoint answers all four chain methods; the public fallbacks often
  refuse data methods from Cloudflare's shared egress (429/403). For JUP, `getTokenLargestAccounts` is slow on Helius: in
  OVERLAP-561271e it took 4,254 and 5,261 ms and twice reached its 6 s limit (one attempt, no retry). Helius sometimes answers it
  with JSON-RPC error -32603 instead (RPC-32603-561271e). That field is then `ERROR` and CoinGecko top-20 holder data stands in
  (`CONCENTRATION_FROM_HOLDERS`; HC-561271e, LIVE-MARKET-561271e, RPC-32603-561271e). If neither source is available, SENTINEL
  fails closed (`REVIEW`, with reasons) instead of guessing.
- Failures of `getTokenLargestAccounts` are recorded in provider health (a JSON-RPC error such as -32603 arrives as HTTP 200 and
  counts there as a transport success) but never count toward the shared Solana RPC circuit, so
  slow top-accounts reads, even from overlapping assessments, cannot cut off the other Solana reads (fixed in `561271e`,
  PREPUB-364e976). Live, three JUP assessments sent at once had two top-accounts timeouts and 0 `CIRCUIT_OPEN` (OVERLAP-561271e).
  The case of three overlapping timeouts is covered by `tests/unit/rpc-heavy-circuit.test.ts`, not by a live run.
- Reserve, price and holder data are provider observations, not proof of executable liquidity or market truth. Exposure is not price impact.
- Both prices come from one provider family (CoinGecko onchain). Whenever both prices are present, the result states this as `SINGLE_PROVIDER_FAMILY`.
- Revocation reaches verifiers only when they check status. SENTINEL issues receipts valid for at most 30 s, and the verifier accepts
  status no more than 5 s old.
- The demo guest sessions, quotas and caps are sized for judging, not for production traffic.
- Maintenance note (low): at exactly 320 px with a wide default font (DejaVu Sans), the live long-tail line on the home screen (the
  mint address and the hint naming the CoinGecko trending-pools path) overflows by 10 px; none at 340 or 360 px, and none at 320 px
  with Inter (UI-320-5bd7683). Not fixed in this release.

## Architecture and security
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) · [docs/API.md](docs/API.md) ·
[docs/INTERFACES.md](docs/INTERFACES.md) · [docs/RUNBOOK.md](docs/RUNBOOK.md) (deploy, rollback, kill switch)

## Release status
Release `5bd7683` (`5bd7683d815daa1547022da2f0c1998be59a71e0`), deployed through the hash-verified relay on 2026-12-03 at
13:58:19Z (Worker version 24) and verified on the hosted app: health at 14:01:33Z `buildSha` 5bd7683, status `ok`, secrets kept
(DEPLOY-5bd7683; details in [STATUS.md](STATUS.md) and [docs/EVIDENCE_LEDGER.md](docs/EVIDENCE_LEDGER.md)). The release tag
`v1.0.0` must target `5bd7683` and is not on GitHub yet: the build session cannot push tags (TAG-561271e), so the founder creates it
in GitHub Releases (docs/FOUNDER_STEPS.md C.5).
`5bd7683` is `561271e` plus one CSS line in `apps/web/src/assessment.css` (`.sentence` gets `overflow-wrap: anywhere`, so AI-trace
sentences wrap long unbroken tokens); `apps/worker`, `packages/`, the tests and `.github` are identical to `561271e`. The only other
files changed since `561271e` outside the documentation are `.env.example` (comments and example values for two existing
storage-guard settings, 30f3f53) and the evidence script `scripts/live-market-sample.mjs` (new `--parallel` option, b209596). Later commits on `main` change only documentation and evidence files; `apps/` and `packages/` at `main` HEAD are
identical to `5bd7683`. History: `9144faa` (previous release) → `bb1329f` (first Helius fix) → `561271e` (overlapping-assessment
fix) → `5bd7683` (UI wrap fix found by the first CI run). Since `9144faa`, the shipped code changes only in Solana evidence
collection (`packages/evidence`), the Worker's budget gate (`apps/worker/src/budget.ts`, with its type in `packages/contracts`) and
that CSS line; outside the shipped code, the provider-fault matrix test was updated, `tests/unit/rpc-heavy-circuit.test.ts` was
added, and two evidence scripts (`scripts/live-market-sample.mjs`, `scripts/ws-live-evidence.mjs`) were added. The `*-561271e`
hosted rows remain the evidence for the Worker and the evidence pipeline, whose code is identical at `5bd7683`; the `bb1329f` and
`9144faa` ledger rows remain valid history.
- Fixed in this release: the Helius defect, in two steps (`bb1329f`, `561271e`), and the AI-trace wrap (`5bd7683`, see CI below).
  In the first runs on the keyed Helius endpoint (at `9144faa`), JUP's `getTokenLargestAccounts`
  often took longer than the 3.5 s failover cap. The cap and its timeout retries made three consecutive failures and opened the shared
  Solana RPC circuit for 30 s, so the next assessments got `CIRCUIT_OPEN` (`REVIEW`, coverage 3/7). Fail-safe, but release-blocking
  (HELIUS-9144faa). `bb1329f` gave that method one attempt of up to 6 s per endpoint with no retry after a timeout, which fixed the
  sequential case (HELIUS-bb1329f, HC-bb1329f). The pre-publication review then found that three overlapping assessments whose
  top-accounts reads all time out still opened the circuit (PREPUB-364e976). In `561271e`, failures of that method are still recorded
  in provider health but never count toward the circuit, and CoinGecko holder data covers the missing field (policy C2). Re-verified:
  `tests/unit/rpc-heavy-circuit.test.ts` (three overlapping timeouts with the real collector and budget); on hosted, three JUP
  assessments sent at once and the whole 150 s watch, 0 `CIRCUIT_OPEN` (OVERLAP-561271e, HC-561271e).
- From a fresh clone at `5bd7683`, with the runner's default font (DejaVu Sans) forced: typecheck, test:all, test:ui, build and
  secret scan all exit 0; 75 test files pass (2 skipped), 2,398 tests pass (4 opt-in live tests skipped); the 1,000-case
  verification matrix 1000/1000 (9/9 families); Playwright 52/52 (also with the container's default font); build manifest `gitSha`
  5bd7683, dirty false (TESTS-5bd7683). The deployed bundle is that build, verified chunk by chunk before upload (DEPLOY-5bd7683).
  Earlier, at `561271e`: 2,398 tests, matrix 1000/1000 from one run (run 02de530d), Playwright 52/52, secret scan 0 findings over
  304 tree files, 2,201 history objects and dist (TESTS-561271e); the deployed script was scanned too: 0 matches
  (SCAN-DEPLOYED-561271e).
- Hosted at `5bd7683`: external browser check 11/11 (UI-5bd7683); the README quickstart gave JUP `REVIEW` (coverage 6/7) and CLI
  exit 1 `NOT_ALLOW`, fail-closed as designed, with health `degraded` afterwards (QUICKSTART-5bd7683; the documented limitation
  HEALTH-561271e); rollback drill `561271e` ↔ `5bd7683` 9/9 in a local workerd environment (ROLLBACK-5bd7683). The Worker and the
  evidence pipeline, identical at `5bd7683`, were verified on hosted at `561271e`: API battery 22/22, official MCP client in both
  protocol eras, external browser check 11/11, live CoinGecko market runs (JUP `REVIEW`; a long-tail mint picked live `BLOCK`,
  reserve $36,312.15 below the minimum), rollback drill 9/9 in a local workerd environment (HC-561271e, G22-561271e, G36-561271e,
  LIVE-MARKET-561271e, ROLLBACK-561271e). The live WebSocket run is from `9144faa` (WS-LIVE-9144faa) and the AI tool run from
  `bc19d7f` (G16-KEY); the stream and agent code are unchanged at `5bd7683`.
- CI: GitHub Actions `ci` passes every step at `5bd7683`
  ([run 47120307899](https://github.com/mekusimeku/meku-sentinel/actions/runs/47120307899)): install, typecheck, test:all (2,398
  tests passed, 4 opt-in live tests skipped; matrix 1000/1000), Playwright 52/52, build bound to `5bd7683` with the same bundle
  bytes as the local build, secret scan 0 (CI-5bd7683). The founder enabled Actions on 2026-12-03 (CI-ACTIONS). The first run, on
  the docs commit `a186b03` ([run 47118198048](https://github.com/mekusimeku/meku-sentinel/actions/runs/47118198048)), failed 1 of
  52 Playwright tests, "no horizontal overflow at 320 px": the page was 321 px wide after Verify receipt, because the runner's
  default font (DejaVu Sans) is wider than the container's (Inter) and an AI-trace sentence with a long unbroken token (the hostile
  fixture) did not wrap (CI-a186b03). `5bd7683` fixed it with one CSS line.
- Acceptance gates: 33 PASS, 5 PARTIAL, 2 NOT_RUN. Three PARTIAL gates wait on founder steps (G26 and G37: making the GitHub
  repository public; G39: the video). G11 (no live provider-side WebSocket drop observed) and G31 (no written confirmation of
  CoinGecko's retention terms) are documented gaps. NOT_RUN: G40 (form submission, a founder step) and G30 (no iPhone hardware
  test; browser emulation only; an optional founder check). The ledger's gate table lists each one.
- Founder steps still open, in order: confirm the two publication decisions (docs/FOUNDER_STEPS.md C.5), then create the release
  tag `v1.0.0` in GitHub Releases with target commit `5bd7683` ("web: wrap long unbroken tokens in AI trace sentences"; the build
  session cannot push tags: TAG-561271e), then make the GitHub repository public (it is private now), check the
  `sentinel.meku.farm` forward (it must redirect to the workers.dev URL; a masked or framed forward cannot work because the app
  sends `frame-ancestors 'none'`), record the video ([docs/VIDEO_SCRIPT.md](docs/VIDEO_SCRIPT.md)) and submit the form
  ([docs/SUBMISSION.md](docs/SUBMISSION.md); deadline 2026-12-15 23:59 UTC). Optional: an iPhone hardware check (G30), and
  removing the CoinGecko key from the build environment once no further live runs are needed. Enabling GitHub Actions is done
  (CI-ACTIONS). The founder alone submits and posts.

## License
MIT, for the original SENTINEL hackathon code and its documentation only. See [LICENSE](LICENSE) and the scope notice in [NOTICE.md](NOTICE.md). No proprietary MEKU SI code is
included or relicensed. CoinGecko, GeckoTerminal and Solana are trademarks of their owners. SENTINEL is not affiliated with or endorsed by them.

## Contact
MEKU SI team. Questions and bug reports: open an issue in this repository. For a suspected vulnerability, open an issue that asks
for a private contact, without details; do not post exploit details publicly.
