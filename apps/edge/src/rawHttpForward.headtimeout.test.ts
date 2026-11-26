// How long a guest may take to START its response.
//
// Dev, 2026-11-16: a plain microVM app that slept N seconds before answering
// came back through its preview URL as 200 for N <= 33 and as
// `502 upstream-closed-before-headers` ("This sandbox URL is not active") at
// 33.95 s for N = 40, 55, 65 and 100. Nobody chose that number: Bun's idle timer
// on the CP's connection to this edge (EDGE_IDLE_TIMEOUT_S, 35 s) does not count
// a request waiting on a guest's first byte as activity, so it closed the socket
// and the CP reported the close. A Worker awaiting a slow upstream, a
// non-streaming LLM call or a slow report all hit it.
//
// Now the guest has EDGE_RESPONSE_HEAD_TIMEOUT_MS (100 s, Cloudflare's origin
// limit) from its last request byte, and past it the edge answers a 504 that
// says so. These pin the timer, and (at the bottom) the server wiring on a short
// clock, including the old behaviour as the control.
import { expect, test } from 'bun:test';
import net from 'node:net';
import { EDGE_RESPONSE_HEAD_TIMEOUT_MS, forwardViaRawSocketInner, suspendServerIdleTimeout } from './rawHttpForward';
import { EDGE_VERDICT_HEADER } from './verdict';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A guest that reads one request, then answers per its path: /silent never, /after-<ms> after a delay, /drip a slow body. */
function guest() {
  let closed = 0;
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('close', () => { closed++; });
    let buf = '';
    let answered = false;
    socket.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      const headEnd = buf.indexOf('\r\n\r\n');
      if (answered || headEnd < 0) return;
      const path = buf.split(' ')[1];
      const len = Number(/content-length: (\d+)/i.exec(buf.slice(0, headEnd))?.[1] ?? 0);
      if (buf.length - headEnd - 4 < len) return; // the whole upload first
      answered = true;
      if (path === '/silent') return;
      const m = /^\/after-(\d+)/.exec(path);
      const delay = m ? Number(m[1]) : 0;
      setTimeout(() => {
        if (socket.destroyed) return;
        if (path.startsWith('/drip')) {
          socket.write('HTTP/1.1 200 OK\r\ncontent-length: 6\r\n\r\n');
          let i = 0;
          const t = setInterval(() => { if (socket.destroyed) return clearInterval(t); socket.write('abcdef'[i++]); if (i === 6) { clearInterval(t); socket.end(); } }, 150);
          return;
        }
        const body = `late ${delay}`;
        socket.end(`HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
      }, delay);
    });
  });
  return new Promise<{ port: number; closed: () => number; stop: () => void }>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: (server.address() as net.AddressInfo).port,
      closed: () => closed,
      stop: () => server.close(),
    }));
  });
}

const forward = (port: number, path: string, extra: Partial<Parameters<typeof forwardViaRawSocketInner>[0]> = {}) => {
  let settles = 0;
  const p = forwardViaRawSocketInner({
    method: 'GET', hostname: '127.0.0.1', port, pathAndQs: path,
    headers: new Headers({ host: 'guest' }), body: null, onSettled: () => { settles++; }, ...extra,
  });
  return { p, settles: () => settles };
};

test('production gives a guest 100 s to start answering: Cloudflare\'s origin limit, far past the old 35 s', () => {
  expect(EDGE_RESPONSE_HEAD_TIMEOUT_MS).toBe(100_000);
});

test('a guest that never answers gets a 504 that names the limit, and its socket is dropped', async () => {
  const g = await guest();
  try {
    const t0 = performance.now();
    const f = forward(g.port, '/silent', { headTimeoutMs: 400 });
    const res = await f.p;
    const took = performance.now() - t0;
    expect(res.status).toBe(504);
    expect(res.headers.get(EDGE_VERDICT_HEADER)).toBe('response-header-timeout');
    expect(await res.text()).toContain('did not start its response within');
    expect(took).toBeGreaterThanOrEqual(390);
    expect(took).toBeLessThan(2_000);
    expect(f.settles()).toBe(1);
    await sleep(100);
    expect(g.closed()).toBe(1);
  } finally { g.stop(); }
});

test('the limit is on the response HEAD: a body that keeps coming after it is never cut by this timer', async () => {
  const g = await guest();
  try {
    // Headers at 150 ms, then one byte every 150 ms until ~1 s: far past the 400 ms limit.
    const f = forward(g.port, '/drip-after-150', { headTimeoutMs: 400 });
    const res = await f.p;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('abcdef');
    expect(f.settles()).toBe(1);
  } finally { g.stop(); }
});

test('a guest answering inside the limit is untouched', async () => {
  const g = await guest();
  try {
    const f = forward(g.port, '/after-150', { headTimeoutMs: 400 });
    const res = await f.p;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('late 150');
  } finally { g.stop(); }
});

test('the clock starts at the LAST request byte: a slow upload longer than the limit still gets its answer', async () => {
  const g = await guest();
  try {
    const chunks = ['aaaa', 'bbbb', 'cccc', 'dddd'];
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (i === chunks.length) return c.close();
        await sleep(250); // 1 s of upload against a 400 ms limit
        c.enqueue(new TextEncoder().encode(chunks[i++]));
      },
    });
    const f = forward(g.port, '/after-100', {
      method: 'POST', body, headers: new Headers({ host: 'guest', 'content-length': '16' }), headTimeoutMs: 400,
    });
    const res = await f.p;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('late 100');
  } finally { g.stop(); }
});

test('without headTimeoutMs there is no limit of its own (the wrapper and other callers are unchanged)', async () => {
  const g = await guest();
  try {
    const f = forward(g.port, '/after-600');
    const res = await f.p;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('late 600');
  } finally { g.stop(); }
});

// ── the server wiring, on a short clock ─────────────────────────────────────
//
// server.ts: Bun.serve({ idleTimeout: EDGE_IDLE_TIMEOUT_S }) and, per forward,
// srv.timeout(req, EDGE_HEAD_HOLD_S) with headTimeoutMs. Here the idle timer is
// 4 s, the hold 14 s and the head limit 10 s. Bun checks idle on a ~4 s tick.
test('wired like server.ts: a guest answering after the idle timer is served; a silent one gets the 504, not a dropped socket; unheld is the old cut', async () => {
  const g = await guest();
  const proxy = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 4,
    fetch(req, srv) {
      const url = new URL(req.url);
      const held = url.searchParams.get('held') === '1';
      if (held) srv.timeout(req, 14);
      return forwardViaRawSocketInner({
        method: 'GET', hostname: '127.0.0.1', port: g.port, pathAndQs: url.pathname,
        headers: new Headers({ host: 'guest' }), body: null, signal: req.signal,
        idle: { suspend: () => suspendServerIdleTimeout(srv, req), upstreamIdleMs: 4_000 },
        headTimeoutMs: held ? 10_000 : undefined,
      });
    },
  });
  const ask = async (path: string) => {
    const t0 = performance.now();
    try {
      const r = await fetch(`http://127.0.0.1:${proxy.port}${path}`);
      return { status: r.status, verdict: r.headers.get(EDGE_VERDICT_HEADER), body: await r.text(), ms: performance.now() - t0 };
    } catch (e) {
      return { status: 0, verdict: null, body: String((e as Error)?.message ?? e), ms: performance.now() - t0 };
    }
  };
  try {
    const [late, silent, unheld] = await Promise.all([
      ask('/after-9000?held=1'),
      ask('/silent?held=1'),
      ask('/after-9000'),
    ]);
    // Past the 4 s idle timer, inside the head limit: served.
    expect(late.status, late.body).toBe(200);
    expect(late.body).toBe('late 9000');
    // Never answers: the edge's own 504 at the head limit, before the 14 s hold.
    expect(silent.status, silent.body).toBe(504);
    expect(silent.verdict).toBe('response-header-timeout');
    expect(silent.ms).toBeGreaterThanOrEqual(9_900);
    expect(silent.ms).toBeLessThan(14_000);
    // The control: without the hold, Bun closes the connection on its idle
    // timer while the guest is still thinking. This is the 34 s 502 in prod.
    expect(unheld.status, `unheld: ${JSON.stringify(unheld)}`).not.toBe(200);
    expect(unheld.ms).toBeLessThan(9_000);
  } finally {
    proxy.stop(true);
    g.stop();
  }
}, 30_000);
