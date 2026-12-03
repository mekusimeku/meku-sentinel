/**
 * tests/matrix/run-stamp.ts working-tree check (final review TESTS-5): a matrix run counts as `dirty` when a tracked file
 * changed OR an untracked, non-ignored file exists, because an untracked module (e.g. a compiled `evaluate.mjs` next to
 * `evaluate.ts`, which Vite resolves first) can shadow tested code. Files .gitignore ignores do not count. Each test works
 * in its own temporary git repository; the real checkout is never touched.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workingTreeDirty } from '../matrix/run-stamp';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function hasGit(): boolean {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function repo(): { dir: string; git: (...a: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'run-stamp-'));
  dirs.push(dir);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=run-stamp-test', '-c', 'user.email=run-stamp-test@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q');
  mkdirSync(join(dir, 'packages', 'policy', 'src'), { recursive: true });
  writeFileSync(join(dir, 'packages', 'policy', 'src', 'evaluate.ts'), 'export const x = 1;\n');
  writeFileSync(join(dir, '.gitignore'), 'test-results/\ndist/\n');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  return { dir, git };
}

describe('workingTreeDirty (matrix run stamp)', () => {
  it.runIf(hasGit())('a clean checkout is not dirty; ignored files (test-results/, dist/) do not make it dirty', () => {
    const { dir } = repo();
    expect(workingTreeDirty(dir)).toBe(false);
    mkdirSync(join(dir, 'test-results'));
    writeFileSync(join(dir, 'test-results', 'matrix-policy.json'), '{}');
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'worker.js'), '');
    expect(workingTreeDirty(dir)).toBe(false);
  });

  it.runIf(hasGit())('an untracked, non-ignored module that could shadow tested code makes the run dirty', () => {
    const { dir } = repo();
    writeFileSync(join(dir, 'packages', 'policy', 'src', 'evaluate.mjs'), "export * from './evaluate.ts';\n");
    expect(workingTreeDirty(dir)).toBe(true);
  });

  it.runIf(hasGit())('a modified or a staged tracked file makes the run dirty', () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, 'packages', 'policy', 'src', 'evaluate.ts'), 'export const x = 2;\n');
    expect(workingTreeDirty(dir)).toBe(true);
    git('add', '.');
    expect(workingTreeDirty(dir)).toBe(true);
    git('commit', '-q', '-m', 'two');
    expect(workingTreeDirty(dir)).toBe(false);
  });

  it('outside a git checkout the state is unknown (null), never "clean"', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-stamp-nogit-'));
    dirs.push(dir);
    const prev = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = tmpdir();
    try {
      expect(workingTreeDirty(dir)).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prev;
    }
  });
});
