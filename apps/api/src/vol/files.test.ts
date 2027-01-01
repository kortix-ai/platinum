// A volume file download that loses its gateway mid-body must fail at the
// client, promptly: never a complete-looking 200 and never a hang. Bun frames
// the response chunked, so the connection has to close before the last chunk.
// Runs a real Bun.serve, a gateway that dies on a raw socket, and a real
// client. Needs the pinned CP runtime (Bun 1.4.2): Bun 1.3 ends a failed
// response body with the terminating chunk, a silently short file.
import { afterAll, expect, test } from 'bun:test';
import { contentResponse } from './files';

const N = 3_000_000;
const ROUNDS = 25;

type Death = { after: number; gapMs: number; rst: boolean };

// A gateway that declares N bytes and, per request, sends `after` of them
// and dies `gapMs` later (FIN, or RST), like a host agent killed mid-read.
let death: Death = { after: N, gapMs: 0, rst: false };
const gateway = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s, chunk) {
      // Answer once the request is whole; every connection serves one request.
      (s as any).req = ((s as any).req ?? '') + chunk.toString();
      if (!(s as any).req.includes('\r\n\r\n') || (s as any).answered) return;
      (s as any).answered = true;
      const d = death;
      s.write(`HTTP/1.1 200 OK\r\nContent-Length: ${N}\r\nConnection: close\r\n\r\n`);
      if (d.after === N) {
        // The whole body: send it in pieces as the socket drains.
        (s as any).left = N;
        (s as any).drainIt = () => {
          while ((s as any).left > 0) {
            const n = s.write(new Uint8Array(Math.min(65536, (s as any).left)).fill(1));
            (s as any).left -= n;
            if (n === 0) return;
          }
          s.end();
        };
        (s as any).drainIt();
        return;
      }
      s.write(new Uint8Array(d.after).fill(1));
      setTimeout(() => (d.rst ? s.terminate() : s.end()), d.gapMs);
    },
    drain(s) { (s as any).drainIt?.(); },
  },
});

const cp = Bun.serve({
  port: 0,
  async fetch() {
    const upstream = await fetch(`http://127.0.0.1:${gateway.port}/`, { keepalive: false });
    return contentResponse(upstream, new Headers({ 'x-pt-commit': 'vc_1' }));
  },
});

afterAll(() => { cp.stop(true); gateway.stop(true); });

/** One read: how it ended, within 3 s. */
async function read(): Promise<{ status: number; declared: string | null; got: number; outcome: 'whole' | 'short' | 'failed' | 'hung' }> {
  const signal = AbortSignal.timeout(3000);
  // A gateway that dies before its first byte reaches us fails the response
  // before any headers: no response at all, which is a failure too.
  const res = await fetch(`http://127.0.0.1:${cp.port}/`, { signal, keepalive: false }).catch((e) => e as Error);
  if (res instanceof Error) return { status: 0, declared: null, got: 0, outcome: res.name === 'TimeoutError' ? 'hung' : 'failed' };
  const declared = res.headers.get('x-pt-content-length');
  try {
    const got = (await res.arrayBuffer()).byteLength;
    return { status: res.status, declared, got, outcome: got === N ? 'whole' : 'short' };
  } catch (e: any) {
    return { status: res.status, declared, got: 0, outcome: e?.name === 'TimeoutError' ? 'hung' : 'failed' };
  }
}

for (const d of [
  { after: 0, gapMs: 0, rst: false },
  { after: 60_000, gapMs: 0, rst: false },
  { after: 60_000, gapMs: 0, rst: true },
  { after: 1_000_000, gapMs: 20, rst: false },
]) {
  test(`a gateway that dies after ${d.after} bytes (${d.rst ? 'RST' : 'FIN'} ${d.gapMs} ms later) fails the download promptly, ${ROUNDS} times`, async () => {
    death = d;
    const outcomes: string[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      const r = await read();
      // A 200 is already on the wire before the body fails; it declares the length.
      if (r.status !== 0) expect([r.status, r.declared]).toEqual([200, String(N)]);
      outcomes.push(r.outcome);
    }
    expect(outcomes).toEqual(Array(ROUNDS).fill('failed'));
  }, 20_000);
}

test('a whole download passes through byte-exact with its length declared', async () => {
  death = { after: N, gapMs: 0, rst: false };
  const r = await read();
  expect(r).toEqual({ status: 200, declared: String(N), got: N, outcome: 'whole' });
});
