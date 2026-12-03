# Founder steps (only the owner can do these; the build agent never sees secret values)

Status (updated 2026-12-03 ~14:25 UTC): release `5bd7683` is deployed (DEPLOY-5bd7683: Worker version 24, health `buildSha`
5bd7683, `status: ok`). `5bd7683` is `561271e` plus one CSS line in `apps/web` (AI-trace sentences wrap long unbroken tokens), found
by the first GitHub Actions run (CI-a186b03). Done: B (CoinGecko Worker secret), B2 (Helius RPC secret), C steps 1-4 (the private
repository with the full history on `main` and `integration`), E (GitHub Actions; `ci` passes every step at `5bd7683`, CI-5bd7683).
Gates: 33 PASS, 5 PARTIAL (G11, G26, G31, G37, G39), 2 NOT_RUN (G30, G40) (docs/EVIDENCE_LEDGER.md). G26 and G37 wait on making the
repository public and G39 on the video; G11 and G31 are documented gaps, not founder steps. Open, in this order:
1. Confirm the two publication decisions (C, step 5), then create the release tag `v1.0.0` at `5bd7683` on GitHub (C, step 5; after
   a history rewrite, at the rewritten and redeployed release commit instead), then make the repository public (C, step 6).
2. Check the `sentinel.meku.farm` forward (F).
3. Record the video (D, docs/VIDEO_SCRIPT.md).
4. Submit the form (D, docs/SUBMISSION.md; deadline 2026-12-15 23:59 UTC). The founder alone submits and posts.
5. Optional: an iPhone hardware check (G; gate G30 is NOT_RUN).
6. Optional: remove the CoinGecko key from the build environment once no further live runs are needed (A, step 8).

## A. CoinGecko key as a network secret for the build session (iPhone) — optional; remove it from the build environment once no further live runs are needed (step 8)
1. Open the **Claude** app → the **Code** session running MEKU SENTINEL.
2. Tap the **session title bar** at the top → the cloud environment menu opens → choose **meku-sentinel** → tap **Edit**.
   If the app shows no Edit option, open **Safari → claude.ai/code**, open the same session, and use the same menu.
3. Scroll to **Network secrets** (older app versions: **API credentials**) → **Add**.
4. Host: `pro-api.coingecko.com` · Header name: `x-cg-pro-api-key` · Value: your CoinGecko Analyst key (no prefix) → **Save**.
5. Add a second secret: Host `stream.coingecko.com`, same header and key → **Save**.
6. **Required**: switch the menu to **Default** → **Edit** → Network secrets → delete any `pro-api.coingecko.com` or
   `stream.coingecko.com` entry, so the sponsor key lives only in `meku-sentinel` (the sponsor key may be used for SENTINEL only).
7. Tell the agent "done". A **new** session picks up network secrets (the running session may not see the key). The hosted app
   does not need this step: it needs step B. This step only enables live CoinGecko runs from the build container (G03/G04/G06).
8. To remove it: the same menu → **meku-sentinel** → **Edit** → **Network secrets** → delete the `pro-api.coingecko.com` and
   `stream.coingecko.com` entries → **Save**. The hosted app keeps its own key (step B).
Never paste the key into chat, code, screenshots or commit messages.

