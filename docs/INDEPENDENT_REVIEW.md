# Independent technical review

## Who reviewed, and what "independent" means here
Every review below was done by **AI agents (Claude) separate from the agents that wrote the code**, not by human auditors. Each
reviewer:
- started with no access to the implementer's conversation or reasoning, only the code, the mission specification and the
  hosted deployment;
- worked in its own git worktree, detached at the reviewed commit;
- had to back every finding with a file and line, a command and its output, or a failing test it wrote.

Every finding was then given to a **second, adversarial agent** whose instructions were to refute it. A finding counts only if that
agent could not refute it. Fixes were made by further agents in isolated worktrees. Each fix branch was re-verified by yet another
separate agent before it was merged. The lead merged only branches whose verifier answered MERGE or MERGE_WITH_FOLLOWUPS, then
closed the follow-ups.

What this does not replace: a human security audit, real-money testing (SENTINEL never moves money), and browser coverage
outside Chromium.

## Rounds

| Round | Date (UTC) | Scope and commit | Reported → confirmed | Outcome |
|---|---|---|---|---|
| 1. Lane reviews | 2026-12-02 | policy 8051832, evidence 830409b, receipts-client 7704c1b, agent 0ff6f42, web 35534a4, MCP cc6b416 | 51 findings: 2 high, 14 medium, 35 low; 0 critical | fixed in round 2 |
| 2. Lane fixes + verification | 2026-12-02 | web 84d52ad → db70d63 (2 rounds), MCP a1a3308, agent 86f0fdb, evidence 6e9e42b | 45 fixes; the first web verifier answered DO_NOT_MERGE (SRI fail-open with code splitting), fixed in a second web round | merged with follow-ups |
| 3. Release review | 2026-12-02 | 38f9727 (hosted 7039975); 4 dimensions: security, correctness, claims, hosted | Confirmed: 1 high, 14 medium, 36 low (51); 3 refuted (CLAIMS-22, HOSTED-3, HOSTED-13); 54 in all (the summary's "54 reported + 4 found by verifiers" does not match: see the note below the table) | fixed in round 4 |
| 4. Release fixes + verification | 2026-12-02 | matrix 3424e71, ops 0e3d10a, decision 2573e82 | all confirmed findings fixed or documented; the fix lanes also found and fixed 2 new bugs (below) | merged with follow-ups |
| 5. Follow-ups | 2026-12-03 | worker 6854af5, client 51bcb87; lead commits 8e9f377, ce18e8b, a909f00 | 15 items fixed, each re-verified; the last 4 verifier notes closed in a909f00 | merged |
| 6. Final release review | 2026-12-03 | a909f00 (hosted a909f00); 5 dimensions: code delta since round 3, security/privacy/licensing, claims, Token-2022 policy, test integrity | see "Round 6" | see "Round 6" |
| 7. Pre-publication review | 2026-12-03 | 364e976 (code = bb1329f); 5 dimensions: secrets and full history, scope and licensing, public claims, the bb1329f diff, release hygiene | see "Pre-publication review" | one code fix in 561271e, doc fixes, maintenance notes (PREPUB-364e976) |

Round 3 counts: the confirmed (51) and refuted (3) findings make 54, but the round's summary also gave 54 reported plus 4 found
by verifiers, which is 58. It does not say whether the 4 verifier findings are part of the 54, or which 4 findings are missing
from the dispositions. The per-finding records are not in this repository, so the gap of 4 is left open here rather than guessed.

## The findings that mattered most
- **The verification matrix ran 850 of 1,000 cases** (round 3, CLAIMS-1, high). Three families (watch_race, authorization,
  budget) had no harness. All 1,000 now execute against the real implementation. Reports are bound to one clean run at the current
  HEAD, so stale or partial reports never total 1000/1000. Building those harnesses found two real bugs, both fixed:
  - concurrent duplicates of one `requestId` each committed an assessment;
  - the CoinGecko WebSocket ignored its daily message budget.
- **Pool selection by largest reported reserve** (round 1, evidence, high): inflated or fake reserves could pick the pool. Now:
  eligible counterparts only, activity checks, and a two-pool cross-check.
- **The browser verifier checked the server's echo of the intent, not the intent the user submitted** (round 1, web, high). It
  now binds to the submitted intent and screen.
- **Kill switch vs. an assessment already in flight** (round 3, CORRECTNESS-1): an assessment in flight could still commit an
  ALLOW. Now the commit refuses it, and the sweep revokes every current live ALLOW.
- **WebSocket price fusion could replace an invalid REST price**, turning REVIEW into ALLOW (CORRECTNESS-2). Fusion now only
  refreshes a valid REST price.
- **Commit order instead of evidence order** (CORRECTNESS-3): an ALLOW built from older evidence could supersede a newer BLOCK.
  Decisions are now ordered by evidence time (`subjects.evidence_at`).
- **A dormant transfer hook with a live authority got ALLOW** (CORRECTNESS-4): that authority can install a sell-blocking hook at
  any time. It is now REVIEW.
- **Hosted abuse limits** (SECURITY-1/2/3):
  - IPv6 address rotation bypassed per-IP limits, and one client could hold every watch slot or drain the shared AI and
    CoinGecko budgets;
  - now: keyed /64 client buckets and /48 network buckets (IPv4: the address and its /24), per-client and per-network
    shares, and caps that fail closed;
  - remaining residual: an attacker spread over several separate networks (docs/THREAT_MODEL.md).
- **Receipt status was not bound to the payload** (round 3, found by a verifier): a stolen key plus any live ALLOW could have
  vouched for another intent. `ReceiptStatus.payloadHash` now binds the status to the exact signed payload. This is a documented
  breaking change for strict parsers.

Full per-finding records (ids, evidence, fixes and verifier verdicts) are kept with the review runs. Where a finding changed a
contract or a documented behaviour, the commit message and docs/INTERFACES.md say so.

## Round 6: final release review at a909f00
Five reviewer agents, one per dimension: code delta since round 3, security/privacy/licensing, claims, Token-2022 policy, and test
integrity. They reported 36 findings, and the adversarial verifiers found 5 more. One was refuted (DELTA-2). **40 were confirmed:
0 critical, 0 high, 15 medium, 25 low.** Severity after verification:

| Group | Findings | Disposition |
|---|---|---|
| Challenge Lab and abuse limits | DELTA-1 (two Lab watches shared one subject), SECURITY-1 (anonymous demo-catalog refresh not single-flight), SECURITY-2 (no Lab injection quota), SECURITY-3 (no SSE stream cap), two SECURITY-MISSED (storage growth inside every quota; replay recheck storage) | Fixed in the worker lane: per-watch replay subject, single-flight catalog refresh, injection quotas and one-day Lab retention, per-session/per-client SSE caps, a per-network/per-environment storage guard. Verifier round 3: MERGE_WITH_FOLLOWUPS (round 2 had answered DO_NOT_MERGE on an under-measured storage bound, repaired in round 3). |
| Privacy text | DELTA-3, SECURITY-4, CLAIMS-8 (keyed client hashes kept with a watch for 7 days) | The stronger promise was made true: a watch's keyed client and network hashes are nulled when it ends; texts aligned. |
| Hygiene | SECURITY-5 (prototype names served as assets), SECURITY-6 (unauthenticated deploy-relay route) | Own-entry asset lookup; the relay needs a per-deploy stage token and bounds its KV use. |
| Publication | SECURITY-7 (Claude session URLs in commit messages), SECURITY-8 (operational notes, stale STATUS) | SECURITY-7: open founder decision (docs/FOUNDER_STEPS.md C.5; default: keep the trailers). SECURITY-8: STATUS refreshed at the release commit. |
| Token-2022 policy | TOKEN2022-1 to 6 and MISSED (latent fee authority was ALLOW; "established issuer" overstated a listing; model prose could allege malice; controllers missing; description out of date; metadata rules ignored; a synthetic example shown as live) | Fixed in the policy lane: latent fee authority is REVIEW, a provider listing is named as such and never vets an issuer, an allegation guard on model prose, controllers reported, description rewritten (new policy hash `3fb6309a…ebf3`). Verifier round 3: MERGE_WITH_FOLLOWUPS. |
| Tests | TESTS-1 to 7 and MISSED (engine findings, receipt expiry, kill-switch and access-end conditions, matrix pass recording, untracked-file run binding, verifier key window, agent_fault oracle) | Each now has a test that fails under the mutation the finding describes (worker and policy lanes). |
| Claims | CLAIMS-1 to 11 and MISSED, TESTS-8 | Lead fixes in 2992579 and 53dc68b: the Wrangler path deploys the built bundle, a CI workflow and a rollback drill exist, the submission packet's AI and CoinGecko claims are conditional on hosted rows, numbers corrected, the kill-switch var caveat documented. The gate table is refreshed at the release commit. |

Low-severity follow-ups that the verifiers left open are listed under "Known low-severity follow-ups" below. Per the founder's
release priority (2026-12-03), they are documented for maintenance instead of reopening approved modules.

## Hosted verification (2026-12-03: bc19d7f, 9144faa, bb1329f; 561271e and the release commit 5bd7683 in the sections below)
The hosted batteries found two defects the reviews had not. Both are fixed and retested. `bb1329f` fixed the second one for one
assessment at a time; the pre-publication review below found a remaining overlapping case, fixed in `561271e`. The first GitHub
Actions run then found a UI wrap defect at 320 px, fixed in `5bd7683`, which is the release commit (deployed, health buildSha
`5bd7683`; DEPLOY-5bd7683).
- **UI-bc19d7f (medium, user-visible):** found at `bc19d7f` (first deployment with the CoinGecko key installed). The web health
  guard accepted only provider states, but the Worker reports the CoinGecko WebSocket with its stream status (`DISCONNECTED`
  while no watch runs). The guard rejected the whole health document, so the badge read UNKNOWN and the footer showed no build
  SHA. Fixed in `9144faa`: the guard accepts every contracts `StreamStatus` value and still rejects unknown ones; the recheck hint
  and the developers table treat `CONNECTED` as the usable stream. Retested with the full gates from a fresh clone and the
  hosted UI check at `9144faa` (11/11, ledger G36-9144faa), again at `bb1329f` (11/11, footer `bb1329f`, badge LIVE;
  G36-bb1329f), at `561271e` (11/11, footer `561271e`, badge LIVE; G36-561271e) and at `5bd7683` (11/11, footer `5bd7683`,
  badge LIVE with health ok; UI-5bd7683).
- **HELIUS-9144faa (fail-safe, release-blocking):** found at `9144faa` in the first hosted runs with the founder's keyed Helius
  mainnet endpoint (Worker secret `SOLANA_RPC_URL`; the key is never logged). Connectivity passed: every chain call went to
  Helius and genesis proved mainnet. But JUP's `getTokenLargestAccounts` often took longer than 3.5 s on Helius (later runs
  1.3-5.9 s, some over 6 s). The 3.5 s failover cap timed it out, and the timeout retries made three consecutive failures,
  which opened the shared Solana RPC circuit. The next two assessments got `CIRCUIT_OPEN` on every endpoint: REVIEW with
  `NETWORK_UNVERIFIED`, coverage 3/7. Never ALLOW, but each JUP assessment or watch recheck degraded the service for 30 s.
  Fixed in `bb1329f`: that method gets one attempt of up to 6 s per endpoint, a TIMEOUT there is not retried, and missing
  holder data is covered by CoinGecko holders (policy C2). Other methods keep the 3.5 s cap and their retries. The
  provider-fault matrix now judges recovery per endpoint. Retested at `bb1329f` (earlier evidence; the retest at `561271e` is
  under "Pre-publication review", the release commit `5bd7683` under "First GitHub Actions run"):
  - TESTS-bb1329f, fresh clone: typecheck 0 errors; 74 files, 2,395 tests passed, 4 opt-in live tests skipped; matrix 1000/1000
    (9/9 families, run d9957ce9); Playwright 52/52; build clean; secret scan 0 findings. The new tests fail on the old code.
  - HELIUS-bb1329f, hosted: three JUP assessments back to back, 0 `CIRCUIT_OPEN`, genesis OK on Helius each time. Top accounts
    answered in 4,965 and 4,997 ms; one TIMEOUT at 6,001 ms (one attempt) was covered by CoinGecko holders (coverage 7/7).
  - HC-bb1329f, hosted battery: 22/22 PASS with a 150 s watch, 0 `CIRCUIT_OPEN` over the whole run; afterwards health `ok` and
    solanaRpc `OK`.

