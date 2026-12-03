# STATUS: MEKU SENTINEL (kept current; used to resume work)

Updated 2026-12-03 ~12:35 UTC by the lead. Release: code commit `561271e` (561271eba4c13e963c7864096e134fe441797fce), deployed
and verified. `main` = `integration`. Commits after `561271e` change only docs (ledger, evidence files, release docs) and
`scripts/live-market-sample.mjs` (new `--parallel` option, evidence tooling); apps/ and packages/ at `main` HEAD equal `561271e`.
The release tag `v1.0.0` exists locally at `561271e`; the build session's git proxy refuses tag pushes (HTTP 403, TAG-561271e),
so the founder creates it on GitHub (docs/FOUNDER_STEPS.md C.5).
History: `9144faa` (previous release) → `bb1329f` (first Helius fix) → `561271e` (overlapping-assessment fix found by the
pre-publication review, PREPUB-364e976). Rows `*-bb1329f` and `*-9144faa` remain valid history.
`git diff 9144faa 561271e -- apps packages tests` touches only Solana RPC evidence collection (packages/evidence), the budget's
circuit reporting (apps/worker/src/budget.ts, packages/contracts), the provider-fault matrix test and
tests/unit/rpc-heavy-circuit.test.ts.

## Hosted
- Deployed `561271e` at https://meku-sentinel.mekusi-team.workers.dev (`/api/v1/health` `buildSha` 561271e; status `ok` right after deploy and during the battery,
  DEPLOY-561271e and OVERLAP-561271e; `degraded` with solanaRpc DEGRADED and no circuit open at 12:09:49Z, HEALTH-561271e; `ok` again, solanaRpc OK,
  at 12:25Z after the README quickstart (JUP ALLOW 7/7, CLI exit 0, clone clean), QUICKSTART-e5c2b02), through
  the hash-verified relay (DEPLOY-561271e: manifest 1d6e6cb1…bbda, bundle e4266c1e…510f, secrets kept). Policy
  `demo-conservative-v1`, hash `3fb6309a…ebf3`. The workers.dev URL is the canonical URL and the receipt issuer.
- Custom domain https://sentinel.meku.farm: a forward the founder configured at meku.farm's DNS provider. Not verified: the
  connection is reset from the build machine, and the Cloudflare account has no zone or Workers custom domain (DOMAIN-bb1329f, DOMAIN-561271e).
  It still needs checking (founder action 3).
- CoinGecko key installed by the founder as a Worker secret: REST `OK`, plan `pro`. The WebSocket connects while a watch is active.
- Solana RPC: the founder's keyed Helius mainnet endpoint, stored as the Worker secret `SOLANA_RPC_URL`; the key never appears in
  any record (G05). The public endpoints remain as ordered fallbacks after it.
- Verified on hosted at `561271e` (docs/EVIDENCE_LEDGER.md, rows `*-561271e`):
  - `scripts/hosted-check.mjs` 22/22 (HC-561271e): JUP ALLOW with coverage 7/7 while the Helius top-accounts read timed out at
    6 s and CoinGecko holders covered it; a 150 s watch with 6 assessments (start + 5 rechecks, revisions 1→6),
    `STREAM_RESTORED` and `RECHECK_TRIGGERED`, an adverse-recheck revocation and revocation at watch expiry; 0 `CIRCUIT_OPEN`;
  - the official MCP client in both protocol eras (G22-561271e);
  - `scripts/hosted-ui-check.mjs` 11/11 in external Chromium (G36-561271e: badge LIVE, footer `561271e`, 360 px); the screenshots
    in docs/screenshots were taken at `9144faa` (apps/web is identical at `561271e`);
  - live market runs on JUP (REVIEW: stale primary price) and a long-tail mint picked live, As3r…pump (BLOCK: reserve
    $36,312.15) (LIVE-MARKET-561271e); three overlapping JUP assessments with 0 `CIRCUIT_OPEN` and the network verified in each
    (OVERLAP-561271e);
  - deployed bundle secret scan 0 matches, including a Helius `api-key` rule (SCAN-DEPLOYED-561271e); rollback drill 9/9 (local
    workerd, bb1329f ↔ 561271e; ROLLBACK-561271e).
- Earlier hosted runs at `bb1329f` and `9144faa` (rows `*-bb1329f`, `*-9144faa`) remain valid history.
- Live WebSocket, verified at `9144faa` only (WS-LIVE-9144faa; stream code unchanged at `561271e`): subscription confirmed,
  `RECHECK_TRIGGERED` from `COINGECKO_WS`, and a live ALLOW that was revoked 30 s later when the evidence turned.
- AI, verified at `bc19d7f` only (G16-KEY, HC-bc19d7f; packages/agent identical at `561271e`): PLAN 1,613 ms with 2 read-only tools
  that returned OK; EXPLAIN 2,021 ms with 5 validated model sentences. Not re-run at `bb1329f` or `561271e`: this build machine's
  daily Workers AI share was used up (`BUDGET_DENIED`, the quota working).

## Done
- Test gates at `561271e` from a fresh clone (TESTS-561271e): typecheck 0 errors; `pnpm test:all` 75 files, 2,398 tests pass
  (4 opt-in live tests skipped); `matrix: 1000/1000` (9/9 families) from one clean run (02de530d); Playwright 52/52; build clean;
  secret scan 0 findings over 304 tree files and 2,201 history objects (file versions and directory listings).
