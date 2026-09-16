// The streamed proxy reply: ack first, then the payload piped on demand. The
// budget admits the FULL size (Bun's fetch buffers the response natively, so
// the bytes are in memory either way) and is released when the stream ends,
// errors or is cancelled — the property the buffered path lacked (prod
// 2026-09-16: released on Response construction, held until the client finished).
import { test, expect } from 'bun:test';
import { openProxyReplyStream } from './invmAgent';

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
    expect(admitted).toEqual([body.length]);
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

test('a large file admits its whole size — the budget, not a window, bounds in-flight bytes', async () => {
  const body = new Uint8Array(20 * 1024 * 1024);
  const admitted: number[] = [];
  const { stream } = await openProxyReplyStream<Ack>(
    reply({ ok: true, size: body.length, mode: 420 }, body, 65_536), (a) => a.size,
    async (n) => { admitted.push(n); return () => {}; });
  expect(admitted).toEqual([body.length]);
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