## B. CoinGecko key as a Cloudflare Worker secret (hosted app) — DONE 2026-12-03 (health: CoinGecko REST `OK`, plan `pro`)
Diagnosis before this step (2026-12-03): the hosted Worker had **no** `COINGECKO_API_KEY` secret, so CoinGecko was never called and
health showed `reason: NO_API_KEY`. The code accepts **either** key type: a paid-plan key (the sponsored Analyst key) or a free
CoinGecko **Demo** key. The CoinGecko token listing application is separate: it does not create, change or approve an API key, and no
API key depends on it. No paid subscription is needed for this step.
Which build: the CoinGecko plan support (branch `fx/cg`, merged in `bc19d7f`) is part of the deployed release `5bd7683`. The paid key
is installed and verified live (G03: hosted CoinGecko REST `OK`, plan `pro`). A Demo key is not observed live; that path is verified
offline only (docs/PROVIDER_NOTES.md).
1. Get the key: CoinGecko developer dashboard (coingecko.com → sign in → **Developer's Dashboard**) → copy the API key. A Demo key
   gives REST data only (no WebSocket price stream, lower limits), so the Analyst key is better if you have it.
2. Open the Worker settings directly:
   **https://dash.cloudflare.com/?to=/:account/workers/services/view/meku-sentinel/production/settings**
   (or: dash.cloudflare.com → sign in → Menu (☰) → **Compute (Workers)** → **Workers & Pages** → **meku-sentinel** → **Settings**).
3. **Variables and Secrets** → **+ Add**.
4. Type **Secret** · Variable name exactly `COINGECKO_API_KEY` · Value: the key only (no quotes, no spaces) → **Deploy**
   (or **Save and deploy**).
5. Do not add or edit any other variable. In particular leave `COINGECKO_API_PLAN` alone: it is `auto` in the build and detects the key
   type by itself. If you ever want it fixed to `pro` or `demo`, ask the agent; it changes `apps/worker/wrangler.jsonc`, because every
   deploy resets plain variables to the build's values. Later deploys keep secrets (`keep_bindings: secret_text`).
6. Optional: add Secret `SENTINEL_ADMIN_TOKEN` = a long random string (≥ 24 characters) you keep privately; it enables the kill-switch API.
7. Tell the agent "Cloudflare secret added". It runs one hosted assessment and reads `/api/v1/health` once, without ever seeing the key:
   `providers.coingeckoRest` should show `state: OK`, `plan: pro` (paid key) or `plan: demo` (Demo key), and `reason: null`.
   If it shows `KEY_REJECTED`, the key was mistyped or revoked: copy it again and replace the secret (same steps, edit the existing
   secret), then tell the agent. CoinGecko calls pause for up to 10 minutes after a refused key, so `KEY_REJECTED` can stay shown
   that long; the agent checks once after the pause, not repeatedly. Other reasons are explained in docs/RUNBOOK.md, "CoinGecko
   authentication troubleshooting".

## B2. Keyed Solana mainnet RPC as a Cloudflare Worker secret — DONE 2026-12-03 (Helius installed as `SOLANA_RPC_URL`)
Result: with the founder's keyed Helius mainnet endpoint all four chain methods answer on hosted, genesis proves mainnet, and the key
never appears in any record (HELIUS-bb1329f, LIVE-MARKET-561271e). The public endpoints (OnFinality, Omnia, Solana Foundation) follow
in that order as fallbacks and usually refuse data methods with 429/403. Helius sometimes answers JUP's top-accounts read with
JSON-RPC error -32603 or does not answer within its 6 s attempt; that field is then ERROR and CoinGecko holders cover it
(RPC-32603-561271e, HC-561271e).
Why it was needed: from Cloudflare's shared egress, keyless public RPCs refuse SENTINEL's chain reads. Hosted run at 2026-12-02 14:32 UTC:
PublicNode answered `getGenesisHash` but returned 429/403 for `getAccountInfo`, `getTokenSupply` and `getTokenLargestAccounts`;
OnFinality and Omnia returned 429 and the Solana Foundation endpoint returned 403. On 2026-12-03 04:01 UTC every keyless endpoint
refused, genesis included (coverage 0/7; ledger HC-a909f00). SENTINEL correctly fails closed (REVIEW), but the hosted demo then had
almost no chain evidence.
1. Create a free Solana mainnet RPC key with a provider of your choice (for example Helius: dashboard.helius.dev → sign up →
   copy the mainnet RPC URL, which looks like `https://mainnet.helius-rpc.com/?api-key=…`).
2. Cloudflare → **meku-sentinel** → **Settings** → **Variables and Secrets** → **+ Add** → Type **Secret** ·
   Name `SOLANA_RPC_URL` · Value: the full HTTPS URL → **Deploy**.
   Accepted shapes: `https://host/path` or `https://host/?api-key=<8–128 letters, digits, dashes>`. Any other shape is ignored and the
   public endpoints stay in use.
3. Tell the agent "RPC secret added". The agent checks it through a hosted assessment's call records, which show only the endpoint
   **host** (for example `RPC getAccountInfo [mainnet.helius-rpc.com]`), never the URL or the key. Every endpoint still has to prove
   Solana mainnet (genesis hash) before any mint data is read from it.

## C. GitHub repository and access — steps 1-4 DONE (https://github.com/mekusimeku/meku-sentinel, private, full history on `main` and `integration`)
1. Safari → **github.com/new** (signed in as an owner of `mekusimeku`).
2. Owner `mekusimeku` · Repository name `meku-sentinel` · **Private** · leave README, .gitignore and license **unchecked** (empty repo) → **Create repository**.
3. Safari → **https://claude.ai/connect-github** → connect / reconnect GitHub. When GitHub asks, install or configure the **Claude** GitHub App for
   the `mekusimeku` organization with access to `meku-sentinel` (Only select repositories → `meku-sentinel`) → **Save**.
4. Tell the agent "repo ready" → it requests access through the approval interface (you approve a card) and pushes the dated history.
   The repository becomes public only after the release review passes (it passed: PREPUB-364e976; the history to be published was
   scanned again with 0 findings: SCAN-PUBLISH, and at `5bd7683` by CI and a fresh clone: CI-5bd7683, TESTS-5bd7683; the agent
   re-runs it if commits land before you publish); MIT applies to the original SENTINEL code only (NOTICE.md).
5. Before making it public, decide on two things the final review raised (docs/INDEPENDENT_REVIEW.md, round 6, SECURITY-7), in
   this order, and only then create the tag (removing the trailers changes every SHA, so a tag made first would keep the old
   commits reachable):
   - Every non-merge commit carries the standard `Co-Authored-By` and `Claude-Session` attribution trailers (12 of the 22 merge
     commits do not). The session link is
     access-controlled and grants nothing, but it is an internal identifier. Keeping it is the default; removing it means rewriting
     history before the repository is made public (every SHA changes, including the deployed one, so the hosted app is redeployed
     and the ledger re-pinned).
   - Publish only `main`, `integration` (identical to `main`) and the release tag, not the internal lane, fix and review branches.
     On GitHub now: `main` and `integration` (CI-561271e).
   - Then the release tag: the build session's git proxy refuses tag pushes (HTTP 403, TAG-561271e), so create it on GitHub:
     open https://github.com/mekusimeku/meku-sentinel/releases/new (or **Releases** → **Create a new release**, labelled **Draft a
     new release** once a release exists) → **Choose a tag** → type `v1.0.0` → **Create new tag** → **Target**:
     **Recent commits** → `5bd7683` ("web: wrap long unbroken tokens in AI trace sentences"; the newer commits above it on `main`
     are documentation and evidence only, do not pick them) → title `v1.0.0` → **Publish release**. Then open
     https://github.com/mekusimeku/meku-sentinel/tree/v1.0.0 and check that the commit shown is `5bd7683` (not `561271e`, the
     previous release commit). If the trailers were removed, `5bd7683` no longer exists after the
     rewrite: use the rewritten and redeployed release commit (its new SHA from the re-pinned ledger) in both places instead.
