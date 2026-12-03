# STATUS: MEKU SENTINEL (kept current; used to resume work)

Updated 2026-12-03 08:35 UTC by the lead. Release: code commit `9144faa`, deployed and verified. `main` = `integration`. Commits
after `9144faa` change only docs, evidence files and evidence scripts (`git diff 9144faa main -- apps packages` is empty).

## Hosted
- Deployed `9144faa` at https://meku-sentinel.mekusi-team.workers.dev (`/api/v1/health` `buildSha`), through the hash-verified relay
  (manifest 7182fa84…fc07, bundle a6d432e8…20e1). Policy `demo-conservative-v1`, hash `3fb6309a…ebf3`.
- CoinGecko key installed by the founder as a Worker secret: REST `OK`, plan `pro`. The WebSocket connects while a watch is active.
- Verified on hosted at `9144faa` (docs/EVIDENCE_LEDGER.md, rows `*-9144faa`):
  - `scripts/hosted-check.mjs` 22/22, including autonomous rechecks, a CoinGecko WebSocket-triggered recheck, an adverse-recheck
    revocation and revocation at watch expiry;
  - the official MCP client in both protocol eras;
  - `scripts/hosted-ui-check.mjs` 11/11 in external Chromium (badge LIVE, footer build SHA, 360 px), screenshots in docs/screenshots;
  - live market runs on JUP (REVIEW: stale primary trade) and a long-tail mint picked live (BLOCK: reserve $31.9k);
  - live WebSocket: subscription confirmed, `RECHECK_TRIGGERED` from `COINGECKO_WS`, and a live ALLOW that was revoked 30 s later
    when the evidence turned;
  - deployed bundle secret scan 0 matches; rollback drill 9/9 (local workerd, a909f00 ↔ 9144faa).
- AI (bc19d7f, agent code unchanged since then): PLAN 1.6 s with 2 read-only tools that returned OK; EXPLAIN 2.0 s with 5 validated
  model sentences.

## Done
- Test gates at `9144faa` from a fresh clone: typecheck; `pnpm test:all` 2,391 tests pass (4 opt-in live tests skipped);
  `matrix: 1000/1000` from one clean run; Playwright 52/52 with the strict size budget; build; secret scan 0 findings.
- Six independent review rounds plus the final release review: 40 confirmed findings fixed and re-verified
  (docs/INDEPENDENT_REVIEW.md). The hosted battery found one more defect at bc19d7f (the web health guard rejected the WebSocket
  state `DISCONNECTED`, so the badge said UNKNOWN); it is fixed in 9144faa and retested.

## Known limitations (documented, not blocking)
- Keyless public Solana RPCs rate-limit Cloudflare egress (429/403). SENTINEL fails closed, and slow RPC retries can use most of
  the 10 s interactive evidence budget, which then leaves no time for AI PLAN (trace status `TIMEOUT`). A keyed RPC fixes both.
- Workers AI has a 50-unit daily cap with per-client and per-network shares; once a client's share is used, AI is `BUDGET_DENIED`
  and the decision is unaffected.
- Low-severity follow-ups: docs/INDEPENDENT_REVIEW.md "Known low-severity follow-ups".

## Founder actions (docs/FOUNDER_STEPS.md)
1. Keyed Solana RPC as the Worker secret `SOLANA_RPC_URL` (recommended; see the limitation above).
2. GitHub repository `mekusimeku/meku-sentinel` plus Claude GitHub App access, needed to push, run CI on the same SHA, publish and
   tag (G26/G33/G37).
3. Remove the CoinGecko key from the build environment's settings once no more container live tests are wanted.
4. Video (docs/VIDEO_SCRIPT.md) and the submission form (docs/SUBMISSION.md); social posts are the founder's.
