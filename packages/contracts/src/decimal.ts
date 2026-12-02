/**
 * Exact rational arithmetic on bigint numerator/denominator.
 * No JS floating point is ever used for policy math, supply, prices or reserves.
 */
export class Rational {
  readonly n: bigint;
  readonly d: bigint;
  private constructor(n: bigint, d: bigint) {
    this.n = n;
    this.d = d;
  }
  static of(n: bigint, d: bigint = 1n): Rational {
    if (d === 0n) throw new RangeError('division by zero');
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcd(n < 0n ? -n : n, d);
    return new Rational(n / g, d / g);
  }
  static readonly ZERO = Rational.of(0n);
  static readonly ONE = Rational.of(1n);
  add(o: Rational): Rational { return Rational.of(this.n * o.d + o.n * this.d, this.d * o.d); }
  sub(o: Rational): Rational { return Rational.of(this.n * o.d - o.n * this.d, this.d * o.d); }
  mul(o: Rational): Rational { return Rational.of(this.n * o.n, this.d * o.d); }
  div(o: Rational): Rational {
    if (o.n === 0n) throw new RangeError('division by zero');
    return Rational.of(this.n * o.d, this.d * o.n);
  }
  neg(): Rational { return Rational.of(-this.n, this.d); }
  abs(): Rational { return this.n < 0n ? this.neg() : this; }
  cmp(o: Rational): -1 | 0 | 1 {
    const l = this.n * o.d;
    const r = o.n * this.d;
    return l < r ? -1 : l > r ? 1 : 0;
  }
  eq(o: Rational): boolean { return this.cmp(o) === 0; }
  lt(o: Rational): boolean { return this.cmp(o) < 0; }
  lte(o: Rational): boolean { return this.cmp(o) <= 0; }
  gt(o: Rational): boolean { return this.cmp(o) > 0; }
  gte(o: Rational): boolean { return this.cmp(o) >= 0; }
  isZero(): boolean { return this.n === 0n; }
  isPositive(): boolean { return this.n > 0n; }
  isNegative(): boolean { return this.n < 0n; }
  /** Exact decimal string if the denominator has only factors 2 and 5, else null. */
  toExactDecimal(): string | null {
    let d = this.d;
    let twos = 0;
    let fives = 0;
    while (d % 2n === 0n) { d /= 2n; twos++; }
    while (d % 5n === 0n) { d /= 5n; fives++; }
    if (d !== 1n) return null;
    const scale = Math.max(twos, fives);
    return this.toFixed(scale, 'down');
  }
  /** Fixed-point rendering. 'down' truncates toward zero; 'halfEven' is banker's rounding. Display only. */
  toFixed(scale: number, rounding: 'down' | 'halfEven' = 'halfEven'): string {
    if (!Number.isInteger(scale) || scale < 0 || scale > 400) throw new RangeError('bad scale');
    const neg = this.n < 0n;
    const n = neg ? -this.n : this.n;
    const f = 10n ** BigInt(scale);
    let q = (n * f) / this.d;
    const r = (n * f) % this.d;
    if (rounding === 'halfEven' && r !== 0n) {
      const twice = r * 2n;
      if (twice > this.d || (twice === this.d && q % 2n === 1n)) q += 1n;
    }
    let s = q.toString();
    if (scale > 0) {
      s = s.padStart(scale + 1, '0');
      s = `${s.slice(0, -scale)}.${s.slice(-scale)}`;
    }
    const isZero = /^[0.]+$/.test(s);
    return neg && !isZero ? `-${s}` : s;
  }
  /** Canonical decimal string (exact if terminating, else 18-digit halfEven + marker is NOT allowed: caller must choose). */
  toString(): string {
    const exact = this.toExactDecimal();
    return exact === null ? `${this.n}/${this.d}` : normalizeDecimalString(exact);
  }
  toJSON(): { n: string; d: string } { return { n: this.n.toString(), d: this.d.toString() }; }
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) { const t = a % b; a = b; b = t; }
  return a === 0n ? 1n : a;
}

const STRICT_DECIMAL = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
const PROVIDER_DECIMAL = /^(-)?([0-9]+)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]{1,4}))?$/;

export interface ParseOptions {
  allowNegative?: boolean;
  maxLength?: number;
}

/** Strict canonical-ish decimal: no exponent, no leading zeros, no '+', no trailing dot. */
export function parseDecimal(s: string, opts: ParseOptions = {}): Rational {
  if (typeof s !== 'string') throw new TypeError('decimal must be a string');
  if (s.length === 0 || s.length > (opts.maxLength ?? 120)) throw new RangeError('decimal length out of bounds');
  const m = STRICT_DECIMAL.exec(s);
  if (!m) throw new SyntaxError('invalid decimal');
  const neg = m[1] === '-';
  if (neg && !opts.allowNegative) throw new RangeError('negative not allowed');
  const frac = m[3] ?? '';
  const n = BigInt((m[2] ?? '0') + frac);
  return Rational.of(neg ? -n : n, 10n ** BigInt(frac.length));
}

/**
 * Provider decimal: tolerates long fractions, a trailing '.0', leading zeros and bounded exponents
 * (e.g. "6861485400285268.0", "1.2e-7"). Rejects NaN/Infinity/hex/empty/whitespace.
 */
export function parseProviderDecimal(s: string, opts: ParseOptions = {}): Rational {
  if (typeof s !== 'string') throw new TypeError('decimal must be a string');
  if (s.length === 0 || s.length > (opts.maxLength ?? 400)) throw new RangeError('decimal length out of bounds');
  const m = PROVIDER_DECIMAL.exec(s);
  if (!m) throw new SyntaxError('invalid provider decimal');
  const neg = m[1] === '-';
  if (neg && !opts.allowNegative) throw new RangeError('negative not allowed');
  const intPart = m[2] ?? '0';
  const frac = m[3] ?? '';
  const exp = m[4] ? Number.parseInt(m[4], 10) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 400) throw new RangeError('exponent out of bounds');
  let n = BigInt(intPart + frac);
  let d = 10n ** BigInt(frac.length);
  if (exp > 0) n *= 10n ** BigInt(exp);
  if (exp < 0) d *= 10n ** BigInt(-exp);
  return Rational.of(neg ? -n : n, d);
}

/** Canonical form for hashing: strip leading zeros, trailing fractional zeros and trailing '.'. Input must be strict. */
export function normalizeDecimalString(s: string): string {
  const m = /^(-)?([0-9]+)(?:\.([0-9]+))?$/.exec(s);
  if (!m) throw new SyntaxError('invalid decimal');
  const intPart = (m[2] ?? '0').replace(/^0+(?=\d)/, '');
  const frac = (m[3] ?? '').replace(/0+$/, '');
  const body = frac.length ? `${intPart}.${frac}` : intPart;
  return m[1] && body !== '0' ? `-${body}` : body;
}

/** Parse a non-negative base-10 integer string (u64-like raw token amounts). Never via Number. */
export function parseRawAmount(s: string, maxDigits = 39): bigint {
  if (typeof s !== 'string' || !/^(0|[1-9][0-9]*)$/.test(s) || s.length > maxDigits) {
    throw new SyntaxError('invalid raw integer amount');
  }
  return BigInt(s);
}

export const U64_MAX = (1n << 64n) - 1n;
