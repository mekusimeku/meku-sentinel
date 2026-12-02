/**
 * Node-side sink for the workerd verification-matrix suites (apps/worker/test/matrix/*.matrix.test.ts).
 *
 * Tests run inside workerd, which has no access to the host filesystem, so each suite POSTs its per-case rows to
 * https://matrix-report.test/<family> at the end of the file. Miniflare routes that request to this handler (it runs
 * in the vitest Node process as part of the project's outboundService) and the handler writes
 * test-results/matrix-<family>.json in the same shape as packages/client/test/matrix-support.ts writeReport().
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPORT_HOST = 'matrix-report.test';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const MAX_REPORT_BYTES = 4 * 1024 * 1024;

interface ReportBody {
  environment: string;
  extra?: Record<string, unknown>;
  cases: Array<{ id: string; pass: boolean } & Record<string, unknown>>;
}

function isReport(b: unknown): b is ReportBody {
  if (typeof b !== 'object' || b === null) return false;
  const r = b as Record<string, unknown>;
  return typeof r.environment === 'string' && Array.isArray(r.cases) && r.cases.every((c) => typeof c === 'object' && c !== null && typeof (c as { id?: unknown }).id === 'string' && typeof (c as { pass?: unknown }).pass === 'boolean');
}

export async function handleReport(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const family = url.pathname.slice(1);
  if (req.method !== 'POST' || !/^[a-z_]{1,40}$/.test(family)) return new Response('bad report request', { status: 400 });
  const text = await req.text();
  if (text.length > MAX_REPORT_BYTES) return new Response('report too large', { status: 413 });
  let body: unknown;
  try { body = JSON.parse(text); } catch { return new Response('report is not JSON', { status: 400 }); }
  if (!isReport(body)) return new Response('report has the wrong shape', { status: 400 });
  const sorted = [...body.cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const passed = sorted.filter((c) => c.pass).length;
  const out = {
    family,
    environment: body.environment,
    generatedAt: new Date().toISOString(),
    node: process.version,
    total: sorted.length,
    passed,
    failed: sorted.length - passed,
    ...(body.extra ?? {}),
    cases: sorted,
  };
  const file = resolve(ROOT, 'test-results', `matrix-${family}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  return new Response(JSON.stringify({ ok: true, file: `test-results/matrix-${family}.json`, total: out.total, passed }), { status: 200, headers: { 'content-type': 'application/json' } });
}
