/**
 * scripts/matrix-total.mjs run binding (verifier follow-up): the total is accepted only when all 9 family reports carry the
 * same run id and were written at the current git HEAD by a run started on a clean tree (without git: by a run that started
 * within 24 h). Each test runs a
 * COPY of the script in a temporary tree (its own tests/verification_matrix.json and test-results/), never the real reports.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const MATRIX = JSON.parse(readFileSync(join(REPO, 'tests', 'verification_matrix.json'), 'utf8')) as { cases: Array<{ id: string; family: string }> };
const FAMILIES = [...new Set(MATRIX.cases.map((c) => c.family))];
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tree(): string {
  const d = mkdtempSync(join(tmpdir(), 'matrix-total-'));
  dirs.push(d);
  mkdirSync(join(d, 'scripts'));
  mkdirSync(join(d, 'tests'));
  mkdirSync(join(d, 'test-results'));
  copyFileSync(join(REPO, 'scripts', 'matrix-total.mjs'), join(d, 'scripts', 'matrix-total.mjs'));
  copyFileSync(join(REPO, 'tests', 'verification_matrix.json'), join(d, 'tests', 'verification_matrix.json'));
  return d;
}
type Run = { id: string; head: string | null; dirty: boolean | null; startedAt: string } | undefined;
function write(d: string, runFor: (family: string) => Run): void {
  for (const family of FAMILIES) {
    const cases = MATRIX.cases.filter((c) => c.family === family).map((c) => ({ id: c.id, pass: true }));
    const run = runFor(family);
    writeFileSync(join(d, 'test-results', `matrix-${family}.json`), JSON.stringify({ family, environment: 'synthetic test report', ...(run ? { run } : {}), cases }));
  }
}
function total(d: string, ...extra: string[]): { code: number; json: { passed: number; complete: boolean; problems: string[] } } {
  const r = spawnSync(process.execPath, [join(d, 'scripts', 'matrix-total.mjs'), '--json', ...extra], { cwd: d, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() } });
  return { code: r.status ?? -1, json: JSON.parse(r.stdout) };
}
const RUN_A = '0b0c8a62-4f3e-4c1e-9d55-6b8f1f0a0001';
const RUN_B = '0b0c8a62-4f3e-4c1e-9d55-6b8f1f0a0002';
const now = () => new Date().toISOString();
function hasGit(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

describe('scripts/matrix-total.mjs binds the total to one run', () => {
  it('outside git: one fresh run of every family totals 1000/1000', () => {
    const d = tree();
    write(d, () => ({ id: RUN_A, head: null, dirty: null, startedAt: now() }));
    const r = total(d);
    expect(r.json.problems).toEqual([]);
    expect(r).toMatchObject({ code: 0, json: { passed: 1000, complete: true } });
  });

  it('a report from an earlier run, an unstamped report or a stale run is STALE: none of its cases count', () => {
    const d = tree();
    const earlier = new Date(Date.now() - 60_000).toISOString();
    write(d, (f) => (f === 'budget' ? { id: RUN_B, head: null, dirty: null, startedAt: earlier } : { id: RUN_A, head: null, dirty: null, startedAt: now() }));
    const mixed = total(d);
    expect(mixed).toMatchObject({ code: 1, json: { passed: 950, complete: false } });
    expect(mixed.json.problems.join('\n')).toMatch(/budget: STALE, report is from an earlier run/);
    write(d, (f) => (f === 'policy' ? undefined : { id: RUN_A, head: null, dirty: null, startedAt: now() }));
    const unstamped = total(d);
    expect(unstamped).toMatchObject({ code: 1, json: { passed: 400, complete: false } });
    expect(unstamped.json.problems.join('\n')).toMatch(/policy: STALE, report carries no run stamp/);
    write(d, () => ({ id: RUN_A, head: null, dirty: null, startedAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }));
    const stale = total(d);
    expect(stale).toMatchObject({ code: 1, json: { passed: 0, complete: false } });
    expect(stale.json.problems.join('\n')).toMatch(/older than 24 h/);
  });

  it.runIf(hasGit())('inside git: reports must have been written at the current HEAD', () => {
    const d = tree();
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=matrix-test', '-c', 'user.email=matrix-test@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: d, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    git('init', '-q');
    git('add', 'scripts', 'tests');
    git('commit', '-q', '-m', 'one');
    const head1 = git('rev-parse', 'HEAD');
    write(d, () => ({ id: RUN_A, head: head1, dirty: false, startedAt: now() }));
    expect(total(d)).toMatchObject({ code: 0, json: { passed: 1000, complete: true } });
    git('commit', '-q', '--allow-empty', '-m', 'two');
    const moved = total(d);
    expect(moved).toMatchObject({ code: 1, json: { passed: 0, complete: false } });
    expect(moved.json.problems.join('\n')).toMatch(/but HEAD is/);
  });

  it.runIf(hasGit())('a run started with uncommitted changes is STALE unless --allow-dirty is given', () => {
    const d = tree();
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=matrix-test', '-c', 'user.email=matrix-test@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: d, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    git('init', '-q');
    git('add', 'scripts', 'tests');
    git('commit', '-q', '-m', 'one');
    const head = git('rev-parse', 'HEAD');
    write(d, () => ({ id: RUN_A, head, dirty: true, startedAt: now() }));
    const dirty = total(d);
    expect(dirty).toMatchObject({ code: 1, json: { passed: 0, complete: false } });
    expect(dirty.json.problems.join('\n')).toMatch(/started with uncommitted changes/);
    expect(total(d, '--allow-dirty')).toMatchObject({ code: 0, json: { passed: 1000, complete: true } });
  });
});
