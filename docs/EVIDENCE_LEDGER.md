# Evidence ledger

Statuses: PASS / FAIL / BLOCKED / NOT_RUN. Environments: unit, fixture, integration (local workerd), live (real provider from the
build container), hosted (deployed Worker, external check), device. A matrix case is only counted when it executed through the
actual implementation. Raw sponsor responses are never stored in this repo.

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
| G16-hosted | 2026-12-02T13:44Z/13:48:57Z | ac1e36b/c608177 | hosted (Workers AI binding) | interactive assessment | real model call: plan, tool selection, validated explanation, model/status/timing | gpt-oss-120b PLAN ok 6.9–7.4 s, EXPLAIN ok 5.1–7.4 s; planner chose cg_token_info_crosscheck → refused by server budget gate (OVER_BUDGET, CoinGecko key absent); 6 MODEL sentences digit-free with valid evidence ids | PASS (tool results pending CoinGecko key) | |
| PERF-1 | 2026-12-02T13:48–13:49Z | c608177 | hosted | 2 interactive assessments | p95 ≤ 20 s | 17.4 s, 15.6 s (AI ~12–14 s of it) | PASS (n=2, indicative) | |
