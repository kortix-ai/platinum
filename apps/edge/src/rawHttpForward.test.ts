import { expect, test } from 'bun:test';
import { bodyAbortReason, forwardViaRawSocket, forwardViaRawSocketInner, MAX_INTERIM_RESPONSES, MAX_RESPONSE_HEADER_LINES, MAX_RESPONSE_HEADER_NAMES } from './rawHttpForward';
import { edgeTransportDiagnostics } from './transportAdmission';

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
  const baseline = edgeTransportDiagnostics().active;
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
    await waitForEdgeTransports(baseline);
  } finally { edge.stop(true); listener.stop(true); }
});

async function waitForEdgeTransports(active: number, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (edgeTransportDiagnostics().active !== active && Date.now() < deadline) await Bun.sleep(5);
  expect(edgeTransportDiagnostics().active).toBe(active);
}

test('edge releases transport admission after a normal streamed response and HEAD', async () => {
  const baseline = edgeTransportDiagnostics().active;
  const upstream = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: (request) => request.url.endsWith('/empty') ? new Response(null, { status: 204 }) : new Response('ok'),
  });
  try {
    const get = await forwardViaRawSocket({
      method: 'GET', hostname: '127.0.0.1', port: upstream.port!, pathAndQs: '/', headers: new Headers(), body: null,
    });
    expect(await get.text()).toBe('ok');
    await waitForEdgeTransports(baseline);

    const head = await forwardViaRawSocket({
      method: 'HEAD', hostname: '127.0.0.1', port: upstream.port!, pathAndQs: '/', headers: new Headers(), body: null,
    });
    expect(head.status).toBe(200);
    await waitForEdgeTransports(baseline);

    const empty = await forwardViaRawSocket({
      method: 'GET', hostname: '127.0.0.1', port: upstream.port!, pathAndQs: '/empty', headers: new Headers(), body: null,
    });
    expect(empty.status).toBe(204);
    await waitForEdgeTransports(baseline);
  } finally { upstream.stop(true); }
});

test('edge releases admission for pre-header errors and an aborted stalled reader', async () => {
  const baseline = edgeTransportDiagnostics().active;
  const unreachable = await forwardViaRawSocket({
    method: 'GET', hostname: '127.0.0.1', port: 1, pathAndQs: '/', headers: new Headers(), body: null,
  });
  expect(unreachable.status).toBe(502);
  await waitForEdgeTransports(baseline);

  const upstream = Bun.listen({
    hostname: '127.0.0.1', port: 0,
    socket: {
      open() {},
      data(socket) {
        socket.write(new TextEncoder().encode(
          'HTTP/1.1 200 OK\r\ncontent-length: 10485760\r\n\r\n',
        ));
        socket.write(new Uint8Array(64 * 1024));
        socket.pause();
      },
      close() {}, error() {},
    },
  });
  const abort = new AbortController();
  try {
    const response = await forwardViaRawSocket({
      method: 'GET', hostname: '127.0.0.1', port: upstream.port, pathAndQs: '/', headers: new Headers(), body: null, signal: abort.signal,
    });
    expect(response.status).toBe(200);
    expect(edgeTransportDiagnostics().active).toBe(baseline + 1);
    abort.abort();
    await waitForEdgeTransports(baseline);
  } finally { upstream.stop(true); }
});

// ------------------------------------------------ settles exactly once

const enc = (s: string) => new TextEncoder().encode(s);
function guest(onRequest: (socket: any) => void) {
  const state = { closed: 0 };
  const listener = Bun.listen({
    hostname: '127.0.0.1', port: 0,
    socket: {
      open() {},
      data(socket) { if (!(socket as any).seen) { (socket as any).seen = true; onRequest(socket); } },
      close() { state.closed++; },
      error() {},
    },
  });
  return { port: listener.port, stop: () => listener.stop(true), state };
}
const counter = () => { const c = { n: 0, fn: () => { c.n++; } }; return c; };
const inner = (port: number, c: { fn: () => void }, extra: Partial<Parameters<typeof forwardViaRawSocketInner>[0]> = {}) =>
  forwardViaRawSocketInner({ method: 'GET', hostname: '127.0.0.1', port, pathAndQs: '/', headers: new Headers(), body: null, onSettled: c.fn, ...extra });

