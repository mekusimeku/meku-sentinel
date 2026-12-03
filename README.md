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

> **Current hosted state (read this first).** The hosted Worker runs release `9144faa` with the CoinGecko API key installed
> (paid plan): live CoinGecko onchain market data, WebSocket price triggers during watches, holder data, AI PLAN with read-only
> tools, and AI EXPLAIN. Keyless public Solana RPCs rate-limit many calls from Cloudflare's network, so chain coverage varies and
> health is often `degraded`; SENTINEL then fails closed (`REVIEW`, with reasons) and never guesses. Workers AI runs under a small
> daily cap with per-client shares; when a share is used up, the decision still comes from the policy and only server sentences are
> shown. `GET /api/v1/health` shows each provider's state.

| | |
|---|---|
| Live app | https://meku-sentinel.mekusi-team.workers.dev |
| Deployed commit | shown live at `GET /api/v1/health` → `buildSha` (and in the UI footer) |
| Track | Long Tail: AI Agents with CoinGecko Data (CoinGecko × Superteam, Solana) |
| New work | Repository created 2026-12-02. Every commit is new hackathon work (`git log`); no MEKU SI history or code is included |
| Evidence | [docs/EVIDENCE_LEDGER.md](docs/EVIDENCE_LEDGER.md): the dated, commit-pinned evidence behind each verified claim, and the status of every acceptance gate (PASS / PARTIAL / BLOCKED / NOT_RUN) |

## 30-second quickstart (hosted)
```bash
BASE=https://meku-sentinel.mekusi-team.workers.dev
TOKEN=$(curl -s -X POST $BASE/api/v1/sessions -H 'content-type: application/json' -d '{}' | jq -r .sessionToken)   # guest session, no signup
curl -s -X POST $BASE/api/v1/assessments -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"chain":"solana","mint":"JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN","side":"ACQUIRE","usdNotional":"250","policyId":"demo-conservative-v1","requestId":"demo_req_0001"}' \
  > assessment.json
jq '.assessment | {decision, coverage, reasons: [.reasons[].code], ai: .agent.status, receipt: .receipt.payload.receiptId}' assessment.json
jq '.assessment.receipt' assessment.json > receipt.json
jq '.assessment.intent' assessment.json > intent.json
POLICY_HASH=$(curl -s $BASE/api/v1/policies/demo-conservative-v1 | jq -r .hash)
```
Then verify the receipt independently, within its 30 s lifetime (exit code 0 = proceed, 1 = refuse, 2 = usage or environment error):
```bash
node packages/client/src/cli.ts verify --receipt receipt.json --intent intent.json --origin $BASE \
  --policy-hash "$POLICY_HASH" --max-ttl-sec 30   # Node >= 22.18
```
SENTINEL issues receipts valid for at most 30 s. `--max-ttl-sec` is the verifier's own bound on a receipt's lifetime: the CLI defaults
to 300 s and the hosted verifier info advertises 60 s, so pin 30 if you want to accept only what SENTINEL actually issues.

## What works today (actual, not planned)
The Evidence column names the test suite and the hosted ledger rows, with the commit they were observed at. Hosted rows observed before the
deployed commit are re-run at the release commit before submission.

| Capability | Where it lives | Evidence |
|---|---|---|
| Exact-mint evidence collection: CoinGecko onchain REST plus Solana RPC, with budgets, retries, size caps and a host allowlist | `packages/evidence` | unit, fixture and provider-fault matrix. Live chain reads (G05, container and hosted). Live CoinGecko market runs on hosted: JUP and a long-tail mint picked live (ledger LIVE-MARKET-9144faa) |
| Own SPL Token / Token-2022 mint decoder with TLV extensions | `packages/evidence/src/mint-decoder.ts` | cross-checked against `@solana/spl-token`; live PYUSD (8 extensions) |
| Deterministic policy kernel, exact bigint rationals, no floats | `packages/policy` | 600-case policy matrix and 50-case numeric matrix; independent review applied |
| Explainable, context-aware Token-2022 capability model (administrative authority ≠ allegation) | `packages/policy/src/capabilities.ts`, [docs/TOKEN_CAPABILITIES.md](docs/TOKEN_CAPABILITIES.md) | unit and property tests; live PYUSD |
| AI agent: Workers AI plans read-only challenge tools and writes cited, digit-free explanations. It can never upgrade a decision | `packages/agent`, [docs/AI_PROVIDER.md](docs/AI_PROVIDER.md) | agent matrix. Hosted `gpt-oss-20b` with the key: PLAN 1.6 s choosing 2 read-only tools that returned OK, EXPLAIN 2.0 s with 5 validated model sentences (ledger G16-KEY, HC-bc19d7f) |
| Ed25519 receipts over RFC 8785 JCS, revision compare-and-swap, SUPERSEDED / REVOKED / EXPIRED status at read time | `packages/receipts`, `apps/worker/src/store.ts` | receipt matrix; hosted expiry and supersede/revoke at the release commit (HC-9144faa) |
| Independent verifier (library + CLI) that fails closed | `packages/client` | environment matrix; hosted CLI and in-browser verifier at the release commit (HC-9144faa, G36-9144faa) |
| Autonomous monitoring: Durable Object alarms, rechecks every 30 s, supersede and revoke, SSE | `apps/worker/src/core.ts` | hosted at the release commit: 6 rechecks, a CoinGecko WebSocket-triggered recheck, an adverse-recheck revocation, SSE resume, revocation at expiry (HC-9144faa, WS-LIVE-9144faa); 10-minute watch across 3 redeploys (G12-expiry) |
| Challenge Lab (REPLAY, synthetic, separate keys / issuer / storage) | `/api/v1/replay/*`, UI "Challenge Lab" | hosted at the release commit (HC-9144faa H7, G36-9144faa): injected change revokes the ALLOW; live verifier refuses replay receipts |
| MCP server: hosted Streamable HTTP (2025-03-26, 2025-06-18, 2025-11-25 and 2026-07-28) + local stdio bridge | `apps/worker/src/mcp`, `packages/mcp-stdio`, [docs/MCP.md](docs/MCP.md) | official `@modelcontextprotocol/client` 2.4.0 against hosted, both eras, at the release commit (G22-9144faa) |
| Judge-facing web UI (no framework, strict CSP, text-node DOM only, SRI on every script and stylesheet) | `apps/web` | 50 Playwright tests, 58 web unit tests; hosted full-UI flow (7039975) |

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
Server-side only. The key is read from the Worker secret `COINGECKO_API_KEY` (installed on the hosted Worker). It never reaches the browser, logs, call records, health output or this repo. Either key type works:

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
# hosted Streamable HTTP (create a guest session first; see docs/MCP.md)
claude mcp add --transport http meku-sentinel https://meku-sentinel.mekusi-team.workers.dev/mcp --header "Authorization: Bearer <SESSION_TOKEN>"
# local stdio bridge (creates a guest session automatically)
pnpm --filter @sentinel/mcp-stdio build && claude mcp add --transport stdio meku-sentinel-stdio -- node "$PWD/packages/mcp-stdio/dist/server.mjs"
```
Tools: `sentinel_assess`, `sentinel_get_assessment`, `sentinel_receipt_verify`, `sentinel_watch_start`, `sentinel_watch_status`, `sentinel_watch_stop` (see [docs/MCP.md](docs/MCP.md)).

## Run locally
```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test:all     # unit + 1,000-case verification matrix (9 families) + integration + workerd + web unit; synthetic providers, no network;
                  # ends with `node scripts/matrix-total.mjs`, which must print 1000/1000 (commit first: a run
                  # started with uncommitted changes counts only with --allow-dirty, for local iteration)
