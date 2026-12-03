# Runbook — deploy, secrets, rollback, kill switch

## Build (reproducible)
```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test:all   # all vitest projects, then scripts/matrix-total.mjs (must print "matrix: 1000/1000")
pnpm test:matrix      # only the verification matrix: projects matrix (node) + matrix-worker (workerd), then the total
pnpm exec playwright install chromium   # once per machine (Linux: --with-deps)
pnpm test:ui          # strict web size budget, then Playwright (52 tests at 5bd7683)
pnpm build            # -> dist/worker.js, dist/deploy/manifest.json (gitSha, bundleSha256, chunk hashes, bindings)
pnpm scan:secrets     # tree + full git history + dist/ ; must report 0 findings
```

CI: the GitHub Actions workflow `ci` (.github/workflows/ci.yml) runs these steps offline (no provider keys, no deploy) on every push
to `main` and on every pull request, and checks that the build manifest is clean and bound to the commit. At `5bd7683` every step
passes (CI-5bd7683, https://github.com/mekusimeku/meku-sentinel/actions/runs/47120307899). The first run, at `a186b03` (CI-a186b03,
https://github.com/mekusimeku/meku-sentinel/actions/runs/47118198048), failed 1 of 52 Playwright tests ("no horizontal overflow at
320 px": 321 px after Verify receipt): the runner's default font, DejaVu Sans, is wider than the build container's Inter, and an
AI-trace sentence with a long unbroken token did not wrap. Fixed in `5bd7683`. The layout tests depend on the installed fonts: to
reproduce the runner locally, force DejaVu Sans through `FONTCONFIG_FILE` (as in TESTS-5bd7683).

Verification matrix: each of the 9 families of `tests/verification_matrix.json` writes `test-results/matrix-<family>.json` (one row per
case). `node scripts/matrix-total.mjs` checks those files against the matrix and exits 1 when any case is missing, duplicated or
failed (`--json` for a machine-readable summary). Every report is stamped with its run (`run`: a random run id and the git HEAD,
written by the vitest globalSetup `tests/matrix/global-setup.ts` to `test-results/run-stamp.json`); the total also exits 1 unless all 9
reports carry the same run id and that run's HEAD is the current HEAD (without git: the run started within 24 h), and that run
started on a clean tree (no uncommitted changes to tracked files and no untracked files that .gitignore does not ignore, since
an untracked module can shadow tested code; `--allow-dirty` accepts a dirty run for local iteration only, never for a release total); a report that fails this is listed as STALE and none of its cases count towards the total. A run that includes
both matrix projects (`pnpm test:matrix`, `pnpm test:all`, `npx vitest run`) first deletes the old reports. So at a release SHA, run
`pnpm test:matrix` (or `pnpm test:all`), never `matrix-total.mjs` alone on reports from another run.

## Deploy
Two paths. Both deploy exactly `dist/worker.js` as built by `pnpm build` from a clean commit (`manifest.dirty === false`), with the
same bindings: the embedded web UI, the `SENTINEL_CORE` Durable Object with SQLite migration `v1`, Workers AI (`AI`), the KV
namespace of the deploy relay, and the plain-text vars including `BUILD_SHA` and `SENTINEL_LIVE_ENABLED=true`.

1. **Wrangler** (any machine with a Cloudflare API token in `CLOUDFLARE_API_TOKEN`, or after `wrangler login`):
   `pnpm build && node scripts/deploy/wrangler-deploy.mjs`. The script refuses (and deploys nothing) unless the build is from a
   clean tree at the current HEAD and `dist/worker.js` matches the manifest's bundle hash. It then runs `wrangler deploy` with the
   generated `dist/wrangler.jsonc`, which points at `dist/worker.js` with `no_bundle` (Wrangler uploads it unchanged) and declares
   the bindings above. `--dry-run` shows the bindings without deploying. Do **not** run `wrangler deploy` in `apps/worker`: that
   config is for local development and tests; it bundles the sources with a placeholder UI and no Workers AI binding.
2. **Hash-verified chunk upload** (used from the build session, which has no Cloudflare token but has the owner-authorized Cloudflare
   MCP connection): every 20,000-character chunk of `dist/worker.js` is written to the KV namespace `meku-sentinel-deploy-staging` only
   after its SHA-256 matches the manifest. The authenticated call first writes the record `expected = { hashes, until, token }` (the
   chunk hashes, an end time at most 1 h ahead, and a fresh random token for this deploy, e.g. `openssl rand -hex 32`); the build
   machine sends that token as `x-stage-token` (`STAGE_TOKEN=… node scripts/deploy/stage.mjs`, which never prints it). The relay
   refuses requests without a well-formed token before any KV call, a wrong token with 403, and a record without a token; it reads
   the record at most every 30 s per isolate and does not rewrite a stored chunk younger than 23 h (an older one is written again,
   so its 1-day KV copy outlives the deploy; scripts/deploy/README.md). A final call reassembles the chunks, verifies
   `bundleSha256`, and uploads the module with the manifest's bindings. The workers.dev route is then enabled for `meku-sentinel`
   only. No other Worker, route, zone or DNS record is touched.

Either path keeps secrets (path 2 sends `keep_bindings: ["secret_text"]`; Wrangler does not touch secrets) but **resets every
plain-text var to the build's values**, including `SENTINEL_LIVE_ENABLED=true`. See "Kill switch / disable".

Secrets (set by the owner; never by the build agent, never in git):
| Secret | Required | Notes |
|---|---|---|
| `COINGECKO_API_KEY` | for live market data | A paid-plan key (Analyst or other paid plan) **or** a free Demo key. Only the paid key is verified live (hosted plan `pro`, gate G03); the Demo path is tested offline only (docs/PROVIDER_NOTES.md). Cloudflare dashboard → Compute (Workers) → Workers & Pages → meku-sentinel → Settings → Variables and Secrets → + Add → type Secret ([direct link](https://dash.cloudflare.com/?to=/:account/workers/services/view/meku-sentinel/production/settings)). Or `npx wrangler secret put COINGECKO_API_KEY`. The plan is chosen by the plain var `COINGECKO_API_PLAN` (`auto`, the default in `apps/worker/wrangler.jsonc`, detects the key type; `pro` or `demo` pins it). Pin it in `wrangler.jsonc`, not in the dashboard: deploys reset plain vars to the build's values. |
| `SENTINEL_ADMIN_TOKEN` | optional | 24..512 printable ASCII characters, no spaces (0x21-0x7E); e.g. `openssl rand -base64 32` or `openssl rand -hex 32`. Enables `POST /api/v1/admin/kill-switch`. Any other value (shorter, spaces, non-ASCII) leaves admin disabled (403). |
| `SOLANA_RPC_URL` | optional (set on hosted) | Keyed Solana mainnet RPC, tried first (hosted: the founder's Helius endpoint, docs/FOUNDER_STEPS.md B2). Accepted shapes: `https://host/path` or `https://host/?api-key=<8-128 letters, digits, dashes>`; any other value is ignored and PublicNode is used. Then `SOLANA_RPC_FALLBACK_URLS` (default OnFinality, Omnia, Solana Foundation). Call records show only the host, never the URL. Set it as a Secret, never as a plain var. |
| `SENTINEL_SIGNING_KEY` | optional | private Ed25519 JWK (`{"kty":"OKP","crv":"Ed25519","d":…,"x":…}`) for the live issuer; see "Signing keys and rotation". If unset the Durable Object generates and stores its own key. |

## CoinGecko authentication troubleshooting
Look at `GET /api/v1/health` → `providers.coingeckoRest`: `plan` (`pro` = any paid plan, `demo`, null without a key), `planSource`
(`config` = pinned by `COINGECKO_API_PLAN`, `detected` = learned from CoinGecko's wrong-root code and stored in the Durable Object,
`default` = `auto` before any detection) and `reason`. The key itself never appears anywhere. A CoinGecko listing application has
nothing to do with these: it does not create, change or approve an API key.

| `reason` | Meaning | Fix |
|---|---|---|
| `NO_API_KEY` | secret `COINGECKO_API_KEY` is not set (or shorter than 8 characters) | add the secret (table above); setting it redeploys the Worker |
| `KEY_REJECTED` | CoinGecko refused the key: error 10002 (CoinGecko's docs name it "Missing API Key"; SENTINEL always sends the key, so check the secret holds the whole key) or a 401/403 without a known code | copy the key again from the CoinGecko developer dashboard and replace the secret; check it was not revoked or regenerated |
| `WRONG_KEY_TYPE` | `COINGECKO_API_PLAN` is pinned to the other plan: 10011 = Demo key while pinned to `pro`, 10010 = paid key while pinned to `demo`. Under `auto`: CoinGecko sent 10010/10011 with HTTP 403 instead of the documented 401 (only a 401 switches plans) | pinned: set `COINGECKO_API_PLAN` back to `auto` in `wrangler.jsonc` and deploy, or install a key of the pinned type. Under `auto`: pin the plan of the key you installed (`pro` or `demo`) and deploy, and report the 403 (the affected evidence field's note in the assessment shows `HTTP 403 (CoinGecko error 1001x) from <host>`; its entry in `providerCalls` shows only the host at the end of `route`, `httpStatus: 403` and `outcome: HTTP_ERROR`) |
| `CIRCUIT_OPEN` | calls paused after rate limiting (429) or repeated failures | none; calls resume when the circuit closes |
| `ACCESS_ENDED` / `LIVE_DISABLED` / `KILL_SWITCH` | `SENTINEL_ACCESS_ENDS_AT` passed (applies to either plan), live calls off, or kill switch on | see "Access end" and "Kill switch / disable" |

`KEY_REJECTED` and `WRONG_KEY_TYPE` open a 10-minute auth circuit and stay shown until the next successful CoinGecko call, so after
replacing the secret wait up to 10 minutes and run one assessment, then check health again (do not poll). Under `auto` a Demo key costs
one refused call (10011 at `pro-api.coingecko.com`) once; it then switches to `api.coingecko.com`, stores `plan: demo`, and opens no
circuit. Replacing a Demo key with a paid key later is detected the same way (10010). The WebSocket (paid plans only) waits, after
every Durable Object start (each deploy, including a secret change) and whatever `COINGECKO_API_PLAN` says, for the first successful
CoinGecko REST call, and it closes at once and stays closed while `KEY_REJECTED` or `WRONG_KEY_TYPE` is shown: during either,
`providers.coingeckoWs` reads `DISCONNECTED` with `reason: null` while watches are active (after a start normally for at most one
recheck interval, 30 s). This keeps a newly installed Demo key, or a key CoinGecko refused, from being sent to the stream as a paid key. Under Demo the WebSocket is off:
`providers.coingeckoWs.reason` = `PLAN_NOT_SUPPORTED` is expected, watches re-check over REST, and the REST caps shown in `budget` are
clamped to 30 per minute and 300 per day. Error 10005 (endpoint not included in the plan) opens no circuit and sets no reason: the
affected evidence field is `ERROR` with the note "endpoint not included in this CoinGecko API plan", and the decision is never `ALLOW`
on that basis.

## Signing keys and rotation
- The live signing key lives in the live Durable Object's private storage. The rotation check runs on the first signing or keyset
  read after each Durable Object start (setting or changing a secret redeploys the Worker, which restarts the object).
- **Rotate to a provisioned key**: set `SENTINEL_SIGNING_KEY` to a new private JWK. If it differs from the stored active key (including
  a key the Durable Object generated itself, as on the hosted deployment today), SENTINEL rotates: the previous key becomes `retiring`
  in `/.well-known/sentinel-keys.json` with its `notAfter` cut to 1 h after the rotation (receipts it signed live ≤ 30 s, keysets are
  cached ≤ 60 s), its private half is deleted, and the new key signs from then on. Its kid is `live-<yyyymmdd>-<8 chars of
  SHA-256(x)>` unless the JWK carries an unused kid in that format. Re-deploying with the same secret changes nothing.
- **Removing the secret** does not switch keys at once. The stored copy of the last provisioned key keeps signing, but it is now managed
  like a Durable-Object-generated key: 7 days before its `notAfter` it is replaced automatically by a newly generated key, with the
  same overlap rules. Setting a secret again rotates to that secret (above).
- **Key validity**: every key is valid for 90 days from first use. A Durable-Object-generated key is replaced automatically 7 days
  before its `notAfter` (same overlap rules). A provisioned key is never replaced automatically: past its `notAfter` SENTINEL stops
  signing (assessments fail closed) until a new secret is provisioned, so rotate it before then.
- **Compromised key**: provision a new `SENTINEL_SIGNING_KEY` (rotation above). The old key's validity ends 1 h later; until then
  receipts still need a CURRENT status, and the status binds the exact signed payload (`payloadHash`), so a stolen key cannot
  make a receipt for an intent SENTINEL did not decide. There is no admin route to mark a key `revoked`; a provisioned key that
  the keyset lists as `revoked` is refused (no signing).
- The replay key is always Durable-Object-generated and rotates on the same schedule.

## Verify after deploy
`GET /api/v1/health` → `buildSha` equals the deployed commit; no provider reads `DOWN` (an open circuit); `coingeckoRest` is `OK`.
`solanaRpc` may read `DEGRADED`, and `status` `degraded`, right after a deploy or rollback: provider health is kept in Durable
Object storage and stays `DEGRADED` while the most recent Solana RPC call failed, for example a fallback's 429/403 during failover
(HEALTH-561271e; again at 5bd7683 after QUICKSTART-5bd7683). That is not a failed deploy and no reason to roll back. It clears
when an assessment's last Solana RPC call succeeds; a JUP assessment can leave it DEGRADED again (a top-accounts timeout or a -32603
followed by fallback 429/403), so judge the deploy by `buildSha`, the absence of `DOWN`, and `coingeckoRest` `OK`.
`GET /api/v1/ready` → 200 (503 means the kill switch is on or `SENTINEL_LIVE_ENABLED` is not `true`; the body names the reason);
`GET /.well-known/sentinel-keys.json`. Then run the hosted checks and record their results in docs/EVIDENCE_LEDGER.md:
- `node scripts/hosted-check.mjs` (API battery: health, sessions, an assessment, idempotency, owner scoping, receipt status and
  expiry, the CLI verifier, the Challenge Lab, SSE and an autonomous watch through to its revocation);
- `node scripts/mcp-client-transcript.mjs` (the official MCP client, both protocol eras);
- `node scripts/hosted-ui-check.mjs` (Chromium: every screen at desktop and phone width, in-browser verification, the Lab).

Maintenance note (low, not fixed in this release): at exactly 320 px with the wide DejaVu Sans font, the live long-tail line on the
home screen (the mint address plus the hint naming the CoinGecko trending-pools path) overflows by 10 px; there is no overflow at
340 or 360 px, nor at 320 px with Inter (UI-320-5bd7683, an ad-hoc probe; `hosted-ui-check.mjs` measures phone width at 360 px).

## Abuse limits (hosted guest demo)
- Sessions per hour: 12 per client (IPv6 /64 or IPv4 address), 60 per client network (IPv6 /48 or IPv4 /24), 600 in total.
- Live watches: 2 per session, 3 per client, 3 per network, 10 in total (`SENTINEL_MAX_WATCHES`). Challenge Lab (replay) watches:
  2 per session, 4 per client, 8 per network, 40 in total, in their own Durable Object, so live watches can never take the Lab's
  capacity. A start refused for capacity does not use the session's hourly quota.
- Stored work per hour (fixed windows, all-or-nothing, 429 `QUOTA_EXCEEDED`): live assessments (a watch start counts as one) 30 per
  session, 60 per client, 120 per network; Challenge Lab starts 60 / 120 / 240 and injections 60 / 120 / 240 (session / client /
  network). Open event streams: 2 per session and 4 per client per environment (429, `Retry-After: 30`).
- Storage guard: new assessments, watch starts and Lab starts and injections are refused with 503 `BUDGET_EXHAUSTED` while an
  environment's Durable Object storage is at its guard: `SENTINEL_STORAGE_GUARD_MB` (live, default 4096) and
  `SENTINEL_REPLAY_STORAGE_GUARD_MB` (Challenge Lab, default 1024), each 64..8192 MB, far below Cloudflare's 10 GB per-object limit.
  Sessions, reads, receipt status, keysets, the kill switch, stops and the re-checks of running watches keep working, so the
  storage never grows past the guard by more than those re-checks (live: 10 watches for at most 1 h, about 54 MB at the 30 s
  schedule, up to about 108 MB if CoinGecko WebSocket price moves pull every re-check to 15 s). One network alone stays below each
  guard: a WebSocket-pulled re-check spends a unit of its network's hourly assessment counter (at most 60 of the 120), so live is
  at most about 4.00 GB of 4.29 GB with 3 watches per network, with or without the WebSocket; Lab about 0.66 GB of 1.07 GB
  (docs/THREAT_MODEL.md; item sizes measured with every provider call OK). Check `GET /api/v1/health` `storage` for live and
  `storage.lab` for the Challenge Lab (`OK`, `HIGH` from 80 %, `FULL`; `usedPercent` in 10 % steps; `storage.lab` reads `UNKNOWN`
  if the Lab object did not answer). If either reads `HIGH` or `FULL` under normal use, the purge is probably failing (see "Data
  retention"); otherwise wait for the hourly purge to free space, or lower `SENTINEL_MAX_WATCHES` (live re-checks are the largest
  steady writer). Do not raise a guard above 8 GB. Both guards together are 5 GB by default: if the account's Cloudflare plan
  limits the total Durable Object storage of the account, keep the sum of the two guards plus about 100 MB below that limit (lower
  them with the two variables above).
- Budget shares: one client may use at most 20 % of the daily Workers AI and CoinGecko REST caps and half of the CoinGecko REST
  per-minute cap; one network (all of its clients together) at most 35 % of those daily caps and 75 % of the REST minute cap; the
  last 20 % of each daily cap is kept for clients that have used almost none that day.
- Residual: these totals are per network, so the attacker needs several separate networks, not just many /64s of one allocation:
  about three /48s or /24s (each with a few client addresses) to spend a daily AI or CoinGecko cap, four to fill the live watch
  capacity, five to fill the Challenge Lab's watch capacity, ten to use up the hourly session cap. Storage: two networks using their
  caps around the clock can bring the Challenge Lab to its storage guard within about a day and keep it there (three exceed it),
  and the live guard in about 4 days (with or without the WebSocket); new work in that environment then gets 503 for
  everyone until the purge frees space. Everything fails closed (429, 503, or REVIEW for the rest of the UTC day). If it happens, add a Cloudflare rate-limiting rule for `POST /api/v1/sessions` in front of the Worker, or lower the caps.
- Client addresses are never stored by SENTINEL: only keyed hashes of the /64 or /32 bucket and of the /48 or /24 network (HMAC under a
  random pepper in Durable Object storage, replaced every UTC day). Cloudflare Workers Logs, when enabled, may record request headers.
- Known edge at the daily pepper change (00:00 UTC): a session keeps the hashes it was created with for its 1 h lifetime, a watch
  keeps its owner's hashes until it ends (≤ 60 min), and a session created just before midnight can start a watch just before it
  expires. For up to 2 h after midnight one client or network can therefore appear under two hashes: up to twice its watch limit
  (still within the global 10 live / 40 Lab watches), its hourly assessment, Lab and WebSocket re-check limits (00:00-01:00 for
  requests of old sessions, until about 02:00 for the pulled re-checks of old watches) and up to twice its daily budget share on the
  new day (still within the global daily caps and their reserved last 20 %). Hourly session-creation counters are not affected
  (their window starts at the hour as well, and every new session gets the new hash). This is accepted for unlinkability: it fails
  closed like every other quota edge. If it is abused, lower the caps or add a Cloudflare rate-limiting rule as above.
- WebSocket: `GET /api/v1/health` `providers.coingeckoWs` gives `reason` whenever the stream is `DISABLED`; `DAILY_MESSAGE_BUDGET_SPENT`
  means the day's 20,000 WebSocket messages are used (`budget.wsDailyMessages` = `wsDailyMessagesCap`). Nothing to do: re-checks
  continue over REST and the stream reopens after 00:00 UTC.

## Data retention (automatic)
The Durable Object alarm runs a purge at most hourly (`apps/worker/src/retention.ts`): assessments (with their CoinGecko- and
RPC-derived evidence), receipts, idempotency records, finished watches and their events are deleted 7 days after creation / expiry
/ end (1 day in the Challenge Lab's replay Durable Object, which holds synthetic data only); CoinGecko WebSocket last-price rows after 1 day; guest sessions and their keyed client and network hashes 24 h after expiry;
a watch's owner record (its copy of those hashes) as soon as the watch stops or expires; rate-limit and share counters when their
window ends. An alarm stays scheduled while any such data exists. Nothing to do for the operator;
there is no manual purge route. The purge runs after the watch work of each scheduler pass; if it fails (e.g. a storage error on a
large backlog) it is retried after 5 min, doubling up to hourly (meta `purge_failures` counts consecutive failures), and watch expiry,
re-checks and the stream continue meanwhile.

Check: `GET /api/v1/health` reports `retention: { state, retentionDays, consecutiveFailures, lastPurgeAt, nextPurgeAt }` for the live
environment (`PENDING` until the first purge, `OK` after a successful one, `FAILING` while the latest attempts failed). Look at it
during the post-deploy checks. A `FAILING` state that persists over several hours (for example `consecutiveFailures` ≥ 4 with
`lastPurgeAt` older than a day) means the 7-day retention commitment is not being met: open the Durable Object's logs in the
Cloudflare dashboard (Workers → meku-sentinel → Logs) for the storage error, and if it is a storage limit, redeploy after reducing
`SENTINEL_MAX_WATCHES` or contact Cloudflare support. Do not delete Durable Object storage by hand (it holds the signing keys).

## Kill switch / disable
- Fastest: set var `SENTINEL_LIVE_ENABLED=false` (dashboard) — all provider calls stop; assessments return REVIEW; the stream closes.
  **The next deploy undoes it**: both deploy paths write the build's vars, and the build sets `SENTINEL_LIVE_ENABLED=true`. To keep
  live calls off across a deploy, use the admin kill switch below (it is stored in Durable Object storage and survives deploys),
  or set the var again right after the deploy and check `GET /api/v1/ready` (503 with the reason).
- With admin token: `POST /api/v1/admin/kill-switch {"enabled":true}` — also revokes current watch receipts. `GET /api/v1/ready` then answers 503.

Kill-switch scope (release review CORRECTNESS-1): turning it on revokes, in one transaction, every current live ALLOW receipt
(interactive assessments included, not only watch receipts) and every active watch's receipt; the response's `revoked` counts them.
Assessments already in flight cannot commit an ALLOW afterwards (they re-read the switch before signing and the commit refuses an
ALLOW), so they sign REVIEW. Watches stay ACTIVE but report no current decision until a re-check issues a new (REVIEW) receipt.
Turning it off does not restore revoked receipts.

## Rollback
Cloudflare keeps previous Worker versions: dashboard → meku-sentinel → Deployments → roll back to the prior version (or `wrangler rollback`).
A rollback keeps the vars of the version rolled back to, and secrets stay as they are. Live now: version 24 (`5bd7683`); the prior
version, 23, is `561271e` (DEPLOY-5bd7683).
Drill (safe environment, before relying on a rollback): `node scripts/rollback-drill.mjs <previous-sha> [--candidate <sha>]` builds the
previous commit and the candidate (default HEAD) from clean worktrees and runs them in turn in local workerd (`wrangler dev --local`)
on one persisted Durable Object state: the candidate creates a session, a signed assessment and a Challenge Lab revocation; the
previous build must then serve the same signing key, session, assessment, receipt statuses and Lab watch and sign new work with the
same key; then the candidate again. It is offline (live provider calls off, no Workers AI) and writes
`docs/evidence/rollback-drill-<UTC>Z.json`. Last drill: `node scripts/rollback-drill.mjs 561271e --candidate 5bd7683`, 9/9 PASS
(ROLLBACK-5bd7683); `main` is ahead of `5bd7683` with documentation and evidence only, hence `--candidate`.
On rollback: receipts already issued expire within ≤30 s by construction; active watches resume on the next alarm and re-check before any
favorable result. Durable Object storage is preserved across versions (schema migrations are additive only).
Receipt status and `payloadHash`: a version from before the status-to-payload binding serves statuses without `payloadHash`, which
current consumers accept without the binding (compatibility), so a rollback across that change gives up the stolen-key protection
until the newer version is back. In the other direction, a separately built `@sentinel/client` (library or CLI) from before the change
refuses every status that carries `payloadHash` (STATUS_UNAVAILABLE): rebuild such consumers from the current sources when deploying
it (docs/API.md "Receipts", breaking change of the status contract).

## Access end
CoinGecko Analyst access ends 2026-12-31T23:59:59Z (`SENTINEL_ACCESS_ENDS_AT`). After that, CoinGecko calls stop and every assessment
is REVIEW with `PROVIDER_ACCESS_ENDED`. No plan purchase or renewal happens automatically.