6. Make it public: the repository → **Settings** → **General** → **Danger Zone** → **Change visibility** → **Make public** → confirm.
   Then tell the agent "repo public".

## D. Video and hackathon submission (founder only)
The agent prepares `docs/SUBMISSION.md` (links, description, screenshots, video script). Recording the video (docs/VIDEO_SCRIPT.md),
submitting the form and any social posts are yours. Use the workers.dev URL in the form unless step F confirms the custom domain.
After publishing the video, send the agent its link so README.md ("Screenshots and video") and docs/SUBMISSION.md (Links) are
updated before you submit (deadline: docs/SUBMISSION.md, Listing).

## E. GitHub Actions (so the `ci` workflow runs) — DONE 2026-12-03 (the founder enabled Actions; CI-ACTIONS)
The workflow `ci` (.github/workflows/ci.yml) is registered and active on GitHub and runs on every push to `main` and on pull
requests. Before Actions was enabled no run started on push (CI-561271e, CI-bb1329f). The first run, on the docs commit `a186b03`
(https://github.com/mekusimeku/meku-sentinel/actions/runs/47118198048, CI-a186b03), failed 1 of 52 Playwright tests ("no horizontal
overflow at 320 px": 321 px after Verify receipt): the runner's default font (DejaVu Sans) is wider than the build container's
(Inter), and an AI-trace sentence with a long unbroken token did not wrap. Fixed in `5bd7683`, whose run
(https://github.com/mekusimeku/meku-sentinel/actions/runs/47120307899, CI-5bd7683) passed every step: install, typecheck, test:all
(2,398 tests passed, 4 opt-in live tests skipped; matrix 1000/1000), Playwright 52/52, build bound to `5bd7683` with the same bundle
bytes as the local build, secret scan 0. Nothing is left to do here; the steps below are kept for reference.
1. https://github.com/mekusimeku/meku-sentinel → **Settings** → **Actions** → **General**.
2. **Actions permissions**: allow actions, at least the three the workflow uses (`actions/checkout`, `pnpm/action-setup`,
   `actions/setup-node`) → **Save**. If the choices are greyed out, the `mekusimeku` organization's Actions policy blocks them:
   change it first under the organization's **Settings** → **Actions** → **General**.
3. Tell the agent "Actions enabled". Enabling Actions starts nothing by itself: the workflow has no manual trigger and runs only on
   the next push to `main` or on a pull request, so the agent pushes the next commit to `main` and records the run's result (it
   tests that commit; the first one, `a186b03`, had `apps/` and `packages/` identical to `561271e`: CI-a186b03).

## F. Custom domain `sentinel.meku.farm` (check only)
The forward is configured at meku.farm's DNS provider and is not verified (DOMAIN-bb1329f, DOMAIN-561271e: not reachable from the build machine; the
Cloudflare account has no zone and no Workers custom domain). https://meku-sentinel.mekusi-team.workers.dev stays the canonical URL
and the receipt issuer.
1. Type https://sentinel.meku.farm/ (with https://) in a browser. The address bar must change to
   https://meku-sentinel.mekusi-team.workers.dev/ (a 301 or 302 redirect). A certificate or connection warning means the forwarder
   does not serve HTTPS for this name; then do not use sentinel.meku.farm anywhere. Also open
   https://sentinel.meku.farm/api/v1/health: it must land on https://meku-sentinel.mekusi-team.workers.dev/api/v1/health.
2. If the address bar keeps `sentinel.meku.farm` (masked or iframe forwarding), the app cannot load there, because it sends CSP
   `frame-ancestors 'none'`. Change the forward to a 301 or 302 redirect at meku.farm's DNS provider.
3. Tell the agent the result.

## G. Optional: iPhone hardware check (gate G30)
G30 is NOT_RUN: the UI is tested in browser emulation only. To run it, open https://meku-sentinel.mekusi-team.workers.dev in Safari
on an iPhone, run the JUP demo assessment and the Lab flow, and tell the agent what you saw (layout, any errors).
