# Deploy without credentials on the build machine (hash-verified, manifest-authorized relay)

1. `pnpm build` → `dist/worker.js`, `dist/deploy/manifest.json` (gitSha, dirty flag, bundle SHA-256, chunk SHA-256s, bindings),
   `dist/deploy/chunks/*` (20,000-char chunks).
2. Authenticated Cloudflare API call (owner-authorized MCP connection): write `expected = {hashes: [...chunk sha256], until: now+1h}`
   into the staging KV namespace `meku-sentinel-deploy-staging`.
3. Build machine: `NODE_USE_ENV_PROXY=1 node scripts/deploy/stage.mjs` → `PUT /__stage/<sha256>` for each chunk. The Worker stores a chunk
   only if its hash is on the expected list and the body hashes to it (src/staging.ts; bootstrap-worker.js for the very first deploy).
4. Authenticated Cloudflare API call: `assemble.js` reads the chunks from KV, verifies every chunk and the whole-bundle hash, refuses dirty
   builds, uploads the module with the manifest's bindings (Durable Object + SQLite migration, AI, staging KV, vars incl. BUILD_SHA),
   keeps existing secrets, and enables the workers.dev route of this script only.

No API token, key or secret is present on the build machine or in any request it sends. Only the `meku-sentinel` script and the
`meku-sentinel-deploy-staging` KV namespace are touched.
