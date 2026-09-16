import { expect, test } from 'bun:test';
import { forwardViaRawSocket } from './rawHttpForward';

function patternedStream(total: number, chunkSize = 64 * 1024) {
  let offset = 0;
  let pulls = 0;
  let cancelled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      if (offset >= total) return controller.close();
      const size = Math.min(chunkSize, total - offset);
      const chunk = new Uint8Array(size);
      for (let i = 0; i < size; i++) chunk[i] = (offset + i) % 251;
      offset += size;
      controller.enqueue(chunk);
    },
    cancel() { cancelled++; },
  });
  return { stream, pulls: () => pulls, cancelled: () => cancelled };
}

test('edge streams an unknown-length upload with exact chunked framing', async () => {
  const total = 8 * 1024 * 1024 + 17;
  const source = patternedStream(total);
  const upstream = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const body = new Uint8Array(await request.arrayBuffer());
      let checksum = 0;
      for (const byte of body) checksum = (checksum + byte) >>> 0;
      return Response.json({ length: body.length, checksum });
    },
  });
  if (upstream.port == null) throw new Error('upstream did not bind');
  try {
    const response = await forwardViaRawSocket({
      method: 'POST', hostname: '127.0.0.1', port: upstream.port, pathAndQs: '/upload',
      headers: new Headers({ host: 'guest' }), body: source.stream, signal: AbortSignal.timeout(15_000),
    });
    const actual = await response.json() as { length: number; checksum: number };
    let checksum = 0;
    for (let i = 0; i < total; i++) checksum = (checksum + (i % 251)) >>> 0;
    expect(actual).toEqual({ length: total, checksum });
    expect(response.headers.get('x-pt-edge-served')).toBe('1');
    expect(source.pulls()).toBeGreaterThan(1);
  } finally { upstream.stop(true); }
}, 20_000);

test('edge stops pulling a request when the guest socket is backpressured and cancels on abort', async () => {
  const listener = Bun.listen({
    hostname: '127.0.0.1', port: 0,
    socket: { open(socket) { socket.pause(); }, data() {}, close() {}, error() {} },
  });
  const source = patternedStream(128 * 1024 * 1024);
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 100);
  try {
    const response = await forwardViaRawSocket({
      method: 'POST', hostname: '127.0.0.1', port: listener.port, pathAndQs: '/',
      headers: new Headers({ host: 'guest', 'content-length': String(128 * 1024 * 1024) }),
      body: source.stream, signal: abort.signal,
    });
    expect(response.status).toBe(499);
    await Bun.sleep(50);
    expect(source.pulls()).toBeLessThan(128);
    expect(source.cancelled()).toBe(1);
  } finally { listener.stop(true); }
}, 10_000);

test('edge rejects a truncated declared response instead of reporting clean EOF', async () => {
  const listener = Bun.listen({
    hostname: '127.0.0.1', port: 0,
    socket: {
      open() {},
      data(socket) {
        socket.write(new TextEncoder().encode('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nshort'));
        socket.end();
      },
      close() {}, error() {},
    },
  });
  const edge = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: () => forwardViaRawSocket({
      method: 'GET', hostname: '127.0.0.1', port: listener.port, pathAndQs: '/',
      headers: new Headers({ host: 'guest' }), body: null,
    }),
  });
  if (edge.port == null) throw new Error('edge test server did not bind');
  try {
    await expect(fetch(`http://127.0.0.1:${edge.port}/`).then((response) => response.arrayBuffer())).rejects.toThrow();
  } finally { edge.stop(true); listener.stop(true); }
});
