// A RAW TCP EXPOSURE, END TO END THROUGH REAL SOCKETS: a client connects to
// the control plane's public port (tcpIngress.ts), the bytes cross a WebSocket
// to a host edge built from the edge's own modules (wsProxy.ts + tcpTunnel.ts),
// and reach a TCP echo server standing in for the guest. Only the route lookup
// is injected; every hop below it is the production code.
import { test, expect, afterEach, spyOn } from 'bun:test';
import { promises as files, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server, Socket, TCPSocketListener } from 'bun';
import { edgeLegDiagnostics } from './edgeTls';
import { createTcpIngress, TCP_EXPOSURE_JSONPATH, type TcpBinding } from './tcpIngress';
import { PgDialect } from 'drizzle-orm/pg-core';
import { exposeReqSchema, pickTcpPublicPort, tcpPublicPortRange, tcpAllocationState } from './tcpExpose';
import { CP_TLS_NAME, loadOrMakeIdentity } from '../../edge/src/cpTls';
import { makeWsProxyHandlers } from '../../edge/src/wsProxy';
import { createWsBudget, type WsBudget } from '../../edge/src/wsBudget';
import { makeTcpClaimVerifier, prepareTcpTunnel, isTcpExposure, isTcpTunnelRequest, proxyV1Line, trustedProxyV1Line, type TcpClaim } from '../../edge/src/tcpTunnel';
import { acceptFor } from '../../edge/src/guestWebSocket';
import { ENDING_MAX_EACH, endsWaiting, undelivered } from '../../edge/src/endSocket';
import { ciReceiveBuffer, slowLinkSendBuffer } from '../../edge/src/receiveBuffer.fixture';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) try { cleanups.pop()!(); } catch {} });

/** An echo server that honours short writes — `s.write(b)` alone drops the tail. */
function echoGuest(): TCPSocketListener<{ q: Uint8Array[] }> {
  const flush = (s: any) => { const q: Uint8Array[] = s.data.q; while (q.length) { const n = s.write(q[0]); if (n < q[0]!.byteLength) { q[0] = q[0]!.subarray(Math.max(n, 0)); return; } q.shift(); } };
  const g = Bun.listen<{ q: Uint8Array[] }>({ hostname: '127.0.0.1', port: 0, socket: {
    open(s) { s.data = { q: [] }; },
    data(s, b) { s.data.q.push(b.slice()); flush(s); },
    drain(s) { flush(s); },
  } });
  cleanups.push(() => g.stop(true));
  return g;
}

/** A host edge reduced to its TCP-tunnel branch (apps/edge/src/server.ts).
 *  `requireClaim`: the edge's key under EDGE_TCP_REQUIRE_CLAIM=1 — a tunnel
 *  without a valid single-use claim is refused, as server.ts refuses it.
 *  `seen` records each tunnel's headers and claim verdict. `opening`: what it
 *  waits for before it answers, once the guest accepted. */
function edge(guestPort: number, opts: { opening?: () => Promise<void>; budget?: WsBudget; proxyProtocol?: boolean; verifyWith?: string; requireClaim?: string; seen?: Array<{ headers: Record<string, string>; claim: TcpClaim }> } = {}): Server<any> {
  const verifyClaim = opts.requireClaim !== undefined ? makeTcpClaimVerifier(opts.requireClaim) : null;
  const srv = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req: Request, s: any) {
      if (!isTcpTunnelRequest(req.headers)) return new Response('not a tunnel', { status: 400 });
      let claim: TcpClaim | undefined;
      if (verifyClaim) {
        claim = await verifyClaim(req.headers, req.headers.get('host') ?? '');
        opts.seen?.push({ headers: Object.fromEntries(req.headers), claim });
        if (!claim.ok) return new Response(`tcp-claim-${claim.reason}`, { status: 404 });
      }
      // verifyWith: what the real edge does (server.ts) — believe the pair only when the CP signed it.
      const key = opts.verifyWith ?? opts.requireClaim;
      const proxyLine = !opts.proxyProtocol ? undefined
        : key !== undefined ? await trustedProxyV1Line(req.headers, req.headers.get('host') ?? '', key, { claim })
        : proxyV1Line(req.headers.get('x-pt-client'), req.headers.get('x-pt-dst'));
      const prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guestPort }, { proxyLine, budget: opts.budget }).catch(() => null);
      if (!prepared) return new Response('guest down', { status: 502 });
      await opts.opening?.();
      if (!s.upgrade(req, { data: { upstreamUrl: 'tcp://guest', upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0, prepared } })) prepared.close(1011, 'client upgrade failed');
      return undefined as any;
    },
    websocket: makeWsProxyHandlers({ pendingBufferBytes: 4 << 20, log: () => {} }) as any,
  } as any);
  cleanups.push(() => srv.stop(true));
  return srv;
}

let lastPort = Math.floor(Math.random() * 10_000);
/** Not one of those that the kernel gives to a listener without a port: the next guest or edge of a test could get it, before the
 *  control plane listens there. */
async function freePort(): Promise<number> {
  for (;;) {
    const port = 20_000 + ++lastPort % 10_000;
    try { Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } }).stop(true); return port; } catch {}
  }
}

function ingress(bindings: TcpBinding[], edgeUrl: string | null, maxConnsPerPort?: number, maxConnsPerIp?: number, proxyClaimSecret?: string, more: Partial<Parameters<typeof createTcpIngress>[0]> = {}) {
  const ing = createTcpIngress({
    hostname: '127.0.0.1',
    maxConnsPerPort, maxConnsPerIp, proxyClaimSecret,
    listBindings: async () => bindings,
    resolve: async (sbxId) => edgeUrl
      ? { ok: true, url: edgeUrl, headers: { 'x-pt-tcp': '1' }, sbxId, orgId: 'org_t', userId: null, internalOrg: false }
      : { ok: false, reason: 'port-not-tcp' },
    log: () => {},
    ...more,
  });
  cleanups.push(() => ing.stop());
  return ing;
}

test('a socket missing an endpoint closes before admission or routing', async () => {
  const publicPort = await freePort();
  let resolutions = 0;
  const ing = createTcpIngress({
    hostname: '127.0.0.1', log: () => {},
    listBindings: async () => [{ sbxId: 'sbx_a', port: 25565, publicPort }],
    resolve: async () => { resolutions++; return { ok: false, reason: 'port-not-tcp' }; },
  });
  cleanups.push(() => ing.stop());
  const listen = spyOn(Bun, 'listen');
  try {
    await ing.refresh();
    const { open } = listen.mock.calls[0]![0].socket;
    for (const missing of ['remoteAddress', 'localAddress']) {
      let ended = false;
      const socket = {
        remoteAddress: '127.0.0.1', remotePort: 54321, localAddress: '127.0.0.1', localPort: publicPort,
        [missing]: undefined, pause() {}, end() { ended = true; },
      };
      open!(socket as any);
      expect(ended).toBe(true);
      expect(ing.stats().connections).toBe(0);
    }
    expect(resolutions).toBe(0);
  } finally { listen.mockRestore(); }
});

/** Connect, send `payload`, collect until `want` bytes or the socket closes. */
function roundTrip(port: number, payload: Uint8Array, want = payload.byteLength, timeoutMs = 15_000): Promise<{ got: Uint8Array; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []; let n = 0; let done = false;
    const finish = (closed: boolean) => {
      if (done) return; done = true;
      const got = new Uint8Array(n); let o = 0; for (const c of chunks) { got.set(c, o); o += c.byteLength; }
      resolve({ got, closed });
    };
    setTimeout(() => (done ? null : reject(new Error(`timeout after ${n}/${want} bytes`))), timeoutMs);
    let off = 0;
    Bun.connect({
      hostname: '127.0.0.1', port,
      socket: {
        open(s) { off = s.write(payload); },
        drain(s) { if (off < payload.byteLength) off += s.write(payload.subarray(off)); },
        data(s, b) { chunks.push(b.slice()); n += b.byteLength; if (n >= want) { finish(false); s.end(); } },
        close() { finish(true); },
      },
    }).catch(reject);
  });
}

test('bytes cross client → CP public port → edge WebSocket → guest and back', async () => {
  const guest = echoGuest();
  const e = edge(guest.port);
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 25565, publicPort }], `ws://127.0.0.1:${e.port}/`);
  await ing.refresh();
  const { got } = await roundTrip(publicPort, new TextEncoder().encode('\x10\x00hello minecraft'));
  expect(new TextDecoder().decode(got)).toBe('\x10\x00hello minecraft');
  expect(ing.stats().listeners).toBe(1);
});

test('32 MiB survives both hops intact under backpressure', async () => {
  const guest = echoGuest();
  const e = edge(guest.port);
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 22, publicPort }], `ws://127.0.0.1:${e.port}/`);
  await ing.refresh();
  const payload = new Uint8Array(32 << 20);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + (i >> 11)) & 0xff;
  const { got } = await roundTrip(publicPort, payload, payload.byteLength, 60_000);
  expect(got.byteLength).toBe(payload.byteLength);
  expect(Bun.hash(got)).toBe(Bun.hash(payload));
}, 70_000);

