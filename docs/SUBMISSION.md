# Hackathon submission packet (prepared for the founder; the founder submits)

Status: READY FOR THE FOUNDER (release `5bd7683`, deployed, 2026-12-03). `5bd7683` is `561271e` plus one CSS line in `apps/web`
(AI-trace sentences wrap long unbroken tokens), found by the first GitHub Actions run (CI-a186b03); the Worker, `packages/` and the
tests are identical to `561271e`, so the `*-561271e` hosted rows remain the evidence for the Worker and the evidence pipeline.
`apps/` and `packages/` at `main` HEAD are identical to `5bd7683`; later commits change only documentation and evidence files.
Release history: `9144faa` (previous release) → `bb1329f` (first Helius fix) → `561271e` (overlapping-assessment fix) → `5bd7683`
(UI wrap fix found by the first CI run). Numbers come from docs/EVIDENCE_LEDGER.md. The items still marked ⟨…⟩ are founder steps.
Nothing here is submitted or posted by the build agent.

## Founder steps still open (docs/FOUNDER_STEPS.md)
1. Confirm the two publication decisions (docs/FOUNDER_STEPS.md C.5), then create the release tag `v1.0.0` in GitHub Releases with
   target commit `5bd7683` ("web: wrap long unbroken tokens in AI trace sentences"); the build session cannot push tags
   (TAG-561271e). Then make https://github.com/mekusimeku/meku-sentinel public. It is private now, with the full history on `main`
   and `integration` (G26, G37).
2. Check the `sentinel.meku.farm` forward (DOMAIN-bb1329f, DOMAIN-561271e). It must be a 301/302 redirect to the workers.dev URL;
   masked or iframe forwarding cannot work, because the app sends CSP `frame-ancestors 'none'`.
3. Record the video (docs/VIDEO_SCRIPT.md; G39).
4. Submit the form with the fields below before the deadline, 2026-12-15 23:59 UTC. The founder alone submits and posts.
5. Optional: an iPhone hardware check (G30 is NOT_RUN; browser emulation only).
6. Optional: remove the CoinGecko key from the build environment once no further live runs are needed.