## Pre-publication review (2026-12-03, PREPUB-364e976)
Method: five independent, read-only reviewer agents checked `364e976` (code identical to `bb1329f`) before publication, one per
dimension: secrets and the full git history; scope and licensing; public claims against docs/EVIDENCE_LEDGER.md; an adversarial
review of the `bb1329f` diff; release hygiene. Each finding rated medium or higher went to a skeptic agent that tried to refute it
(12 skeptics). Unlike the method described at the top, low findings did not get a skeptic. The ledger records no separate
fix verifier for this round; the fix is backed by the retest below.

Outcome, as recorded in PREPUB-364e976:
- **No secret or personal data** in any reachable blob, commit message, tag or evidence file. The commit author is the GitHub
  noreply identity. LICENSE (MIT) and NOTICE scope are correct.
- **Confirmed and fixed in `561271e`:** three overlapping assessments whose top-accounts reads all time out still opened the
  shared Solana RPC circuit. `bb1329f` gave each assessment one heavy-read TIMEOUT, but the circuit counter is shared. Reproduced
  with the real collector and SqlBudget. Its skeptic rated it low; it was fixed anyway because JUP is the first demo button.
  Now failures of `getTokenLargestAccounts` never count toward the circuit; they are still recorded in provider health, and
  CoinGecko holders cover the lost field (policy C2). Other RPC failures count as before.