test('a player that stops reading pauses the chain back to the guest: the CP holds about a megabyte, not 16 MiB, nothing is dropped, and every byte arrives once it reads again', async () => {
  // Before: the CP's edge leg was Bun's WebSocket client, which cannot be paused,
  // so a player that stopped reading had up to 16 MiB queued on the CP per
  // connection (256 per port: 4 GiB of a 7G control plane) and was then cut off.
  let total = 512 << 20;
  let written = 0;
  const flood = Bun.listen<{ off: number }>({ hostname: '127.0.0.1', port: 0, socket: {
    open(s) { s.data = { off: 0 }; pump(s); }, drain(s) { pump(s); }, data() {},
  } });
  const chunk = new Uint8Array(1 << 20).map((_, i) => i & 0xff);
  function pump(s: any) {
    while (s.data.off < total) {
      const n = s.write(chunk.subarray(s.data.off % chunk.byteLength));
      if (n <= 0) return;
      s.data.off += n; written = s.data.off;
    }
  }
  cleanups.push(() => flood.stop(true));
  const e = edge(flood.port);
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_slow', port: 25565, publicPort }], `ws://127.0.0.1:${e.port}/`);
  await ing.refresh();
  let got = 0, closed = false, paused = false;
  let player: any;
  await new Promise<void>((resolve) => {
    Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: {
      open(s) { player = s; resolve(); },
      data(s, b) { got += b.byteLength; if (!paused && got > (1 << 20)) { paused = true; s.pause(); } },
      close() { closed = true; },
    } });
  });
  const until = async (done: () => boolean) => { for (const end = Date.now() + 30_000; !done() && !closed && Date.now() < end;) await Bun.sleep(20); };
  // The guest sends until it is held back: for a second it cannot send a byte. How much that takes is up to the machine.
  // Linux lets each socket along the way grow, and together they have held 45 to 98 MiB.
  let still = 0, seen = 0;
  await until(() => { still = paused && written === seen ? still + 1 : 0; seen = written; return still === 50; });
  expect({ paused, closed, held: still === 50 && written < total }).toEqual({ paused: true, closed: false, held: true });
  // The player reads again: all of that arrives, and what the guest sends once it can.
  total = (Math.floor(written / chunk.byteLength) + 4) * chunk.byteLength;
  player.resume();
  await until(() => got >= total);
  expect({ got, closed }).toEqual({ got: total, closed: false });
  player.end();
}, 70_000);

test('what waits here for a player holds no more than twice its size, however large the message was that it came in. The edge is read again once nothing waits', async () => {
  const size = 8 << 20, e = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(r, s) { s.upgrade(r); return undefined as any; }, websocket: { open(ws) { ws.send(new Uint8Array(size)); ws.send(new Uint8Array(100)); }, message() {} } });
  cleanups.push(() => e.stop(true));
  const publicPort = await freePort(), listen = spyOn(Bun, 'listen');
  cleanups.push(() => listen.mockRestore());
  await ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${e.port}/`).refresh();
  const { open, drain } = listen.mock.calls[0]![0].socket as any;
  let room = 0;
  const player = {
    remoteAddress: '127.0.0.1', remotePort: 54321, localAddress: '127.0.0.1', localPort: publicPort, data: undefined as any,
    pause() {}, resume() {}, end() {}, terminate() {}, write(b: Uint8Array) { const n = Math.min(b.byteLength, room); room -= n; return n; },
  };
  open(player);
  await until('all of it waits', () => player.data?.queued === size);
  room = size - 10;
  drain(player);
  const buffers = new Set(player.data.queue.map((b: Uint8Array) => b.buffer)) as Set<ArrayBuffer>;
  expect(player.data.queued).toBe(10);
  expect([...buffers].reduce((n, b) => n + b.byteLength, 0)).toBeLessThanOrEqual(20);
  await Bun.sleep(100);
  expect(player.data.queued).toBe(10);
  room = 10;
  drain(player);
  await until('the next message is here', () => player.data.queued === 100);
});

test('a refused route closes the client without a byte', async () => {
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 25565, publicPort }], null);
  await ing.refresh();
  const r = await roundTrip(publicPort, new TextEncoder().encode('x'), 1);
  expect(r).toEqual({ got: new Uint8Array(0), closed: true });
});

test('a guest that is not listening closes the client', async () => {
  const e = edge(await freePort());
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 25565, publicPort }], `ws://127.0.0.1:${e.port}/`);
  await ing.refresh();
  const r = await roundTrip(publicPort, new TextEncoder().encode('x'), 1);
  expect(r.closed).toBe(true);
});

test('unexposing closes the listener and every connection on it', async () => {
  const guest = echoGuest();
  const e = edge(guest.port);
  const publicPort = await freePort();
  const bindings: TcpBinding[] = [{ sbxId: 'sbx_a', port: 25565, publicPort }];
  const ing = ingress(bindings, `ws://127.0.0.1:${e.port}/`);
  await ing.refresh();
  // Hold a live connection open, then remove the exposure.
  const held = roundTrip(publicPort, new TextEncoder().encode('ping'), 1 << 20);
  await Bun.sleep(200);
  expect(ing.stats().connections).toBe(1);
  bindings.length = 0;
  await ing.refresh();
  expect((await held).closed).toBe(true);
  expect(ing.stats()).toEqual({ listeners: 0, connections: 0 });
  await expect(Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: { data() {} } })).rejects.toThrow();
});

test('a second process binds the same public port (blue-green swap)', async () => {
  const guest = echoGuest();
  const e = edge(guest.port);
  const publicPort = await freePort();
  const blue = ingress([{ sbxId: 'sbx_a', port: 25565, publicPort }], `ws://127.0.0.1:${e.port}/`);
  const green = ingress([{ sbxId: 'sbx_a', port: 25565, publicPort }], `ws://127.0.0.1:${e.port}/`);
  await blue.refresh(); await green.refresh();
  expect([blue.stats().listeners, green.stats().listeners]).toEqual([1, 1]);
  blue.stop();
  const { got } = await roundTrip(publicPort, new TextEncoder().encode('after swap'));
  expect(new TextDecoder().decode(got)).toBe('after swap');
});

test('the edge tunnels only to tcp exposures, and only when asked', () => {
  expect(isTcpExposure({ '25565': { public: true, protocol: 'tcp' } }, 25565)).toBe(true);
  expect(isTcpExposure({ '8080': { public: true } }, 8080)).toBe(false);
  expect(isTcpExposure({}, 22)).toBe(false);
  expect(isTcpTunnelRequest(new Headers({ 'x-pt-tcp': '1', upgrade: 'websocket' }))).toBe(true);
  expect(isTcpTunnelRequest(new Headers({ upgrade: 'websocket' }))).toBe(false);
  expect(isTcpTunnelRequest(new Headers({ 'x-pt-tcp': '1' }))).toBe(false);
});

test('a tcp exposure is public; asking for a private one is refused', () => {
  expect(exposeReqSchema.parse({ port: 25565, protocol: 'tcp' })).toEqual({ port: 25565, protocol: 'tcp' });
  expect(exposeReqSchema.parse({ port: 8080 })).toEqual({ port: 8080, protocol: 'http' });
  expect(exposeReqSchema.safeParse({ port: 25565, protocol: 'tcp', public: false }).success).toBe(false);
  expect(exposeReqSchema.safeParse({ port: 25565, protocol: 'udp' }).success).toBe(false);
  expect(exposeReqSchema.parse({ port: 25565, protocol: 'tcp', proxy_protocol: true }).proxy_protocol).toBe(true);
  expect(exposeReqSchema.safeParse({ port: 8080, proxy_protocol: true }).success).toBe(false);
});

test('public ports come from PT_TCP_PORT_RANGE, lowest free first', () => {
  expect(tcpPublicPortRange(undefined)).toEqual({ min: 20000, max: 29999 });
  expect(tcpPublicPortRange('30000-30002')).toEqual({ min: 30000, max: 30002 });
  expect(() => tcpPublicPortRange('80-90')).toThrow();
  expect(() => tcpPublicPortRange('5-x')).toThrow();
  expect(tcpPublicPortRange('')).toEqual({ min: 20000, max: 29999 });
  const r = { min: 30000, max: 30002 };
  expect(pickTcpPublicPort(r, new Set(), () => 0)).toBe(30000);
  expect(pickTcpPublicPort(r, new Set(), () => 0.99)).toBe(30002);
  // Random start, then wraps: every free port is reachable from any start.
  expect(pickTcpPublicPort(r, new Set([30002, 30000]), () => 0.99)).toBe(30001);
  expect(pickTcpPublicPort(r, new Set([30000, 30001, 30002]))).toBeNull();
  const picks = new Set(Array.from({ length: 200 }, () => pickTcpPublicPort({ min: 20000, max: 29999 }, new Set())));
  expect(picks.size).toBeGreaterThan(150); // not lowest-first: a freed port is not handed straight back
});

