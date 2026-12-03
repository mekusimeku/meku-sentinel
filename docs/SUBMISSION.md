# Hackathon submission packet (prepared for the founder; the founder submits)

Status: DRAFT. Numbers marked ⟨…⟩ are filled from docs/EVIDENCE_LEDGER.md at release. Nothing here is submitted or posted by
the build agent.

## Listing
- Event: CoinGecko × Superteam, Solana. Track: **Long Tail — AI Agents with CoinGecko Data** (one project in this track).
- Deadline: 2026-12-15 23:59 UTC. Winners announced 2026-12-22. CoinGecko Analyst access ends 2026-12-31. Re-check the listing
  for updated requirements before submitting (see docs/RULES_DELTA.md).

## Links
| Item | Value |
|---|---|
| Live app | https://meku-sentinel.mekusi-team.workers.dev |
| Public repository | ⟨https://github.com/mekusimeku/meku-sentinel, after the founder creates it and the review passes⟩ |
| Deployed commit | ⟨SHA, from `/api/v1/health`, tagged in the repo⟩ |
| Demo video (≤ 3 min) | ⟨founder records; script in docs/VIDEO_SCRIPT.md⟩ |
| MCP endpoint | https://meku-sentinel.mekusi-team.workers.dev/mcp (guest session; see docs/MCP.md) |

## One-line description (≤ 140 chars)
SENTINEL: a decision firewall for Solana AI agents. CoinGecko + chain evidence, signed short-lived verdicts, autonomous revocation.

## Short description (≈ 120 words)
Before an AI agent spends, SENTINEL checks what it is about to do. The agent states a hypothetical intent: acquire this exact
Solana mint for this amount. SENTINEL gathers CoinGecko onchain market evidence (pools, trades, OHLCV, token info) and Solana
mainnet mint evidence. It decodes Token-2022 extensions itself. A bounded AI planner challenges that evidence with read-only CoinGecko checks. A
published, deterministic policy decides ALLOW, REVIEW or BLOCK, and every number links to its source. The result is an Ed25519-signed
receipt valid for at most 30 seconds. SENTINEL keeps watching and revokes the receipt when the evidence turns adverse or stale, and an
independent verifier refuses anything that is not a current live ALLOW. It is available through the web UI, REST and MCP. No custody,
no trading, no wallets.

## How CoinGecko API is used (for the form)
- REST, Analyst plan, server-side only:
  - `/onchain/networks/solana/tokens/{mint}?include=top_pools`: identity and eligible pools (WSOL, USDC or USDT counterparts only).
  - `/onchain/networks/solana/pools/{pool}/trades`: the timestamped price of the exact mint, in two independent pools.
  - `/onchain/networks/solana/pools/{pool}/ohlcv/minute`: the 5-minute return.
  - `/onchain/networks/solana/tokens/{mint}/info`: issuer context, the honeypot flag and the top-20 holder distribution.
- WebSocket `OnchainSimpleTokenPrice`: watched mints are rechecked early on price moves (implemented; live verification pending the key).
- The AI planner can call extra CoinGecko read tools (cross-pool price check, token-info authority cross-check, hourly OHLCV).
- Budgets are enforced per minute and per day. Attribution is shown next to every market number.

## How Solana is used (for the form)
Mainnet, read-only RPC, with genesis proof per endpoint before any data is read:
- `getAccountInfo`: SENTINEL's own SPL / Token-2022 decoder reads authorities and every TLV extension (permanent delegate, transfer
  hook, transfer fee, default-frozen, pausable, and so on).
- `getTokenSupply`: supply cross-check.
- `getTokenLargestAccounts`: top-20 account concentration. Keyless public RPCs often refuse this method from Cloudflare's network; a
  keyed RPC fixes that, and CoinGecko holder data is the defined fallback.

Slots are recorded. No transactions or wallets are involved. The Token-2022 capability model separates legitimate issuer administration
(for example PYUSD's permanent delegate) from malicious patterns. It uses CoinGecko issuer context to choose REVIEW or BLOCK, and
never ALLOW.

## New work since the start of the event
The repository was created on 2026-12-02. All ⟨N⟩ commits are new. No MEKU SI private code or history is included; the scope is
in NOTICE.md.

## Verified results (fill from the ledger at release)
- Test suites: `pnpm test:all` ⟨count at the release commit⟩ pass. That includes the full 1,000-case verification matrix, all
  executed against the real implementation: policy 600, numeric 50, provider-fault 50, receipt-mutation 50, environment 50,
  agent-fault 50, watch-race 50, authorization 50 and budget 50. Measured 1000/1000 at da913f2 (ledger MATRIX-1); re-run at the
  release commit. Playwright ⟨50⟩/50.
- Only state the live CoinGecko, WebSocket and AI-tool results once the hosted ledger rows exist at the release commit. Until the key is
  installed, those gates are BLOCKED (docs/EVIDENCE_LEDGER.md gate table).
- Hosted:
  - autonomous watch with 20 rechecks across 3 redeploys, then revoked on expiry
  - Challenge Lab revocation and live-verifier refusal
  - official MCP client in both protocol eras
  - SSE delivery
  - Workers AI PLAN and EXPLAIN in about 2–3 s
  - ⟨live CoinGecko market runs: G04/G06/G10/G11 after the key is installed⟩
- Performance sample: ⟨10 hosted attempts across 3 mints: p50 / p95⟩.
- Independent reviews: policy, receipts-client, evidence, agent, web and MCP lanes reviewed adversarially, with findings fixed and
  re-verified ⟨link to the review summary⟩.

## Screenshots (2–4, real, redacted)
1. ⟨Assess result with live evidence, decision, reasons, capabilities and attribution⟩
2. ⟨Watch timeline with SSE updates⟩
3. ⟨Challenge Lab: REPLAY revocation and verifier refusal⟩
4. ⟨Developers / MCP view⟩

## Build-in-public draft (founder approves and posts; add links only once live and verified)
"Building MEKU SENTINEL for Long Tail on Solana: an AI agent that challenges a proposed economic action using live market and
onchain evidence, with short-lived decisions and verifiable refusal when evidence changes. No custody, no blind execution.
@coingecko_api @superteam ⟨repo⟩ ⟨demo⟩"

Do not call it an official partner. Do not claim a prize. Cash prizes are only a competition possibility.
