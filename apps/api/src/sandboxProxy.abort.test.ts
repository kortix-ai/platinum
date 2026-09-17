import { describe, expect, test } from 'bun:test';
import { forwardOverTcp, sandboxProxyMeteringDiagnostics } from './sandboxProxy';

// These tests drive the raw TCP forwarder against local Bun.listen fixtures on
// 127.0.0.1:0. No Postgres, no host, no KVM. Two things are under test:
//   - the chunked / content-length / close-delimited framing machine
//     (characterization, so the abort wiring can't silently change it), and
//   - client-abort propagation, i.e. CP-C1: an upstream that accepts the
//     connection and then goes silent must not pin a socket + Promise forever.

const enc = (s: string) => new TextEncoder().encode(s);
const REQ = enc('GET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n');

type Fixture = {
  port: number;
  accepted: number;
  closed: number;
  stop: () => void;
};

/** Listener whose `open` handler decides what (if anything) to write back. */
function fixture(onOpen: (s: any) => void): Fixture {
  const f: Fixture = { port: 0, accepted: 0, closed: 0, stop: () => {} };
  const srv = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(s) { f.accepted++; onOpen(s); },
      close() { f.closed++; },
      data() {},
      error() {},
    },
  });
  f.port = srv.port;
  f.stop = () => srv.stop(true);
  return f;
}

const blackHole = () => fixture(() => { /* accept and say nothing, ever */ });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- framing

