/**
 * RFC 8785 JSON Canonicalization Scheme. SENTINEL payloads only contain strings, safe integers,
 * booleans, null, arrays and objects; decimals are always strings. Lone surrogates are rejected.
 */
export function canonicalize(value: unknown): string {
  return ser(value, 0);
}

function ser(v: unknown, depth: number): string {
  if (depth > 64) throw new RangeError('JCS: nesting too deep');
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number': {
      if (!Number.isFinite(v)) throw new RangeError('JCS: non-finite number');
      return JSON.stringify(v);
    }
    case 'string': {
      if (!(v as string).isWellFormed()) throw new RangeError('JCS: lone surrogate');
      return JSON.stringify(v);
    }
    case 'object': {
      if (Array.isArray(v)) return `[${v.map((x) => ser(x, depth + 1)).join(',')}]`;
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new TypeError('JCS: only plain objects');
      const keys = Object.keys(v as object).sort();
      const parts: string[] = [];
      for (const k of keys) {
        const x = (v as Record<string, unknown>)[k];
        if (x === undefined) throw new TypeError(`JCS: undefined value at ${k}`);
        if (!k.isWellFormed()) throw new RangeError('JCS: lone surrogate in key');
        parts.push(`${JSON.stringify(k)}:${ser(x, depth + 1)}`);
      }
      return `{${parts.join(',')}}`;
    }
    default:
      throw new TypeError(`JCS: unsupported type ${typeof v}`);
  }
}
