/** Environment: unit (Node). SSE parsing and the fetch-stream consumer with scripted responses. */
import { describe, expect, it } from 'vitest';
import { SseParser, consumeEventStream, type StreamState } from '../src/sse';

describe('SseParser', () => {
  it('parses id/event/data, multi-line data, comments and default event type', () => {
    const p = new SseParser();
    const out = p.push(': keepalive\n\nid: 7\nevent: NO_CHANGE\ndata: {"a":1}\n\ndata: line1\ndata: line2\n\n');
    expect(out).toEqual([
      { event: 'NO_CHANGE', data: '{"a":1}', id: '7' },
      { event: 'message', data: 'line1\nline2', id: '7' },
    ]);
    expect(p.lastEventId).toBe('7');
  });
  it('handles CRLF and CR endings, including CRLF split across chunks', () => {
    const p = new SseParser();
    expect(p.push('id: 1\r\nevent: A\r\ndata: x\r')).toEqual([]);
    expect(p.push('\n\r\n')).toEqual([{ event: 'A', data: 'x', id: '1' }]);
    expect(p.push('data: y\r\r')).toEqual([]);
    expect(p.push('data: z\n\n')).toEqual([{ event: 'message', data: 'y', id: '1' }, { event: 'message', data: 'z', id: '1' }]);
  });
  it('handles arbitrary chunk boundaries identically', () => {
    const text = '﻿id: 3\nevent: RECEIPT_REVOKED\ndata: {"seq":3}\n\n:c\n\nid: 4\ndata:no-space\n\n';
    const whole = new SseParser().push(text);
    for (let size = 1; size < 9; size++) {
      const p = new SseParser();
      const got = [];
      for (let i = 0; i < text.length; i += size) got.push(...p.push(text.slice(i, i + size)));
      expect(got).toEqual(whole);
    }
    expect(whole).toEqual([{ event: 'RECEIPT_REVOKED', data: '{"seq":3}', id: '3' }, { event: 'message', data: 'no-space', id: '4' }]);
  });
  it('dispatches the data-less reset control event', () => {
    expect(new SseParser('5').push('event: reset\n\n')).toEqual([{ event: 'reset', data: '', id: '5' }]);
  });
  it('ignores ids containing NUL and events without data; bounds the buffer', () => {
    const p = new SseParser('9');
    expect(p.push('id: a\u0000b\nevent: X\n\n')).toEqual([]);
    expect(p.lastEventId).toBe('9');
    expect(() => new SseParser().push('x'.repeat(1_000_001))).toThrow(RangeError);
  });
});

function streamResponse(chunks: string[], status = 200, type = 'text/event-stream'): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); } });
  return new Response(body, { status, headers: { 'content-type': type } });
}

describe('consumeEventStream', () => {
  it('reconnects with Last-Event-ID after the server ends the connection, then stops on request', async () => {
    const seen: Array<string | null> = [];
    const states: StreamState['kind'][] = [];
    const got: string[] = [];
    const ctrl = new AbortController();
    const responses = [
      () => streamResponse(['id: 1\nevent: WATCH_STARTED\ndata: {}\n\n', 'id: 2\nevent: NO_', 'CHANGE\ndata: {}\n\n']),
      () => streamResponse(['id: 3\nevent: WATCH_EXPIRED\ndata: {}\n\n']),
    ];
    await consumeEventStream({
      open: async (last) => { seen.push(last); return responses.shift()!(); },
      onMessage: (m) => { got.push(`${m.id}:${m.event}`); return m.event === 'WATCH_EXPIRED' ? 'stop' : undefined; },
      onState: (s) => states.push(s.kind),
      signal: ctrl.signal, now: () => 0, sleep: async () => undefined, initialLastEventId: '0',
    });
    expect(seen).toEqual(['0', '2']);
    expect(got).toEqual(['1:WATCH_STARTED', '2:NO_CHANGE', '3:WATCH_EXPIRED']);
    expect(states.at(-1)).toBe('CLOSED');
    expect(states).toContain('WAITING');
  });
  it('backs off on 503 and non-SSE responses, and gives up on 401', async () => {
    const delays: number[] = [];
    const res = [streamResponse([], 503), streamResponse(['{}'], 200, 'application/json'), streamResponse([], 401)];
    let last: StreamState | null = null;
    await consumeEventStream({
      open: async () => res.shift()!, onMessage: () => undefined, onState: (s) => (last = s),
      signal: new AbortController().signal, now: () => 0, sleep: async (ms) => void delays.push(ms),
    });
    expect(delays).toEqual([1000, 2000]);
    expect(last).toEqual({ kind: 'CLOSED', reason: 'server refused the stream (HTTP 401)', refused: 401 });
  });
  it('treats network errors as retryable and stops when aborted', async () => {
    const ctrl = new AbortController();
    let n = 0;
    await consumeEventStream({
      open: async () => { if (++n === 3) ctrl.abort(); throw new TypeError('network'); },
      onMessage: () => undefined, onState: () => undefined, signal: ctrl.signal, now: () => 0, sleep: async () => undefined,
    });
    expect(n).toBe(3);
  });
});
