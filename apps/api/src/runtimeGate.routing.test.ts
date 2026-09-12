// The gate and the router must never disagree about which route a request names.
//
// This is a known hazard in this codebase: scopes.ts documents the same class of
// bug and solves it by REFUSING any path containing `%` or a dot segment, on the
// grounds that decoding "makes this gate's correctness depend on reproducing
// another component's decoder exactly, forever".
//
// The runtime gate takes the other route, and the distinction matters enough to
// pin: it does not decode anything. It reads `c.req.path` — the string Hono
// itself routes on. There is no decoder to reproduce, so the two cannot differ
// by construction. That is why this gate does not also refuse `%`, and why a
// future reader should not "fix" it to match scopes.ts.
//
// Driven over a REAL SERVER through a RAW SOCKET, because every normal client
// resolves dot segments in the request-target before it is ever sent, and this
// property is about what arrives, not about what a test helper constructs.
import { test, expect } from 'bun:test';
import { Hono } from 'hono';

async function observe(raws: string[]) {
  const app = new Hono();
  const seen: Array<{ raw: string; pathname: string; reqPath: string; routed: boolean }> = [];
  let current = '';
  app.use('/:id/*', async (c, next) => {
    seen.push({
      raw: current,
      pathname: new URL(c.req.url).pathname,
      reqPath: (c.req as any).path,
      routed: false,
    });
    return next();
  });
  app.post('/:id/exec', (c) => { if (seen.length) seen[seen.length - 1].routed = true; return c.json({ ok: 1 }); });
  app.get('/:id/files/list', (c) => { if (seen.length) seen[seen.length - 1].routed = true; return c.json({ ok: 1 }); });

  const server = Bun.serve({ port: 0, fetch: app.fetch });
  try {
    for (const raw of raws) {
      current = raw;
      const method = raw.includes('files') ? 'GET' : 'POST';
      // Raw socket: every normal client resolves dot segments in the
      // request-target before sending, and this property is about what arrives.
      const sock = await (Bun as any).connect({
        hostname: '127.0.0.1', port: server.port,
        socket: {
          data() {},
          open(s: any) { s.write(`${method} ${raw} HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n`); },
        },
      });
      await Bun.sleep(60);
      sock.end();
    }
  } finally { server.stop(true); }
  return seen;
}

test('c.req.path is what the router routed on; the raw pathname is not', async () => {
  const seen = await observe(['/sbx_A/exec', '/sbx_A/%65xec', '/sbx_A/ex%65c', '/sbx_A/files/%6cist']);
  expect(seen.length).toBe(4);
  for (const s of seen) {
    expect(s.routed, `${s.raw} must reach a real route for this test to mean anything`).toBe(true);
    // The property the gate depends on.
    expect(s.reqPath, `${s.raw}: c.req.path must be the DECODED route path`).not.toContain('%');
  }
  // …and the raw pathname really does differ, which is the bug this replaced.
  const encoded = seen.find((s) => s.raw === '/sbx_A/%65xec')!;
  expect(encoded.pathname).toContain('%65');
  expect(encoded.reqPath).toBe('/sbx_A/exec');
});

test('dot segments never reach the router unresolved, on either string', async () => {
  // Worth pinning rather than assuming: if a future runtime DID deliver them
  // raw, the gate's anchored patterns would miss and this test is where that
  // shows up.
  const seen = await observe(['/sbx_A/x/../exec', '/sbx_A/./exec', '/sbx_A/x/%2e%2e/exec']);
  expect(seen.length).toBe(3);
  for (const s of seen) {
    expect(s.routed, `${s.raw} routed`).toBe(true);
    expect(s.reqPath, `${s.raw}: c.req.path`).toBe('/sbx_A/exec');
    expect(s.pathname, `${s.raw}: raw pathname`).toBe('/sbx_A/exec');
  }
});