pnpm test:ui      # strict web build + Playwright (Chromium)
pnpm build        # dist/worker.js + deploy manifest (git SHA, bundle and chunk hashes)
pnpm scan:secrets # tree, history, dist
```
`.env.example` lists every variable the Worker reads: secrets left blank, non-secret defaults shown. Live provider tests are opt-in
(`SENTINEL_LIVE_TESTS=1`) and need your own key.

## Screenshots and video
- Screenshots of the hosted app, taken by `scripts/hosted-ui-check.mjs` at the deployed commit, are in [docs/screenshots](docs/screenshots).
  Their captions name the hosted state at capture (release `9144faa`, CoinGecko key installed).
- Demo video (≤ 3 min): recorded by the team from [docs/VIDEO_SCRIPT.md](docs/VIDEO_SCRIPT.md); the link is added here when published.

## Limitations (read before relying on it)
- Some WebSocket behaviour is tested only against fakes. Live, the stream connects, triggers rechecks and closes when the last watch ends.
  A provider-side drop and the bounded reconnect backoff were not observed live (G11 PARTIAL).
- Hosted chain evidence depends on RPC access. From Cloudflare's shared egress, keyless public RPCs often refuse data methods
  (429/403). SENTINEL then fails closed (`REVIEW`, with reasons) instead of guessing. A keyed RPC removes this
  ([docs/FOUNDER_STEPS.md](docs/FOUNDER_STEPS.md)).
- Reserve, price and holder data are provider observations, not proof of executable liquidity or market truth. Exposure is not price impact.
- Both prices come from one provider family (CoinGecko onchain). Whenever both prices are present, the result states this as `SINGLE_PROVIDER_FAMILY`.
- Revocation reaches verifiers only when they check status. SENTINEL issues receipts valid for at most 30 s, and the verifier accepts
  status no more than 5 s old.
- The demo guest sessions, quotas and caps are sized for judging, not for production traffic.

## Architecture and security
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) · [docs/API.md](docs/API.md) ·
[docs/INTERFACES.md](docs/INTERFACES.md) · [docs/RUNBOOK.md](docs/RUNBOOK.md) (deploy, rollback, kill switch)

## Release status
Release `9144faa`, deployed through the hash-verified relay and verified on the hosted app on 2026-12-03 (details in
[STATUS.md](STATUS.md) and [docs/EVIDENCE_LEDGER.md](docs/EVIDENCE_LEDGER.md)):
- From a fresh clone: typecheck; 2,391 tests pass (4 opt-in live tests skipped); the 1,000-case verification matrix 1000/1000 from
  one run; Playwright 52/52; build; secret scan 0 findings (tree, history, dist). The deployed bundle was scanned too: 0 matches.
- Hosted: API battery 22/22, official MCP client in both protocol eras, external browser check 11/11, live CoinGecko market and
  WebSocket runs, rollback drill 9/9 in a local workerd environment.
- Acceptance gates: 32 PASS, 6 PARTIAL, 2 NOT_RUN. Four PARTIAL gates wait on founder steps (public repository and CI, video),
  and so do both NOT_RUN gates (iPhone hardware test, form submission). G11 (no live provider-side WebSocket drop observed) and G31
  (no written confirmation of CoinGecko's retention terms) are documented gaps. The ledger's gate table lists each one.

## License
MIT, for the original SENTINEL hackathon code and its documentation only. See [LICENSE](LICENSE) and the scope notice in [NOTICE.md](NOTICE.md). No proprietary MEKU SI code is
included or relicensed. CoinGecko, GeckoTerminal and Solana are trademarks of their owners. SENTINEL is not affiliated with or endorsed by them.

## Contact
MEKU SI team. Questions and bug reports: open an issue in this repository. For a suspected vulnerability, open an issue that asks
for a private contact, without details; do not post exploit details publicly.
