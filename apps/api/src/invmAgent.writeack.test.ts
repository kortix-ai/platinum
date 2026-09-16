import { expect, test } from 'bun:test';
import { readWriteFileProxyAck, _prefixedStreamForTests as prefixedStream } from './invmAgent';

function framed(parts: Uint8Array[]): Response {
  let index = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= parts.length) return controller.close();
      controller.enqueue(parts[index++]);
    },
  }));
}
function ack(value: object) {
  const json = new TextEncoder().encode(JSON.stringify(value));
  const out = new Uint8Array(4 + json.length);
  new DataView(out.buffer).setUint32(0, json.length, false);
  out.set(json, 4);
  return out;
}

test('write proxy acknowledgement accepts an exact bounded frame', async () => {
  await expect(readWriteFileProxyAck(framed([ack({ ok: true })]))).resolves.toEqual({ ok: true });
});
test('write proxy acknowledgement rejects oversized and truncated frames without arrayBuffer', async () => {
  const big = new Uint8Array(4); new DataView(big.buffer).setUint32(0, 64 * 1024 + 1, false);
  await expect(readWriteFileProxyAck(framed([big]))).rejects.toThrow('oversized ack');
  const short = new Uint8Array(4); new DataView(short.buffer).setUint32(0, 8, false);
  await expect(readWriteFileProxyAck(framed([short, new Uint8Array(2)]))).rejects.toThrow('truncated ack');
});
test('write proxy acknowledgement rejects trailing bytes', async () => {
  const exact = ack({ ok: true });
  await expect(readWriteFileProxyAck(framed([exact, new Uint8Array([1])]))).rejects.toThrow('extra ack bytes');
});

// The proxied upload body: header, then exactly the declared bytes.
function source(parts: Uint8Array[], opts: { stallAfter?: boolean } = {}) {
  let i = 0; const state = { cancelled: false, reason: undefined as unknown };
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < parts.length) { c.enqueue(parts[i++]); return; }
      if (opts.stallAfter) return new Promise<void>(() => {});
      c.close();
    },
    cancel(reason) { state.cancelled = true; state.reason = reason; },
  });
  return { stream, state };
}
async function collect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(); const out: number[] = [];
  for (;;) { const { value, done } = await reader.read(); if (done) break; out.push(...value); }
  return out;
}

test('the upload body is the header followed by exactly the declared bytes', async () => {
  const src = source([new Uint8Array([1, 2]), new Uint8Array([3])]);
  const { stream } = prefixedStream(new Uint8Array([9, 9]), src.stream, 3);
  expect(await collect(stream)).toEqual([9, 9, 1, 2, 3]);
});
test('a short or long source errors the upload and cancels the source', async () => {
  const short = source([new Uint8Array(2)]);
  await expect(collect(prefixedStream(new Uint8Array(1), short.stream, 3).stream)).rejects.toThrow('source truncated: 2 < 3');
  const long = source([new Uint8Array(2), new Uint8Array(2), new Uint8Array(2)]);
  await expect(collect(prefixedStream(new Uint8Array(1), long.stream, 3).stream)).rejects.toThrow('exceeds declared 3');
  expect(long.state.cancelled).toBe(true);
});
test('abort reaches the source even while the upload is locked by its consumer and a read is pending', async () => {
  const src = source([new Uint8Array(1)], { stallAfter: true });
  const { stream, abort } = prefixedStream(new Uint8Array(1), src.stream, 5);
  const reader = stream.getReader();
  await reader.read(); await reader.read();
  const pending = reader.read();
  await Bun.sleep(10);
  abort(new Error('fetch failed'));
  expect(src.state.cancelled).toBe(true);
  expect(src.stream.locked).toBe(false);
  // Nor is the upload's own reader left hanging.
  await expect(pending).rejects.toThrow('fetch failed');
});
