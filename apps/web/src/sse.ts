/**
 * Server-Sent Events over fetch() streaming. The parser follows the WHATWG event-stream rules
 * (CR, LF and CRLF line endings — also split across chunks — comments, multi-line data, the
 * last-event-id buffer, BOM). The consumer reconnects with `Last-Event-ID`, backs off on failure,
 * and stops on authorization errors or when the caller says the stream is finished.
 */

export interface SseMessage {
  event: string;
  data: string;
  id: string | null; // last event id in effect when this message was dispatched
}

export class SseParser {
  private buf = '';
  private data: string[] = [];
  private type = '';
  private started = false;
  constructor(public lastEventId: string | null = null) {}

  push(chunk: string): SseMessage[] {
    if (!this.started && chunk) {
      this.started = true;
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    }
    this.buf += chunk;
    if (this.buf.length > 1_000_000) {
      this.buf = '';
      throw new RangeError('event stream line too long');
    }
    const out: SseMessage[] = [];
    // A trailing CR may be the first half of a CRLF split across chunks: keep it buffered.
    const lines = this.buf.split(/\r\n|\r(?!$)|\n/);
    this.buf = lines.pop()!;
    for (const line of lines) this.line(line, out);
    return out;
  }

  private line(line: string, out: SseMessage[]): void {
    if (line === '') {
      // Per spec, data-less events are not dispatched; the API's `reset` control event is the one exception.
      if (this.data.length || this.type === 'reset') out.push({ event: this.type || 'message', data: this.data.join('\n'), id: this.lastEventId });
      this.data = [];
      this.type = '';
      return;
    }
    if (line[0] === ':') return; // comment / keepalive
    const i = line.indexOf(':');
    const field = i < 0 ? line : line.slice(0, i);
    const value = i < 0 ? '' : line.slice(line[i + 1] === ' ' ? i + 2 : i + 1);
    if (field === 'event') this.type = value;
    else if (field === 'data') this.data.push(value);
    else if (field === 'id' && !value.includes('\0')) this.lastEventId = value;
  }
}

export type StreamState =
  | { kind: 'CONNECTING'; attempt: number }
  | { kind: 'OPEN' }
  | { kind: 'WAITING'; retryAt: number; reason: string }
  | { kind: 'CLOSED'; reason: string; refused?: number };

export interface StreamOptions {
  open(lastEventId: string | null, signal: AbortSignal): Promise<Response>;
  /** Return 'stop' to end the stream (e.g. watch stopped/expired). */
  onMessage(m: SseMessage): 'stop' | void;
  onState(s: StreamState): void;
  signal: AbortSignal;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  initialLastEventId?: string | null;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

/** Runs until aborted, told to stop, or the server refuses (401/403/404/410). */
export async function consumeEventStream(o: StreamOptions): Promise<void> {
  let lastId = o.initialLastEventId ?? null;
  let failures = 0;
  let attempt = 0;
  const base = o.baseDelayMs ?? 1000;
  const wait = async (reason: string, ms = Math.min(o.maxDelayMs ?? 15_000, base * 2 ** Math.min(failures, 6))): Promise<void> => {
    o.onState({ kind: 'WAITING', retryAt: o.now() + ms, reason });
    await o.sleep(ms, o.signal).catch(() => undefined);
  };
  while (!o.signal.aborted) {
    o.onState({ kind: 'CONNECTING', attempt: ++attempt });
    let res: Response;
    try {
      res = await o.open(lastId, o.signal);
    } catch {
      if (o.signal.aborted) break;
      await wait('network error');
      failures++;
      continue;
    }
    if ([401, 403, 404, 410].includes(res.status)) return o.onState({ kind: 'CLOSED', reason: `server refused the stream (HTTP ${res.status})`, refused: res.status });
    if (!res.ok || !res.body || !/^text\/event-stream/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel().catch(() => undefined);
      const ra = res.headers.get('retry-after');
      await wait(`HTTP ${res.status}`, ra && /^\d{1,5}$/.test(ra) ? Number(ra) * 1000 : undefined);
      failures++;
      continue;
    }
    o.onState({ kind: 'OPEN' });
    const parser = new SseParser(lastId);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let stop = false;
    let got = false;
    try {
      while (!stop) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const m of parser.push(dec.decode(value, { stream: true }))) {
          got = true;
          if (o.onMessage(m) === 'stop') stop = true;
        }
      }
    } catch {
      /* connection dropped or aborted */
    }
    lastId = parser.lastEventId;
    reader.cancel().catch(() => undefined);
    if (stop) return o.onState({ kind: 'CLOSED', reason: 'watch ended' });
    if (o.signal.aborted) break;
    // A normal end (server connection TTL) reconnects after the base delay; empty connections back off.
    failures = got ? 0 : failures + 1;
    await wait('connection ended');
  }
  o.onState({ kind: 'CLOSED', reason: 'closed by the page' });
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), reject(new Error('aborted'))), { once: true });
    if (signal.aborted) clearTimeout(t), reject(new Error('aborted'));
  });
}
