// LOCAL-ONLY harness (worker SENTINEL2, 2026-12-08). Lets plain node run this repository's vitest-style files and load
// apps/worker/src/core.ts without node_modules and without the Workers runtime. Results are evidence tier LOCAL:
// node's event loop, node's WebCrypto and node:sqlite. NOT workerd, NOT Durable Object input/output gates.
import { register } from "node:module";
register("./hook.mjs", import.meta.url);
