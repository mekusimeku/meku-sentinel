/**
 * Node entry point: `node packages/client/src/cli.ts <verify|consumer-demo> ...` (Node >= 22.18 strips types natively).
 *
 * The workspace sources use extensionless relative imports and the `@sentinel/contracts` alias (bundler resolution),
 * so before loading them we register a tiny synchronous resolve hook scoped to this repository's packages directory.
 * Only static `node:` imports are allowed above the hook registration.
 */
import { readFile, stat } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import process from 'node:process';

const packagesDir = new URL('../../', import.meta.url).href;
const ALIASES: Record<string, string> = { '@sentinel/contracts': `${packagesDir}contracts/src/index.ts` };

registerHooks({
  resolve(specifier, context, nextResolve) {
    const alias = ALIASES[specifier];
    if (alias) return { url: alias, shortCircuit: true, format: 'module-typescript' };
    const parent = context.parentURL ?? '';
    if (parent.startsWith(packagesDir) && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.[cm]?[jt]s$/.test(specifier)) {
      return { url: new URL(`${specifier}.ts`, parent).href, shortCircuit: true, format: 'module-typescript' };
    }
    return nextResolve(specifier, context);
  },
});

async function readCapped(path: string, maxBytes: number): Promise<string> {
  const s = await stat(path);
  if (!s.isFile() || s.size > maxBytes) throw new Error('input too large or not a file');
  const text = await readFile(path, 'utf8');
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('input too large');
  return text;
}

async function readStdinCapped(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += b.length;
    if (total > maxBytes) throw new Error('stdin too large');
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const runUrl = new URL('./run.ts', import.meta.url).href;
const { runCli } = (await import(runUrl)) as typeof import('./run');

process.exitCode = await runCli(process.argv.slice(2), {
  out: (t) => { process.stdout.write(t); },
  err: (t) => { process.stderr.write(t); },
  readText: readCapped,
  readStdin: readStdinCapped,
  fetch: (input, init) => globalThis.fetch(input, init),
  clock: { now: () => Date.now() }, // process edge: the only real clock in this package
});