/** A guest that writes its answer the moment a client connects, then closes. Several answers: one per connection, in turn. */
const burstGuest = (...answers: Uint8Array[]) => answeringGuest(0, ...answers);
/** The same, once it has a request of that size. */
function answeringGuest(request: number, ...answers: Uint8Array[]) {
  let n = 0;
  const send = (s: Socket<{ bytes: Uint8Array; asks: number }>) => { s.data.bytes = s.data.bytes.subarray(Math.max(0, s.write(s.data.bytes))); if (!s.data.bytes.byteLength) s.end(); };
  const g = Bun.listen<{ bytes: Uint8Array; asks: number }>({ hostname: '127.0.0.1', port: 0, socket: {
    open(s) { s.data = { bytes: answers[n++ % answers.length]!, asks: request }; if (!request) send(s); },
    data(s, b) { if (s.data.asks > 0 && (s.data.asks -= b.byteLength) <= 0) send(s); },
    drain(s) { if (s.data.asks <= 0) send(s); },
  } });
  cleanups.push(() => g.stop(true));
  return g;
}

/** A guest that counts what it receives until the client side closes. It reads
 *  nothing for the first `start` ms, or until that is done: bytes queue at the edge. */
function sinkGuest(start: number | Promise<void> = 0) {
  const got = { bytes: 0, chunks: [] as Uint8Array[], closed: false, end: '', first: '' };
  const g = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
    open(s) { if (start) { s.pause(); void (typeof start === 'number' ? Bun.sleep(start) : start).then(() => s.resume()); } },
    data(_s, b) { if (!got.first) got.first = new TextDecoder().decode(b.slice(0, 80)); got.chunks.push(b.slice()); got.bytes += b.byteLength; },
    close(_s, err: any) { got.closed = true; got.end = err ? err.code : 'normal end'; },
  } });
  cleanups.push(() => g.stop(true));
  return { g, got };
}

const pattern = (n: number) => { const u = new Uint8Array(n); for (let i = 0; i < n; i++) u[i] = (i * 7 + (i >> 9)) & 0xff; return u; };
const concat = (cs: Uint8Array[]) => { const n = cs.reduce((a, c) => a + c.byteLength, 0); const u = new Uint8Array(n); let o = 0; for (const c of cs) { u.set(c, o); o += c.byteLength; } return u; };
async function until(what: string, cond: () => boolean, ms = 5000) {
  for (const end = Date.now() + ms; !cond(); await Bun.sleep(5)) if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
}

// The client has the CI machines' receive buffer here, so that the end is not simply with its kernel already. It reads
// nothing at first: at one or two of these sizes the CP itself still has the last bytes when the guest's close arrives.
test('a guest that writes its answer and closes at once: a client that answers still receives every byte, then EOF', async () => {
  const body = pattern(8 << 20), sizes = [2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 8].map((mib) => mib * (1 << 20));
  const e = edge(burstGuest(...sizes.map((n) => body.subarray(0, n))).port);
  const publicPort = await freePort();
  await ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${e.port}/`).refresh();
  const seen = await Promise.all(sizes.map(async () => {
    const cs: Uint8Array[] = [];
    const end = await new Promise<string>((resolve, reject) => {
      Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: {
        open(s) { ciReceiveBuffer(s); s.pause(); setTimeout(() => s.resume(), 500); },
        data(s, b) { cs.push(b.slice()); s.write('ok'); },
        close(_s, err: any) { resolve(err ? err.code : 'normal end'); },
      } }).catch(reject);
    });
    const got = concat(cs);
    return { bytes: got.byteLength, right: Bun.hash(got) === Bun.hash(body.subarray(0, got.byteLength)), end };
  }));
  expect(seen.sort((a, b) => a.bytes - b.bytes)).toEqual(sizes.map((bytes) => ({ bytes, right: true, end: 'normal end' })));
}, 40_000);

test('a client that has not read the end of a download yet holds no place on the port, and gets all of it', async () => {
  await until('nothing waits from the tests before', () => endsWaiting() === 0);
  const body = pattern(1 << 20), e = edge(burstGuest(body).port);
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${e.port}/`);
  await ing.refresh();
  const cs: Uint8Array[] = []; let end = '';
  const client = await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: {
    open(s) { s.pause(); }, data(_s, b) { cs.push(b.slice()); }, close(_s, err: any) { end = err ? err.code : 'normal end'; },
  } });
  await until('the end waits for the client', () => endsWaiting() > 0);
  expect([ing.stats().connections, cs.length]).toEqual([0, 0]);
  client.resume();
  await until('the client sees an end', () => end !== '');
  expect([Bun.hash(concat(cs)), end]).toEqual([Bun.hash(body), 'normal end']);
  await until('the wait is over because the client closed', () => endsWaiting() === 0, 3000);
}, 20_000);

test.skipIf(process.platform !== 'linux')('players on two ports of a sandbox share its places among those that wait for their end', async () => {
  const e = edge(burstGuest(pattern(1000)).port), ports = [await freePort(), await freePort()];
  await ingress(ports.map((publicPort) => ({ sbxId: 'sbx_a', port: 80, publicPort })), `ws://127.0.0.1:${e.port}/`, 1000, 1000).refresh();
  let over = 0;
  const players = await Promise.all(Array.from({ length: ENDING_MAX_EACH + 20 }, (_, i) => Bun.connect({
    hostname: '127.0.0.1', port: ports[i % 2]!, allowHalfOpen: true, socket: { data() {}, end() { over++; } },
  })));
  cleanups.push(() => players.forEach((p) => p.terminate()));
  await until('every player has seen the end', () => over === players.length);
  // Fewer once the leg to the edge waits as well (guestWebSocket.ts): it takes a place of its sandbox until the edge has closed.
  expect(endsWaiting()).toBeLessThanOrEqual(ENDING_MAX_EACH);
  expect(endsWaiting()).toBeGreaterThanOrEqual(ENDING_MAX_EACH / 2);
}, 20_000);

for (const [who, reads, wait, then] of [
  ['takes its answer', true, 3_000, 'reset as soon as it has that'],
  ['does not take its answer', false, 24_000, 'not read at full speed, and let go after the wait'],
] as const) test(`a client that sends for ever and ${who} holds no place on the port, and is ${then}`, async () => {
  const flood = new Uint8Array(1 << 20), publicPort = await freePort();
  // A stub that sends all of its answer. A guest that closes is reset by the flood, now and then with a part of that not sent yet.
  const ing = ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], abruptEdge(pattern(1 << 20), 50).url);
  await ing.refresh();
  let sent = 0, gone = false;
  const pour = (s: any) => { for (let n = 1; n > 0;) { n = s.write(flood); sent += Math.max(n, 0); } };
  await Bun.connect({ hostname: '127.0.0.1', port: publicPort, allowHalfOpen: true, socket: {
    open(s) { ciReceiveBuffer(s); if (!reads) s.pause(); pour(s); }, data() {}, end() {}, drain: pour, close() { gone = true; },
  } });
  await until('its place is free', () => ing.stats().connections === 0);
  const t0 = performance.now(), before = sent;
  await until('the client is let go', () => gone, wait);
  if (!reads) expect((sent - before) / (performance.now() - t0)).toBeLessThan(100_000);   // bytes per ms
}, 30_000);

test('the player sees a normal end only when the guest closed; an edge that lost bytes, or died, is a reset behind all that had come', async () => {
  const seen: unknown[] = [];
  for (const end of [(ws: any) => ws.close(1000, 'guest closed'), (ws: any) => ws.close(1011, 'client not reading'), (ws: any) => ws.terminate()]) {
    const e = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(r, s) { s.upgrade(r); return undefined as any; }, websocket: { open(ws) { ws.send(new Uint8Array(3)); setTimeout(end, 50, ws); }, message() {} } });
    cleanups.push(() => e.stop(true));
    const publicPort = await freePort();
    await ingress([{ sbxId: 'sbx_a', port: 25565, publicPort }], `ws://127.0.0.1:${e.port}/`).refresh();
    seen.push(await new Promise((resolve, reject) => {
      let got = 0;
      Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: { data(_s, b) { got += b.byteLength; }, close(_s, err: any) { resolve([got, err ? err.code : 'normal end']); } } }).catch(reject);
    }));
  }
  expect(seen).toEqual([[3, 'normal end'], [3, 'ECONNRESET'], [3, 'ECONNRESET']]);
}, 40_000);   // where the kernel has no table of what is left, each reset takes 15 s

