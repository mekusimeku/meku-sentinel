# STATUS: MEKU SENTINEL (kept current; used to resume work)

Updated 2026-12-03 04:30 UTC by the lead. Development happens on branch `integration`, where every lane plus all review fixes are
merged. `main` is merged from `integration` at release.

## Hosted
- Deployed `a909f00` at https://meku-sentinel.mekusi-team.workers.dev. `/api/v1/health` reports `buildSha`.
- Policy `demo-conservative-v1`, hash `3fb6309a…ebf3` (changed 2026-12-03 by the final-review policy fixes; was `d2eb236c…815e`).
- Verified on hosted at `a909f00` (docs/EVIDENCE_LEDGER.md: HC-, G22-, G36-a909f00):
  - `scripts/hosted-check.mjs`: 22/22 checks. They cover:
    - health, ready, HEAD and 405, keysets, session body validation;
    - an honest REVIEW, idempotency and owner-only reads;
    - status with payloadHash, the CLI refusing NOT_ALLOW, read-time expiry;
    - Challenge Lab revocation, with the live verifier refusing the replay receipt;
    - SSE with Last-Event-ID resume, 5 autonomous rechecks, and revocation at watch expiry.
  - The official MCP client in both protocol eras (2025-11-25 and 2026-07-28).
  - `scripts/hosted-ui-check.mjs`: 10/10 in external Chromium (SRI, all screens, in-browser verification, Lab, no console errors).
  - Workers AI gpt-oss-20b EXPLAIN in 3.6 s; the assessment end to end in 7.0 s.
- Degraded by design until the founder steps below: CoinGecko is `DISABLED` (no key) and keyless Solana RPCs refuse Cloudflare
  egress, so live assessments are REVIEW with little or no evidence. They are never ALLOW.

## Done
- Every lane was reviewed independently, fixed and re-verified (5 rounds; docs/INDEPENDENT_REVIEW.md).
- Test gates at `a909f00` on a clean tree:
  - `pnpm test:all`: 2,143 tests pass, plus 4 opt-in live tests skipped;
  - `matrix: 1000/1000` from one clean run;
  - Playwright 50/50 with the strict web size budget;
  - secret scan clean.

## In progress
- Final independent release review at `a909f00`: 5 dimensions (code delta, security/privacy/licensing, claims, Token-2022 policy,
  test integrity), each finding adversarially verified. Then fixes, a redeploy and a re-run of the hosted battery at the release
  commit.

## Blockers (founder actions; docs/FOUNDER_STEPS.md)
1. CoinGecko key as the Worker secret `COINGECKO_API_KEY`. It unblocks hosted market data, the WebSocket (G10/G11), holder
   concentration, issuer context, the AI's optional tools and the 10-attempt performance sample. As a network secret of the
   build environment (a new session picks it up), it also unblocks live container runs (G03/G04/G06).
2. Keyed Solana RPC as the Worker secret `SOLANA_RPC_URL`. Keyless public RPCs refuse Cloudflare egress: all of them did at
   2026-12-03 04:01 UTC.
3. GitHub repository `mekusimeku/meku-sentinel` plus Claude GitHub App access, needed to push, run CI, publish and tag.

## Next
1. Fix the confirmed final-review findings, redeploy, and re-run `scripts/hosted-check.mjs`, the MCP transcripts and
   `scripts/hosted-ui-check.mjs` at the release commit.
2. Once the keys are in: live market runs, the performance sample (`scripts/perf-sample.mjs`), screenshots, the final README
   release status and the SUBMISSION numbers.
3. Merge into `main`, then push, publish and tag the deployed SHA once GitHub access exists.
