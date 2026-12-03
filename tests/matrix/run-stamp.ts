/**
 * Binds verification-matrix reports to one test run (test harness only; Node fs + git).
 *
 * A vitest globalSetup (tests/matrix/global-setup.ts) calls beginMatrixRun() once per invocation: it creates a random run id,
 * records git HEAD (when git is available) and writes test-results/run-stamp.json. Every report writer (tests/matrix/report.ts,
 * packages/client/test/matrix-support.ts, the inline agent_fault / provider_fault writers and the workerd sink
 * apps/worker/test/matrix/report-sink.ts) copies that stamp into its test-results/matrix-<family>.json as `run`.
 * scripts/matrix-total.mjs accepts a total only when all 9 reports carry the same run id and were written at the current HEAD,
 * so reports left over from an earlier run or another commit can never add up to 1000/1000.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface RunStamp {
  /** Random per-invocation id (UUID v4). */
  id: string;
  /** `git rev-parse HEAD` at the start of the run, or null when git is unavailable. */
  head: string | null;
  /**
   * The working tree differed from HEAD at the start of the run: a modified or staged tracked file, or an untracked file
   * that .gitignore does not ignore (null when git is unavailable).
   */
  dirty: boolean | null;
  startedAt: string;
  /** The vitest projects of this invocation. */
  projects: string[];
}

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const RESULTS_DIR = join(ROOT, 'test-results');
export const RUN_STAMP_FILE = join(RESULTS_DIR, 'run-stamp.json');
/** Process-wide marker: the first globalSetup of an invocation stamps the run, the others (other projects) reuse it. */
export const RUN_ENV = 'SENTINEL_MATRIX_RUN_ID';
/** Family report files (the same pattern scripts/matrix-total.mjs reads). */
export const REPORT_FILE_RE = /^matrix-[a-z_]+\.json$/;

function git(args: string[], cwd: string = ROOT): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();
  } catch {
    return null;
  }
}

/**
 * Whether the checkout at `cwd` differs from its HEAD: `git status --porcelain` lists modified, staged and deleted tracked
 * files and untracked files that are not ignored (final review TESTS-5: an untracked module such as a compiled
 * `evaluate.mjs` next to `evaluate.ts` can shadow tested code, so the run would not test HEAD). Files matched by .gitignore
 * (test-results/, dist/, node_modules/ ...) do not count. Null when git is unavailable or `cwd` is not a git checkout.
 */
export function workingTreeDirty(cwd: string = ROOT): boolean | null {
  if (git(['rev-parse', 'HEAD'], cwd) === null) return null;
  const status = git(['status', '--porcelain', '--untracked-files=normal'], cwd);
  return status === null ? null : status.length > 0;
}

/**
 * Starts (or, later in the same process, reuses) the run stamp. `clear` deletes every family report first: done when the
 * invocation runs both matrix projects, so a full run never leaves an older family report behind. `root` is the checkout
 * whose HEAD and working tree are stamped and whose test-results/ receives the stamp (the repository root; tests pass a
 * temporary repository).
 */
export function beginMatrixRun(projects: string[], clear: boolean, root: string = ROOT): RunStamp {
  const resultsDir = join(root, 'test-results');
  const stampFile = join(resultsDir, 'run-stamp.json');
  const existing = process.env[RUN_ENV];
  if (existing) {
    const cur = readRunStamp(stampFile);
    if (cur && cur.id === existing) return cur;
  }
  mkdirSync(resultsDir, { recursive: true });
  if (clear) for (const f of readdirSync(resultsDir)) if (REPORT_FILE_RE.test(f)) rmSync(join(resultsDir, f), { force: true });
  const head = git(['rev-parse', 'HEAD'], root);
  const stamp: RunStamp = { id: randomUUID(), head, dirty: head === null ? null : workingTreeDirty(root), startedAt: new Date().toISOString(), projects: [...projects].sort() };
  writeFileSync(stampFile, `${JSON.stringify(stamp, null, 2)}\n`, 'utf8');
  process.env[RUN_ENV] = stamp.id;
  return stamp;
}

/** The stamp of the current run, or null (no run stamped yet, or an unreadable file). */
export function readRunStamp(file: string = RUN_STAMP_FILE): RunStamp | null {
  try {
    if (!existsSync(file)) return null;
    const v = JSON.parse(readFileSync(file, 'utf8')) as Partial<RunStamp>;
    if (typeof v.id !== 'string' || typeof v.startedAt !== 'string') return null;
    return { id: v.id, head: typeof v.head === 'string' ? v.head : null, dirty: typeof v.dirty === 'boolean' ? v.dirty : null, startedAt: v.startedAt, projects: Array.isArray(v.projects) ? v.projects.filter((x): x is string => typeof x === 'string') : [] };
  } catch {
    return null;
  }
}

/** The `run` block every matrix report carries (null when no run was stamped, which matrix-total refuses). */
export function reportRun(): Omit<RunStamp, 'projects'> | null {
  const s = readRunStamp();
  return s ? { id: s.id, head: s.head, dirty: s.dirty, startedAt: s.startedAt } : null;
}