// A deploy replaces the control plane, and the kernel closes what it still has open. That must not look like a complete stream.
test.skipIf(process.platform !== 'linux')('the control plane is replaced: a download that still runs ends in a reset, and so do a quiet connection and an upload that nobody takes any more. A download that is over and only not read yet arrives whole', async () => {
  const body = pattern(1 << 20), publicPort = await freePort(), told: Record<string, number> = {};
  const more = (ws: any) => { while (ws.data.what === 'runs' && ws.send(body) > 0); };   // until it is held back
  const e = Bun.serve<{ what: string }>({ hostname: '127.0.0.1', port: 0, fetch(r, s) { s.upgrade(r, { data: { what: '' } }); return undefined as any; }, websocket: {
    message(ws, m) { ws.data.what ||= String(m); ws.send(new Uint8Array(3)); more(ws); if (/over|uploads/.test(ws.data.what)) { ws.send(body); ws.close(1000, 'guest closed'); } },
    drain: more, close(ws, code) { told[ws.data.what] = code; },
  } });
  cleanups.push(() => e.stop(true));
  const cp = Bun.spawn([process.execPath, '-e', `
    import { startTcpIngress } from './tcpIngress';
    process.on('SIGTERM', () => process.exit(0));
    startTcpIngress({ hostname: '127.0.0.1', reserve: undefined, listBindings: async () => [{ sbxId: 'sbx_a', port: 80, publicPort: ${publicPort} }],
      resolve: async (sbxId) => ({ ok: true, url: 'ws://127.0.0.1:${e.port}/', headers: { 'x-pt-tcp': '1' }, sbxId, orgId: 'org_t', userId: null, internalOrg: false }) });
  `], { cwd: import.meta.dir, stdout: 'pipe', stderr: 'inherit' });
  cleanups.push(() => cp.kill(9));
  const out = cp.stdout.getReader();
  for (let log = ''; !log.includes(`listening :${publicPort}`);) { const { value, done } = await out.read(); if (done) throw new Error(`it has not started: ${log}`); log += Buffer.from(value); }
  let gone = false;   // until then each player stops after its first bytes
  const players = await Promise.all(['runs', 'is quiet', 'is over', 'uploads'].map(async (what) => {
    const cs: Uint8Array[] = [], saw = { what, end: '', cs };
    const socket = await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: {
      open(s) { ciReceiveBuffer(s); s.write(what); }, data(s, b) { cs.push(b.slice()); if (!gone) s.pause(); }, close(_s, err: any) { saw.end = err ? err.code : 'normal end'; },
    } });
    return Object.assign(saw, { socket });
  }));
  /** Its connection in the control plane. State 4: its end is with the kernel, behind what the player has no room for. */
  const there = ({ socket }: (typeof players)[number]) => {
    const row = ['tcp', 'tcp6'].flatMap((t) => readFileSync(`/proc/net/${t}`, 'latin1').split('\n')).find((r) => { const [, at, from] = /:(\w+) \w+:(\w+) /.exec(r) ?? []; return parseInt(at!, 16) === publicPort && parseInt(from!, 16) === socket.localPort; });
    const [, state, unread] = /:\w+ \w+:\w+ (\w+) \w+:(\w+) /.exec(row ?? '') ?? [];
    return { state: Number(state), unread: parseInt(unread!, 16) };
  };
  await until('all have begun and one is over', () => players.every((p) => p.cs.length) && there(players[2]!).state === 4);
  let left = 1 << 20;
  await until('the control plane has read an upload for nobody', () => { if (left) left -= Math.max(0, players[3]!.socket.write(new Uint8Array(left))); return !left && !there(players[3]!).unread; });
  await Bun.sleep(100);
  cp.kill('SIGTERM');
  expect(await cp.exited).toBe(0);
  gone = true;
  for (const { socket } of players) socket.resume();
  await until('every player sees an end', () => players.every((p) => p.end !== ''));
  expect(players.map((p) => p.end)).toEqual(['ECONNRESET', 'ECONNRESET', 'normal end', 'ECONNRESET']);
  expect(Bun.hash(concat(players[2]!.cs))).toBe(Bun.hash(concat([new Uint8Array(3), body])));
  await until('the edge has heard of all', () => Object.keys(told).length === 4);
  expect(told).toEqual({ runs: 1011, 'is quiet': 1011, 'is over': 1000, uploads: 1000 });
}, 30_000);

for (const [size, lateMs] of [[8 << 20, 0], [8 << 20, 1500], [3, 1500]] as const) test(`a client that writes ${size} bytes and closes at once: the guest still receives every byte${lateMs ? ', also when the edge took its time to answer' : ''}`, async () => {
  const body = pattern(size);
  const { g, got } = sinkGuest(1000);
  const e = edge(g.port, { opening: () => Bun.sleep(lateMs) });
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 5432, publicPort }], `ws://127.0.0.1:${e.port}/`);
  await ing.refresh();
  await new Promise<void>((resolve, reject) => {
    let off = 0;
    Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: {
      open(s) { off = s.write(body); if (off >= body.byteLength) { s.end(); resolve(); } },
      drain(s) { off += s.write(body.subarray(off)); if (off >= body.byteLength) { s.end(); resolve(); } },
      data() {},
    } }).catch(reject);
  });
  for (let i = 0; i < 300 && !(got.closed && got.bytes >= body.byteLength); i++) await Bun.sleep(50);
  expect(got.bytes).toBe(body.byteLength);
  expect(Bun.hash(concat(got.chunks))).toBe(Bun.hash(body));
  expect(got.end).toBe('normal end');
  expect(got.closed).toBe(true);
}, 40_000);

test('an upload that is cut off reaches the guest as a reset; only one the player finished ends normally', async () => {
  const upload = pattern(12 << 20);
  // Cut off once the edge holds bytes the guest has not taken, or while the tunnel still opens. The guest reads only after that.
  const cutOff = async (cut: (player: any, unexpose: () => Promise<void>) => void, whileOpening = false) => {
    const cutDone = Promise.withResolvers<void>(), budget = createWsBudget({ maxBytes: 1 << 30, maxPerSandboxBytes: 1 << 30 });
    const { g, got } = sinkGuest(cutDone.promise);
    let opening = false;
    const e = edge(g.port, { budget, ...(whileOpening && { opening: () => { opening = true; return cutDone.promise; } }) });
    const publicPort = await freePort();
    const bindings: TcpBinding[] = [{ sbxId: 'sbx_a', port: 5432, publicPort }];
    const ing = ingress(bindings, `ws://127.0.0.1:${e.port}/`);
    await ing.refresh();
    let end = '', sent = 0;
    const send = (s: any) => { sent += Math.max(0, s.write(upload.subarray(sent))); };   // on every drain: one write can be too little for the edge to hold any
    const player = await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: {
      open: send, drain: send, data() {}, close(_s, err: any) { end = err ? err.code : 'normal end'; },
    } });
    await (whileOpening ? until('the tunnel is opening', () => opening) : until('the edge holds bytes', () => budget.diagnostics().heldBytes > 0));
    const queued = budget.diagnostics().heldBytes > 0;
    cut(player, () => { bindings.length = 0; return ing.refresh(); });
    await until('the control plane has noticed', () => ing.stats().connections === 0);
    cutDone.resolve();
    await until('both ends have closed', () => got.closed && end !== '');
    return { opening, queued, guest: got.end, player: end };
  };
  const reset = (player: any) => player.terminate();
  expect({
    playerReset: await cutOff(reset),
    playerResetWhileTheTunnelOpens: await cutOff(reset, true),
    exposureRemoved: await cutOff((_player, unexpose) => unexpose()),
  }).toMatchObject({
    playerReset: { opening: false, queued: true, guest: 'ECONNRESET' },
    playerResetWhileTheTunnelOpens: { opening: true, queued: false, guest: 'ECONNRESET' },
    exposureRemoved: { queued: true, guest: 'ECONNRESET', player: 'ECONNRESET' },
  });
}, 20_000);

test('while the edge does not answer: a player that leaves is forgotten; what another has said is charged, and when it cannot be delivered that player sees a reset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-ingress-')), { certPem: ca } = await loadOrMakeIdentity(dir);
  let dials = 0;
  const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open() { dials++; }, close() { dials--; }, data() {} } });
  const budget = createWsBudget({ maxBytes: 1 << 20, maxPerSandboxBytes: 5 }), held = () => budget.diagnostics().heldBytes, failed = edgeLegDiagnostics().tlsFailed;
  const publicPort = await freePort();
  const ing = createTcpIngress({
    hostname: '127.0.0.1', budget, log: () => {},
    listBindings: async () => [{ sbxId: 'sbx_a', port: 25565, publicPort }],
    resolve: async (sbxId) => ({ ok: true, url: `wss://127.0.0.1:${silent.port}/`, tls: { ca, serverName: CP_TLS_NAME }, headers: {}, sbxId, orgId: 'org_t', userId: null, internalOrg: false }),
  });
  cleanups.push(() => silent.stop(true), () => ing.stop(), () => rmSync(dir, { recursive: true }));
  await ing.refresh();
  const player = async (says: string, leaves = false) => {
    const me = { end: '' };
    await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: {
      open(s) { s.write(says); if (leaves) s.end(); }, data() {}, close(_s, e: any) { me.end = e ? e.code : 'normal end'; },
    } });
    return me;
  };
  const quiet = await player(''), said = await player('abc');
  await until('what the second player said is charged', () => held() === 3);
  const tooMuch = await player('abc');
  await player('', true);
  await until('the third and the fourth are gone', () => ing.stats().connections === 2 && dials === 2);
  expect([quiet.end, said.end, tooMuch.end, held()]).toEqual(['', '', 'ECONNRESET', 3]);
  silent.stop(true);
  await until('both others see an end', () => !!quiet.end && !!said.end);
  expect([quiet.end, said.end, ing.stats().connections, held()]).toEqual(['normal end', 'ECONNRESET', 0, 0]);
  expect(edgeLegDiagnostics().tlsFailed - failed).toBe(2);   // only the dials that the edge itself has ended
}, 20_000);

