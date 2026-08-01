import { describe, expect, test } from 'bun:test';
import { forwardOverTcp } from './sandboxProxy';

// CP-B1: large REQUEST bodies must reach the upstream whole.
//
// Root cause of the fleet-wide "uploads ≥ ~128KiB never arrive" ceiling
// (observed from Kortix as `502 upstream-closed-before-headers` after the
// in-VM daemon waited forever on a truncated body): open() pushed
// reqBytes + reqBodyBytes with bare `s.write()` calls. Bun's socket.write is a
// PARTIAL write — it returns how many bytes the kernel accepted and does not
// buffer the remainder — so anything past the socket send buffer was silently
// dropped. The upstream saw `Content-Length: N` with M < N body bytes and
// waited for bytes that would never come.
//
// The fixture counts and checksums every byte it receives and answers with
// those totals once the stream goes quiet, so a truncating forwarder fails
// fast with the exact received count rather than hanging to the test timeout.

const enc = (s: string) => new TextEncoder().encode(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type CountingFixture = {
  port: number;
  stop: () => void;
};

/** Upstream that tallies received bytes and, once the wire has been quiet for
 * 1.5s OR the expected total arrived, answers 200 with `{ total, sum }`. */
function countingFixture(expectedTotal: number): CountingFixture {
  const f: CountingFixture = { port: 0, stop: () => {} };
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

describe('forwardOverTcp large request bodies (CP-B1)', () => {
  test('B1 a 64MiB request body arrives whole and in order', async () => {
    // Far past any loopback send buffer, so a bare partial write MUST truncate.
    const BODY_BYTES = 64 * 1024 * 1024;
    const body = new Uint8Array(BODY_BYTES);
    for (let i = 0; i < BODY_BYTES; i++) body[i] = i % 251;
    let expectedSum = 0;
    for (let i = 0; i < BODY_BYTES; i++) expectedSum += body[i]!;

    const reqBytes = enc(
      `POST /file/upload HTTP/1.1\r\nhost: x\r\ncontent-length: ${BODY_BYTES}\r\nconnection: close\r\n\r\n`,
    );
    for (let i = 0; i < reqBytes.byteLength; i++) expectedSum += reqBytes[i]!;
    const expectedTotal = reqBytes.byteLength + BODY_BYTES;

    const f = countingFixture(expectedTotal);
    try {
      const res = await forwardOverTcp({
        hostname: '127.0.0.1', port: f.port, reqBytes, reqBodyBytes: body,
      });
      expect(res.status).toBe(200);
      const got = (await res.json()) as { total: number; sum: number };
      expect(got.total).toBe(expectedTotal);
      expect(got.sum).toBe(expectedSum);
    } finally { f.stop(); }
  }, 30000);

  test('B2 a small request body still arrives whole (no regression)', async () => {
    const body = enc('tiny form post');
    const reqBytes = enc(
      `POST / HTTP/1.1\r\nhost: x\r\ncontent-length: ${body.byteLength}\r\nconnection: close\r\n\r\n`,
    );
    let expectedSum = 0;
    for (const b of reqBytes) expectedSum += b;
    for (const b of body) expectedSum += b;
    const expectedTotal = reqBytes.byteLength + body.byteLength;

    const f = countingFixture(expectedTotal);
    try {
      const res = await forwardOverTcp({
        hostname: '127.0.0.1', port: f.port, reqBytes, reqBodyBytes: body,
      });
      expect(res.status).toBe(200);
      const got = (await res.json()) as { total: number; sum: number };
      expect(got.total).toBe(expectedTotal);
      expect(got.sum).toBe(expectedSum);
    } finally { f.stop(); }
  });
});
