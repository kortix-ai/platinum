// The streamed proxy reply: ack first, then the payload piped on demand. The
// budget admits a WINDOW, not the file, and is released when the stream ends,
// errors or is cancelled — the property the buffered path lacked (prod
// 2026-09-16: released on Response construction, held until the client finished).
import { test, expect } from 'bun:test';
import { openProxyReplyStream, STREAM_WINDOW_BYTES } from './invmAgent';

function reply(ack: object, body: Uint8Array, chunk: number, opts: { truncateAt?: number } = {}): Response {
  const a = new TextEncoder().encode(JSON.stringify(ack));
  let all = new Uint8Array(4 + a.length + body.length);
  new DataView(all.buffer).setUint32(0, a.length, false);
  all.set(a, 4); all.set(body, 4 + a.length);
  if (opts.truncateAt !== undefined) all = all.subarray(0, 4 + a.length + opts.truncateAt);
  let off = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(c) {
      if (off >= all.length) { c.close(); return; }
      c.enqueue(all.subarray(off, Math.min(off + chunk, all.length)));
      off += chunk;
    },
  }));
}
async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const out: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) { const { value, done } = await reader.read(); if (done) break; if (value) out.push(value); }
  const total = out.reduce((n, c) => n + c.length, 0);
  const buf = new Uint8Array(total); let o = 0;
  for (const c of out) { buf.set(c, o); o += c.length; }
  return buf;
}
type Ack = { ok: boolean; size: number; mode: number; error?: string };

test('the payload streams byte-exact across odd chunk boundaries; the budget holds a window and is released at the end', async () => {
  const body = new Uint8Array(100_000).map((_, i) => (i * 7) % 251);
  for (const chunk of [3, 7, 4096, 1_000_000]) {
    const admitted: number[] = []; let released = 0;
    const admit = async (n: number) => { admitted.push(n); return () => { released++; }; };
    const { ack, size, stream } = await openProxyReplyStream<Ack>(
      reply({ ok: true, size: body.length, mode: 420 }, body, chunk), (a) => a.size, admit);
    expect(ack.mode).toBe(420);
    expect(size).toBe(body.length);
    expect(admitted).toEqual([Math.min(body.length, STREAM_WINDOW_BYTES)]);
    // Held while the payload is still on the wire. When the whole body arrived
    // inside the ack's chunk the runtime's eager first pull may already have
    // enqueued and closed it — nothing left to hold — so only assert for bodies
    // that span several chunks.
    if (chunk < body.length) expect(released).toBe(0);
    const got = await drain(stream);
    expect(got.length).toBe(body.length);
    expect(Array.from(got.subarray(0, 16))).toEqual(Array.from(body.subarray(0, 16)));
    expect(Array.from(got.subarray(-16))).toEqual(Array.from(body.subarray(-16)));
    expect(released).toBe(1);
  }
});

test('a file larger than the window admits only the window', async () => {
  const body = new Uint8Array(STREAM_WINDOW_BYTES + 5);
  const admitted: number[] = [];
  const { stream } = await openProxyReplyStream<Ack>(
    reply({ ok: true, size: body.length, mode: 420 }, body, 65_536), (a) => a.size,
    async (n) => { admitted.push(n); return () => {}; });
  expect(admitted).toEqual([STREAM_WINDOW_BYTES]);
  expect((await drain(stream)).length).toBe(body.length);
});

test('a truncated payload errors the stream and releases the budget', async () => {
  const body = new Uint8Array(50_000);
  let released = 0;
  const { stream } = await openProxyReplyStream<Ack>(
    reply({ ok: true, size: body.length, mode: 420 }, body, 4096, { truncateAt: 20_000 }), (a) => a.size,
    async () => () => { released++; });
  await expect(drain(stream)).rejects.toThrow(/truncated rpc body 20000 < 50000/);
  expect(released).toBe(1);
});

test('cancelling the stream releases the budget once and signals the caller to abort', async () => {
  const body = new Uint8Array(50_000);
  let released = 0, aborted = 0;
  const { stream } = await openProxyReplyStream<Ack>(
    reply({ ok: true, size: body.length, mode: 420 }, body, 4096), (a) => a.size,
    async () => () => { released++; }, { onAbort: () => { aborted++; } });
  const reader = stream.getReader();
  await reader.read();
  await reader.cancel();
  expect(released).toBe(1);
  expect(aborted).toBe(1);
});

test('a failed ack and an oversized file refuse before anything is admitted', async () => {
  let admitted = 0;
  const admit = async (n: number) => { admitted++; return () => {}; };
  await expect(openProxyReplyStream<Ack>(reply({ ok: false, size: 0, mode: 0, error: 'no such file or directory' }, new Uint8Array(0), 64), (a) => a.size, admit))
    .rejects.toThrow(/no such file/);
  await expect(openProxyReplyStream<Ack>(reply({ ok: true, size: 10, mode: 420 }, new Uint8Array(10), 64), (a) => a.size, admit, { maxBytes: 5 }))
    .rejects.toThrow(/file too large/);
  expect(admitted).toBe(0);
});