Done: GitHub Actions, enabled by the founder on 2026-12-03 (CI-ACTIONS); `ci` passes every step at `5bd7683` (CI-5bd7683; G33
PASS). Gates (docs/EVIDENCE_LEDGER.md): 33 PASS, 5 PARTIAL, 2 NOT_RUN. Of the PARTIAL gates, G26 and G37 wait on making the
repository public and G39 on the video; G11 (no live provider-side WebSocket drop observed) and G31 (no written confirmation of
CoinGecko's retention terms) are documented gaps. NOT_RUN: G30 (iPhone) and G40 (the submission).

## Listing
- Event: CoinGecko × Superteam, Solana. Track: **Long Tail — AI Agents with CoinGecko Data** (one project in this track).
- Deadline: 2026-12-15 23:59 UTC. Winners announced 2026-12-22. CoinGecko Analyst access ends 2026-12-31. Re-check the listing
  for updated requirements before submitting (see docs/RULES_DELTA.md).

## Links
| Item | Value |
|---|---|
| Live app | https://meku-sentinel.mekusi-team.workers.dev (the canonical URL and the receipt issuer) |
| Public repository | https://github.com/mekusimeku/meku-sentinel ⟨private until the founder makes it public⟩ |
| Deployed commit | `5bd7683d815daa1547022da2f0c1998be59a71e0`, release tag `v1.0.0` ⟨not on GitHub yet: the founder creates it at `5bd7683`, docs/FOUNDER_STEPS.md C.5, TAG-561271e⟩. Live at `/api/v1/health` → `buildSha` 5bd7683 (DEPLOY-5bd7683: Worker version 24, deployed 13:58:19Z; `status: ok` at 14:01:33Z); `status` can read `degraded` until the next successful Solana RPC call (HEALTH-561271e, QUICKSTART-5bd7683, see Limitations) |
| CI | GitHub Actions `ci` passes every step at `5bd7683`: https://github.com/mekusimeku/meku-sentinel/actions/runs/47120307899 (CI-5bd7683) ⟨private until the founder makes the repository public⟩ |
| Custom domain | `https://sentinel.meku.farm` ⟨a forward the founder configured at meku.farm's DNS provider; not verified yet (DOMAIN-bb1329f, DOMAIN-561271e). Use the workers.dev URL in the form until it is checked. Receipts are issued by the workers.dev origin⟩ |
| Demo video (≤ 3 min) | ⟨founder records; script in docs/VIDEO_SCRIPT.md⟩ |
| MCP endpoint | https://meku-sentinel.mekusi-team.workers.dev/mcp (guest session; see docs/MCP.md) |

## One-line description (≤ 140 chars)
SENTINEL: a decision firewall for Solana AI agents. CoinGecko + chain evidence, signed short-lived verdicts, autonomous revocation.

## Short description (≈ 120 words)
Before an AI agent spends, SENTINEL checks what it is about to do. The agent states a hypothetical intent: acquire this exact
Solana mint for this amount. SENTINEL gathers CoinGecko onchain market evidence (pools, trades, OHLCV, token info) and Solana
mainnet mint evidence. It decodes Token-2022 extensions itself. A bounded AI planner challenges that evidence with read-only CoinGecko
checks. A published, deterministic policy decides ALLOW, REVIEW or BLOCK, and
every number links to its source. The result is an Ed25519-signed
receipt valid for at most 30 seconds. SENTINEL keeps watching and revokes the receipt when the evidence turns adverse or stale, and an
independent verifier refuses anything that is not a current live ALLOW. It is available through the web UI, REST and MCP. No custody,
no trading, no wallets.

## How CoinGecko API is used (for the form)
- Analyst plan: the deployment supports the sponsor's paid (Analyst) key and a free Demo key, server-side only, from the Worker
  secret `COINGECKO_API_KEY`. Only the paid key is verified live (hosted plan `pro`; G03, LIVE-MARKET-561271e). The Demo path is
  tested offline against simulated CoinGecko answers; no live run with a Demo key is recorded. The key type is detected (paid root
  `pro-api.coingecko.com` with `x-cg-pro-api-key`, Demo root `api.coingecko.com` with `x-cg-demo-api-key`; each header only to its
  own host). With a Demo key there is no WebSocket price stream (paid plans only), REST budgets are lower (30 calls per minute, 300 per day here) and any endpoint the Demo plan does not include
  becomes a stated evidence gap (never a pass). `GET /api/v1/health` shows the plan in use.
- REST:
  - `/onchain/networks/solana/tokens/{mint}?include=top_pools`: identity and eligible pools (WSOL, USDC or USDT counterparts only).
  - `/onchain/networks/solana/pools/{pool}/trades`: the timestamped price of the exact mint, in two independent pools.
  - `/onchain/networks/solana/pools/{pool}/ohlcv/minute`: the 5-minute return.
  - `/onchain/networks/solana/tokens/{mint}/info`: issuer context, the honeypot flag and the top-20 holder distribution.
- WebSocket `OnchainSimpleTokenPrice` (paid plan): watched mints are rechecked early on price moves. Verified live on hosted: the
  subscription was confirmed and a price update triggered an early recheck (ledger WS-LIVE-9144faa, at 9144faa; the stream code is
  unchanged at 561271e and 5bd7683, and HC-561271e shows `STREAM_RESTORED` and `RECHECK_TRIGGERED` again).
- The AI planner can call extra CoinGecko read tools (cross-pool price check, token-info authority cross-check, hourly OHLCV). Verified
  live on hosted: PLAN chose the cross-pool price check and the token-info cross-check, and both returned evidence (ledger G16-KEY,
  at bc19d7f; packages/agent is identical at 5bd7683).
- Budgets are enforced per minute and per day. Attribution ("On-chain data provided by GeckoTerminal · Powered by CoinGecko API")
  appears with the market evidence in each result, with GeckoTerminal pool links, and in the page footer.

## How Solana is used (for the form)
Mainnet, read-only RPC, with genesis proof per endpoint before any data is read. The hosted deployment reads through a keyed Helius
mainnet endpoint (the Worker secret `SOLANA_RPC_URL`; the key never appears in any record), with the public endpoints as ordered
fallbacks after it (G05, HELIUS-bb1329f, LIVE-MARKET-561271e):
- `getAccountInfo`: SENTINEL's own SPL / Token-2022 decoder reads authorities and every TLV extension (permanent delegate, transfer
  hook, transfer fee, default-frozen, pausable, and so on).