test('a player that has sent a lot and is reset while the edge does not answer: nothing of it stays charged', async () => {
  const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } }), publicPort = await freePort();
  const budget = createWsBudget({ maxBytes: 1 << 30, maxPerSandboxBytes: 1 << 30 }), charged: number[] = [];
  const ing = ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${silent.port}/`, undefined, undefined, undefined, { budget: { ...budget, take(key, bytes) { charged.push(bytes); return budget.take(key, bytes); } } });
  cleanups.push(() => silent.stop(true));
  await ing.refresh();
  const block = new Uint8Array(1 << 20), pour = (s: Socket<any>) => { while (s.write(block) > 0); };
  const player = await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: { open: pour, drain: pour, data() {} } });
  await until('some of it is charged', () => charged.length === 1);
  await Bun.sleep(100);   // more has come since
  player.terminate();
  await until('it is gone', () => ing.stats().connections === 0);
  expect([charged.length > 1, budget.diagnostics().heldBytes]).toEqual([true, 0]);   // Bun reads what is left although the socket is paused
});

test('an edge that has answered and reads nothing: the control plane goes on holding the player back', async () => {
  const deaf = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data(s, b) {
    s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(/sec-websocket-key: (\S+)/i.exec(b.toString())![1]!)}\r\n\r\n`);
    s.pause();
  } } });
  const budget = createWsBudget({ maxBytes: 1 << 30, maxPerSandboxBytes: 1 << 30 }), publicPort = await freePort();
  const ing = createTcpIngress({
    hostname: '127.0.0.1', budget, log: () => {},
    listBindings: async () => [{ sbxId: 'sbx_a', port: 25565, publicPort }],
    resolve: async (sbxId) => ({ ok: true, url: `ws://127.0.0.1:${deaf.port}/`, headers: {}, sbxId, orgId: 'org_t', userId: null, internalOrg: false }),
  });
  const block = new Uint8Array(1 << 20), pour = (s: Socket<any>) => { while (s.write(block) > 0); };
  cleanups.push(() => deaf.stop(true), () => ing.stop());
  await ing.refresh();
  const player = await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: { open: pour, drain: pour, data() {} } });
  cleanups.push(() => player.terminate());
  await Bun.sleep(2000);
  const { heldBytes } = budget.diagnostics();
  expect(heldBytes).toBeGreaterThan(1 << 20);
  expect(heldBytes).toBeLessThan(4 << 20);
});

// The kernel tells a reset once, to whoever comes first: to close(), or to our write of what the guest says.
test.skipIf(process.platform !== 'linux')('a player that is reset while its guest talks is a reset for the guest too. One that has finished and closed is not, also if it was still told something', async () => {
  const seen: unknown[] = [];
  for (const goes of ['terminate', 'end'] as const) for (const first of ['the guest', 'the player']) {
    let edgeWs: any, got = 0, code = 0;
    const e = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(r, s) { s.upgrade(r); return undefined as any; }, websocket: {
      open(ws) { edgeWs = ws; }, message(_ws, b) { got += b.length; }, close(_ws, c) { code = c; },
    } });
    cleanups.push(() => e.stop(true));
    const publicPort = await freePort();
    await ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${e.port}/`).refresh();
    const player = await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: { open(s) { s.write('an upload'); }, data() {} } });
    await until('the edge has the upload', () => got === 9);
    await Bun.sleep(20);
    const talks = () => { for (let i = 0; i < 2; i++) edgeWs.send(new Uint8Array(100)); }, leaves = () => { player.write(' and its end'); player[goes](); };
    for (const act of first === 'the guest' ? [talks, leaves] : [leaves, talks]) act();
    await until('the edge sees an end', () => code !== 0);
    seen.push([goes, first, code, ...(goes === 'end' ? [got] : [])]);
  }
  expect(seen).toEqual([['terminate', 'the guest', 1011], ['terminate', 'the player', 1011], ['end', 'the guest', 1000, 21], ['end', 'the player', 1000, 21]]);
});

const ZEROS = new Uint8Array(1 << 20);

/** An edge that sends its answer, what the guest says and the guest's end in one go, `after` ms after the request. `has`: the control
 *  plane has all of it, as it has answered that end. */
function abruptEdge(says: Uint8Array, after = 0) {
  const has = Promise.withResolvers<void>(), length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(says.byteLength));
  const send = (s: any) => { s.data = s.data.subarray(s.write(s.data)); };
  const e = Bun.listen<Buffer>({ hostname: '127.0.0.1', port: 0, socket: { drain: send, data(s, b) {
    const key = /sec-websocket-key: (\S+)/i.exec(b.toString())?.[1];
    if (!key) return has.resolve();
    s.data = Buffer.concat([
      Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(key)}\r\n\r\n`),
      ...(says.byteLength ? [Buffer.from([0x82, 127]), length, says] : []), Buffer.from([0x88, 2, 1000 >> 8, 1000 & 255]),
    ]);
    setTimeout(send, after, s);
  } } });
  cleanups.push(() => e.stop(true));
  return { url: `ws://127.0.0.1:${e.port}/`, has: has.promise };
}

/** From now on each half of the kernel's table of connections comes `ms` late. `fresh`: it says how things are by then, not how they
 *  were when it was asked. */
function lateTable(ms: number, fresh = false) {
  const read = (path: string) => readFileSync(path, 'latin1');
  const late = spyOn(files, 'readFile').mockImplementation((async (path: string) => { const rows = fresh ? '' : read(path); await Bun.sleep(ms); return rows || read(path); }) as unknown as typeof files.readFile);
  cleanups.push(() => late.mockRestore());
}

/** From now on nobody can read that table. */
function noTable() {
  const none = spyOn(files, 'readFile').mockImplementation((async () => { throw new Error('no such file'); }) as unknown as typeof files.readFile);
  cleanups.push(() => none.mockRestore());
}

/** Two clients with a tiny receive buffer. One reads 1 KiB every 25 ms at first: for a second at a time the kernel of the sender has no room for more. */
const SLOW = `
import select, socket, sys, time
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096); s.connect(('127.0.0.1', int(sys.argv[1]))); got = 0
if sys.argv[2] == 'reads':
    while b := s.recv(1024 if got < 100_000 else 1 << 20): got += len(b); time.sleep(.025 if got < 100_000 else 0)
    print(got, 'normal end')
else:
    p = select.poll(); p.register(s, 0); p.poll(); print('reset' if s.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR) else 'closed')
`;
for (const [much, size, table, took = '0.4 s, '] of [
  ['', 1 << 18],
  [', also if so much waits that this end is not even seen', 4 << 20],
  [', also if the kernel takes long to say what is left', 1 << 18, () => lateTable(200)],
  [', also if the kernel does not say what is left', 1 << 18, noTable, '1.2 s, at least '],
  [', also if both is so', 4 << 20, noTable, '1.2 s, at least '],
] as Array<[much: string, size: number, table?: () => void, took?: string]>) {
  test.skipIf(process.platform !== 'linux')(`a client that stops reading is let go after a while when its guest has closed${much}, and the log says so. One that reads slowly gets everything`, async () => {
    table?.();
    const log: string[] = [], publicPort = await freePort(), stalled = () => log.filter((l) => l.includes('took nothing'));
    const ing = ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], abruptEdge(pattern(size)).url, undefined, undefined, undefined, { stalledMs: 400, log: (l) => log.push(l) });
    await ing.refresh();
    slowLinkSendBuffer(publicPort);
    const [reads, takesNothing] = ['reads', 'takes nothing'].map((how) => new Response(Bun.spawn(['python3', '-c', SLOW, String(publicPort), how], { stdout: 'pipe' }).stdout).text());
    expect(await takesNothing).toBe('reset\n');
    expect(stalled()).toEqual([expect.stringMatching(new RegExp(`^\\[tcp-ingress\\] :\\d+ → sbx_a:80 reset a client that took nothing for ${took}\\d{6,7} bytes not delivered$`))]);
    expect(await reads).toBe(`${size} normal end\n`);
    expect([stalled().length, ing.stats().connections]).toEqual([1, 0]);
  }, 20_000);
}

test.skipIf(process.platform !== 'linux')('a client that takes so little at a time that only the kernel knows of it is not let go. Once it takes nothing it is', async () => {
  // It reads nothing at all, but the kernel's table says a little less each time.
  let asked = 0, takes = true;
  const table = spyOn(files, 'readFile').mockImplementation((async (path: string) => {
    if (takes && path.endsWith('tcp')) asked++;
    return readFileSync(path, 'latin1').replace(/^( *\d+: \S+ \S+ \S+ )([0-9A-F]{8})/gm, (_, row, left) => row + Math.max(0, parseInt(left, 16) - 1_000 * asked).toString(16).toUpperCase().padStart(8, '0'));
  }) as unknown as typeof files.readFile);
  cleanups.push(() => table.mockRestore());
  const log: string[] = [], publicPort = await freePort(), stalled = () => log.filter((l) => l.includes('took nothing'));
  const ing = ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], abruptEdge(pattern(1 << 20)).url, undefined, undefined, undefined, { stalledMs: 100, log: (l) => log.push(l) });
  await ing.refresh();
  slowLinkSendBuffer(publicPort);
  await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: { open(s) { ciReceiveBuffer(s); s.pause(); }, data() {} } });
  await until('the kernel was asked ten times', () => asked >= 10 || stalled().length > 0);
  expect([stalled(), ing.stats().connections]).toEqual([[], 1]);
  takes = false;
  await until('it is let go', () => ing.stats().connections === 0);
  expect(stalled()).toEqual([expect.stringMatching(/ took nothing for 0\.1 s, \d+ bytes not delivered$/)]);
});

