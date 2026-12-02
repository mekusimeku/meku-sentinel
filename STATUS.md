# STATUS: MEKU SENTINEL (kept current; used to resume work)

Updated 2026-12-02 17:15 UTC by the lead. Development happens on branch `integration`, where every lane plus all review fixes are
merged. `main` is merged from `integration` at release.

## Hosted
- Deployed `7039975`: the full system, no slice fallbacks, every lane merged, at https://meku-sentinel.mekusi-team.workers.dev.
  `/api/v1/health` reports `buildSha`.
- Policy `demo-conservative-v1`, hash `d2eb236c…815e`. This hash comes after the canonical-USDT correction.
- Verified on hosted (docs/EVIDENCE_LEDGER.md):
  - full UI with SRI-checked lazy screens and no console errors
  - an assessment through the UI, with in-browser verification refusing NOT_ALLOW
  - receipts and independent CLI refusals
  - G12 autonomous watch, then expiry revocation
  - G13 read-time expiry
  - G22 official MCP client in both eras
  - Challenge Lab revocation
  - SSE delivery
  - Workers AI gpt-oss-20b EXPLAIN in 2.2–3.6 s after the runaway-reasoning and hedging fixes
  - fail-closed behaviour on RPC refusals

## Done
- All lanes reviewed independently and fixed: policy, receipts-client, evidence, agent, web (2 rounds), MCP. Each fix was
  re-verified by a separate adversarial agent before merging.
- Test gates at `7039975`: `pnpm test:all` 1,900 pass + 4 opt-in live tests skipped (unit, matrix, integration, workerd, web);
  Playwright 50/50; strict web size budget; secret scan clean.

## In progress
- Fixing the release-review findings, in three lanes each followed by an independent verifier:
  - verification-matrix families `watch_race`, `authorization` and `budget` (150 cases)
  - hosted operations and security: quotas per IP prefix, budget shares, retention, SSE resume, error envelopes
  - decision-path correctness: kill switch in flight, WebSocket fusion, revision ordering by evidence time, dormant transfer hook
- Docs and claims are corrected to the observed state, and every acceptance gate has a status in docs/EVIDENCE_LEDGER.md.

## Blockers (founder actions; docs/FOUNDER_STEPS.md)
1. CoinGecko key. As a container network secret it unblocks G03/G04/G06 live market runs. As the Worker secret `COINGECKO_API_KEY`
   it unblocks hosted market data, the WebSocket (G10/G11), holder concentration, issuer context, the AI's optional tools and the
   10-attempt performance sample.
2. Keyed Solana RPC as the Worker secret `SOLANA_RPC_URL` (recommended). Public RPCs refuse data methods from Cloudflare egress.
3. GitHub repository `mekusimeku/meku-sentinel` plus Claude GitHub App access, needed to push, run CI, publish and tag.

## Next
1. Apply the release-review findings, then redeploy and re-check hosted.
2. Once the keys are in: live market runs, the performance sample (`scripts/perf-sample.mjs`), screenshots, final README release status
   and SUBMISSION numbers.
3. Merge into `main`, then push, publish and tag the deployed SHA once GitHub access exists.
