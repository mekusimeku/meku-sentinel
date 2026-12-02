# STATUS — MEKU SENTINEL (keep current; used for resume)

Updated: 2026-12-02 ~13:10 UTC by lead. Branches: `main` (lead docs/hub), `integration` (lanes merged + calibrations, pre-review).

## Done
- Contracts, docs (INTERFACES, API, ARCHITECTURE, THREAT_MODEL, RUNBOOK, PROVIDER_NOTES, RULES_DELTA, POLICY_CALIBRATION).
- Worker hub (DO, scheduler, stream supervisor, router), build + chunked deploy (KV staging d50eeff6…), secret scan (clean).
- Session env `meku-sentinel` (env_01FnfeNy…): Solana RPC + docs + superteam reachable; CoinGecko key NOT yet saved there (401).
- Lanes merged into `integration`: policy (unit 336+, matrix 600+50) and evidence (unit 144+, provider_fault 50) — reviews pending.
- Calibrations: C1 keep 60 s; C2 holder concentration fallback; C4 eligible counterparts (WSOL/USDC/USDT). Policy hash 858117cb…76e8.
- LIVE G05 via real code: JUP SPL + PYUSD Token-2022 (8 extensions) decoded on mainnet; PYUSD BLOCK precedence live.
- Tests on `integration`: 1219 pass + 3 opt-in live skipped; matrix families policy/numeric/provider_fault all pass.

## In progress
Wave 1 workflow (wf_46fc36cc-c57): reviews of policy+evidence; then receipts-client, agent, web, mcp (+ reviews).

## Blockers / founder actions
1. CoinGecko key: add Network secret in env meku-sentinel (host pro-api.coingecko.com + stream.coingecko.com, header x-cg-pro-api-key).
2. GitHub repo `mekusimeku/meku-sentinel` + Claude GitHub App access.
3. Worker secret COINGECKO_API_KEY after first deploy. 4. License choice (MIT proposed).

## Next
Merge remaining lanes → worker integration tests (workerd) → build → chunked deploy → hosted checks → review wave → release.
