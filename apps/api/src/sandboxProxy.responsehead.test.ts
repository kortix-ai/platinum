// The control plane parses every preview response head itself (forwardOverTcp),
// on its single thread, so the head's shape must not decide how long that takes.
//  - Bun's Headers.append costs O(names already present): ~60,000 distinct
//    names (~550 KB, under the 1 MiB head cap) froze the CP ~15 s per request.
//    Past SANDBOX_PROXY_MAX_HEADER_NAMES the forward fails 502 instead.
//  - The head buffer used to be copied and re-scanned from byte 0 on every
//    socket read: a 1 MiB head trickled in 128-byte segments cost seconds.
import { afterAll, expect, test } from 'bun:test';
import { forwardOverTcp, SANDBOX_PROXY_MAX_HEADER_NAMES } from './sandboxProxy';

const enc = new TextEncoder();
// What the fake edge answers next, and how it slices it into socket writes.
let reply: Uint8Array = new Uint8Array(0);
let segment = 0;
const edge = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    async data(s) {
      if ((s as any).answered) return;
      (s as any).answered = true;
      // Bun's socket.write() short-writes once the kernel buffer is full, so
      // carry on from what it took. One write per event-loop turn: with a
      // segment size, the proxy reads each segment on its own.
      for (let off = 0; off < reply.length;) {
        off += Math.max(0, s.write(reply.subarray(off, segment ? Math.min(reply.length, off + segment) : reply.length)));
        await new Promise((r) => setImmediate(r));
      }
      s.end();
    },
    error() {},
  },
});
afterAll(() => edge.stop(true));

async function forward(head: string, opts: { segment?: number } = {}) {
  reply = enc.encode(head);
  segment = opts.segment ?? 0;
  return forwardOverTcp({
    hostname: '127.0.0.1', port: edge.port,
    reqBytes: enc.encode('GET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n'),
    reqBodyBytes: null,
  });
}
const names = (n: number) => Array.from({ length: n }, (_, i) => `x-h${i}: v\r\n`).join('');

test('one distinct header name past the cap fails the forward 502 upstream-too-many-headers', async () => {
  expect(SANDBOX_PROXY_MAX_HEADER_NAMES).toBe(256);
  // content-length plus 256 more: 257 distinct names.
  const res = await forward(`HTTP/1.1 200 OK\r\ncontent-length: 2\r\n${names(256)}\r\nok`);
  expect(res.status).toBe(502);
  expect(await res.text()).toContain('upstream-too-many-headers');
});

test('the 60,000-name head is refused at once instead of costing the thread seconds', async () => {
  const t0 = performance.now();
  const res = await forward(`HTTP/1.1 200 OK\r\ncontent-length: 2\r\n${names(60_000)}\r\nok`);
  expect(res.status).toBe(502);
  expect(await res.text()).toContain('upstream-too-many-headers');
  // Before the cap: 200 after 12.5 s on Bun 1.4.2 (an M-series Mac).
  expect(performance.now() - t0).toBeLessThan(1000);
});

test('at the cap the response is served whole; Set-Cookie lines and repeated names do not count', async () => {
  const cookies = Array.from({ length: 500 }, (_, i) => `set-cookie: c${i}=v; Path=/\r\n`).join('');
  const links = Array.from({ length: 100 }, (_, i) => `link: </a${i}.js>; rel=preload\r\n`).join('');
  // content-length, link and 254 others: exactly 256 distinct names.
  const res = await forward(`HTTP/1.1 200 OK\r\ncontent-length: 2\r\n${cookies}${links}${names(254)}\r\nok`);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe('ok');
  expect(res.headers.getSetCookie().length).toBe(500);
  expect(res.headers.get('link')!.split(', ').length).toBe(100);
  expect(res.headers.get('x-h253')).toBe('v');
});

test('a 1 MiB head trickled in 128-byte segments parses in linear time', async () => {
  const big = 'a'.repeat(1000 * 1024);
  const t0 = performance.now();
  const res = await forward(`HTTP/1.1 200 OK\r\ncontent-length: 2\r\nx-big: ${big}\r\n\r\nok`, { segment: 128 });
  expect(res.status).toBe(200);
  expect(res.headers.get('x-big')!.length).toBe(big.length);
  expect(await res.text()).toBe('ok');
  // ~8,000 reads. Measured on an M-series Mac: 3.7 s when every read re-copied
  // and re-scanned the head, under 0.1 s now.
  expect(performance.now() - t0).toBeLessThan(1000);
}, 30_000);

test('a terminator split across reads and an interim response before the final one still parse', async () => {
  const res = await forward('HTTP/1.1 103 Early Hints\r\nlink: </a.js>; rel=preload\r\n\r\nHTTP/1.1 201 Created\r\ncontent-length: 2\r\nx-final: yes\r\n\r\nok', { segment: 3 });
  expect(res.status).toBe(201);
  expect(res.headers.get('x-final')).toBe('yes');
  expect(res.headers.get('link')).toBeNull();
  expect(await res.text()).toBe('ok');
});

test('the 1 MiB head cap holds: a head past it is refused 502 upstream-headers-too-large', async () => {
  const res = await forward(`HTTP/1.1 200 OK\r\nx-big: ${'a'.repeat(1024 * 1024)}\r\n\r\nok`, { segment: 64 * 1024 });
  expect(res.status).toBe(502);
  expect(await res.text()).toContain('upstream-headers-too-large');
});
