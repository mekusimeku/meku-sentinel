/**
 * Shared helpers for @sentinel/policy unit tests.
 * Environment: unit — pure policy kernel over SYNTHETIC in-memory evidence (tests/matrix/fixtures.ts); no network.
 */
import type { NormalizedIntent, PolicyConfig, PolicyEvidence, PolicyResult, ReasonCode } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { MATRIX_NOW_MS, buildIntent, buildValidEvidence, type EvidenceOverrides } from '../../../tests/matrix/fixtures';

export const NOW = MATRIX_NOW_MS;
export const iso = (ms: number): string => new Date(ms).toISOString();
export const ago = (sec: number): string => iso(NOW - sec * 1000);

export interface Scenario {
  notional?: string;
  overrides?: EvidenceOverrides;
  mutate?: (e: PolicyEvidence) => void;
  policy?: PolicyConfig;
  intent?: NormalizedIntent;
  nowMs?: number;
}

/** Build a valid baseline (ALLOW at notional 100), apply a mutation, evaluate with the real kernel. */
export function run(s: Scenario = {}): PolicyResult {
  const nowMs = s.nowMs ?? NOW;
  const e = buildValidEvidence(nowMs, s.overrides ?? {});
  s.mutate?.(e);
  return evaluatePolicy(s.intent ?? buildIntent(s.notional ?? '100'), e, s.policy ?? DEMO_CONSERVATIVE_V1, nowMs);
}

export function codes(r: PolicyResult): ReasonCode[] {
  return r.reasons.map((x) => x.code);
}

export function has(r: PolicyResult, code: ReasonCode, field?: string | null): boolean {
  return r.reasons.some((x) => x.code === code && (field === undefined || x.field === field));
}

/** Codes with BLOCK or REVIEW severity (INFO excluded). */
export function actionable(r: PolicyResult): ReasonCode[] {
  return r.reasons.filter((x) => x.severity !== 'INFO').map((x) => x.code);
}

export function metric(r: PolicyResult, name: PolicyResult['metrics'][number]['name']) {
  const m = r.metrics.find((x) => x.name === name);
  if (!m) throw new Error(`metric ${name} missing`);
  return m;
}

export function withPolicy(patch: Partial<PolicyConfig>): PolicyConfig {
  return { ...structuredClone(DEMO_CONSERVATIVE_V1), ...patch };
}
