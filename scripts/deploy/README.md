# Hash-verified chunk deploy (Cloudflare API via the owner-authorized MCP connection)

Used when the build machine has no Cloudflare API token. `pnpm build` writes `dist/deploy/manifest.json` and
`dist/deploy/chunks/NN-<hash16>.json.txt` (each chunk is a JSON string literal of 20,000 characters of `dist/worker.js`).

1. For each chunk not yet staged: run `put-chunk.js` with `CHUNK` replaced by the chunk file content and `EXPECTED` by its sha256.
   The sandbox recomputes SHA-256 and refuses to store a chunk whose hash differs (protects against any transcription error).
2. Run `assemble.js` with `MANIFEST` replaced by `dist/deploy/manifest.json`. It fetches chunks by hash from KV, verifies every chunk and the
   whole bundle hash, uploads the module with the manifest's bindings/migrations, enables the workers.dev route for this script only,
   and returns the deployment id + bundle hash.
3. Staging values are deleted after a successful deploy.

Only the `meku-sentinel` script and the `meku-sentinel-deploy-staging` KV namespace are touched.
