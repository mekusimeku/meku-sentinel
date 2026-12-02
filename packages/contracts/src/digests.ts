import { sha256Hex } from './bytes';
import { canonicalize } from './jcs';
import type { NormalizedFact, NormalizedIntent, PolicyConfig } from './types';

export async function intentHash(i: NormalizedIntent): Promise<string> {
  return sha256Hex(canonicalize({ chain: i.chain, mint: i.mint, side: i.side, usdNotional: i.usdNotional, policyId: i.policyId }));
}

export async function policyHash(p: PolicyConfig): Promise<string> {
  return sha256Hex(canonicalize(p));
}

/** Fact digest covers every field except `digest` itself. */
export async function factDigest(f: Omit<NormalizedFact, 'digest'>): Promise<string> {
  const { ...rest } = f as NormalizedFact;
  delete (rest as Partial<NormalizedFact>).digest;
  return sha256Hex(canonicalize(rest));
}

export async function finalizeFact(f: Omit<NormalizedFact, 'digest'>): Promise<NormalizedFact> {
  return { ...f, digest: await factDigest(f) };
}

/** Evidence digest: SHA-256 of JCS of facts sorted by id (each fact is already a safe normalized summary). */
export async function evidenceDigest(facts: NormalizedFact[]): Promise<string> {
  const sorted = [...facts].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ids = new Set<string>();
  for (const f of sorted) {
    if (ids.has(f.id)) throw new Error(`duplicate fact id ${f.id}`);
    ids.add(f.id);
  }
  return sha256Hex(canonicalize(sorted));
}
