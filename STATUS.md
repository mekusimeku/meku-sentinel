# STATUS: MEKU SENTINEL (kept current; used to resume work)

Updated 2026-12-02 14:40 UTC by the lead. Branches: `integration` is where development happens (all lanes merged, reviews being applied). `main` is the lead docs hub, merged from `integration` at release.

## Hosted
- Deployed `fd42751` (full system, no slice fallbacks) at https://meku-sentinel.mekusi-team.workers.dev. `/api/v1/health` reports `buildSha`.
- Verified on hosted (docs/EVIDENCE_LEDGER.md):
  - security headers and UI
  - receipts, with independent CLI refusals
  - G12 autonomous watch and expiry revocation
  - G13 read-time expiry
  - G22 official MCP client, both protocol eras
  - Challenge Lab revocation
  - SSE delivery
  - Workers AI gpt-oss-20b PLAN and EXPLAIN in about 2–3 s each
  - fail-closed behaviour on RPC refusals

## Done
- All lanes merged: contracts, policy, evidence, receipts, client, agent, web, MCP and worker.
- Independent reviews applied for policy (7 findings) and receipts-client (5 findings).
- AI model revised from 120b to 20b after hosted timeouts, with measurements in docs/AI_PROVIDER.md.
- Test gates: `pnpm test:all` 1715 pass + 4 opt-in live skipped (unit, matrix, integration, workerd, web). Playwright 21/21.

## In progress
- Workflow wf_ba747a31-e2a fixes the web, mcp, agent and evidence review findings in worktrees `/home/user/wt/fix-*` (branches
  `fix/*`), each followed by an adversarial verifier. Then: merge into `integration`, redeploy and recheck on hosted.
- Lead follow-ups after the merges:
  - `prove()` should not retry 429s.
  - The EXPLAIN prompt must attribute the decision only to reasons of matching severity.

## Blockers (founder actions; see docs/FOUNDER_STEPS.md)
1. CoinGecko key. As a container network secret it unblocks G03/G04/G06 live market runs. As the Worker secret `COINGECKO_API_KEY`
   it unblocks hosted market data, the WebSocket (G10/G11), holder concentration, issuer context and AI tool calls.
2. Keyed Solana RPC as the Worker secret `SOLANA_RPC_URL` (recommended). Public RPCs refuse data methods from Cloudflare egress.
3. GitHub repository `mekusimeku/meku-sentinel` plus Claude GitHub App access, needed to push, run CI and publish.

## Next
Merge the fix lanes, then:
- deploy
- run the hosted re-check
- once the keys are in: live market runs, a 10-attempt performance sample, screenshots and video script
- final independent review on the release SHA
- secret scan of the tree, history, dist and the deployed bundle
- README release status and SUBMISSION.md
- push, publish and tag (after GitHub access)