- `getTokenSupply`: supply cross-check.
- `getTokenLargestAccounts`: top-20 account concentration. It is slow for large mints (JUP on Helius: 1.3–5.9 s, sometimes
  over 6 s; HELIUS-9144faa, HELIUS-bb1329f, OVERLAP-561271e), so it gets one attempt of up to 6 s per endpoint and a timeout
  is not retried. Helius sometimes answers it for JUP with JSON-RPC error -32603; the field is then ERROR (RPC-32603-561271e).
  Failures of this method are recorded in provider health but never count toward the shared Solana RPC circuit (561271e;
  PREPUB-364e976, OVERLAP-561271e). When it is unavailable, CoinGecko holder data is the defined fallback (policy C2,
  docs/POLICY_CALIBRATION.md).

Slots are recorded. No transactions or wallets are involved. The Token-2022 capability model does not label tokens good or bad: it
reports which authority holds which power (for example a permanent delegate that can move or burn any holder's tokens, a transfer
hook program, a fee authority) and whether that power can act after acquisition. Any such power is never ALLOW. Whether CoinGecko
lists the token (a coin id, or GeckoTerminal-verified metadata) only chooses between REVIEW (a human decides) and BLOCK; a listing
is not a vetting of the issuer, and SENTINEL never alleges malice.

## New work since the start of the event
The repository was created on 2026-12-02. Every commit in it is new. No MEKU SI private code or history is included; the scope is
in NOTICE.md.

## Verified results (from the ledger, release 5bd7683)
- Test suites at the release commit `5bd7683`, on GitHub Actions (CI-5bd7683) and from a fresh clone with the runner's default font
  forced (TESTS-5bd7683): typecheck 0 errors; `pnpm test:all` 2,398 pass in 75 files (4 opt-in live tests skipped), including the
  full 1,000-case verification matrix, all executed against the real implementation in one clean run (9 of 9 families; policy 600,
  numeric 50, provider-fault 50, receipt-mutation 50, environment 50, agent-fault 50, watch-race 50, authorization 50, budget 50);
  Playwright 52/52 (desktop and 320–430 px); build clean and bound to `5bd7683`, with the same bundle bytes on GitHub Actions, in
  the local build and deployed (bundle 8e3d1ae0…ca81; DEPLOY-5bd7683); secret scan 0 findings over 313 tree files and 2,259
  history objects on GitHub Actions (CI-5bd7683). Earlier, at `561271e`: the same test counts from a fresh clone (TESTS-561271e, matrix run 02de530d), and 0
  matches in the deployed Worker script (SCAN-DEPLOYED-561271e).
