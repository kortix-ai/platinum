import { describe, expect, test } from 'bun:test';
import { forwardViaRawSocket } from './rawForward';

// E-B1: large REQUEST bodies must reach the in-VM service whole.
//
// Root cause of the fleet-wide "uploads ≥ ~128KiB never arrive" ceiling
// (surfaced to Kortix as `502 upstream-closed-before-headers`): open() pushed
// the preamble + body with bare `s.write()` calls. Bun's socket.write is a
// PARTIAL write — it returns how many bytes the kernel accepted and does not
// buffer the remainder — so anything past the socket send buffer was silently
// dropped and the in-VM service waited forever on a truncated body.
//
// The fixture counts + checksums every received byte and answers with the
// totals once the wire goes quiet (or the expected total arrived), so a
// truncating forwarder fails fast with the exact received count instead of
// hanging to the test timeout.

const enc = (s: string) => new TextEncoder().encode(s);

function countingFixture(expectedTotal: number): { port: number; stop: () => void } {
  const f = { port: 0, stop: () => {} };
  const srv = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(s) {
        let total = 0;
        let sum = 0;
        let lastData = Date.now();
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearInterval(timer);
          const body = JSON.stringify({ total, sum });
          s.write(enc(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`));
        };
        const timer = setInterval(() => {
          if (total >= expectedTotal || (total > 0 && Date.now() - lastData > 1500)) finish();
        }, 100);
        (s as any).data = { onData: (chunk: Uint8Array) => {
          total += chunk.byteLength;
          for (let i = 0; i < chunk.byteLength; i++) sum += chunk[i]!;
          lastData = Date.now();
        } };
      },
      data(s, chunk) { (s as any).data?.onData?.(new Uint8Array(chunk)); },
      close() {},
      error() {},
    },
  });
  f.port = srv.port;
  f.stop = () => srv.stop(true);
  return f;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      // Feed in 64KiB slices like a real Bun request body would arrive.
      for (let o = 0; o < bytes.byteLength; o += 65536) {
        c.enqueue(bytes.subarray(o, Math.min(o + 65536, bytes.byteLength)));
      }
      c.close();
    },
  });
}

describe('forwardViaRawSocket large request bodies (E-B1)', () => {
  test('B1 a 64MiB request body arrives whole and in order', async () => {
    // Far past any loopback send buffer, so a bare partial write MUST truncate.
    const BODY_BYTES = 64 * 1024 * 1024;
    const body = new Uint8Array(BODY_BYTES);
    for (let i = 0; i < BODY_BYTES; i++) body[i] = i % 251;
    let bodySum = 0;
    for (let i = 0; i < BODY_BYTES; i++) bodySum += body[i]!;

    // The preamble is built inside the forwarder, so the fixture can't know the
    // exact total up front. Expect at least the body; assert exact totals via
    // the sums: received sum minus the (ASCII, hence computable) preamble sum
    // must equal the body sum, and received total minus preamble length must
    // equal the body length.
    const headers = new Headers({ host: 'x', 'content-length': String(BODY_BYTES) });
    const f = countingFixture(BODY_BYTES); // finish as soon as ≥ body bytes arrived
    try {
      const res = await forwardViaRawSocket({
        method: 'POST',
        hostname: '127.0.0.1',
        port: f.port,
        pathAndQs: '/file/upload',
        headers,
        body: streamOf(body),
      });
      expect(res.status).toBe(200);
      const got = (await res.json()) as { total: number; sum: number };
      // Reconstruct the exact preamble the forwarder sends for these inputs.
      const preamble = enc(
        `POST /file/upload HTTP/1.1\r\nhost: x\r\ncontent-length: ${BODY_BYTES}\r\nConnection: close\r\n\r\n`,
      );
      let preambleSum = 0;
      for (const b of preamble) preambleSum += b;
      expect(got.total).toBe(preamble.byteLength + BODY_BYTES);
      expect(got.sum).toBe(preambleSum + bodySum);
    } finally { f.stop(); }
  }, 30000);

  test('B2 a small request body still arrives whole (no regression)', async () => {
    const body = enc('tiny form post');
    const headers = new Headers({ host: 'x', 'content-length': String(body.byteLength) });
    const preamble = enc(
      `POST / HTTP/1.1\r\nhost: x\r\ncontent-length: ${body.byteLength}\r\nConnection: close\r\n\r\n`,
    );
    let expectedSum = 0;
    for (const b of preamble) expectedSum += b;
    for (const b of body) expectedSum += b;

    const f = countingFixture(preamble.byteLength + body.byteLength);
    try {
      const res = await forwardViaRawSocket({
        method: 'POST',
        hostname: '127.0.0.1',
        port: f.port,
        pathAndQs: '/',
        headers,
        body: streamOf(body),
      });
      expect(res.status).toBe(200);
      const got = (await res.json()) as { total: number; sum: number };
      expect(got.total).toBe(preamble.byteLength + body.byteLength);
      expect(got.sum).toBe(expectedSum);
    } finally { f.stop(); }
  });
});
