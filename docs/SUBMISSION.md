# Hackathon submission packet (prepared for the founder; the founder submits)

Status: READY FOR THE FOUNDER (release `9144faa`, 2026-12-03). Numbers come from docs/EVIDENCE_LEDGER.md. The items still marked
⟨…⟩ are founder steps. Nothing here is submitted or posted by the build agent.

## Listing
- Event: CoinGecko × Superteam, Solana. Track: **Long Tail — AI Agents with CoinGecko Data** (one project in this track).
- Deadline: 2026-12-15 23:59 UTC. Winners announced 2026-12-22. CoinGecko Analyst access ends 2026-12-31. Re-check the listing
  for updated requirements before submitting (see docs/RULES_DELTA.md).

## Links
| Item | Value |
|---|---|
| Live app | https://meku-sentinel.mekusi-team.workers.dev |
| Public repository | ⟨https://github.com/mekusimeku/meku-sentinel, after the founder creates it and the review passes⟩ |
| Deployed commit | `9144faa4345425c1104cc0aab4501e11e816127e` (live at `/api/v1/health` → `buildSha`; tag it once the repository exists) |
| Demo video (≤ 3 min) | ⟨founder records; script in docs/VIDEO_SCRIPT.md⟩ |
| MCP endpoint | https://meku-sentinel.mekusi-team.workers.dev/mcp (guest session; see docs/MCP.md) |

## One-line description (≤ 140 chars)
SENTINEL: a decision firewall for Solana AI agents. CoinGecko + chain evidence, signed short-lived verdicts, autonomous revocation.

## Short description (≈ 120 words)
Before an AI agent spends, SENTINEL checks what it is about to do. The agent states a hypothetical intent: acquire this exact
Solana mint for this amount. SENTINEL gathers CoinGecko onchain market evidence (pools, trades, OHLCV, token info) and Solana
mainnet mint evidence. It decodes Token-2022 extensions itself. A bounded AI planner challenges that evidence with read-only CoinGecko
checks. A published, deterministic policy decides ALLOW, REVIEW or BLOCK, and
every number links to its source. The result is an Ed25519-signed
receipt valid for at most 30 seconds. SENTINEL keeps watching and revokes the receipt when the evidence turns adverse or stale, and an
independent verifier refuses anything that is not a current live ALLOW. It is available through the web UI, REST and MCP. No custody,
no trading, no wallets.

## How CoinGecko API is used (for the form)
- Analyst plan: the hosted deployment works with the sponsor's paid (Analyst) key or with a free Demo key, server-side only, from the
  Worker secret `COINGECKO_API_KEY`. The key type is detected (paid root `pro-api.coingecko.com` with `x-cg-pro-api-key`, Demo root
  `api.coingecko.com` with `x-cg-demo-api-key`; each header only to its own host). With a Demo key there is no WebSocket price stream
  (paid plans only), REST budgets are lower (30 calls per minute, 300 per day here) and any endpoint the Demo plan does not include
  becomes a stated evidence gap (never a pass). `GET /api/v1/health` shows the plan in use.
- REST:
  - `/onchain/networks/solana/tokens/{mint}?include=top_pools`: identity and eligible pools (WSOL, USDC or USDT counterparts only).
  - `/onchain/networks/solana/pools/{pool}/trades`: the timestamped price of the exact mint, in two independent pools.
  - `/onchain/networks/solana/pools/{pool}/ohlcv/minute`: the 5-minute return.
  - `/onchain/networks/solana/tokens/{mint}/info`: issuer context, the honeypot flag and the top-20 holder distribution.
- WebSocket `OnchainSimpleTokenPrice` (paid plan): watched mints are rechecked early on price moves. Verified live on hosted: the
  subscription was confirmed and a price update triggered an early recheck (ledger WS-LIVE-9144faa).
- The AI planner can call extra CoinGecko read tools (cross-pool price check, token-info authority cross-check, hourly OHLCV). Verified
  live on hosted: PLAN chose the cross-pool price check and the token-info cross-check, and both returned evidence (ledger G16-KEY).
- Budgets are enforced per minute and per day. Attribution ("On-chain data provided by GeckoTerminal · Powered by CoinGecko API")
  appears with the market evidence in each result, with GeckoTerminal pool links, and in the page footer.

## How Solana is used (for the form)
Mainnet, read-only RPC, with genesis proof per endpoint before any data is read:
- `getAccountInfo`: SENTINEL's own SPL / Token-2022 decoder reads authorities and every TLV extension (permanent delegate, transfer
  hook, transfer fee, default-frozen, pausable, and so on).
- `getTokenSupply`: supply cross-check.
- `getTokenLargestAccounts`: top-20 account concentration. Keyless public RPCs often refuse this method from Cloudflare's network; a
  keyed RPC fixes that, and CoinGecko holder data is the defined fallback.

Slots are recorded. No transactions or wallets are involved. The Token-2022 capability model does not label tokens good or bad: it
reports which authority holds which power (for example a permanent delegate that can move or burn any holder's tokens, a transfer
hook program, a fee authority) and whether that power can act after acquisition. Any such power is never ALLOW. Whether CoinGecko
lists the token (a coin id, or GeckoTerminal-verified metadata) only chooses between REVIEW (a human decides) and BLOCK; a listing
is not a vetting of the issuer, and SENTINEL never alleges malice.