- CI: GitHub Actions `ci` passes every step at `5bd7683` (CI-5bd7683,
  https://github.com/mekusimeku/meku-sentinel/actions/runs/47120307899): install, typecheck, test:all (matrix 1000/1000),
  Playwright 52/52, build bound to the commit, secret scan 0. The first run, on the docs commit `a186b03` (CI-a186b03,
  https://github.com/mekusimeku/meku-sentinel/actions/runs/47118198048), failed 1 of 52 Playwright tests: at 320 px the page was
  321 px wide after Verify receipt, because the runner's default font (DejaVu Sans) is wider than the build container's (Inter)
  and a hostile-fixture AI sentence with a long unbroken token did not wrap. `5bd7683` adds the one CSS line that fixes it.
  Before the founder enabled GitHub Actions on 2026-12-03 (CI-ACTIONS), no run started on push (CI-561271e, CI-bb1329f).
- Hosted, at the release commit `5bd7683` (DEPLOY-5bd7683, UI-5bd7683, UI-320-5bd7683, QUICKSTART-5bd7683; the rollback drill
  ROLLBACK-5bd7683 ran in local workerd, not hosted):
  - deployed through the hash-verified relay at 13:58:19Z (Worker version 24), secrets kept; health at 14:01:33Z `buildSha`
    5bd7683, `status: ok`; the previous version (561271e) stays available for rollback
  - browser check 11/11 in external Chromium: footer 5bd7683, badge LIVE, a live assessment through the UI verified in the
    browser (Ed25519 PASS, refused NOT_ALLOW), Challenge Lab, 360 px with 0 px overflow on every screen, no console errors
  - AI-trace sentences now wrap at 320 px with DejaVu Sans forced (UI-320-5bd7683)
  - README quickstart: JUP REVIEW, coverage 6/7 (the top-accounts read timed out at 6 s and CoinGecko holders covered
    concentration), CLI exit 1 NOT_ALLOW: fail-closed as designed; health afterwards `degraded` (see Limitations)
  - rollback drill 9/9 (561271e ↔ 5bd7683, local workerd)
- Hosted at `561271e`, whose Worker and evidence pipeline are identical at `5bd7683` (ledger rows DEPLOY-, HC-, OVERLAP-,
  RPC-32603-, G22-, G36-, LIVE-MARKET-, HEALTH-561271e; the rollback drill ROLLBACK-561271e ran in local workerd, not hosted):
  - autonomous watch with rechecks every 30 s (6 assessments: the start and 5 rechecks), an adverse-recheck revocation, then
    revoked on expiry; SSE with resume
  - Challenge Lab revocation and live-verifier refusal
  - official MCP client in both protocol eras
  - keyed Helius RPC: the battery's JUP assessment was ALLOW with coverage 7/7 (the top-accounts read timed out at 6 s and
    CoinGecko holders covered it); 0 `CIRCUIT_OPEN` over the whole 150 s hosted watch (HC-561271e)
  - three JUP assessments sent at once: top accounts TIMEOUT 6,000 ms, OK 4,254 ms, TIMEOUT 6,000 ms; 0 `CIRCUIT_OPEN`, network
    verified in each, and the next assessment verified the network again (OVERLAP-561271e). This live run had two overlapping
    timeouts; the case of three is pinned by tests/unit/rpc-heavy-circuit.test.ts
  - this closes a hosted defect found at 9144faa (HELIUS-9144faa): JUP's `getTokenLargestAccounts` often took longer than 3.5 s
    on Helius; the 3.5 s failover cap plus timeout retries made three consecutive failures and opened the shared Solana RPC
    circuit for 30 s, so the next assessments got `CIRCUIT_OPEN` (REVIEW, `NETWORK_UNVERIFIED`, coverage 3/7). Fail-safe, but
    release-blocking. bb1329f fixed the sequential case (one 6 s attempt, no timeout retry; HELIUS-bb1329f: three JUP assessments
    back to back, 0 `CIRCUIT_OPEN`). The pre-publication review then found that three overlapping assessments whose top-accounts
    reads all time out still opened the circuit (PREPUB-364e976); in 561271e those failures never count toward it
  - live CoinGecko market runs: JUP REVIEW (stale primary trade) and a long-tail mint picked live from trending pools BLOCK (reserve
    $36,312.15, below the policy minimum), every value with its source timestamp and GeckoTerminal link
  - browser check 11/11 in external Chromium (badge LIVE, build SHA in the footer, 360 px without overflow); rollback drill 9/9
    (bb1329f ↔ 561271e, local workerd)
- From earlier commits, with the relevant code unchanged at 5bd7683:
  - live CoinGecko WebSocket at 9144faa (WS-LIVE-9144faa): a price update triggered an early recheck; the same watch issued a live
    ALLOW that was revoked 30 s later when the evidence turned. At 561271e the hosted watch showed `STREAM_RESTORED` and
    `RECHECK_TRIGGERED` again (HC-561271e)
  - Workers AI (gpt-oss-20b) at bc19d7f (G16-KEY, HC-bc19d7f; packages/agent is identical at 5bd7683): PLAN 1.6 s choosing two
    read-only CoinGecko tools that returned evidence; EXPLAIN 2.0 s with five validated, digit-free model sentences. Not re-run at
    bb1329f or 561271e: this build machine's daily Workers AI share was used up (`BUDGET_DENIED`, the quota working)
- Latency (hosted at 561271e, the HC-, OVERLAP- and LIVE-MARKET-561271e runs, not a percentile sample): assessments took
  551–6,691 ms end to end, measured by the client (docs/evidence). AI was `BUDGET_DENIED` in these runs, so no AI time is
  included. JUP's `getTokenLargestAccounts` (4,254–5,261 ms, or a 6 s timeout) accounts for most of the slow end. Later runs at
  `5bd7683`: 3,375 ms through the UI (UI-5bd7683) and 7,073 ms in the quickstart, with a 6 s top-accounts timeout and AI
  `BUDGET_EXHAUSTED` (QUICKSTART-5bd7683).
- Independent review: six rounds by AI reviewer agents separate from the implementers, every finding adversarially verified, fixes
  re-verified (docs/INDEPENDENT_REVIEW.md), then a pre-publication review (five reviewer agents, one skeptic agent per
  medium-or-higher finding) that found the overlapping-assessment case fixed in 561271e (PREPUB-364e976). It is not a human audit.

## Limitations (state these in the submission)
- Hosted health reads `status: degraded` with `solanaRpc: DEGRADED` whenever the most recent Solana RPC call failed, for example
  a fallback's 429/403 or a timeout during failover (a JSON-RPC error such as Helius' -32603 arrives as HTTP 200 and counts as a
  transport success), until the next successful RPC call (HEALTH-561271e; again after the quickstart at 5bd7683,
  QUICKSTART-5bd7683). No circuit is open then (`DOWN` would say so), and assessments run normally.
