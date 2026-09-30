// A volume file download that loses its upstream mid-body must never reach
// the client as a complete-looking 200: Bun frames the response chunked, so
// the stream has to error (connection closed before the last chunk) rather
// than end (terminating chunk). Runs a real Bun.serve and a real client.
// Needs the pinned CP runtime (Bun 1.4.2): Bun 1.3 answers an errored
// response stream with the terminating chunk, a silently short body.
import { afterAll, expect, test } from 'bun:test';
import { lengthChecked } from './files';

const N = 3_000_000;
const PART = 1_000_000;

// A gateway that declares N bytes and dies after PART, like a host agent
// restarting mid-download.
const gateway = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s) {
      s.write(`HTTP/1.1 200 OK\r\nContent-Length: ${N}\r\n\r\n`);
      s.write(new Uint8Array(PART).fill(7));
      setTimeout(() => s.end(), 50);
    },
  },
});

const bodies: Record<string, () => Promise<ReadableStream<Uint8Array> | null>> = {
  'gateway dies': async () => (await fetch(`http://127.0.0.1:${gateway.port}/`)).body,
  'ends early': async () => new Blob([new Uint8Array(PART)]).stream(),
  'runs long': async () => new Blob([new Uint8Array(N + 1)]).stream(),
  whole: async () => new Blob([new Uint8Array(N).fill(1)]).stream(),
};

const cp = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await bodies[decodeURIComponent(new URL(req.url).pathname.slice(1))]();
    return new Response(lengthChecked(body, N, 'test'));
  },
});

afterAll(() => { cp.stop(true); gateway.stop(true); });

for (const name of ['gateway dies', 'ends early', 'runs long']) {
  test(`a download whose upstream ${name} fails at the client instead of looking complete`, async () => {
    const res = await fetch(`http://127.0.0.1:${cp.port}/${encodeURIComponent(name)}`);
    expect(res.status).toBe(200); // already on the wire before the body fails
    let err: unknown = null;
    let got = 0;
    try { got = (await res.arrayBuffer()).byteLength; } catch (e) { err = e; }
    expect({ got, failed: err !== null }).toEqual({ got: 0, failed: true });
  });
}

test('a whole download passes through byte-exact', async () => {
  const b = new Uint8Array(await (await fetch(`http://127.0.0.1:${cp.port}/whole`)).arrayBuffer());
  expect(b.byteLength).toBe(N);
  expect(b.every((x) => x === 1)).toBe(true);
});
