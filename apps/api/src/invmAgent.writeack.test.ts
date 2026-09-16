import { expect, test } from 'bun:test';
import { readWriteFileProxyAck } from './invmAgent';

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