- Workers AI runs under a 50-unit daily cap with per-client shares. When a share is used up, or slow evidence leaves no time, the
  trace says so and only server sentences are shown. The decision never depends on the AI.
- Hosted Solana reads go through one keyed RPC; the public fallbacks often refuse reads from Cloudflare's network (429/403). JUP's
  `getTokenLargestAccounts` still times out at 6 s at times (HC-561271e, OVERLAP-561271e, QUICKSTART-5bd7683), or Helius answers
  it with JSON-RPC error -32603 (RPC-32603-561271e); CoinGecko holder data then covers concentration (policy C2). With neither
  source the decision is REVIEW, never ALLOW.
- Reserve, price and holder data are provider observations, not proof of executable liquidity. Both prices come from one provider family.
- Revocation reaches a consumer only when it checks status; receipts live at most 30 s.
- Maintenance note (low): at exactly 320 px with a wide default font (DejaVu Sans), the live long-tail line on the home screen (the
  mint address and the hint naming the CoinGecko trending-pools path) overflows by 10 px; none at 340 or 360 px, none at 320 px
  with Inter (UI-320-5bd7683). Not fixed in this release.
- Guest quotas and caps are sized for judging, not production. The full list is in README "Limitations" and docs/THREAT_MODEL.md.

## Architecture (3 lines; details in docs/ARCHITECTURE.md)
- One Cloudflare Worker serves the UI, REST API and MCP; a SQLite-backed Durable Object holds sessions, signing keys, receipts and
  watches, and its alarm drives autonomous rechecks; the Challenge Lab runs in a separate Durable Object with its own keys.
- Evidence (CoinGecko onchain REST + WebSocket, Solana RPC) → deterministic policy kernel → bounded AI (PLAN tools, EXPLAIN) that can only
  downgrade → Ed25519 receipt over JCS → status at read time (CURRENT, SUPERSEDED, REVOKED, EXPIRED) → independent verifier.

## Setup (judges and developers)
- Hosted: the 30-second quickstart in README.md (guest session, assessment, CLI verification).
- Local: README "Run locally" (`pnpm install --frozen-lockfile`, `pnpm test:all`, `pnpm exec playwright install chromium` once per
  machine before `pnpm test:ui`, `pnpm build`); `.env.example` lists every variable with secrets blank. Deploy and rollback:
  docs/RUNBOOK.md.

## MCP install
```bash
claude mcp add --transport http meku-sentinel https://meku-sentinel.mekusi-team.workers.dev/mcp --header "Authorization: Bearer <SESSION_TOKEN>"
pnpm --filter @sentinel/mcp-stdio build && claude mcp add --transport stdio meku-sentinel-stdio -- node "$PWD/packages/mcp-stdio/dist/server.mjs"
```
Tools and session creation: docs/MCP.md.

## Screenshots (real, hosted at 9144faa; captions in docs/screenshots/README.md)
`apps/web` at 561271e is identical to 9144faa, and `5bd7683` changes only how long tokens wrap in AI-trace sentences, so they
remain representative.
1. `docs/screenshots/1-assess-live-review.png`: live JUP assessment, REVIEW with reasons and the receipt.
2. `docs/screenshots/2-challenge-lab-revocation.png`: Challenge Lab, REPLAY revocation and three refusing consumers.
3. `docs/screenshots/3-developers-mcp.png`: this deployment's build, policy and provider states, plus the REST examples.
4. `docs/screenshots/4-phone-360.png`: the home screen at 360 px.

## Build-in-public draft (founder approves and posts; add links only once live and verified)
"Building MEKU SENTINEL for Long Tail on Solana: an AI agent that challenges a proposed economic action using live market and
onchain evidence, with short-lived decisions and verifiable refusal when evidence changes. No custody, no blind execution.
@coingecko_api @superteam ⟨repo⟩ ⟨demo⟩"

Do not call it an official partner. Do not claim a prize. Cash prizes are only a competition possibility.
