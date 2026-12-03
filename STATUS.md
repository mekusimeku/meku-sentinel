# STATUS: MEKU SENTINEL (kept current; used to resume work)

Updated 2026-12-03 ~14:25 UTC by the lead. Release: code commit `5bd7683` (5bd7683d815daa1547022da2f0c1998be59a71e0), deployed
and verified (DEPLOY-5bd7683). `5bd7683` = `561271e` plus one CSS line in apps/web/src/assessment.css (`.sentence` gets
`overflow-wrap: anywhere`, so AI-trace sentences wrap long unbroken tokens), found by the first GitHub Actions run (CI-a186b03).
apps/worker, packages/, tests and .github are identical to `561271e`; the only other files changed since `561271e` outside docs
are `.env.example` (comments and example values for two existing storage-guard settings, 30f3f53) and
`scripts/live-market-sample.mjs` (new `--parallel` option, evidence tooling, b209596). `main` = `integration`. Commits after
`5bd7683` change only docs and evidence; apps/ and packages/ at `main` HEAD equal `5bd7683` (`git diff --stat 5bd7683 HEAD --
apps packages` prints nothing).
The release tag `v1.0.0` must target `5bd7683` (the local tag made earlier still points at `561271e`). It is not on GitHub: the
build session's git proxy refuses tag pushes (HTTP 403, TAG-561271e), so the founder creates it in GitHub Releases, target commit
`5bd7683` ("web: wrap long unbroken tokens in AI trace sentences"), after the two publication decisions (docs/FOUNDER_STEPS.md C.5).
History: `9144faa` (previous release) → `bb1329f` (first Helius fix) → `561271e` (overlapping-assessment fix found by the
pre-publication review, PREPUB-364e976) → `5bd7683` (UI wrap fix found by the first CI run, CI-a186b03). Rows `*-561271e` remain
valid evidence for the Worker and the evidence pipeline, whose code is identical at `5bd7683`; rows `*-bb1329f` and `*-9144faa`
remain valid history.
`git diff 9144faa 561271e -- apps packages tests` touches only Solana RPC evidence collection (packages/evidence), the budget's
circuit reporting (apps/worker/src/budget.ts, packages/contracts), the provider-fault matrix test and
tests/unit/rpc-heavy-circuit.test.ts; `git diff 561271e 5bd7683 -- apps packages tests` is the one CSS line.
Gates (docs/EVIDENCE_LEDGER.md): 33 PASS, 5 PARTIAL (G11, G26, G31, G37, G39), 2 NOT_RUN (G30, G40). G26 and G37 wait on making
the repository public and G39 on the video (founder steps); G11 (no live provider-side WebSocket drop observed) and G31 (no
written confirmation of CoinGecko's retention terms) are documented gaps.

## Hosted
- Deployed `5bd7683` at https://meku-sentinel.mekusi-team.workers.dev through the hash-verified relay on 2026-12-03 at 13:58:19Z
  (Worker version 24; manifest dd59aa35…11bc, bundle 8e3d1ae0…ca81, the same bytes as the fresh-clone and CI builds; secrets
  kept; DEPLOY-5bd7683). `/api/v1/health` at 14:01:33Z: `buildSha` 5bd7683, `status: ok`. After the README quickstart at 14:04Z
  it read `degraded` with solanaRpc DEGRADED, the documented limitation (QUICKSTART-5bd7683, HEALTH-561271e). Version 23
  (`561271e`; DEPLOY-561271e: manifest 1d6e6cb1…bbda, bundle e4266c1e…510f) stays available for rollback. Policy
  `demo-conservative-v1`, hash `3fb6309a…ebf3`. The workers.dev URL is the canonical URL and the receipt issuer.
- Custom domain https://sentinel.meku.farm: a forward the founder configured at meku.farm's DNS provider. Not verified: the
  connection is reset from the build machine, and the Cloudflare account has no zone or Workers custom domain (DOMAIN-bb1329f, DOMAIN-561271e).
  It still needs checking (founder action 2).
- CoinGecko key installed by the founder as a Worker secret: REST `OK`, plan `pro` (kept at `5bd7683`, DEPLOY-5bd7683). The
  WebSocket connects while a watch is active.
- Solana RPC: the founder's keyed Helius mainnet endpoint, stored as the Worker secret `SOLANA_RPC_URL`; the key never appears in
  any record (G05). The public endpoints remain as ordered fallbacks after it.
- Verified on hosted at `5bd7683` (docs/EVIDENCE_LEDGER.md, rows `*-5bd7683`):
  - `scripts/hosted-ui-check.mjs` 11/11 in external Chromium (UI-5bd7683: footer `5bd7683`, badge LIVE with health ok, a live
    assessment through the UI verified in the browser, 360 px with 0 px overflow on every screen, no console errors); AI-trace
    sentences now wrap at 320 px with DejaVu Sans forced (UI-320-5bd7683);
  - the README quickstart: JUP REVIEW, coverage 6/7, CLI exit 1 REFUSE NOT_ALLOW (QUICKSTART-5bd7683; fail-closed as designed);
  - rollback drill 9/9 (local workerd, 561271e ↔ 5bd7683; ROLLBACK-5bd7683).
- Verified on hosted at `561271e` (rows `*-561271e`; still the evidence for the Worker and the evidence pipeline, whose code is
  identical at `5bd7683`):
  - `scripts/hosted-check.mjs` 22/22 (HC-561271e): JUP ALLOW with coverage 7/7 while the Helius top-accounts read timed out at
    6 s and CoinGecko holders covered it; a 150 s watch with 6 assessments (start + 5 rechecks, revisions 1→6),
    `STREAM_RESTORED` and `RECHECK_TRIGGERED`, an adverse-recheck revocation and revocation at watch expiry; 0 `CIRCUIT_OPEN`;
  - the official MCP client in both protocol eras (G22-561271e);
  - `scripts/hosted-ui-check.mjs` 11/11 in external Chromium (G36-561271e: badge LIVE, footer `561271e`, 360 px);
  - live market runs on JUP (REVIEW: stale primary price) and a long-tail mint picked live, As3r…pump (BLOCK: reserve
    $36,312.15) (LIVE-MARKET-561271e); three overlapping JUP assessments with 0 `CIRCUIT_OPEN` and the network verified in each
    (OVERLAP-561271e);
  - deployed bundle secret scan 0 matches, including a Helius `api-key` rule (SCAN-DEPLOYED-561271e); rollback drill 9/9 (local
    workerd, bb1329f ↔ 561271e; ROLLBACK-561271e);
  - health: `ok` right after deploy and during the battery (DEPLOY-561271e, OVERLAP-561271e); `degraded` with solanaRpc DEGRADED
    and no circuit open at 12:09:49Z (HEALTH-561271e); `ok` again, solanaRpc OK, at 12:25Z after the README quickstart (JUP
    ALLOW 7/7, CLI exit 0, clone clean; QUICKSTART-e5c2b02).
- The screenshots in docs/screenshots were taken at `9144faa`; apps/web is identical at `561271e`, and `5bd7683` changes only how
  long tokens wrap in AI-trace sentences, so they remain representative.
- Earlier hosted runs at `bb1329f` and `9144faa` (rows `*-bb1329f`, `*-9144faa`) remain valid history.
- Live WebSocket, verified at `9144faa` only (WS-LIVE-9144faa; stream code unchanged at `561271e` and `5bd7683`): subscription
  confirmed, `RECHECK_TRIGGERED` from `COINGECKO_WS`, and a live ALLOW that was revoked 30 s later when the evidence turned.
- AI, verified at `bc19d7f` only (G16-KEY, HC-bc19d7f; packages/agent identical at `561271e` and `5bd7683`): PLAN 1,613 ms with
  2 read-only tools that returned OK; EXPLAIN 2,021 ms with 5 validated model sentences. Not re-run at `bb1329f` or `561271e`:
  this build machine's daily Workers AI share was used up (`BUDGET_DENIED`, the quota working). At `5bd7683` the quickstart's AI
  step was `BUDGET_EXHAUSTED` (QUICKSTART-5bd7683).

## Done
- Test gates at `5bd7683` from a fresh clone with the runner's default font (DejaVu Sans) forced (TESTS-5bd7683): install,
  typecheck, `pnpm test:all` 75 files, 2,398 tests pass (4 opt-in live tests skipped), `matrix: 1000/1000` (9/9 families) from
  one clean run; Playwright 52/52 (also with the container's default font); build clean (gitSha 5bd7683, dirty false, bundle
  8e3d1ae0…ca81); secret scan 0 findings. Earlier at `561271e` (TESTS-561271e): 2,398 tests, matrix 1000/1000 from run
  02de530d, Playwright 52/52, secret scan 0 findings over 304 tree files and 2,201 history objects.
- CI: GitHub Actions `ci` passes every step at `5bd7683` (CI-5bd7683,
  https://github.com/mekusimeku/meku-sentinel/actions/runs/47120307899): install, typecheck, test:all (2,398 tests passed, 4
  opt-in live tests skipped; matrix 1000/1000), Playwright 52/52, build bound to `5bd7683` with the same bundle bytes as the local
  build, secret scan 0 findings (313 files, 2,259 history objects). The founder enabled GitHub Actions on 2026-12-03
  (CI-ACTIONS); before that no run started on push (CI-561271e, CI-bb1329f). The first run, on docs commit `a186b03`
  (https://github.com/mekusimeku/meku-sentinel/actions/runs/47118198048), failed 1 of 52 Playwright tests, "no horizontal
  overflow at 320 px": after Verify receipt the page was 321 px wide, because the runner's default font (DejaVu Sans) is wider
  than the container's (Inter) and a hostile-fixture AI-trace sentence with a long unbroken token did not wrap (CI-a186b03).
  Fixed in `5bd7683`.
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
  call (HEALTH-561271e; again after QUICKSTART-5bd7683). No circuit is open then
  (`DOWN` would say so), and assessments run normally.
- The keyless public Solana RPCs, now only fallbacks after Helius, still answer Cloudflare egress with 429/403 (HC-561271e,
  RPC-32603-561271e, QUICKSTART-5bd7683). If Helius fails, SENTINEL fails closed.
- JUP's `getTokenLargestAccounts` on Helius sometimes times out at 6 s (HC-561271e; twice in OVERLAP-561271e; QUICKSTART-5bd7683)
  or answers with JSON-RPC error -32603, which makes the field ERROR (RPC-32603-561271e). CoinGecko holders then cover
  concentration (policy C2), and since `561271e` these failures never count toward the shared circuit.
- Workers AI has a 50-unit daily cap with per-client and per-network shares; once a client's share is used, AI is `BUDGET_DENIED`
  and the decision is unaffected.
- Maintenance note (low): at exactly 320 px with the wide DejaVu Sans font, the live long-tail line on the home screen (mint
  address plus the hint naming the CoinGecko trending-pools path) overflows by 10 px; none at 340/360 px and none at 320 px with
  Inter (UI-320-5bd7683). Not fixed in this release.
- Low-severity follow-ups: docs/INDEPENDENT_REVIEW.md "Known low-severity follow-ups" and the maintenance notes in
  PREPUB-364e976.

## Founder actions (docs/FOUNDER_STEPS.md)
GitHub Actions is done (enabled by the founder on 2026-12-03, CI-ACTIONS; G33 PASS). Open, in order:
1. Confirm the two publication decisions (docs/FOUNDER_STEPS.md C.5), then create the release tag `v1.0.0` in GitHub Releases
   with target commit `5bd7683` ("web: wrap long unbroken tokens in AI trace sentences"; not on GitHub yet, TAG-561271e), then
   make https://github.com/mekusimeku/meku-sentinel public. The founder created the repository; it is private now, with the
   full history on `main` and `integration` (G26/G37).
2. Check the `sentinel.meku.farm` forward (DOMAIN-bb1329f, DOMAIN-561271e). It must be a 301/302 redirect to the workers.dev URL; masked or iframe
   forwarding cannot work, because the app sends CSP `frame-ancestors 'none'`. Receipts are issued by the workers.dev origin.
3. Record the video (docs/VIDEO_SCRIPT.md) and submit the form (docs/SUBMISSION.md; deadline 2026-12-15 23:59 UTC). The founder
   alone submits and posts.
4. Optional: an iPhone hardware check (G30 is NOT_RUN; browser emulation only).
5. Optional: remove the CoinGecko key from the build environment's settings once no more container live tests are wanted.