- **Confirmed and fixed in the docs:** release docs uncommitted; tag v1.0.0 still on `9144faa`; "either key type works" claimed
  without a live Demo-key run (now: paid key verified live, Demo path tested offline); FOUNDER_STEPS out of date; clean-clone
  steps lacked the Playwright browser install; "history blobs" counts objects; "6 rechecks" is 6 assessments; stale RPC wording
  in THREAT_MODEL; a refusal code in VIDEO_SCRIPT.
- **Left as maintenance notes (low):** a fallback endpoint's 5xx during failover proving still counts toward the circuit (never
  observed on hosted); the secret-scan rules miss RPC keys embedded in a URL path; `tsconfig.tsbuildinfo` is tracked; evidence
  files name build-machine scratch paths for screenshots; the KV namespace id is in the wrangler config (an identifier, not a
  secret).
- **Refuted (one medium):** CoinGecko-derived values in evidence files. They are a few dozen dated, normalized sample values
  with provenance links, not a data history; NOTICE limits MIT to original code and docs; gate G31 already discloses the open
  terms question.

Retest at `561271e`:
- TESTS-561271e, fresh clone: typecheck 0 errors; 75 files, 2,398 tests passed, 4 opt-in live tests skipped; matrix 1000/1000
  (9/9 families, run 02de530d); Playwright 52/52; build clean; secret scan 0 findings over 304 tree files and 2,201 history
  objects (file versions and directory listings). New tests cover the circuit exemption in the transport and RPC layers and,
  with the real collector and SqlBudget, three overlapping heavy-read timeouts: the circuit stays closed and the next
  collection verifies the network, while ordinary failures still open it. They fail without the fix (2 of 15).
