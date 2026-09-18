import { test, expect } from 'bun:test';
import { readProxyReply, openProxyReplyStream } from './invmAgent';

// The proxy reply is [u32 len][json ack][body]. The ack must be parsed and
// the body ADMITTED before the body is buffered - prod 2026-09-15 21:58 UTC
// handed over at 3.0 GB with the body budget never full because this path
// buffered every GET /files reply unbudgeted.

function reply(ack: object, body: Uint8Array, chunk: number): Response {
  const a = new TextEncoder().encode(JSON.stringify(ack));
  const all = new Uint8Array(4 + a.length + body.length);
  new DataView(all.buffer).setUint32(0, a.length, false);
  all.set(a, 4); all.set(body, 4 + a.length);
  let off = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (off >= all.length) { c.close(); return; }
      c.enqueue(all.subarray(off, Math.min(off + chunk, all.length)));
      off += chunk;
    },
  });
  return new Response(stream);
}

test('the ack is parsed first, the body is admitted for exactly its size, then buffered whole', async () => {
  const body = new Uint8Array(10_000).map((_, i) => i % 251);
  const admitted: number[] = [];
  let released = 0;
  const admit = async (n: number) => { admitted.push(n); return () => { released++; }; };
  for (const chunk of [3, 7, 4096, 100_000]) {
    const { ack, data, release } = await readProxyReply<{ ok: boolean; size: number; mode: number }>(
      reply({ ok: true, size: body.length, mode: 420 }, body, chunk), (a) => a.size, admit);
    expect(ack.mode).toBe(420);
    expect(data.length).toBe(body.length);
    expect(Array.from(data.subarray(0, 8))).toEqual(Array.from(body.subarray(0, 8)));
    expect(data[9_999]).toBe(body[9_999]);
    release?.();
  }
  expect(admitted).toEqual([10_000, 10_000, 10_000, 10_000]);
  expect(released).toBe(4);
});

test('a failed ack throws before anything is admitted', async () => {
  let admits = 0;
  await expect(readProxyReply(reply({ ok: false, error: 'no such file' }, new Uint8Array(0), 8), () => 0,
    async () => { admits++; return () => {}; })).rejects.toThrow('no such file');
  expect(admits).toBe(0);
});

test('a truncated body releases the admitted bytes', async () => {
  const body = new Uint8Array(500);
  let released = 0;
  await expect(readProxyReply<{ ok: boolean; size: number }>(
    reply({ ok: true, size: 5_000 }, body, 64), (a) => a.size, async () => () => { released++; })).rejects.toThrow('truncated');
  expect(released).toBe(1);
});

test('an over-cap body is refused before the budget is touched', async () => {
  let admits = 0;
  await expect(readProxyReply<{ ok: boolean; size: number }>(
    reply({ ok: true, size: 10 }, new Uint8Array(10), 8), (a) => a.size, async () => { admits++; return () => {}; }, 5))
    .rejects.toThrow('file too large');
  expect(admits).toBe(0);
});

test('an oversized ack frame is refused before its declared body is buffered', async () => {
  const oversized = { ok: true, size: 1, padding: 'x'.repeat(70_000) };
  await expect(readProxyReply(reply(oversized, new Uint8Array(1), 100_000), (a: any) => a.size))
    .rejects.toThrow('oversized streamed rpc ack');
});

test('a malformed payload size is refused before admission', async () => {
  let admits = 0;
  await expect(readProxyReply(reply({ ok: true, size: -1 }, new Uint8Array(0), 8), (a: any) => a.size,
    async () => { admits++; return () => {}; })).rejects.toThrow('invalid rpc body size');
  expect(admits).toBe(0);
});

test('the streamed reply exposes bounded payload reads after admitting the ack size', async () => {
  const body = new Uint8Array(200_000).map((_, i) => i % 251);
  const admitted: number[] = [];
  const { stream, release } = await openProxyReplyStream<{ ok: boolean; size: number }>(
    reply({ ok: true, size: body.length }, body, 100_000), (a) => a.size,
    async (n) => { admitted.push(n); return () => {}; },
  );
  const reader = stream.getReader();
  let largest = 0;
  const received: Uint8Array[] = [];
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    largest = Math.max(largest, item.value.byteLength);
    received.push(item.value);
  }
  const merged = new Uint8Array(body.length); let offset = 0;
  for (const chunk of received) { merged.set(chunk, offset); offset += chunk.length; }
  expect(admitted).toEqual([body.length]);
  expect(largest).toBeLessThanOrEqual(64 * 1024);
  expect(merged).toEqual(body);
  release?.();
});

test('an empty file whose ack omits size (the guest uses omitempty) reads as zero bytes', async () => {
  const { data } = await readProxyReply<{ ok: boolean; size?: number }>(reply({ ok: true }, new Uint8Array(0), 8), (a) => a.size as number);
  expect(data.length).toBe(0);
});
