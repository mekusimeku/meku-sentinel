/**
 * Exact JSON number handling. Some provider payloads (CoinGecko OHLCV) carry prices as JSON numbers.
 * JS doubles would silently round them, so the parser keeps the exact source text of every number
 * using the JSON.parse source-text-access reviver (`context.source`). If the runtime lacks that
 * capability we fail closed (the payload is treated as INVALID) rather than fall back to floats.
 */
export class JsonNumber {
  readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
}

type SourceReviver = (this: unknown, key: string, value: unknown, context?: { source?: unknown }) => unknown;

let sourceTextSupported: boolean | null = null;

export function supportsJsonSourceText(): boolean {
  if (sourceTextSupported === null) {
    let seen = false;
    try {
      const probe: SourceReviver = (_k, v, ctx) => {
        if (typeof v === 'number' && ctx && ctx.source === '1.50') seen = true;
        return v;
      };
      JSON.parse('[1.50]', probe as (this: unknown, key: string, value: unknown) => unknown);
    } catch {
      seen = false;
    }
    sourceTextSupported = seen;
  }
  return sourceTextSupported;
}

/** Parses JSON, replacing every number with a JsonNumber carrying its exact source text. Throws on bad JSON. */
export function parseJsonExact(text: string): unknown {
  if (!supportsJsonSourceText()) throw new Error('runtime lacks JSON.parse source text access');
  const reviver: SourceReviver = (_k, v, ctx) => {
    if (typeof v === 'number') {
      const src = ctx?.source;
      if (typeof src !== 'string') throw new SyntaxError('number without source text');
      return new JsonNumber(src);
    }
    return v;
  };
  return JSON.parse(text, reviver as (this: unknown, key: string, value: unknown) => unknown);
}