- CI: .github/workflows/ci.yml is on GitHub and registered (`ci`, active). No run started on push (CI-561271e, CI-bb1329f) until
  the founder enabled GitHub Actions on 2026-12-03 (CI-ACTIONS); the first run is on the commit that records this. The same steps
  pass from a clean clone (TESTS-561271e).
- Six review rounds by AI agents separate from the implementers, each finding checked by an adversarial agent
  (docs/INDEPENDENT_REVIEW.md). Round 6, the final release review at `a909f00`, confirmed 40 findings (0 critical, 0 high,
  15 medium, 25 low) and refuted one; that file gives each group's disposition and the low-severity follow-ups left open.
  The hosted battery then found a defect at bc19d7f (UI-bc19d7f: the web health guard rejected the WebSocket state
  `DISCONNECTED`, so the badge said UNKNOWN); it is fixed in 9144faa and retested.
- Hosted defect at `9144faa`, found in the first runs on Helius (HELIUS-9144faa): JUP's `getTokenLargestAccounts` often took longer than 3.5 s (later runs 1.3-5.9 s, some over 6 s); the
  3.5 s failover cap plus timeout retries made three consecutive failures and opened the shared Solana RPC circuit for 30 s, so the
  next assessments got `CIRCUIT_OPEN` (REVIEW, `NETWORK_UNVERIFIED`, coverage 3/7). Fail-safe but release-blocking. Fixed in
  `bb1329f`: that method gets one attempt of up to 6 s per endpoint, a TIMEOUT there is not retried, and missing holder data is
  covered by CoinGecko holders (policy C2). Re-verified: 0 `CIRCUIT_OPEN` over three back-to-back JUP assessments (HELIUS-bb1329f)
  and the whole 150 s hosted watch (HC-bb1329f).
- Pre-publication review of `364e976` (code = `bb1329f`; PREPUB-364e976: five reviewer agents, then one skeptic agent per
  medium-or-higher finding): no secret or personal data in any reachable blob, commit message, tag or evidence file. It found
  that three overlapping assessments whose top-accounts reads all time out still opened the shared circuit (reproduced with the
  real collector and SqlBudget). Fixed in `561271e`: `getTokenLargestAccounts` failures never count toward the circuit; they are
  still recorded in provider health, and CoinGecko holders cover the field (policy C2). Re-verified:
  tests/unit/rpc-heavy-circuit.test.ts (the new tests fail without the fix; TESTS-561271e), OVERLAP-561271e (two overlapping
  timeouts on hosted, 0 `CIRCUIT_OPEN`; the three-timeout case is pinned by the test) and HC-561271e. Its documentation findings
  are fixed in the docs; its low items are maintenance notes in that row.

## Known limitations (documented, not blocking)
- Hosted health reads `status: degraded` with `solanaRpc: DEGRADED` whenever the most recent Solana RPC call failed, for example a fallback's 429/403 or a timeout during failover
  (a JSON-RPC error such as Helius' -32603 arrives as HTTP 200 and counts as a transport success), until the next successful RPC
  call (HEALTH-561271e). No circuit is open then
  (`DOWN` would say so), and assessments run normally.
- The keyless public Solana RPCs, now only fallbacks after Helius, still answer Cloudflare egress with 429/403 (HC-561271e,
  RPC-32603-561271e). If Helius fails, SENTINEL fails closed.
- JUP's `getTokenLargestAccounts` on Helius sometimes times out at 6 s (HC-561271e; twice in OVERLAP-561271e) or answers with
  JSON-RPC error -32603, which makes the field ERROR (RPC-32603-561271e). CoinGecko holders then cover concentration (policy C2),
  and since `561271e` these failures never count toward the shared circuit.
- Workers AI has a 50-unit daily cap with per-client and per-network shares; once a client's share is used, AI is `BUDGET_DENIED`
  and the decision is unaffected.
- Low-severity follow-ups: docs/INDEPENDENT_REVIEW.md "Known low-severity follow-ups" and the maintenance notes in
  PREPUB-364e976.

## Founder actions (docs/FOUNDER_STEPS.md)
1. Confirm the two publication decisions, then create the release tag `v1.0.0` at `561271e` on GitHub (docs/FOUNDER_STEPS.md C.5;
   not on GitHub yet, TAG-561271e), then make https://github.com/mekusimeku/meku-sentinel public. The founder created the
   repository; it is private now, with the full history on `main` and `integration` (G26/G37).
2. Done 2026-12-03: GitHub Actions enabled by the founder (CI-ACTIONS); the first `ci` run is on the commit that records it (G33).
3. Check the `sentinel.meku.farm` forward (DOMAIN-bb1329f, DOMAIN-561271e). It must be a 301/302 redirect to the workers.dev URL; masked or iframe
   forwarding cannot work, because the app sends CSP `frame-ancestors 'none'`. Receipts are issued by the workers.dev origin.
4. Record the video (docs/VIDEO_SCRIPT.md) and submit the form (docs/SUBMISSION.md). The founder alone submits and posts.
5. Optional: an iPhone hardware check (G30 is NOT_RUN; browser emulation only).
6. Optional: remove the CoinGecko key from the build environment's settings once no more container live tests are wanted.
