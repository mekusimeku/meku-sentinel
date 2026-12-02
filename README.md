# MEKU SI · SENTINEL

**The machine that says NO.** A live, evidence-backed decision firewall for AI agents on Solana.

> Before an AI spends, it should know what it is doing.

An agent states a *hypothetical* intent — "acquire Solana mint X for $Y". SENTINEL identifies the exact mint, gathers live
**CoinGecko** onchain market evidence and **Solana mainnet** mint evidence, challenges inconsistencies, applies a published
deterministic policy, and returns a short-lived **Ed25519-signed receipt**: `ALLOW`, `REVIEW` or `BLOCK`, with every number linked
to the evidence behind it. It keeps watching (CoinGecko WebSocket + scheduled re-checks in a Durable Object), and **revokes** the
receipt the moment evidence changes, goes stale, or the watch stops. An independent client refuses to act on anything that is not a
current, valid, live `ALLOW`.

SENTINEL never executes trades, holds keys, connects wallets, signs transactions or moves funds. `ALLOW` means only *"passes this
configured policy at this instant"* — not advice, not a guarantee of executable liquidity, not a spending permission.

- **Live app:** https://meku-sentinel.mekusi-team.workers.dev (status: see "Release status" below)
- **Track:** Long Tail — AI Agents with CoinGecko Data (CoinGecko × Superteam, Solana)
- **New work:** this repository was created on 2026-12-02; every commit is new work for the hackathon (see `git log`).

## 30-second quickstart (hosted)
```bash
BASE=https://meku-sentinel.mekusi-team.workers.dev
TOKEN=$(curl -s -X POST $BASE/api/v1/sessions | jq -r .sessionToken)        # guest session, no signup
curl -s -X POST $BASE/api/v1/assessments -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"chain":"solana","mint":"JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN","side":"ACQUIRE","usdNotional":"250","policyId":"demo-conservative-v1","requestId":"demo_req_0001"}' | jq '.assessment | {decision, reasons: [.reasons[].code], receipt: .receipt.payload}'
```

## How CoinGecko API is used
See [docs/PROVIDER_NOTES.md](docs/PROVIDER_NOTES.md). REST (Analyst plan, header `x-cg-pro-api-key`, server-side only):
`/onchain/networks/solana/tokens/{mint}?include=top_pools` (identity, orientation, pool selection by greatest reported reserve among pools
against WSOL/USDC/USDT that traded in the last hour),
`/onchain/networks/solana/pools/{pool}/trades` (timestamped price of the exact mint in the selected and second pool),
`/onchain/networks/solana/pools/{pool}/ohlcv/minute` (5-minute return), `/onchain/networks/solana/tokens/{mint}/info` (authority cross-check
tool). WebSocket `OnchainSimpleTokenPrice` (G1) streams prices for watched mints and triggers early re-checks. Budgets: 60 REST calls/min,
5,000/day (background ≤80 %), WebSocket messages accounted at 0.1 credit each. Attribution is shown next to every market number.

## How Solana is used
Mainnet only, read-only: `getGenesisHash` (must equal mainnet), `getAccountInfo` (base64; SENTINEL decodes the SPL Token / Token-2022
mint layout and TLV extensions itself — transfer fee, transfer hook, permanent delegate, default-frozen, non-transferable, pausable…),
`getTokenSupply` (cross-check), `getTokenLargestAccounts` (top-20 *account* concentration). Slots are recorded. No transactions, no wallets.

## Architecture
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) · [docs/API.md](docs/API.md) · [docs/MCP.md](docs/MCP.md) · [docs/RUNBOOK.md](docs/RUNBOOK.md)

## Run locally
```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test:all          # unit + 1,000-case verification matrix + workerd integration (synthetic providers)
pnpm build             # dist/worker.js + deploy manifest
cd apps/worker && npx wrangler dev   # set secrets in .dev.vars (never commit): COINGECKO_API_KEY=...
```
`.env.example` lists every variable (values blank).

## Release status
Filled from docs/EVIDENCE_LEDGER.md at release time.

## License
MIT for the original SENTINEL hackathon code only — see [LICENSE](LICENSE) and the scope notice in [NOTICE.md](NOTICE.md). No proprietary MEKU SI code is included or relicensed.