## New work since the start of the event
The repository was created on 2026-12-02. Every commit in it is new. No MEKU SI private code or history is included; the scope is
in NOTICE.md.

## Verified results (from the ledger, release 9144faa)
- Test suites at the release commit `9144faa`, from a fresh clone: `pnpm test:all` 2,391 pass (4 opt-in live tests skipped), including the full 1,000-case verification matrix, all
  executed against the real implementation from one clean run (policy 600, numeric 50, provider-fault 50, receipt-mutation 50,
  environment 50, agent-fault 50, watch-race 50, authorization 50, budget 50); Playwright 52 (desktop and 320–430 px); secret scan
  0 findings over the tree, history and build output, and 0 matches in the deployed bundle.
- Hosted, at the release commit (ledger rows HC-, G22-, G36-, LIVE-MARKET-, WS-LIVE-9144faa):
  - autonomous watch with rechecks every 30 s, then revoked on expiry; SSE with resume
  - Challenge Lab revocation and live-verifier refusal
  - official MCP client in both protocol eras
  - Workers AI (gpt-oss-20b): PLAN 1.6 s choosing two read-only CoinGecko tools that returned evidence; EXPLAIN 2.0 s with five
    validated, digit-free model sentences (agent code unchanged since bc19d7f)
  - live CoinGecko market runs: JUP REVIEW (stale primary trade) and a long-tail mint picked live from trending pools BLOCK (reserve
    $31.9k, below the policy minimum), every value with its source timestamp and GeckoTerminal link
  - live CoinGecko WebSocket: a price update triggered an early recheck; the same watch issued a live ALLOW that was revoked 30 s
    later when the evidence turned
  - browser check 11/11 in external Chromium (badge LIVE, build SHA in the footer, 360 px without overflow); rollback drill 9/9
- Latency (hosted, the runs above, not a percentile sample): assessments took 3–10 s end to end. Keyless Solana RPC retries account
  for most of the slow end.
- Independent review: six rounds by AI reviewer agents separate from the implementers, every finding adversarially verified, fixes
  re-verified (docs/INDEPENDENT_REVIEW.md). It is not a human audit.

## Limitations (state these in the submission)
- Workers AI runs under a 50-unit daily cap with per-client shares. When a share is used up, or slow evidence leaves no time, the
  trace says so and only server sentences are shown. The decision never depends on the AI.
- Keyless public Solana RPCs rate-limit many reads from Cloudflare's network; a keyed RPC secret fixes this. SENTINEL fails closed
  meanwhile.
- Reserve, price and holder data are provider observations, not proof of executable liquidity. Both prices come from one provider family.
- Revocation reaches a consumer only when it checks status; receipts live at most 30 s.
- Guest quotas and caps are sized for judging, not production. The full list is in README "Limitations" and docs/THREAT_MODEL.md.

## Architecture (3 lines; details in docs/ARCHITECTURE.md)
- One Cloudflare Worker serves the UI, REST API and MCP; a SQLite-backed Durable Object holds sessions, signing keys, receipts and
  watches, and its alarm drives autonomous rechecks; the Challenge Lab runs in a separate Durable Object with its own keys.
- Evidence (CoinGecko onchain REST + WebSocket, Solana RPC) → deterministic policy kernel → bounded AI (PLAN tools, EXPLAIN) that can only
  downgrade → Ed25519 receipt over JCS → status at read time (CURRENT, SUPERSEDED, REVOKED, EXPIRED) → independent verifier.

## Setup (judges and developers)
- Hosted: the 30-second quickstart in README.md (guest session, assessment, CLI verification).
- Local: README "Run locally" (`pnpm install --frozen-lockfile`, `pnpm test:all`, `pnpm test:ui`, `pnpm build`); `.env.example` lists
  every variable with secrets blank. Deploy and rollback: docs/RUNBOOK.md.

## MCP install
```bash
claude mcp add --transport http meku-sentinel https://meku-sentinel.mekusi-team.workers.dev/mcp --header "Authorization: Bearer <SESSION_TOKEN>"
pnpm --filter @sentinel/mcp-stdio build && claude mcp add --transport stdio meku-sentinel-stdio -- node "$PWD/packages/mcp-stdio/dist/server.mjs"
```
Tools and session creation: docs/MCP.md.

## Screenshots (real, hosted at 9144faa; captions in docs/screenshots/README.md)
1. `docs/screenshots/1-assess-live-review.png`: live JUP assessment, REVIEW with reasons and the receipt.
2. `docs/screenshots/2-challenge-lab-revocation.png`: Challenge Lab, REPLAY revocation and three refusing consumers.
3. `docs/screenshots/3-developers-mcp.png`: this deployment's build, policy and provider states, plus the REST examples.
4. `docs/screenshots/4-phone-360.png`: the home screen at 360 px.

## Build-in-public draft (founder approves and posts; add links only once live and verified)
"Building MEKU SENTINEL for Long Tail on Solana: an AI agent that challenges a proposed economic action using live market and
onchain evidence, with short-lived decisions and verifiable refusal when evidence changes. No custody, no blind execution.
@coingecko_api @superteam ⟨repo⟩ ⟨demo⟩"

Do not call it an official partner. Do not claim a prize. Cash prizes are only a competition possibility.
