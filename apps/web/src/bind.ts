/**
 * Binds server responses to what THIS page asked for. The page never trusts the server's echo of
 * the intent or its environment label: the intent comes from the form the user submitted (or the
 * pinned Lab baseline) and the environment from the screen (Judge and Watch are live, the Lab is
 * replay). Every field the page shows next to the signed receipt must agree with the signed payload.
 * Any disagreement is an INVALID_RESPONSE error: no decision is rendered.
 */
import { intentHash, type Assessment, type Environment, type Intent, type NormalizedIntent, type WatchState } from '@sentinel/contracts';
import { ApiFailure } from './api';
import { canonDecimal } from './format';

export interface Expect {
  /** The intent this page submitted (normalized locally), never the server's copy. */
  intent: NormalizedIntent;
  /** The environment of the screen the user is on. */
  env: Environment;
}

export const normalize = (i: Intent | NormalizedIntent): NormalizedIntent => ({ chain: 'solana', mint: i.mint, side: 'ACQUIRE', usdNotional: canonDecimal(i.usdNotional), policyId: i.policyId });

export const sameIntent = (a: NormalizedIntent, b: NormalizedIntent): boolean =>
  a.mint === b.mint && canonDecimal(a.usdNotional) === canonDecimal(b.usdNotional) && a.policyId === b.policyId && a.chain === b.chain && a.side === b.side;

const refuse = (what: string): never => {
  throw new ApiFailure(0, 'INVALID_RESPONSE', `${what} No decision is shown.`);
};

/** Checks an assessment against the submitted intent, the screen's environment and its own signed receipt. */
export async function bindAssessment(a: Assessment, want: Expect): Promise<Assessment> {
  const p = a.receipt.payload;
  if (a.environment !== want.env || p.environment !== want.env) refuse(`ENVIRONMENT_MISMATCH: this ${want.env} screen received a ${p.environment} receipt.`);
  const h = await intentHash(normalize(want.intent));
  if (p.intentHash !== h || a.intentHash !== h || !sameIntent(a.intent, want.intent)) refuse('INTENT_MISMATCH: the server answered for a different intent than the one submitted.');
  if (a.decision !== p.decision) refuse(`DECISION_MISMATCH: the response says ${a.decision} but its signed receipt says ${p.decision}.`);
  if (a.policy.hash !== p.policyHash || a.evidence.digest !== p.evidenceDigest || a.subject.revision !== p.revision) refuse('RECEIPT_MISMATCH: policy hash, evidence digest or revision differ from the signed receipt.');
  return a;
}

/** Checks a started watch and its first assessment against the submitted intent (live screens only). */
export async function bindWatch<T extends { watch: WatchState; assessment: Assessment }>(r: T, want: Expect): Promise<T> {
  const w = r.watch;
  if (w.environment !== want.env) refuse(`ENVIRONMENT_MISMATCH: this ${want.env} screen received a ${w.environment} watch.`);
  if (!sameIntent(w.intent, want.intent) || w.intentHash !== (await intentHash(normalize(want.intent)))) refuse('INTENT_MISMATCH: the watch is not for the intent that was submitted.');
  await bindAssessment(r.assessment, want);
  return r;
}
