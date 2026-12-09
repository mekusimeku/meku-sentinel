// LOCAL-ONLY resolver: `vitest` -> a small shim over node:test, `@sentinel/*` -> packages/*/src/index.ts,
// `cloudflare:workers` -> a stand-in base class, and extension-less relative TypeScript imports.
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.SENTINEL_ROOT || path.resolve(HERE, "../../../..");
const SHIM = pathToFileURL(path.join(HERE, "vitest-shim.mjs")).href;
const CF_STUB = pathToFileURL(path.join(HERE, "cloudflare-workers-stub.mjs")).href;
export async function resolve(specifier, context, next) {
  if (specifier === "vitest") return { url: SHIM, shortCircuit: true };
  if (specifier === "cloudflare:workers") return { url: CF_STUB, shortCircuit: true };
  if (specifier.startsWith("@sentinel/")) {
    const name = specifier.slice("@sentinel/".length);
    return { url: pathToFileURL(path.join(ROOT, "packages", name, "src", "index.ts")).href, shortCircuit: true };
  }
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:") && !/\.(ts|mjs|js|json)$/.test(specifier)) {
    const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
    for (const cand of [`${base}.ts`, path.join(base, "index.ts")]) {
      if (existsSync(cand)) return { url: pathToFileURL(cand).href, shortCircuit: true };
    }
  }
  return next(specifier, context);
}