test('settles once after content-length and chunked bodies are read', async () => {
  for (const wire of [
    'HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nhello',
    'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2\r\nhe\r\n3\r\nllo\r\n0\r\n\r\n',
  ]) {
    const g = guest((s) => s.write(enc(wire)));
    const c = counter();
    try {
      const res = await inner(g.port, c);
      expect(await res.text()).toBe('hello');
      await Bun.sleep(30);
      expect(c.n).toBe(1);
    } finally { g.stop(); }
  }
});

test('HEAD, 204, 304 and content-length 0 settle at the headers even when the guest never closes', async () => {
  for (const [method, wire] of [
    ['HEAD', 'HTTP/1.1 200 OK\r\ncontent-length: 999\r\n\r\n'],
    ['GET', 'HTTP/1.1 204 No Content\r\n\r\n'],
    ['GET', 'HTTP/1.1 304 Not Modified\r\n\r\n'],
    ['GET', 'HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n'],
  ] as const) {
    const g = guest((s) => s.write(enc(wire)));
    const c = counter();
    try {
      const res = await inner(g.port, c, { method });
      expect(c.n).toBe(1);
      expect(res.body).toBeNull();
      expect(res.headers.get('x-pt-edge-served')).toBe('1');
    } finally { g.stop(); }
  }
});

test('a guest closing mid-body, a bad head, a 101 and a client abort each settle once', async () => {
  const cases: Array<[string, (res: Response) => Promise<void>]> = [
    ['HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n10\r\nshort', async (res) => { await expect(res.arrayBuffer()).rejects.toThrow('truncated'); }],
    ['HTTP/1.1 200 OK\r\nbad header: 1\r\n\r\n', async (res) => { expect(res.headers.get('x-pt-edge-verdict')).toBe('upstream-invalid-response-head'); }],
    ['HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\n\r\n', async (res) => { expect(res.headers.get('x-pt-edge-verdict')).toBe('upstream-unexpected-upgrade'); }],
  ];
  for (const [wire, check] of cases) {
    const g = guest((s) => { s.write(enc(wire)); if (wire.includes('short')) s.end(); });
    const c = counter();
    try {
      await check(await inner(g.port, c));
      await Bun.sleep(50);
      expect(c.n).toBe(1);
    } finally { g.stop(); }
  }

  const g = guest((s) => s.write(enc('HTTP/1.1 200 OK\r\ncontent-length: 1000000\r\n\r\npartial')));
  const c = counter();
  const abort = new AbortController();
  try {
    const res = await inner(g.port, c, { signal: abort.signal });
    const reader = res.body!.getReader();
    await reader.read();
    expect(c.n).toBe(0);
    abort.abort();
    await expect(reader.read()).rejects.toThrow();
    await Bun.sleep(50);
    expect(c.n).toBe(1);
    expect(g.state.closed).toBe(1);
  } finally { g.stop(); }
});

test('an interim 100 Continue is skipped and the final response is served', async () => {
  const g = guest((s) => s.write(enc('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\ncontent-length: 2\r\n\r\nok')));
  const c = counter();
  try {
    const res = await inner(g.port, c);
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('ok');
    await Bun.sleep(30);
    expect(c.n).toBe(1);
  } finally { g.stop(); }
});

test('8 interim responses are skipped; a 9th fails the forward instead of being copied forever', async () => {
  // Before: every interim response copied the rest of the buffer and recursed, with no count; a guest packing
  // thousands into one read kept the edge's event loop copying.
  const early = 'HTTP/1.1 103 Early Hints\r\nlink: </a.css>; rel=preload\r\n\r\n';
  for (const [n, want] of [[MAX_INTERIM_RESPONSES, 200], [MAX_INTERIM_RESPONSES + 1, 502], [5000, 502]] as const) {
    const g = guest((s) => s.write(enc(early.repeat(n) + 'HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok')));
    const c = counter();
    try {
      const res = await inner(g.port, c);
      expect(res.status).toBe(want);
      if (want === 200) expect(await res.text()).toBe('ok');
    } finally { g.stop(); }
  }
});

