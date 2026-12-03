# Founder steps (only the owner can do these; the build agent never sees secret values)

## A. CoinGecko key as a network secret for the build session (iPhone) — optional now; remove it from Default when no container live tests are wanted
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
Never paste the key into chat, code, screenshots or commit messages.

## B. CoinGecko key as a Cloudflare Worker secret (hosted app) — DONE 2026-12-03 (health: CoinGecko REST `OK`, plan `pro`)
Diagnosis (2026-12-03): the hosted Worker has **no** `COINGECKO_API_KEY` secret, so CoinGecko is never called and health shows
`reason: NO_API_KEY`. The code now accepts **either** key type: a paid-plan key (the sponsored Analyst key) or a free CoinGecko
**Demo** key. The CoinGecko token listing application is separate: it does not create, change or approve an API key, and no API
key depends on it. No paid subscription is needed for this step.
Which build: a **paid key works on the current deployment**. A **Demo key works only once the CoinGecko plan support build (branch
`fx/cg`) is deployed**; the deployment running now knows only `pro-api.coingecko.com` and would refuse a Demo key on every call (error
10011, then a 10-minute pause). The agent deploys that build and confirms its `buildSha` in `/api/v1/health` before step 7.
1. Get the key: CoinGecko developer dashboard (coingecko.com → sign in → **Developer's Dashboard**) → copy the API key. A Demo key
   works; it gives REST data only (no WebSocket price stream, lower limits), so the Analyst key is better if you have it.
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

## B2. Keyed Solana mainnet RPC as a Cloudflare Worker secret (strongly recommended)
Why: from Cloudflare's shared egress, keyless public RPCs refuse SENTINEL's chain reads. Hosted run at 2026-12-02 14:32 UTC:
PublicNode answered `getGenesisHash` but returned 429/403 for `getAccountInfo`, `getTokenSupply` and `getTokenLargestAccounts`;
OnFinality and Omnia returned 429 and the Solana Foundation endpoint returned 403. On 2026-12-03 04:01 UTC every keyless endpoint
refused, genesis included (coverage 0/7; ledger HC-a909f00). SENTINEL correctly fails closed (REVIEW), but the hosted demo then has
almost no chain evidence. A free keyed endpoint fixes this; it matters as much as the CoinGecko key for the demo.
1. Create a free Solana mainnet RPC key with a provider of your choice (for example Helius: dashboard.helius.dev → sign up →
   copy the mainnet RPC URL, which looks like `https://mainnet.helius-rpc.com/?api-key=…`).
2. Cloudflare → **meku-sentinel** → **Settings** → **Variables and Secrets** → **+ Add** → Type **Secret** ·
   Name `SOLANA_RPC_URL` · Value: the full HTTPS URL → **Deploy**.
   Accepted shapes: `https://host/path` or `https://host/?api-key=<8–128 letters, digits, dashes>`. Any other shape is ignored and the
   public endpoints stay in use.
3. Tell the agent "RPC secret added". The agent checks it through a hosted assessment's call records, which show only the endpoint
   **host** (for example `RPC getAccountInfo [mainnet.helius-rpc.com]`), never the URL or the key. Every endpoint still has to prove
   Solana mainnet (genesis hash) before any mint data is read from it.

## C. GitHub repository and access
1. Safari → **github.com/new** (signed in as an owner of `mekusimeku`).
2. Owner `mekusimeku` · Repository name `meku-sentinel` · **Private** · leave README, .gitignore and license **unchecked** (empty repo) → **Create repository**.
3. Safari → **https://claude.ai/connect-github** → connect / reconnect GitHub. When GitHub asks, install or configure the **Claude** GitHub App for
   the `mekusimeku` organization with access to `meku-sentinel` (Only select repositories → `meku-sentinel`) → **Save**.
4. Tell the agent "repo ready" → it requests access through the approval interface (you approve a card) and pushes the dated history.
   The repository becomes public only after the release review passes; MIT applies to the original SENTINEL code only (NOTICE.md).
5. Before making it public, decide on two things the final review raised (docs/INDEPENDENT_REVIEW.md, round 6, SECURITY-7):
   - Every commit carries the standard `Co-Authored-By` and `Claude-Session` attribution trailers. The session link is
     access-controlled and grants nothing, but it is an internal identifier. Keeping it is the default; removing it means rewriting
     history before the first public push (every SHA changes, including the deployed one, so the hosted app is redeployed and the
     ledger re-pinned).
   - Push only `main` and the release tag, not the internal lane, fix and review branches.

## D. Hackathon submission (founder only)
The agent prepares `docs/SUBMISSION.md` (links, description, screenshots, video script). Submitting the form and any social posts are yours.
