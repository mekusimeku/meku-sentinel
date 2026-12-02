# MEKU SI · SENTINEL

**The machine that says NO.** A live, evidence-backed decision firewall for AI agents on Solana.

> Before an AI spends, it should know what it is doing.

An AI agent states a **hypothetical** intent, for example "acquire Solana mint X for $250". SENTINEL then:

1. **Identifies** the exact mint.
2. **Gathers** live **CoinGecko** onchain market evidence and **Solana mainnet** mint evidence.
3. **Challenges** the evidence with a bounded AI planner that chooses extra read-only checks.
4. **Applies** a published, deterministic policy.
5. **Returns** a short-lived, **Ed25519-signed receipt**: `ALLOW`, `REVIEW` or `BLOCK`. Every number in it links to the evidence behind it.
6. **Keeps watching** through scheduled rechecks in a Cloudflare Durable Object, with CoinGecko WebSocket price triggers.
7. **Revokes** the receipt when the evidence turns adverse, goes stale, or the watch stops.

An independent verifier refuses to act on anything that is not a current, valid, live `ALLOW`.

SENTINEL never executes trades, holds keys, connects wallets, signs transactions or moves funds. `ALLOW` means only *"passes this
configured policy at this instant"*. It is not financial advice, not a guarantee of executable liquidity, and not a spending permission.

| | |
|---|---|
| Live app | https://meku-sentinel.mekusi-team.workers.dev |
| Deployed commit | shown live at `GET /api/v1/health` → `buildSha` (and in the UI footer) |
| Track | Long Tail: AI Agents with CoinGecko Data (CoinGecko × Superteam, Solana) |
| New work | Repository created 2026-12-02. Every commit is new hackathon work (`git log`); no MEKU SI history or code is included |
| Evidence | [docs/EVIDENCE_LEDGER.md](docs/EVIDENCE_LEDGER.md): every claim below has a dated, SHA-pinned row |

## 30-second quickstart (hosted)
```bash
BASE=https://meku-sentinel.mekusi-team.workers.dev
TOKEN=$(curl -s -X POST $BASE/api/v1/sessions -H 'content-type: application/json' -d '{}' | jq -r .sessionToken)   # guest session, no signup
curl -s -X POST $BASE/api/v1/assessments -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"chain":"solana","mint":"JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN","side":"ACQUIRE","usdNotional":"250","policyId":"demo-conservative-v1","requestId":"demo_req_0001"}' \
  | jq '.assessment | {decision, coverage, reasons: [.reasons[].code], ai: .agent.status, receipt: .receipt.payload.receiptId}'
```
Then verify the receipt independently (exit code 0 = proceed, 1 = refuse, 2 = usage or environment error):
```bash
node packages/client/src/cli.ts verify --receipt receipt.json --intent intent.json --origin $BASE   # Node >= 22.18
```

## What works today (actual, not planned)
| Capability | Where it lives | Evidence |
|---|---|---|
| Exact-mint evidence collection: CoinGecko onchain REST plus Solana RPC, with budgets, retries, size caps and a host allowlist | `packages/evidence` | unit, fixture and provider-fault matrix; live chain reads (G05) |
| Own SPL Token / Token-2022 mint decoder with TLV extensions | `packages/evidence/src/mint-decoder.ts` | cross-checked against `@solana/spl-token`; live PYUSD (8 extensions) |
| Deterministic policy kernel, exact bigint rationals, no floats | `packages/policy` | 600-case policy matrix and 50-case numeric matrix; independent review applied |
| Explainable, context-aware Token-2022 capability model (administrative authority ≠ allegation) | `packages/policy/src/capabilities.ts`, [docs/TOKEN_CAPABILITIES.md](docs/TOKEN_CAPABILITIES.md) | unit and property tests; live PYUSD |
| AI agent: Workers AI plans read-only challenge tools and writes cited, digit-free explanations. It can never upgrade a decision | `packages/agent`, [docs/AI_PROVIDER.md](docs/AI_PROVIDER.md) | agent matrix; hosted `gpt-oss-20b` PLAN ≈ 2–3 s, EXPLAIN ≈ 2–3 s |
| Ed25519 receipts over RFC 8785 JCS, revision compare-and-swap, SUPERSEDED / REVOKED / EXPIRED status at read time | `packages/receipts`, `apps/worker/src/store.ts` | receipt matrix; hosted G13 / G12 |
| Independent verifier (library + CLI) that fails closed | `packages/client` | environment matrix; hosted CLI runs |
| Autonomous monitoring: Durable Object alarms, rechecks every 30 s, supersede and revoke, SSE | `apps/worker/src/core.ts` | hosted 10-minute watch: 20 rechecks across 3 redeploys, then revoked on expiry |
| Challenge Lab (REPLAY, synthetic, separate keys / issuer / storage) | `/api/v1/replay/*`, UI "Challenge Lab" | hosted: injected change revokes the ALLOW; live verifier refuses replay receipts |
| MCP server: hosted Streamable HTTP (2025-03-26 … 2026-07-28) + local stdio bridge | `apps/worker/src/mcp`, `packages/mcp-stdio`, [docs/MCP.md](docs/MCP.md) | official `@modelcontextprotocol/client` 2.4.0 against hosted, both eras |
| Judge-facing web UI (no framework, strict CSP, text-node DOM only) | `apps/web` | 21 Playwright tests, 25 web unit tests |

