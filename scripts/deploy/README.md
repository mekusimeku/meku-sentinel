# Deploy without credentials on the build machine (hash-verified, manifest-authorized relay)

1. `pnpm build` → `dist/worker.js`, `dist/deploy/manifest.json` (gitSha, dirty flag, bundle SHA-256, chunk SHA-256s, bindings),
   `dist/deploy/chunks/*` (20,000-char chunks).
2. Authenticated Cloudflare API call (owner-authorized MCP connection): write
   `expected = {hashes: [...chunk sha256], until: now+1h, token: <fresh random value for this deploy>}` into the staging KV namespace
   `meku-sentinel-deploy-staging`. Generate a new token for every deploy (32..128 characters `A-Z a-z 0-9 _ -`, e.g.
   `openssl rand -hex 32`). It is a short-lived upload nonce, not a Cloudflare credential: it only lets the holder upload chunks whose
   hashes are already on that record's list, until `until`. Never commit or log it.
3. Build machine: `STAGE_TOKEN=<that token> NODE_USE_ENV_PROXY=1 node scripts/deploy/stage.mjs` → `PUT /__stage/<sha256>` with header
   `x-stage-token` for each chunk (the script never prints the token). The Worker stores a chunk only if the token matches the record,
   its hash is on the expected list and the body hashes to it, and writes it only once while that copy is younger than 23 h (its KV
   copy lives 24 h, so an older one is written again and outlives this deploy; src/staging.ts; bootstrap-worker.js for the very first
   deploy). A request without a well-formed token is refused before any KV call, and each isolate reads the record at most every
   30 s (so a 404 right after writing the record is retried by stage.mjs for up to 40 s). A record without a token is refused; the
   relay of the Worker deployed before this change (a909f00) ignores the `token` field, so the same record works for it.
4. Authenticated Cloudflare API call: `assemble.js` reads the chunks from KV, verifies every chunk and the whole-bundle hash, refuses dirty
   builds, uploads the module with the manifest's bindings (Durable Object + SQLite migration, AI, staging KV, vars incl. BUILD_SHA),
   keeps existing secrets, and enables the workers.dev route of this script only.

No API token, key or secret is present on the build machine or in any request it sends. Only the `meku-sentinel` script and the
`meku-sentinel-deploy-staging` KV namespace are touched.