test('a client that had stopped reading and has taken everything since is not let go, however quiet its connection is', async () => {
  const publicPort = await freePort(), log: string[] = []; let got = 0;
  const ing = ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${edge(echoGuest().port).port}/`, undefined, undefined, undefined, { stalledMs: 800, log: (l) => log.push(l) });
  await ing.refresh();
  slowLinkSendBuffer(publicPort);
  const client = await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: { open(s) { ciReceiveBuffer(s); s.pause(); }, data(_s, b) { got += b.byteLength; } } });
  for (let left = 3 << 20; left; await Bun.sleep(5)) left -= Math.max(0, client.write(ZEROS.subarray(0, Math.min(left, 1 << 20))));
  await Bun.sleep(100);
  client.resume();
  await until('it has all', () => got === 3 << 20);
  await Bun.sleep(2_000);
  client.write('x');
  await until('the guest still answers', () => got === (3 << 20) + 1);
  expect(log.filter((l) => l.includes('took nothing'))).toEqual([]);
});

/** A client that reads nothing and sends nothing for `wait` ms. Then it sends `size` bytes, `piece` of them every 10 ms or as
 *  fast as they are taken, and does not stop when the other side ends. What does it see? */
function uploads(port: number, size: number, { piece = 0, wait = 0 } = {}) {
  return new Promise<{ heard: Uint8Array; end: string }>((resolve, reject) => {
    const heard: Uint8Array[] = []; let left = size, over = false, timer: Timer | undefined;
    const send = (s: any) => {
      do { const n = s.write(ZEROS.subarray(0, Math.min(left, piece || ZEROS.length))); if (n <= 0) return; left -= n; } while (left && !piece);
      if (left) return;
      clearInterval(timer);
      if (over) s.end();
    };
    Bun.connect({ hostname: '127.0.0.1', port, allowHalfOpen: true, socket: {
      open(s) { ciReceiveBuffer(s); s.pause(); setTimeout(() => { s.resume(); if (piece) timer = setInterval(send, 10, s); else send(s); }, wait); },
      drain(s) { if (left < size && !piece) send(s); },
      data(_s, b) { heard.push(b.slice()); },
      end(s) { over = true; if (!left) s.end(); },
      // Bun gives no error if a write was the first to meet the reset. But only a reset closes this socket before it has sent all.
      close(_s, err) { clearInterval(timer); resolve({ heard: concat(heard), end: err || left ? 'reset' : 'normal end' }); },
    } }).catch(reject);
  });
}

const PAGE = 'a page of 20 KiB....'.repeat(1024);

/** Guests that say something when a client connects, take the first piece of its upload, say something to that, and close or crash. */
async function goneEarly(pieces: Array<[speed: string, size: number, piece?: number]>, words: Array<[greets: string, says: string]>) {
  const cases: Array<{ name: string; words: string; publicPort: number; size: number; piece?: number; wait: number }> = [];
  for (const [speed, size, piece] of pieces) for (const crashes of [false, true]) for (const [greets, says] of words) {
    const guest = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
      open(s) { if (greets) s.write(greets); },
      data(s) { if (says) s.write(says); if (crashes) s.terminate(); else s.end(); },
    } });
    cleanups.push(() => guest.stop(true));
    const e = edge(guest.port), publicPort = await freePort();
    await ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${e.port}/`).refresh();
    cases.push({ name: `sent ${speed}, "${(greets + says).slice(0, 20)}", ${crashes ? 'crash' : 'close'}`, words: greets + says, publicPort, size, piece, wait: greets ? 1_200 : 0 });
  }
  return Promise.all(cases.map(async ({ name, words, publicPort, size, ...how }) => {
    const { heard, end } = await uploads(publicPort, size, how);
    return { name, all: new TextDecoder().decode(heard) === words, end };
  }));
}

// Without us, the kernel of a program that is gone answers the rest of an upload with a reset. A normal end would say that the
// program has taken it.
test('a client whose guest closes or crashes in the middle of an upload sees a reset, and before it all that the guest said', async () => {
  const seen = [
    ...await goneEarly([['as fast as it can', 32 << 20], ['slowly', 8 << 20, 64 << 10]], [['', ''], ['', 'too large'], ['hello, ', ''], ['hello, ', 'too large'], ['', PAGE], [PAGE, '']]),
    ...await goneEarly([['in crumbs', 40_000, 100]], [['', ''], ['hello, ', ''], [PAGE, '']]),
    ...await goneEarly([['in crumbs', 15_000, 100]], [['', 'bye'], ['hello, ', 'bye']]),   // no answer is as long as that
  ];
  expect(seen).toEqual(seen.map(({ name }) => ({ name, all: true, end: 'reset' })));
  expect(seen.length).toBe(34);
}, 20_000);

test('a client that still says a little when its guest has said something and closed sees a normal end, but not if the guest has crashed', async () => {
  const seen = await goneEarly([['in crumbs', 9_000, 100]], [['', 'bye'], ['hello, ', 'bye']]);
  expect(seen).toEqual(seen.map(({ name }) => ({ name, all: true, end: name.endsWith('crash') ? 'reset' : 'normal end' })));
}, 20_000);

// As without us. Else an answer that was cut short would look like a whole one.
for (const [how, goes] of Object.entries<(guest: Socket<any>) => void>({ 'crashes in the middle of its answer': (s) => s.terminate(), 'has not read all of the request when it closes': (s) => s.end() })) {
  test.skipIf(process.platform !== 'linux')(`a guest that ${how}: the client gets all that had left the guest, and then a reset`, async () => {
    const seen = [];
    for (const [size, ms] of [[3, 0], [20_000, 0], [1 << 20, 0], [1 << 20, 200]] as const) {
      if (ms) lateTable(ms);
      const answer = pattern(size), publicPort = await freePort(), heard: Uint8Array[] = []; let guest!: Socket<any>, cut = false, saw = '';
      const g = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(s) { guest = s; s.pause(); s.write(answer); }, data() {} } }), e = edge(g.port);
      cleanups.push(() => g.stop(true));
      const ing = ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${e.port}/`);
      await ing.refresh();
      slowLinkSendBuffer(publicPort);   // so most of a long answer waits in the control plane
      const client = await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: {
        open(s) { ciReceiveBuffer(s); s.pause(); s.write('a request'); },
        data(s, b) { heard.push(b.slice()); if (s.write('ok') < 0) cut = true; },   // if that is the first to meet the reset, close() has no error
        close(_s, err) { saw = err || cut ? 'reset' : 'normal end'; },
      } });
      await until('the guest has the request', () => !!guest);
      while (await undelivered(guest) !== 0) await Bun.sleep(5);
      await Bun.sleep(100);
      goes(guest);
      await Bun.sleep(100);
      client.resume();
      await until('the client sees an end', () => saw !== '');
      seen.push([size, ms, Bun.hash(concat(heard)) === Bun.hash(answer), saw]);
    }
    expect(seen).toEqual(seen.map(([size, ms]) => [size, ms, true, 'reset']));
  }, 20_000);
}

// A request of 40,000 bytes, an answer, and what the client still says behind that: is its connection reset?
test('a client that had just sent a lot and says one more word when its guest has closed gets a reset behind the answer, unless that was as long', async () => {
  const cases = [[10, '', false], [10, 'x', true], [20_000, '', false], [20_000, 'x', true], [40_000, 'x', false]] as const;
  const seen = await Promise.all(cases.map(async ([size, word, sees]) => {
    const answer = pattern(size), e = edge(answeringGuest(40_000, answer).port), publicPort = await freePort(), heard: Uint8Array[] = []; let ended = false, reset = false;
    await ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${e.port}/`).refresh();
    const client = await Bun.connect({ hostname: '127.0.0.1', port: publicPort, allowHalfOpen: true, socket: {
      open(s) { s.write(ZEROS.subarray(0, 40_000)); }, data(_s, b) { heard.push(b.slice()); }, end() { ended = true; }, close() { reset = true; },
    } });
    cleanups.push(() => client.terminate());
    await until('it sees an end', () => ended);
    if (word) client.write(word);
    if (sees) await until('it sees a reset', () => reset); else await Bun.sleep(500);
    return [size, word, reset, Bun.hash(concat(heard)) === Bun.hash(answer)];
  }));
  expect(seen).toEqual(cases.map((c) => [...c, true]));
});

test.skipIf(process.platform !== 'linux')('a client that answers while it reads a long answer gets all of it and a normal end, however late the kernel says what is left', async () => {
  lateTable(300, true);   // the client has read everything by then
  const answer = pattern(1 << 20), publicPort = await freePort(), heard: Uint8Array[] = []; let saw = '';
  await ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], abruptEdge(answer).url).refresh();
  slowLinkSendBuffer(publicPort);   // so the last words of the guest wait in the control plane
  await Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: {
    open(s) { ciReceiveBuffer(s); s.pause(); setTimeout(() => s.resume(), 1_200); },   // it was quiet for longer than a second by then
    data(s, b) { heard.push(b.slice()); s.write('ok'); }, close(_s, err) { saw = err ? 'reset' : 'normal end'; },
  } });
  await until('the client sees an end', () => saw !== '');
  expect([Bun.hash(concat(heard)) === Bun.hash(answer), saw]).toEqual([true, 'normal end']);
});

