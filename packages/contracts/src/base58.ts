const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MAP = new Map<string, number>([...ALPHABET].map((c, i) => [c, i]));
export const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]+$/;

export function base58Decode(s: string): Uint8Array {
  if (typeof s !== 'string' || s.length === 0 || s.length > 128 || !BASE58_RE.test(s)) {
    throw new SyntaxError('invalid base58');
  }
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(MAP.get(c)!);
  const bytes: number[] = [];
  while (n > 0n) { bytes.push(Number(n & 0xffn)); n >>= 8n; }
  for (const c of s) { if (c === '1') bytes.push(0); else break; }
  return Uint8Array.from(bytes.reverse());
}

export function base58Encode(b: Uint8Array): string {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const x of b) { if (x === 0) out = '1' + out; else break; }
  return out;
}

/** A Solana address: 32-44 base58 chars, decodes to exactly 32 bytes, and round-trips canonically. */
export function isSolanaAddress(s: unknown): s is string {
  if (typeof s !== 'string' || s.length < 32 || s.length > 44 || !BASE58_RE.test(s)) return false;
  try {
    const b = base58Decode(s);
    return b.length === 32 && base58Encode(b) === s;
  } catch {
    return false;
  }
}
