// The command poll streams its response so HEADERS go out immediately and only the BODY
// waits. That is what lets the host agent keep a tight 3 s ResponseHeaderTimeout — the
// wedged-connection bound established after a real 27.7 s command-pickup freeze — while
// still allowing a 20 s long-poll.
//
// THE TRAP, measured not assumed: Bun does NOT flush headers until the stream produces
// its first chunk. A probe with a 1500 ms delay and no priming byte delivered headers at
// 1511 ms — identical to the body. With that behaviour the agent's header timeout would
// kill every long-poll over 3 s, the agent would fall into its error backoff, and we
// would silently revert to a slow poll while logging an error every cycle.
//
// So the handler enqueues a single space before waiting. It is invisible in the payload
// and trivially "tidied away" by a future reader, which is exactly why it is pinned here.

import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DELAY = 400;

/** The handler's exact shape: prime, wait, emit, close. */
function makeServer(prime: boolean) {
  return Bun.serve({
    port: 0,
    async fetch() {
      const body = new ReadableStream<Uint8Array>({
        async start(c) {
          if (prime) c.enqueue(new TextEncoder().encode(' '));
          await Bun.sleep(DELAY);
          c.enqueue(new TextEncoder().encode(JSON.stringify([{ id: 'cmd_1' }])));
          c.close();
        },
      });
      return new Response(body, { headers: { 'content-type': 'application/json' } });
    },
  });
}

async function timeIt(server: ReturnType<typeof Bun.serve>) {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${server.port}/`);
  const headers = performance.now() - t0;
  const text = await res.text();
  return { headers, body: performance.now() - t0, text };
}

describe('streamed poll response', () => {
  test('the priming byte puts headers on the wire before the body', async () => {
    const server = makeServer(true);
    try {
      const r = await timeIt(server);
      expect(r.headers).toBeLessThan(DELAY / 2);   // headers early…
      expect(r.body).toBeGreaterThanOrEqual(DELAY); // …body still waited
    } finally { server.stop(true); }
  });

  test('WITHOUT priming Bun withholds headers — the behaviour this guards against', async () => {
    // Pins the platform behaviour itself. If a future Bun flushes headers eagerly this
    // test fails, and the priming byte becomes removable — a useful signal, not a bug.
    const server = makeServer(false);
    try {
      const r = await timeIt(server);
      expect(r.headers).toBeGreaterThanOrEqual(DELAY * 0.8);
    } finally { server.stop(true); }
  });

  test('the leading space does not corrupt the payload', async () => {
    const server = makeServer(true);
    try {
      const r = await timeIt(server);
      expect(r.text.startsWith(' ')).toBe(true);
      expect(JSON.parse(r.text)).toEqual([{ id: 'cmd_1' }]);  // parsers skip leading ws
    } finally { server.stop(true); }
  });

  test('the handler still contains the priming enqueue', () => {
    // Structural: nothing FAILS at runtime if the space is deleted — long-polls just
    // start dying at the header timeout under load, which reads as a network problem.
    const src = readFileSync(join(import.meta.dir, 'api/hosts.ts'), 'utf8');
    const i = src.indexOf("post('/:id/commands/poll'");
    // Keep this bounded to the route, but leave room for admission-control
    // predicates and their explanatory safety comments before the stream.
    const handler = src.slice(i, i + 12_000);
    expect(handler).toContain("controller.enqueue(new TextEncoder().encode(' '))");
    expect(handler).toContain('ReadableStream');
  });
});