test.skipIf(process.platform !== 'linux')('a client that begins an upload when its guest has closed and it has our end already sees a reset, also if the kernel does not say in time what is left', async () => {
  lateTable(1_000);
  const seen = [];
  for (const words of ['bye', PAGE]) {
    const e = edge(burstGuest(Buffer.from(words)).port), publicPort = await freePort();
    await ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${e.port}/`).refresh();
    const { heard, end } = await uploads(publicPort, 4 << 20, { piece: 64 << 10, wait: 300 });   // that takes 0.6 s
    seen.push([new TextDecoder().decode(heard) === words, end]);
  }
  expect(seen).toEqual([[true, 'reset'], [true, 'reset']]);
}, 20_000);

// As over HTTP, when a server answers before it has read the whole request, and closes.
test('a client that still sends when the guest has answered and closed gets the whole answer: a normal end behind it if that was little, a reset in the middle of an upload', async () => {
  if (process.platform === 'linux') lateTable(0);   // however busy the machine is
  const answer = pattern(4 << 20), e = edge(burstGuest(answer).port), publicPort = await freePort();
  await ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], `ws://127.0.0.1:${e.port}/`).refresh();
  const seen = await Promise.all([48 << 10, 64 << 20].map((size) => uploads(publicPort, size, { wait: 300 })));
  expect(seen.map(({ heard, end }) => [heard.byteLength, Bun.hash(heard) === Bun.hash(answer), end])).toEqual([[4 << 20, true, 'normal end'], [4 << 20, true, 'reset']]);
}, 20_000);

for (const [when, after] of [['', 200], [' that was read before that', 1_200]] as const) {
  test(`the answer of the edge, the words of the guest and its end arrive together, and the client has already sent something${when}`, async () => {
    if (process.platform === 'linux') lateTable(500);   // what the kernel says is not needed to see that a client uploads
    const budget = createWsBudget({ maxBytes: 1 << 30, maxPerSandboxBytes: 1 << 30 }), lots = pattern(1 << 20), cases = [];
    // As much as the guest has said can be an answer to it, and 10 KiB in any case. Of `lots` most still wait in the control plane then.
    for (const [says, size, end] of [['welcome', 10, 'normal end'], ['welcome', 10 << 10, 'normal end'], ['welcome', (10 << 10) + 1, 'reset'], ['welcome', 1 << 20, 'reset'], [PAGE, 20 << 10, 'normal end'], [PAGE, (20 << 10) + 1, 'reset'], ['', 10, 'reset'], [lots, 10, 'normal end']] as const) {
      const words = Buffer.from(says as string), publicPort = await freePort();
      await ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], abruptEdge(words, after).url, undefined, undefined, undefined, { budget }).refresh();
      slowLinkSendBuffer(publicPort);
      cases.push({ publicPort, words, size, end });
    }
    const seen = await Promise.all(cases.map(async ({ publicPort, words, size }) => { const { heard, end } = await uploads(publicPort, size); return [Bun.hash(heard) === Bun.hash(words), end]; }));
    expect(seen).toEqual(cases.map(({ end }) => [true, end]));
    expect(budget.diagnostics().heldBytes).toBe(0);
  }, 20_000);
}

for (const [who, uploading, end] of [['', false, 'normal end'], [' in the middle of an upload', true, 'reset']] as const) {
  test(`a client that ends its side${who} when its guest has closed still gets all that the guest had sent, and a ${end}`, async () => {
    if (process.platform === 'linux') lateTable(0);
    const answer = pattern(1 << 20), e = abruptEdge(answer, 200), publicPort = await freePort();
    const ing = ingress([{ sbxId: 'sbx_a', port: 80, publicPort }], e.url);
    await ing.refresh();
    if (!uploading) slowLinkSendBuffer(publicPort);   // so most of the answer is still in the control plane then, else in its kernel
    const cs: Uint8Array[] = []; let saw = '', left = uploading ? Infinity : 0;
    const send = (s: any) => { while (left) { const n = s.write(ZEROS.subarray(0, left)); if (n <= 0) return; left -= n; } };
    const client = await Bun.connect({ hostname: '127.0.0.1', port: publicPort, allowHalfOpen: true, socket: {
      open(s) { ciReceiveBuffer(s); s.pause(); send(s); }, drain: send,
      data(_s, b) { cs.push(b.slice()); }, end(s) { s.end(); }, close(_s, err) { saw = err ? 'reset' : 'normal end'; },
    } });
    await e.has;
    if (uploading) {
      await until('the guest has closed', () => ing.stats().connections === 0);
      left = 512 << 10;   // so much comes after that for sure
      await until('it has sent all', () => !left);
    }
    await Bun.sleep(50);
    client.shutdown();
    await Bun.sleep(100);   // its end arrives before it reads on
    client.resume();
    await until('the client sees an end', () => saw !== '');
    expect([Bun.hash(concat(cs)) === Bun.hash(answer), saw]).toEqual([true, end]);
  });
}

test('one public port holds at most maxConnsPerPort connections; the next is closed before any lookup', async () => {
  const guest = echoGuest();
  const e = edge(guest.port);
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 25565, publicPort }], `ws://127.0.0.1:${e.port}/`, 2);
  await ing.refresh();
  const a = roundTrip(publicPort, new TextEncoder().encode('a'), 1 << 20);
  const b = roundTrip(publicPort, new TextEncoder().encode('b'), 1 << 20);
  await Bun.sleep(300);
  expect(ing.stats().connections).toBe(2);
  expect(await roundTrip(publicPort, new TextEncoder().encode('c'), 1)).toEqual({ got: new Uint8Array(0), closed: true });
  ing.stop(); for (const x of [a, b]) void x.catch(() => {});
});

test('one client address holds at most maxConnsPerIp connections on a port', async () => {
  const guest = echoGuest();
  const e = edge(guest.port);
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 25565, publicPort }], `ws://127.0.0.1:${e.port}/`, 100, 3);
  await ing.refresh();
  const held = [1, 2, 3].map((i) => roundTrip(publicPort, new TextEncoder().encode(String(i)), 1 << 20));
  await Bun.sleep(300);
  expect(ing.stats().connections).toBe(3);
  expect(await roundTrip(publicPort, new TextEncoder().encode('4'), 1)).toEqual({ got: new Uint8Array(0), closed: true });
  ing.stop(); for (const x of held) void x.catch(() => {});
});

test('proxy_protocol: the guest reads the client address in a PROXY v1 line before any client byte', async () => {
  const { g, got } = sinkGuest();
  const e = edge(g.port, { proxyProtocol: true });
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 25565, publicPort }], `ws://127.0.0.1:${e.port}/`);
  await ing.refresh();
  let clientPort = 0;
  await new Promise<void>((resolve, reject) => Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: {
    open(s) { clientPort = s.localPort; s.write('\x10\x00handshake'); setTimeout(() => { s.end(); resolve(); }, 300); }, data() {},
  } }).catch(reject));
  const text = () => new TextDecoder().decode(concat(got.chunks));
  for (let i = 0; i < 40 && !text().includes('handshake'); i++) await Bun.sleep(25);
  expect(text()).toBe(`PROXY TCP4 127.0.0.1 127.0.0.1 ${clientPort} ${publicPort}\r\n\x10\x00handshake`);
});

test('the PROXY v1 line is exact for v4 and v6, and UNKNOWN for anything malformed', () => {
  expect(proxyV1Line('203.0.113.7 51234', '51.158.243.127 20001')).toBe('PROXY TCP4 203.0.113.7 51.158.243.127 51234 20001\r\n');
  expect(proxyV1Line('2001:db8::1 443', '2001:db8::2 20001')).toBe('PROXY TCP6 2001:db8::1 2001:db8::2 443 20001\r\n');
  expect(proxyV1Line(null, '1.2.3.4 1')).toBe('PROXY UNKNOWN\r\n');
  expect(proxyV1Line('1.2.3.4 1\r\nGET / HTTP/1.1', '1.2.3.4 2')).toBe('PROXY UNKNOWN\r\n');
  expect(proxyV1Line('1.2.3.4 99999', '1.2.3.4 2')).toBe('PROXY UNKNOWN\r\n');
  expect(proxyV1Line('1.2.3.4 1', '2001:db8::2 2')).toBe('PROXY UNKNOWN\r\n');
});

test('the ingress asks the resolver for the public port the connection arrived on', async () => {
  const publicPort = await freePort();
  const asked: unknown[] = [];
  const ing = createTcpIngress({
    hostname: '127.0.0.1', log: () => {},
    listBindings: async () => [{ sbxId: 'sbx_a', port: 25565, publicPort }],
    resolve: async (...args) => { asked.push(args); return { ok: false, reason: 'public-port-moved' }; },
  });
  cleanups.push(() => ing.stop());
  await ing.refresh();
  await roundTrip(publicPort, new TextEncoder().encode('x'), 1);
  expect(asked).toEqual([['sbx_a', 25565, publicPort, '127.0.0.1']]);
});