## How the AI agent works (and what it cannot do)
- **PLAN.** The model sees the evidence summary, the provisional policy result and a catalog of read-only tools (price cross-check
  on another eligible pool, CoinGecko token-info authority cross-check, hourly OHLCV context, pool activity). It picks at most 6 calls.
  The server validates every call: names, arguments, eligible pools, duplicates and budget. Results become new facts and, at most,
  *findings* that can only **downgrade** a decision (ALLOW → REVIEW). The policy is re-evaluated at signing time, and a guard
  rejects any upgrade.
- **EXPLAIN.** The model writes at most 6 plain-English sentences, each citing evidence ids. Sentences that contain digits, advice
  words, unknown ids or another decision word are rejected. Every number shown is written by the server, never by the model.
- **Bounded.** A 20 s interactive budget from the start of the assessment, with 5 s of extra time for EXPLAIN, one bounded repair attempt for a malformed plan, and a daily cap of 50 model requests
  (≤ 9,350 Neurons even in the pessimistic worst case). The trace records every model call, tool, rejection, timing and model id, and the UI and API
  show it.
- **Honest degradation.** If the model times out, is over budget or returns invalid output, the deterministic decision stands, the
  trace says so, and only server sentences are shown.

## How CoinGecko API is used
Analyst plan, server-side only (header `x-cg-pro-api-key`; the key is a Worker secret and never reaches the browser, logs or this repo).
Details and sampled latencies are in [docs/PROVIDER_NOTES.md](docs/PROVIDER_NOTES.md).
| Endpoint / channel | Used for |
|---|---|
| `GET /onchain/networks/solana/tokens/{mint}?include=top_pools` | token identity and candidate pools. Only pools against recognized counterparts (WSOL, USDC, USDT) that traded in the last hour are eligible. The largest reported reserve among them is primary, the next is the cross-check, and excluded pools are counted in facts |
| `GET /onchain/networks/solana/pools/{pool}/trades` | timestamped price of the exact mint in the selected pool and in a second pool (cross-check) |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?include_empty_intervals=true` | 5-minute return (volatility guard, informational) |
| `GET /onchain/networks/solana/tokens/{mint}/info` | issuer context (listed, GeckoTerminal-verified, honeypot flag) and top-20 holder distribution (beta) |
| WebSocket `OnchainSimpleTokenPrice` (`wss://stream.coingecko.com/v1`) | price updates for watched mints trigger early rechecks |

Budgets: 60 REST calls per minute and 5,000 per day, with background work capped at 80 %. WebSocket messages are accounted at 0.1 credit each. A 401/403 opens a 10-minute circuit. Attribution
("On-chain data provided by GeckoTerminal · Powered by CoinGecko API") appears next to every market number, with GeckoTerminal pool links.

## How Solana is used
Mainnet only, read-only, with no wallets and no transactions.
- `getGenesisHash` must equal mainnet (`5eykt4Us…`) before any data is read from an endpoint.
- `getAccountInfo` (base64): SENTINEL decodes the SPL Token / Token-2022 mint itself, including authorities and TLV extensions (transfer fee,
  transfer hook, permanent delegate, default-frozen, non-transferable, pausable, confidential transfers, and more).
- `getTokenSupply`, or the RPC node's own `jsonParsed` parser as a fallback, cross-checks supply and decimals.
- `getTokenLargestAccounts` gives top-20 **account** concentration (accounts, not owners).

Slots are recorded. Endpoints are tried in order per method, and each must prove mainnet first. Call records name the endpoint host,
never the URL or a key.

## Policy (demo-conservative-v1, hash `aab0d56b…8bc3`)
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
pnpm test:all     # unit + 1,000-case verification matrix + integration + workerd + web unit (synthetic providers, no network)
pnpm test:ui      # strict web build + Playwright (Chromium)
pnpm build        # dist/worker.js + deploy manifest (git SHA, bundle and chunk hashes)
pnpm scan:secrets # tree, history, dist
```
`.env.example` lists every variable, with values left blank. Live provider tests are opt-in (`SENTINEL_LIVE_TESTS=1`) and need your own key.

## Limitations (read before relying on it)
- Hosted chain evidence depends on RPC access. From Cloudflare's shared egress, keyless public RPCs often refuse data methods
  (429/403). SENTINEL then fails closed (`REVIEW`, with reasons) instead of guessing. A keyed RPC removes this
  ([docs/FOUNDER_STEPS.md](docs/FOUNDER_STEPS.md)).
- Reserve, price and holder data are provider observations, not proof of executable liquidity or market truth. Exposure is not price impact.
- Both prices come from one provider family (CoinGecko onchain). This is stated in every result as `SINGLE_PROVIDER_FAMILY`.
- Revocation reaches verifiers only when they check status. A receipt is valid for at most 30 s, and the verifier accepts status no more than 5 s old.
- The demo guest sessions, quotas and caps are sized for judging, not for production traffic.

## Architecture and security
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) · [docs/API.md](docs/API.md) ·
[docs/INTERFACES.md](docs/INTERFACES.md) · [docs/RUNBOOK.md](docs/RUNBOOK.md) (deploy, rollback, kill switch)

## Release status
See [STATUS.md](STATUS.md) and the evidence ledger. This section is finalized at release.

## License
MIT, for the original SENTINEL hackathon code only. See [LICENSE](LICENSE) and the scope notice in [NOTICE.md](NOTICE.md). No proprietary MEKU SI code is
included or relicensed. CoinGecko, GeckoTerminal and Solana are trademarks of their owners. SENTINEL is not affiliated with or endorsed by them.
