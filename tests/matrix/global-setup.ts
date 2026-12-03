/**
 * vitest globalSetup (root config and apps/worker/vitest.matrix.config.ts): stamps the verification-matrix run before any
 * test starts (see tests/matrix/run-stamp.ts). Runs in the vitest main process; the first call of an invocation creates the
 * stamp and the others reuse it. A run that includes both matrix projects (`npx vitest run`, `pnpm test:matrix`) first deletes
 * every old test-results/matrix-<family>.json, so only this run's reports can be totalled.
 */
import { beginMatrixRun } from './run-stamp';

interface ProjectLike { name: string; vitest?: { projects?: ReadonlyArray<{ name: string }> } }

export default function setup(project: ProjectLike): void {
  const names = (project.vitest?.projects ?? [project]).map((p) => p.name);
  beginMatrixRun(names, names.includes('matrix') && names.includes('matrix-worker'));
}