- OVERLAP-561271e, hosted: three JUP assessments sent at once. Top accounts: TIMEOUT 6,000 ms, OK 4,254 ms, TIMEOUT 6,000 ms;
  0 `CIRCUIT_OPEN`; network verified in each; all REVIEW (stale primary price). The next assessment verified the network on
  Helius (top accounts OK in 5,261 ms); health `ok`, solanaRpc `OK`. This live run had two overlapping timeouts, not three; the
  three-timeout case is pinned by tests/unit/rpc-heavy-circuit.test.ts.
- HC-561271e, hosted battery: 22/22 PASS with a 150 s watch. JUP ALLOW with coverage 7/7: the Helius top-accounts read timed
  out at 6 s (one attempt) and CoinGecko holders covered it. The watch made 6 assessments (the start and 5 rechecks). 0
  `CIRCUIT_OPEN`.

## First GitHub Actions run and the release commit 5bd7683 (2026-12-03, CI-a186b03, CI-5bd7683)
The founder enabled GitHub Actions on 2026-12-03 (CI-ACTIONS). The first `ci` run, on the docs commit `a186b03` (code = `561271e`;
https://github.com/mekusimeku/meku-sentinel/actions/runs/47118198048), failed 1 of 52 Playwright tests, "no horizontal overflow at
320 px": after Verify receipt the page was 321 px wide (CI-a186b03). Cause: the runner's default font (DejaVu Sans) is wider than
the build container's (Inter), and a model sentence in the AI trace with a long unbroken token (the hostile fixture) did not wrap.
Fixed in `5bd7683`, which is `561271e` plus one CSS line in apps/web/src/assessment.css (`.sentence` gets `overflow-wrap:
anywhere`). `apps/worker`, `packages/`, the tests and `.github` are identical to `561271e`, so the `*-561271e` hosted rows above
remain the evidence for the Worker and the evidence pipeline.

Retest at `5bd7683`:
- CI-5bd7683, GitHub Actions (https://github.com/mekusimeku/meku-sentinel/actions/runs/47120307899): every step passed: install,
  typecheck, test:all (2,398 tests passed, 4 opt-in live tests skipped; matrix 1000/1000), Playwright 52/52, build bound to
  `5bd7683` with the same bundle bytes as the local build, secret scan 0 findings.
- TESTS-5bd7683, fresh clone with DejaVu Sans forced: install, typecheck, test:all, test:ui, build and secret scan all exit 0;
  Playwright 52/52 with either font; build manifest gitSha `5bd7683`, dirty false.
- DEPLOY-5bd7683: deployed through the hash-verified relay at 13:58:19Z (Worker version 24); health at 14:01:33Z buildSha
  `5bd7683`, status `ok`; secrets kept.
- UI-5bd7683, hosted UI check: 11/11, 360 px with 0 px overflow on every screen. UI-320-5bd7683: at 320 px the AI-trace
  sentences now wrap; one font-dependent overflow on the home screen remains (see "Known low-severity follow-ups").
- QUICKSTART-5bd7683: JUP `REVIEW`, coverage 6/7; the CLI exits 1 with `NOT_ALLOW` (fail-closed as designed); health afterwards
  `degraded` (the documented limitation, HEALTH-561271e).
- ROLLBACK-5bd7683: rollback drill `561271e` ↔ `5bd7683` in local workerd, 9/9 PASS.

## Known low-severity follow-ups
- Policy lane (verifier round 3): the 240-character server sentence can cut the "a listing is not vetting" clause (the full text
  stays in the capability basis); the allegation vocabulary is a word list and cannot be complete.
- Policy lane: `IssuerContextView` is documented as internal in docs/INTERFACES.md although `@sentinel/policy` exports it.
- Worker lane (verifier round 3):
  - A docs overshoot figure ("about 108 MB at a 15 s WebSocket cadence") describes a case that the round-3 WebSocket
    re-check quota no longer allows.
  - The "byte figures are upper bounds" test does not measure the largest per-unit item (a live watch start and stop), which
    is within 0.8 % of the documented figure.
  - The bootstrap deploy relay (scripts/deploy) differs from `src/staging.ts` in two small ways that the deploy README reads as shared.
  - Quota tests use real time with fixed hourly windows: about a 0.01 % chance per run of failing when an hour boundary falls inside a test.
  - DELTA-2 (refuted as a review finding) still reproduces as a narrow race: an injection can be re-checked away while the same
    watch's re-check is in flight. Lab only; replay receipts are refused by live consumers.
  - Pre-existing timing-dependent matrix case F0231 (budget, per-session watch limit) flaked once in a full run.
- CoinGecko plan lane (Demo and paid keys; verifier round 3, MERGE_WITH_FOLLOWUPS):
  - A key refusal or a Demo detection during an in-flight WebSocket upgrade does not stop that socket; the next sync closes it.
  - Automatic plan detection switches only on HTTP 401 with error 10010/10011, which CoinGecko's docs do not state as the status.
    If CoinGecko answers otherwise, health reports `KEY_REJECTED` and `COINGECKO_API_PLAN` can pin the plan (docs/RUNBOOK.md).
  - The "no key in a URL" guard does not decode percent-encoded parameter names (defence in depth; keys are sent only as headers).
  - README's "no refusal ever produces ALLOW" is about required evidence: an optional field may be refused while ALLOW still holds.
- Pre-publication review (PREPUB-364e976): the five maintenance notes listed under "Pre-publication review".
- Hosted verification lane (2026-12-03, found at `9144faa`, still open at the release commit `5bd7683`; `apps/web` is unchanged
  at `561271e`, and `5bd7683` changes only how AI-trace sentences wrap):
  - The developers screen shows the idle WebSocket state `DISCONNECTED` with the warning style, although it is the normal state
    while no watch runs.
  - With keyless public RPCs, rate-limit retries can use most of the 10 s interactive evidence budget; AI PLAN is then skipped
    for time and the trace reads `TIMEOUT`, which is accurate but does not name the RPC as the cause. A keyed RPC removes the
    rate-limit retries. The hosted deployment now uses the founder's keyed Helius endpoint; AI timing on it was not measured at
    `bb1329f` or `561271e`, because the build machine's daily Workers AI share was used up (`BUDGET_DENIED`,
    LIVE-MARKET-bb1329f, LIVE-MARKET-561271e).
  - The developers screen labels the CoinGecko plan "paid" without the plan source (`planSource` is in the health JSON).
- Hosted 320 px probe at `5bd7683` (2026-12-03, UI-320-5bd7683): at exactly 320 px with the wide DejaVu Sans font (the runner's
  default), the live long-tail line on the home screen (mint address plus the hint naming the CoinGecko trending-pools path)
  overflows by 10 px; none at 340 or 360 px, and none at 320 px with Inter. Not fixed in this release.
