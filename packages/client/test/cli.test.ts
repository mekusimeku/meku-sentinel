/**
 * Environment: unit/fixture. (1) CLI logic with injected I/O against the in-process fake SENTINEL;
 * (2) the real Node entry point `node packages/client/src/cli.ts` spawned as a child process against a loopback
 * HTTP server that serves the same fake public endpoints (no external network).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SignedReceipt } from '@sentinel/contracts';
import { runCli, sanitizeText, type CliIo } from '../src/run';
import { INTENT, ORIGIN, makeWorld, type World } from './harness';

function io(w: World, files: Record<string, string>, stdin = ''): CliIo & { stdout: string; stderr: string } {
  const o = {
    stdout: '',
    stderr: '',
    out(t: string) { o.stdout += t; },
    err(t: string) { o.stderr += t; },
    async readText(path: string, max: number) {
      const v = files[path];
      if (v === undefined || v.length > max) throw new Error('ENOENT');
      return v;
    },
    async readStdin(max: number) {
      if (stdin.length > max) throw new Error('too large');
      return stdin;
    },
    fetch: w.fetch,
    clock: w.clock,
  };
  return o;
}

const BASE = ['--intent', 'intent.json', '--origin', ORIGIN];

describe('CLI (injected I/O)', () => {
  it('verify: JSON report, exit 0 only when it would proceed; only public endpoints are contacted', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    const x = io(w, { 'r.json': JSON.stringify(r), 'intent.json': JSON.stringify(INTENT) });
    const code = await runCli(['verify', '--receipt', 'r.json', ...BASE, '--policy-hash', w.policyHash], x);
    expect(code).toBe(0);
    const report = JSON.parse(x.stdout);
    expect(report).toMatchObject({ proceed: true, verdict: 'WOULD PROCEED (no action taken)', refusals: [], hypothetical: true });
    expect(report.receipt.receiptId).toBe(r.payload.receiptId);
    for (const q of w.server.requests) {
      expect([`${ORIGIN}/.well-known/sentinel-keys.json`, `${ORIGIN}/api/v1/receipts/${r.payload.receiptId}/status`]).toContain(q.url);
    }
  });

  it('verify: refuse => exit 1 with all codes', async () => {
    const w = await makeWorld();
    const r = await w.issue({ decision: 'BLOCK' });
    const x = io(w, { 'r.json': JSON.stringify(r), 'intent.json': JSON.stringify(INTENT) });
    expect(await runCli(['verify', '--receipt', 'r.json', ...BASE, '--audience', 'other'], x)).toBe(1);
    expect(JSON.parse(x.stdout)).toMatchObject({ proceed: false, verdict: 'REFUSE', refusals: ['WRONG_AUDIENCE', 'NOT_ALLOW'] });
  });

  it('consumer-demo prints the HYPOTHETICAL verdict lines', async () => {
    const w = await makeWorld();
    const ok = await w.issue();
    const a = io(w, { 'r.json': JSON.stringify(ok), 'intent.json': JSON.stringify({ ...INTENT, requestId: 'req-consumer-0001' }) });
    expect(await runCli(['consumer-demo', '--receipt', 'r.json', ...BASE], a)).toBe(0);
    expect(a.stdout).toContain('HYPOTHETICAL');
    expect(a.stdout.trim().split('\n').at(-1)).toBe('WOULD PROCEED (no action taken)');
    w.register(ok, { state: 'REVOKED', revokedReason: 'stopped' });
    const b = io(w, { 'r.json': JSON.stringify(ok), 'intent.json': JSON.stringify(INTENT) });
    expect(await runCli(['consumer-demo', '--receipt', 'r.json', ...BASE], b)).toBe(1);
    expect(b.stdout.trim().split('\n').at(-1)).toBe('REFUSE: STATUS_NOT_CURRENT');
  });

  it('reads the receipt from stdin and unwraps {receipt} and {assessment:{receipt}}', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    for (const doc of [r, { receipt: r }, { assessment: { receipt: r, decision: 'ALLOW' } }]) {
      const x = io(w, { 'intent.json': JSON.stringify(INTENT) }, JSON.stringify(doc));
      expect(await runCli(['consumer-demo', '--receipt', '-', ...BASE], x)).toBe(0);
    }
  });

  it('malformed receipt JSON is refused as SCHEMA without any network call', async () => {
    const w = await makeWorld();
    const x = io(w, { 'r.json': '{"payload": ', 'intent.json': JSON.stringify(INTENT) });
    expect(await runCli(['consumer-demo', '--receipt', 'r.json', ...BASE], x)).toBe(1);
    expect(x.stdout.trim().split('\n').at(-1)).toBe('REFUSE: SCHEMA');
    expect(w.server.requests).toHaveLength(0);
  });

  it('usage/input errors exit 2 (never 0)', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    const files = { 'r.json': JSON.stringify(r), 'intent.json': JSON.stringify(INTENT), 'bad-intent.json': JSON.stringify({ ...INTENT, side: 'SELL' }), 'notjson.json': 'nope' };
    const bad: string[][] = [
      [], ['--help'], ['help'], ['trade'], ['verify'],
      ['verify', '--receipt', 'r.json', '--intent', 'intent.json'],
      ['verify', '--receipt', 'r.json', '--intent', 'intent.json', '--origin', 'http://sentinel.test'],
      ['verify', '--receipt', 'r.json', '--intent', 'intent.json', '--origin', 'https://sentinel.test/path'],
      ['verify', '--receipt', 'r.json', ...BASE, '--policy-hash', 'XYZ'],
      ['verify', '--receipt', 'r.json', ...BASE, '--max-ttl-sec', '-5'],
      ['verify', '--receipt', 'r.json', ...BASE, '--bogus', '1'],
      ['verify', '--receipt', 'r.json', ...BASE, '--origin', ORIGIN],
      ['verify', '--receipt', 'r.json', '--intent', 'bad-intent.json', '--origin', ORIGIN],
      ['verify', '--receipt', 'r.json', '--intent', 'notjson.json', '--origin', ORIGIN],
      ['verify', '--receipt', 'r.json', '--intent', 'missing.json', '--origin', ORIGIN],
      ['verify', '--receipt', 'missing.json', ...BASE],
      ['verify', '--receipt', 'r.json', '--intent', '-', '--origin', ORIGIN],
      ['verify', '--receipt', 'r.json', ...BASE, '--issuer', 'http://sentinel.test'],
      ['verify', '--receipt', 'r.json', ...BASE, '--audience'],
    ];
    for (const argv of bad) {
      const x = io(w, files);
      expect(await runCli(argv, x), argv.join(' ')).toBe(2);
      expect(x.stdout).toBe('');
    }
  });

  it('hostile receipt text is neutralised before printing', async () => {
    const w = await makeWorld();
    const hostile = 'aud\u001b[2J\u001b]0;pwned\u0007\u202e\u2028x';
    const r = await w.issue({ audience: hostile });
    const x = io(w, { 'r.json': JSON.stringify(r), 'intent.json': JSON.stringify(INTENT) });
    expect(await runCli(['consumer-demo', '--receipt', 'r.json', ...BASE], x)).toBe(1);
    expect(await runCli(['verify', '--receipt', 'r.json', ...BASE], x)).toBe(1);
    expect(x.stdout).not.toMatch(/[\u001b\u0007\u202e\u2028]/);
    expect(sanitizeText('\u009b31m')).toBe('\\u009b31m');
  });
});

describe('CLI (real `node packages/client/src/cli.ts` child process, loopback fake deployment)', () => {
  let server: Server;
  let origin = '';
  let w: World;
  let dir = '';
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const root = fileURLToPath(new URL('../../../', import.meta.url));

  beforeAll(async () => {
    w = await makeWorld(Date.now());
    server = createServer((req, res) => {
      w.clock.set(Date.now());
      void w.fetch(`${ORIGIN}${req.url ?? '/'}`, { method: 'GET' }).then(async (r) => {
        const headers: Record<string, string> = {};
        r.headers.forEach((v, k) => { headers[k] = v; });
        res.writeHead(r.status, headers);
        res.end(Buffer.from(await r.arrayBuffer()));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = mkdtempSync(join(tmpdir(), 'sentinel-cli-'));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  function run(args: string[], stdin?: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
      const child = spawn(process.execPath, [cli, ...args], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += String(d); });
      child.stderr.on('data', (d) => { stderr += String(d); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(stdin ?? '');
    });
  }

  function write(name: string, v: unknown): string {
    const p = join(dir, name);
    writeFileSync(p, JSON.stringify(v));
    return p;
  }

  it('consumer-demo WOULD PROCEED => exit 0; tampered => REFUSE exit 1; replay receipt => refused', async () => {
    const r: SignedReceipt = await w.issue();
    const intent = write('intent.json', INTENT);
    const common = ['--intent', intent, '--origin', origin, '--allow-insecure-localhost', '--issuer', ORIGIN, '--policy-hash', w.policyHash];
    const ok = await run(['consumer-demo', '--receipt', write('ok.json', r), ...common]);
    expect(ok.stderr).not.toMatch(/error:/);
    expect(ok.code).toBe(0);
    expect(ok.stdout.trim().split('\n').at(-1)).toBe('WOULD PROCEED (no action taken)');

    const tampered = { ...r, payload: { ...r.payload, evidenceDigest: 'f'.repeat(64) } };
    const bad = await run(['consumer-demo', '--receipt', '-', ...common], JSON.stringify(tampered));
    expect(bad.code).toBe(1);
    expect(bad.stdout.trim().split('\n').at(-1)).toBe('REFUSE: BAD_SIGNATURE');

    const replay = await w.issue({ key: w.keys.replay });
    const rp = await run(['verify', '--receipt', write('replay.json', replay), ...common]);
    expect(rp.code).toBe(1);
    expect(JSON.parse(rp.stdout).refusals).toEqual(expect.arrayContaining(['NOT_LIVE', 'UNKNOWN_KID']));
  });

  it('server unreachable => REFUSE (fail closed), exit 1', async () => {
    const r = await w.issue();
    const res = await run(['consumer-demo', '--receipt', write('r2.json', r), '--intent', write('i2.json', INTENT), '--origin', 'http://127.0.0.1:9', '--allow-insecure-localhost', '--issuer', ORIGIN, '--timeout-ms', '2000']);
    expect(res.code).toBe(1);
    expect(res.stdout.trim().split('\n').at(-1)).toBe('REFUSE: STATUS_UNAVAILABLE,KEYSET_UNAVAILABLE');
  });

  it('help / usage => exit 2', async () => {
    expect((await run(['--help'])).code).toBe(2);
    expect((await run(['verify', '--origin', 'https://sentinel.test'])).code).toBe(2);
  });
});
