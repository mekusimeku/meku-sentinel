# Runbook — deploy, secrets, rollback, kill switch

## Build (reproducible)
```bash
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test:all   # all vitest projects, then scripts/matrix-total.mjs (must print "matrix: 1000/1000")
pnpm test:matrix      # only the verification matrix: projects matrix (node) + matrix-worker (workerd), then the total
pnpm build            # -> dist/worker.js, dist/deploy/manifest.json (gitSha, bundleSha256, chunk hashes, bindings)
pnpm scan:secrets     # tree + full git history + dist/ ; must report 0 findings
```

Verification matrix: each of the 9 families of `tests/verification_matrix.json` writes `test-results/matrix-<family>.json` (one row per
case). `node scripts/matrix-total.mjs` checks those files against the matrix and exits 1 when any case is missing, duplicated or
failed (`--json` for a machine-readable summary). Each report's write time is printed: a family that was not re-run shows an old time.

## Deploy
Two equivalent paths; both deploy exactly `dist/worker.js` built from a clean commit (`manifest.dirty === false`).

1. **Wrangler** (any machine with a Cloudflare API token): `cd apps/worker && npx wrangler deploy --var BUILD_SHA:$(git rev-parse HEAD) --var SENTINEL_LIVE_ENABLED:true`.
2. **Hash-verified chunk upload** (used from the build session, which has no Cloudflare token but has the owner-authorized Cloudflare
   MCP connection): every 20,000-character chunk of `dist/worker.js` is written to the KV namespace `meku-sentinel-deploy-staging` only
   after its SHA-256 matches the manifest; a final call reassembles the chunks, verifies `bundleSha256`, and uploads the module with the
   manifest's bindings (`SENTINEL_CORE` Durable Object with SQLite migration `v1`, `AI`, plain-text vars incl. `BUILD_SHA`).
   The workers.dev route is then enabled for `meku-sentinel` only. No other Worker, route, zone or DNS record is touched.

Secrets (set by the owner; never by the build agent, never in git):
| Secret | Required | Notes |
|---|---|---|
| `COINGECKO_API_KEY` | for live market data | Cloudflare dashboard → Workers & Pages → meku-sentinel → Settings → Variables and Secrets → Add → type Secret. Or `npx wrangler secret put COINGECKO_API_KEY`. |
| `SENTINEL_ADMIN_TOKEN` | optional | ≥24 random chars; enables `POST /api/v1/admin/kill-switch`. |
| `SENTINEL_SIGNING_KEY` | optional | private Ed25519 JWK for the live issuer; if unset the Durable Object generates and stores its own key. |

## Verify after deploy
`GET /api/v1/health` → `buildSha` equals the deployed commit; providers OK; `GET /.well-known/sentinel-keys.json`; run the Developers
screen self-check; record results in docs/EVIDENCE_LEDGER.md.

## Kill switch / disable
- Fastest: set var `SENTINEL_LIVE_ENABLED=false` (dashboard) — all provider calls stop; assessments return REVIEW; the stream closes.
- With admin token: `POST /api/v1/admin/kill-switch {"enabled":true}` — also revokes current watch receipts.

Kill-switch scope (release review CORRECTNESS-1): turning it on revokes, in one transaction, every current live ALLOW receipt
(interactive assessments included, not only watch receipts) and every active watch's receipt; the response's `revoked` counts them.
Assessments already in flight cannot commit an ALLOW afterwards (they re-read the switch before signing and the commit refuses an
ALLOW), so they sign REVIEW. Watches stay ACTIVE but report no current decision until a re-check issues a new (REVIEW) receipt.
Turning it off does not restore revoked receipts.

## Rollback
Cloudflare keeps previous Worker versions: dashboard → meku-sentinel → Deployments → roll back to the prior version (or `wrangler rollback`).
On rollback: receipts already issued expire within ≤30 s by construction; active watches resume on the next alarm and re-check before any
favorable result. Durable Object storage is preserved across versions (schema migrations are additive only).

## Access end
CoinGecko Analyst access ends 2026-12-31T23:59:59Z (`SENTINEL_ACCESS_ENDS_AT`). After that, CoinGecko calls stop and every assessment
is REVIEW with `PROVIDER_ACCESS_ENDED`. No plan purchase or renewal happens automatically.