test('a zero-byte file yields an empty, closed stream and releases', async () => {
  let released = 0;
  const { size, stream } = await openProxyReplyStream<Ack>(
    reply({ ok: true, size: 0, mode: 420 }, new Uint8Array(0), 64), (a) => a.size, async () => () => { released++; });
  expect(size).toBe(0);
  expect((await drain(stream)).length).toBe(0);
  expect(released).toBe(1);
});

test('an oversized or malformed ack is refused and the reply body is cancelled', async () => {
  const cancelled: unknown[] = [];
  const raw = (bytes: Uint8Array) => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(bytes); },
    cancel(reason) { cancelled.push(reason); },
  }));
  const big = new Uint8Array(8); new DataView(big.buffer).setUint32(0, 64 * 1024 + 1, false);
  await expect(openProxyReplyStream<Ack>(raw(big), (a) => a.size)).rejects.toThrow('oversized streamed rpc ack');
  const junk = new Uint8Array(4 + 3); new DataView(junk.buffer).setUint32(0, 3, false); junk.set([123, 123, 123], 4);
  await expect(openProxyReplyStream<Ack>(raw(junk), (a) => a.size)).rejects.toThrow();
  const neg = new TextEncoder().encode(JSON.stringify({ ok: true, size: -5 }));
  const negFrame = new Uint8Array(4 + neg.length); new DataView(negFrame.buffer).setUint32(0, neg.length, false); negFrame.set(neg, 4);
  let admitted = 0;
  await expect(openProxyReplyStream<Ack>(raw(negFrame), (a) => a.size, async () => { admitted++; return () => {}; })).rejects.toThrow('invalid rpc body size');
  expect(admitted).toBe(0);
  expect(cancelled.length).toBe(3);
});

test('an ack that omits size (empty file, omitempty) streams empty', async () => {
  let released = 0;
  const { size, stream } = await openProxyReplyStream<Ack>(reply({ ok: true }, new Uint8Array(0), 64), (a) => a.size, async () => () => { released++; });
  expect(size).toBe(0);
  expect((await drain(stream)).length).toBe(0);
  expect(released).toBe(1);
});

test('chunks handed out are at most 64 KiB and never views of a larger upstream buffer', async () => {
  const body = new Uint8Array(1_000_000).map((_, i) => i % 251);
  const { stream } = await openProxyReplyStream<Ack>(reply({ ok: true, size: body.length, mode: 420 }, body, 400_000), (a) => a.size);
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    expect(value.byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(value.buffer.byteLength).toBeLessThanOrEqual(64 * 1024 + 4096);
    parts.push(value);
  }
  const got = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0;
  for (const p of parts) { got.set(p, o); o += p.length; }
  expect(got).toEqual(body);
});

test('an upstream that stops mid-payload errors the stream after the idle window, aborts and releases', async () => {
  const a = new TextEncoder().encode(JSON.stringify({ ok: true, size: 10_000, mode: 420 }));
  const head = new Uint8Array(4 + a.length + 100); new DataView(head.buffer).setUint32(0, a.length, false); head.set(a, 4);
  let upstreamCancelled = false;
  const r = new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(head); },
    pull: () => new Promise(() => {}),
    cancel() { upstreamCancelled = true; },
  }));
  let released = 0, aborted = 0;
  const { stream } = await openProxyReplyStream<Ack>(r, (x) => x.size, async () => () => { released++; },
    { idleMs: 50, onAbort: () => { aborted++; } });
  await expect(drain(stream)).rejects.toThrow(/stalled: upstream idle/);
  expect(released).toBe(1);
  expect(aborted).toBe(1);
  expect(upstreamCancelled).toBe(true);
});

test('a consumer that stops pulling is cut after the consumer idle window; a slow one is not cut by the upstream window', async () => {
  const body = new Uint8Array(300_000);
  let released = 0;
  const slow = await openProxyReplyStream<Ack>(reply({ ok: true, size: body.length, mode: 420 }, body, 50_000), (x) => x.size,
    async () => () => { released++; }, { idleMs: 30, consumerIdleMs: 1_000 });
  const reader = slow.stream.getReader();
  let got = 0;
  for (;;) { const { value, done } = await reader.read(); if (done) break; got += value.length; await Bun.sleep(40); }
  expect(got).toBe(body.length);
  expect(released).toBe(1);

  const stalled = await openProxyReplyStream<Ack>(reply({ ok: true, size: body.length, mode: 420 }, body, 50_000), (x) => x.size,
    async () => () => { released++; }, { consumerIdleMs: 60 });
  const r2 = stalled.stream.getReader();
  await r2.read();
  await Bun.sleep(150);
  expect(released).toBe(2);
  await expect(r2.read()).rejects.toThrow(/stalled: client idle/);
});