test('a head trickled across many reads, its terminator split between them, parses once', async () => {
  // The head buffer grows by doubling and the terminator search resumes 3 bytes back, instead of
  // re-joining and re-scanning the whole head on every read.
  const wire = enc(`HTTP/1.1 200 OK\r\nx-a: ${'a'.repeat(300)}\r\nx-b: b\r\ncontent-length: 5\r\n\r\nhello`);
  const g = guest(async (s) => {
    for (let off = 0; off < wire.length; off += 7) { s.write(wire.subarray(off, off + 7)); s.flush?.(); await Bun.sleep(1); }
  });
  const c = counter();
  try {
    const res = await inner(g.port, c);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-a')).toBe('a'.repeat(300));
    expect(res.headers.get('x-b')).toBe('b');
    expect(await res.text()).toBe('hello');
  } finally { g.stop(); }
});

test('a head past the 1 MiB cap is refused, however it arrives', async () => {
  const g = guest(async (s) => {
    s.write(enc('HTTP/1.1 200 OK\r\n'));
    const line = enc(`x-pad: ${'p'.repeat(64 * 1024 - 10)}\r\n`);
    for (let i = 0; i < 17; i++) { s.write(line); await Bun.sleep(1); }
  });
  const c = counter();
  try {
    const res = await inner(g.port, c);
    expect(res.status).toBe(502);
  } finally { g.stop(); }
});

test('256 distinct header names are served; 257 fail fast instead of an O(n^2) append loop; set-cookie lines are not counted', async () => {
  // Before: 20,000 distinct names cost ~1.1 s of event loop per response (Bun 1.4.2), 60,000 about 15 s.
  const head = (names: number, cookies = 0) => 'HTTP/1.1 200 OK\r\n'
    + Array.from({ length: names }, (_, i) => `x-h${i}: v\r\n`).join('')
    + Array.from({ length: cookies }, (_, i) => `set-cookie: c${i}=1\r\n`).join('')
    + 'content-length: 2\r\n\r\nok';
  // content-length is one of the names: MAX - 1 custom names + content-length = MAX.
  for (const [n, cookies, want] of [[MAX_RESPONSE_HEADER_NAMES - 1, 2000, 200], [MAX_RESPONSE_HEADER_NAMES, 0, 502], [20000, 0, 502]] as const) {
    const g = guest((s) => s.write(enc(head(n, cookies))));
    const c = counter();
    try {
      const t0 = performance.now();
      const res = await inner(g.port, c);
      expect(res.status).toBe(want);
      expect(performance.now() - t0).toBeLessThan(1000);
      if (want === 200) { expect(await res.text()).toBe('ok'); expect(res.headers.getSetCookie().length).toBe(cookies); }
    } finally { g.stop(); }
  }
});

test('one header name repeated past 1024 lines fails fast too (Bun joins the values quadratically)', async () => {
  // Before: no line cap; 175,000 "x: v" lines (inside the 1 MiB head) cost 1.3 s of event loop on Bun 1.4.2.
  const head = (lines: number) => 'HTTP/1.1 200 OK\r\n' + 'x: v\r\n'.repeat(lines) + 'content-length: 2\r\n\r\nok';
  for (const [n, want] of [[MAX_RESPONSE_HEADER_LINES - 1, 200], [MAX_RESPONSE_HEADER_LINES, 502], [5000, 502]] as const) {
    const g = guest((s) => s.write(enc(head(n))));
    const c = counter();
    try {
      const t0 = performance.now();
      const res = await inner(g.port, c);
      expect(res.status).toBe(want);
      expect(performance.now() - t0).toBeLessThan(1000);
    } finally { g.stop(); }
  }
});

// Bun.serve prints a streamed body's error itself; an Error prints a source excerpt (nine log lines).
test('a response body is aborted with one tagged line naming the upstream', () => {
  for (const r of [new Error('upstream-truncated-chunked-body'), 'upstream socket\nclosed']) {
    const line = bodyAbortReason('edge', r, '10.0.0.7:8080');
    expect(line).not.toContain('\n');
    expect(line).toMatch(/^\[edge\] response body aborted: upstream.* \(upstream 10\.0\.0\.7:8080\)$/);
  }
});