describe('forwardOverTcp framing', () => {
  test('F1 content-length body', async () => {
    const body = 'hello content-length world';
    const f = fixture((s) => {
      s.write(enc(`HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${body.length}\r\n\r\n${body}`));
    });
    try {
      const res = await forwardOverTcp({ hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/plain');
      expect(await res.text()).toBe(body);
      await sleep(50);
      expect(f.closed).toBe(1);
    } finally { f.stop(); }
  });

  test('F2 chunked body split at awkward TCP boundaries', async () => {
    // Three chunks, deliberately fragmented mid chunk-size-line and mid-CRLF.
    const wire =
      'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n' +
      '5\r\nAAAAA\r\n' +
      'c\r\nBBBBBBBBBBBB\r\n' +
      '3\r\nCCC\r\n' +
      '0\r\n\r\n';
    // 5 writes, cutting inside a hex size line and across a CRLF pair.
    const cuts = [30, 55, 62, 78];
    const f = fixture(async (s) => {
      let prev = 0;
      for (const c of [...cuts, wire.length]) {
        s.write(enc(wire.slice(prev, c)));
        prev = c;
        await sleep(5);
      }
    });
    try {
      const res = await forwardOverTcp({ hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null });
      expect(res.status).toBe(200);
      // We decode and re-frame, so the hop-by-hop TE header must not survive.
      expect(res.headers.get('transfer-encoding')).toBeNull();
      expect(await res.text()).toBe('A'.repeat(5) + 'B'.repeat(12) + 'C'.repeat(3));
    } finally { f.stop(); }
  });

  test('F3 close-delimited body', async () => {
    const body = 'no framing headers at all, ends at close';
    const f = fixture(async (s) => {
      s.write(enc(`HTTP/1.1 200 OK\r\nx-test: 1\r\n\r\n${body}`));
      await sleep(20);
      s.end();
    });
    try {
      const res = await forwardOverTcp({ hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(body);
    } finally { f.stop(); }
  });

  test('F4 oversized header section is capped', async () => {
    const f = fixture(async (s) => {
      s.write(enc('HTTP/1.1 200 OK\r\n'));
      // Dribble > 1 MiB of header bytes without ever emitting CRLFCRLF.
      const line = enc(`x-pad: ${'p'.repeat(4000)}\r\n`);
      for (let i = 0; i < 300; i++) { s.write(line); await sleep(0); }
    });
    try {
      const res = await forwardOverTcp({ hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null });
      expect(res.status).toBe(502);
      expect(await res.text()).toContain('upstream-headers-too-large');
      await sleep(100);
      expect(f.closed).toBe(1);
    } finally { f.stop(); }
  });

  test('F5 a truncated upstream errors the consumer and settles transport ownership', async () => {
    let settled = 0;
    const activeBefore = sandboxProxyMeteringDiagnostics().activeTcpForwards;
    const f = fixture(async (s) => {
      s.write(enc('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nshort'));
      s.end();
    });
    try {
      const res = await forwardOverTcp({
        hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null,
        onTransferSettled: () => settled++,
      });
      await expect(res.arrayBuffer()).rejects.toThrow('truncated-content-length');
      expect(settled).toBe(1);
      expect(sandboxProxyMeteringDiagnostics().activeTcpForwards).toBe(activeBefore);
    } finally { f.stop(); }
  });

  test('F6 backpressure drains the final callback before classifying socket close', async () => {
    const body = new Uint8Array(2 * 1024 * 1024 + 31);
    for (let i = 0; i < body.length; i++) body[i] = (i * 19 + 3) % 251;
    const wire = [enc(`HTTP/1.1 200 OK\r\ncontent-length: ${body.length}\r\n\r\n`), body];
    const offsets = [0, 0];
    const pump = (socket: any) => {
      for (let part = 0; part < wire.length; part++) {
        while (offsets[part] < wire[part].length) {
          const n = socket.write(wire[part].subarray(offsets[part]));
          if (!Number.isFinite(n) || n <= 0) return;
          offsets[part] += n;
        }
      }
      socket.end();
    };
    const upstream = Bun.listen({
      hostname: '127.0.0.1', port: 0,
      socket: { open() {}, data(socket) { pump(socket); }, drain(socket) { pump(socket); }, close() {}, error() {} },
    });
    try {
      const res = await forwardOverTcp({ hostname: '127.0.0.1', port: upstream.port, reqBytes: REQ, reqBodyBytes: null });
      await sleep(50); // let the response queue fill and pause the upstream first
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(body);
    } finally { upstream.stop(true); }
  }, 10_000);
});

// ------------------------------------------------------------------ abort

describe('forwardOverTcp client-abort propagation (CP-C1)', () => {
  test('A1 abort against a black-hole upstream settles and ends the socket', async () => {
    const f = blackHole();
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      const t0 = Date.now();
      const res = await forwardOverTcp({
        hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null, signal: ac.signal,
      });
      const dt = Date.now() - t0;
      expect(res.status).toBe(499);
      expect(dt).toBeLessThan(1000);
      await sleep(150);
      expect(f.accepted).toBe(1);
      expect(f.closed).toBe(1);   // the leak: before the fix this stayed 0
    } finally { f.stop(); }
  });

  test('A2 end-to-end through Bun.serve: client disconnect closes the upstream socket', async () => {
    const f = blackHole();
    const srv = Bun.serve({
      port: 0,
      idleTimeout: 60,
      fetch: (req) => forwardOverTcp({
        hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null, signal: req.signal,
      }),
    });
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 150);
      await fetch(`http://127.0.0.1:${srv.port}/`, { signal: ac.signal }).catch(() => {});
      await sleep(400);
      expect(f.accepted).toBe(1);
      expect(f.closed).toBe(1);
    } finally { srv.stop(true); f.stop(); }
  });

  test('A3 patient client is bounded by Bun.serve idleTimeout', async () => {
    // The literal CP-C1 scenario: wedged host, client that never gives up.
    // Bun aborts req.signal ~idleTimeout+1s. This test is the canary for that
    // behaviour: if a Bun upgrade breaks it, the unbounded wait is back and
    // the no-timers decision has to be revisited. Do not delete or skip it.
    const f = blackHole();
    const srv = Bun.serve({
      port: 0,
      idleTimeout: 2,
      fetch: (req) => forwardOverTcp({
        hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null, signal: req.signal,
      }),
    });
    try {
      const t0 = Date.now();
      await fetch(`http://127.0.0.1:${srv.port}/`).catch(() => {});
      for (let i = 0; i < 100 && f.closed === 0; i++) await sleep(100);
      expect(f.closed).toBe(1);
      expect(Date.now() - t0).toBeLessThan(9000);
    } finally { srv.stop(true); f.stop(); }
  }, 20000);

  test('A4 a slow legitimate stream is delivered whole, not aborted', async () => {
    const chunks = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota', 'kappa'];
    const f = fixture(async (s) => {
      s.write(enc('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n'));
      for (const c of chunks) {
        await sleep(200);
        s.write(enc(`${c.length.toString(16)}\r\n${c}\r\n`));
      }
      s.write(enc('0\r\n\r\n'));
    });
    const srv = Bun.serve({
      port: 0,
      idleTimeout: 60,
      fetch: (req) => forwardOverTcp({
        hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null, signal: req.signal,
      }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(chunks.join(''));
    } finally { srv.stop(true); f.stop(); }
  }, 20000);

  test('A5 pre-aborted signal never dials', async () => {
    const f = blackHole();
    try {
      const ac = new AbortController();
      ac.abort();
      let transportSettled = 0;
      let uploadCancelled = 0;
      const requestBody = new ReadableStream<Uint8Array>({ cancel() { uploadCancelled++; } });
      const res = await forwardOverTcp({
        hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null,
        reqBodyStream: requestBody, signal: ac.signal,
        onTransferSettled: () => transportSettled++,
      });
      expect(res.status).toBe(499);
      await sleep(100);
      expect(f.accepted).toBe(0);
      expect(uploadCancelled).toBe(1);
      expect(transportSettled).toBe(1);
    } finally { f.stop(); }
  });

  test('A6 50 aborted requests leak no sockets', async () => {
    const f = blackHole();
    try {
      await Promise.all(Array.from({ length: 50 }, async () => {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 100);
        const res = await forwardOverTcp({
          hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null, signal: ac.signal,
        });
        expect(res.status).toBe(499);
      }));
      await sleep(500);
      expect(f.accepted).toBe(50);
      expect(f.closed).toBe(50);
    } finally { f.stop(); }
  }, 20000);

  test('A7 a socket that arrives after the abort is closed, not orphaned', async () => {
    // Abort in the same tick as the dial: the abort listener is registered
    // synchronously, so onAbort runs while `sock` is still undefined and the
    // connect is outstanding. Bun.connect cannot be cancelled, so the socket
    // shows up afterwards and only the late-socket guards (open() + the
    // connectPromise .then) can close it.
    const f = blackHole();
    try {
      const ac = new AbortController();
      const p = forwardOverTcp({
        hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null, signal: ac.signal,
      });
      ac.abort();
      const res = await p;
      expect(res.status).toBe(499);
      for (let i = 0; i < 50 && f.closed === 0; i++) await sleep(20);
      expect(f.accepted).toBe(1);
      expect(f.closed).toBe(1);
    } finally { f.stop(); }
  }, 20000);
});

// ----------------------------------------------------------- settlement

// onTransferSettled releases proxy admission. It must fire exactly once on
// every path, and for bodyless responses at the headers, not later.
describe('forwardOverTcp settles admission exactly once', () => {
  const once = () => {
    const s = { n: 0, fn: () => { s.n++; } };
    return s;
  };
  const replyWith = (wire: string | Uint8Array, end = true) => fixture((s) => {
    s.write(typeof wire === 'string' ? enc(wire) : wire);
    if (end) s.end();
  });
  const forward = (port: number, settled: { fn: () => void }, extra: Record<string, unknown> = {}) =>
    forwardOverTcp({ hostname: '127.0.0.1', port, reqBytes: REQ, reqBodyBytes: null, onTransferSettled: settled.fn, ...extra });
  const settledAfter = async (s: { n: number }, ms = 50) => { await sleep(ms); return s.n; };

  test('S1 content-length and chunked bodies settle when the body closes', async () => {
    for (const wire of [
      'HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nhello',
      'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n',
    ]) {
      const f = replyWith(wire, false);
      const s = once();
      try {
        const res = await forward(f.port, s);
        expect(await res.text()).toBe('hello');
        expect(await settledAfter(s)).toBe(1);
      } finally { f.stop(); }
    }
  });

  test('S2 HEAD, 204, 304 and content-length 0 settle at the headers with no body', async () => {
    const cases: Array<[string, string]> = [
      ['HEAD', 'HTTP/1.1 200 OK\r\ncontent-length: 1048576\r\n\r\n'],
      ['GET', 'HTTP/1.1 204 No Content\r\n\r\n'],
      ['GET', 'HTTP/1.1 304 Not Modified\r\netag: "x"\r\n\r\n'],
      ['GET', 'HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n'],
    ];
    for (const [method, wire] of cases) {
      const f = replyWith(wire, false);   // upstream never closes: settlement must not wait for it
      const s = once();
      try {
        const res = await forward(f.port, s, { requestMethod: method });
        expect(s.n).toBe(1);
        expect(res.body).toBeNull();
        expect(await settledAfter(s)).toBe(1);
      } finally { f.stop(); }
    }
  });

  test('S3 connect refused, close before headers and a bad header each settle once with a 502', async () => {
    const dead = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const deadPort = dead.port;
    dead.stop(true);
    const s1 = once();
    expect((await forward(deadPort, s1)).status).toBe(502);
    expect(await settledAfter(s1)).toBe(1);

    const closer = fixture((s) => s.end());
    const s2 = once();
    try {
      expect((await forward(closer.port, s2)).status).toBe(502);
      expect(await settledAfter(s2)).toBe(1);
    } finally { closer.stop(); }

    const bad = replyWith('HTTP/1.1 200 OK\r\nbad header name: x\r\ncontent-length: 1\r\n\r\nx', false);
    const s3 = once();
    try {
      const res = await forward(bad.port, s3);
      expect(res.status).toBe(502);
      expect(await res.text()).toContain('upstream-invalid-response-head');
      expect(await settledAfter(s3)).toBe(1);
      expect(bad.closed).toBe(1);
    } finally { bad.stop(); }
  });

  test('S4 upstream closing mid-body errors the body and settles once', async () => {
    for (const wire of [
      'HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nshort',
      'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n64\r\nshort',
    ]) {
      const f = replyWith(wire);
      const s = once();
      try {
        const res = await forward(f.port, s);
        await expect(res.arrayBuffer()).rejects.toThrow('truncated');
        expect(await settledAfter(s)).toBe(1);
      } finally { f.stop(); }
    }
  });

  test('S5 consumer cancel and client abort mid-body settle once and drop the upstream', async () => {
    const wire = 'HTTP/1.1 200 OK\r\ncontent-length: 10485760\r\n\r\nfirst-bytes';
    const f1 = replyWith(wire, false);
    const s1 = once();
    try {
      const res = await forward(f1.port, s1);
      const reader = res.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      expect(s1.n).toBe(0);
      await reader.cancel(new Error('consumer gone'));
      expect(await settledAfter(s1, 100)).toBe(1);
      expect(f1.closed).toBe(1);
    } finally { f1.stop(); }

    const f2 = replyWith(wire, false);
    const s2 = once();
    const ac = new AbortController();
    try {
      const res = await forward(f2.port, s2, { signal: ac.signal });
      expect(res.status).toBe(200);
      expect(s2.n).toBe(0);
      ac.abort();
      await expect(res.arrayBuffer()).rejects.toThrow();
      expect(await settledAfter(s2, 100)).toBe(1);
      expect(f2.closed).toBe(1);
    } finally { f2.stop(); }
  });

  test('S6 a 101 on the HTTP path is refused (upgrades never come through here); interim 1xx is skipped', async () => {
    const up = replyWith('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n', false);
    const s1 = once();
    try {
      const res = await forward(up.port, s1);
      expect(res.status).toBe(502);
      expect(await res.text()).toContain('upstream-unexpected-upgrade');
      expect(await settledAfter(s1)).toBe(1);
    } finally { up.stop(); }

    const cont = replyWith('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok', false);
    const s2 = once();
    try {
      const res = await forward(cont.port, s2);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ok');
      expect(await settledAfter(s2)).toBe(1);
    } finally { cont.stop(); }
  });

  test('S7 through Bun.serve: a client that disconnects mid-stream settles once', async () => {
    const f = fixture(async (s) => {
      s.write(enc('HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n'));
      for (let i = 0; i < 100 && f.closed === 0; i++) {
        s.write(enc('4\r\ntick\r\n'));
        await sleep(20);
      }
    });
    const s = once();
    const srv = Bun.serve({
      port: 0, idleTimeout: 30,
      fetch: (req) => forwardOverTcp({
        hostname: '127.0.0.1', port: f.port, reqBytes: REQ, reqBodyBytes: null, signal: req.signal, onTransferSettled: s.fn,
      }),
    });
    try {
      const ac = new AbortController();
      const res = await fetch(`http://127.0.0.1:${srv.port}/`, { signal: ac.signal });
      const reader = res.body!.getReader();
      await reader.read();
      expect(s.n).toBe(0);
      ac.abort();
      for (let i = 0; i < 50 && s.n === 0; i++) await sleep(20);
      expect(await settledAfter(s, 100)).toBe(1);
      expect(f.closed).toBe(1);
    } finally { srv.stop(true); f.stop(); }
  }, 10_000);
});