// LM2: the edge's :80 is internet-reachable, so it believes `x-pt-client` only
// when the CP signed it. Through the real ingress, the CP's signature must
// carry the player's address to the guest — and nothing else may.
function recordingGuest(): { port: number; seen: () => string } {
  let buf = '';
  const g = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
    data(s, b) { buf += new TextDecoder().decode(b); if (buf.includes('<END>')) s.write('ok'); },
  } });
  cleanups.push(() => g.stop(true));
  return { port: g.port, seen: () => buf };
}

test('a CP-signed client address reaches a proxy_protocol guest through the real ingress', async () => {
  const guest = recordingGuest();
  const e = edge(guest.port, { proxyProtocol: true, verifyWith: 'edge-hmac-key' });
  const publicPort = await freePort();
  // Prod-shaped: resolveSandboxTcpUpstream names the sandbox in the Host header,
  // and the claim is bound to exactly that Host.
  const ing = createTcpIngress({
    hostname: '127.0.0.1', proxyClaimSecret: 'edge-hmac-key', listBindings: async () => [{ sbxId: 'sbx_a', port: 25565, publicPort }],
    resolve: async (sbxId) => ({ ok: true, url: `ws://127.0.0.1:${e.port}/`, headers: { host: '25565-a.sbx.example.com', 'x-pt-tcp': '1' }, sbxId, orgId: 'org_t', userId: null, internalOrg: false }),
    log: () => {},
  });
  cleanups.push(() => ing.stop());
  await ing.refresh();
  const { got } = await roundTrip(publicPort, new TextEncoder().encode('hello<END>'), 2);
  expect(new TextDecoder().decode(got)).toBe('ok');
  expect(guest.seen()).toMatch(new RegExp(`^PROXY TCP4 127\\.0\\.0\\.1 127\\.0\\.0\\.1 \\d+ ${publicPort}\r\nhello<END>$`));
});

test('a claim the edge cannot verify gives the guest PROXY UNKNOWN, never the claimed address', async () => {
  const guest = recordingGuest();
  const e = edge(guest.port, { proxyProtocol: true, verifyWith: 'edge-hmac-key' });
  const publicPort = await freePort();
  // Signed with a key the edge does not hold: what an outsider (or a CP on another key) can do.
  const ing = ingress([{ sbxId: 'sbx_a', port: 25565, publicPort }], `ws://127.0.0.1:${e.port}/`, undefined, undefined, 'not-the-edge-key');
  await ing.refresh();
  const { got } = await roundTrip(publicPort, new TextEncoder().encode('hello<END>'), 2);
  expect(new TextDecoder().decode(got)).toBe('ok');
  expect(guest.seen()).toBe('PROXY UNKNOWN\r\nhello<END>');
});

// The tunnel claim: an edge under EDGE_TCP_REQUIRE_CLAIM=1 opens a tunnel only
// for a single-use claim this CP signed (tcpTunnel.ts), so nothing but the
// ingress — its connection caps, its meter — can open one, and a claim read
// off the plain-HTTP CP → edge leg opens nothing a second time.
test('every tunnel the ingress opens carries a claim a claim-requiring edge accepts, and the player address rides on it', async () => {
  const guest = recordingGuest();
  const seen: Array<{ headers: Record<string, string>; claim: TcpClaim }> = [];
  const e = edge(guest.port, { proxyProtocol: true, requireClaim: 'edge-hmac-key', seen });
  const publicPort = await freePort();
  const ing = createTcpIngress({
    hostname: '127.0.0.1', proxyClaimSecret: 'edge-hmac-key', listBindings: async () => [{ sbxId: 'sbx_a', port: 25565, publicPort }],
    resolve: async (sbxId) => ({ ok: true, url: `ws://127.0.0.1:${e.port}/`, headers: { host: '25565-a.sbx.example.com', 'x-pt-tcp': '1' }, sbxId, orgId: 'org_t', userId: null, internalOrg: false }),
    log: () => {},
  });
  cleanups.push(() => ing.stop());
  await ing.refresh();
  const { got } = await roundTrip(publicPort, new TextEncoder().encode('hello<END>'), 2);
  expect(new TextDecoder().decode(got)).toBe('ok');
  expect(guest.seen()).toMatch(new RegExp(`^PROXY TCP4 127\\.0\\.0\\.1 127\\.0\\.0\\.1 \\d+ ${publicPort}\r\nhello<END>$`));
  // A second connection is a second claim, not a replay of the first.
  const echo = echoGuest();
  const e2 = edge(echo.port, { requireClaim: 'edge-hmac-key', seen });
  const publicPort2 = await freePort();
  const ing2 = ingress([{ sbxId: 'sbx_a', port: 22, publicPort: publicPort2 }], `ws://127.0.0.1:${e2.port}/`, undefined, undefined, 'edge-hmac-key');
  await ing2.refresh();
  for (const msg of ['one', 'two']) {
    expect(new TextDecoder().decode((await roundTrip(publicPort2, new TextEncoder().encode(msg))).got)).toBe(msg);
  }
  expect(seen.map((x) => x.claim.ok)).toEqual([true, true, true]);
});

test('the claim the ingress sent opens nothing when replayed straight to the edge', async () => {
  const echo = echoGuest();
  const seen: Array<{ headers: Record<string, string>; claim: TcpClaim }> = [];
  const e = edge(echo.port, { requireClaim: 'edge-hmac-key', seen });
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 22, publicPort }], `ws://127.0.0.1:${e.port}/`, undefined, undefined, 'edge-hmac-key');
  await ing.refresh();
  expect(new TextDecoder().decode((await roundTrip(publicPort, new TextEncoder().encode('first'))).got)).toBe('first');
  expect(seen[0]?.claim.ok).toBe(true);
  // Everything the CP sent on that leg, sent again by someone who read it.
  const captured = Object.fromEntries(Object.entries(seen[0]!.headers).filter(([k]) => !/^(sec-websocket-|connection$|upgrade$)/.test(k)));
  expect(captured['x-pt-tcp-claim']).toBeDefined();
  const opened = await new Promise<boolean>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${e.port}/`, { headers: captured } as any);
    ws.onopen = () => { ws.close(); resolve(true); };
    ws.onerror = () => resolve(false);
    ws.onclose = () => resolve(false);
  });
  expect(opened).toBe(false);
  expect(seen[1]?.claim).toEqual({ ok: false, reason: 'replayed' });
});

test('an ingress on another key opens no tunnel on a claim-requiring edge', async () => {
  const echo = echoGuest();
  const e = edge(echo.port, { requireClaim: 'edge-hmac-key' });
  const publicPort = await freePort();
  const ing = ingress([{ sbxId: 'sbx_a', port: 22, publicPort }], `ws://127.0.0.1:${e.port}/`, undefined, undefined, 'not-the-edge-key');
  await ing.refresh();
  const r = await roundTrip(publicPort, new TextEncoder().encode('x'), 1);
  expect(r).toEqual({ got: new Uint8Array(0), closed: true });
});

// Prod 2026-10-28: the listener refresh read every sandbox row (4,517 ms, 17,922
// buffers from disk) every 10 s to find the one tcp exposure in the fleet. The
// partial index sandboxes_tcp_exposure_idx makes it a near-empty index probe,
// but only while the query states the index predicate verbatim AS A LITERAL.
test('listBindingsFromDb states the partial index predicate verbatim, as a literal', () => {
  const src = readFileSync(join(import.meta.dir, 'tcpIngress.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export async function listBindingsFromDb('));
  expect(fn.slice(0, fn.indexOf('\n}\n'))).toContain(`AND (s.metadata -> 'exposures') @? ${TCP_EXPOSURE_JSONPATH}`);
  const migration = readFileSync(join(import.meta.dir, '../migrations/2026-10-28-sandboxes-sweep-indexes.sql'), 'utf8');
  expect(migration).toContain(`(metadata -> 'exposures') @? ${TCP_EXPOSURE_JSONPATH};`);
  expect(migration).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_tcp_exposure_idx');
});

// Prod 2026-11-16: a tcp expose took 17-48 s (an http expose 0.13 s) because the
// public_port allocator, under the lock every tcp expose in the region shares,
// read every live sandbox and de-TOASTed its metadata to find a few dozen tcp
// entries. The same partial index serves it, but only while the query states the
// index predicate verbatim AS A LITERAL, beside `deleted_at IS NULL`.
// tcpExpose.alloc.int.test.ts proves on a real Postgres that the plan uses it.
test('tcpAllocationState states the partial index predicate verbatim, as a literal', async () => {
  let captured: any;
  await tcpAllocationState({ execute: async (q: any) => { captured = q; return []; } });
  const { sql: text, params } = new PgDialect().sqlToQuery(captured);
  expect(text).toContain('WHERE s.deleted_at IS NULL');
  expect(text).toContain(`AND (s.metadata -> 'exposures') @? ${TCP_EXPOSURE_JSONPATH}`);
  expect(params).toEqual([]);
  const migration = readFileSync(join(import.meta.dir, '../migrations/2026-10-28-sandboxes-sweep-indexes.sql'), 'utf8');
  expect(migration).toContain(` WHERE deleted_at IS NULL\n   AND (metadata -> 'exposures') @? ${TCP_EXPOSURE_JSONPATH};`);
});
