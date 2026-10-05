// A RAW TCP EXPOSURE, END TO END THROUGH REAL SOCKETS: a client connects to
// the control plane's public port (tcpIngress.ts), the bytes cross a WebSocket
// to a host edge built from the edge's own modules (wsProxy.ts + tcpTunnel.ts),
// and reach a TCP echo server standing in for the guest. Only the route lookup
// is injected; every hop below it is the production code.
import { test, expect, afterEach } from 'bun:test';
import type { Server, TCPSocketListener } from 'bun';
import { createTcpIngress, type TcpBinding } from './tcpIngress';
import { exposeReqSchema, pickTcpPublicPort, tcpPublicPortRange } from './tcpExpose';
import { makeWsProxyHandlers } from '../../edge/src/wsProxy';
import { prepareTcpTunnel, isTcpExposure, isTcpTunnelRequest } from '../../edge/src/tcpTunnel';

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

/** A host edge reduced to its TCP-tunnel branch. */
function edge(guestPort: number): Server {
  const srv = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req, s) {
      if (!isTcpTunnelRequest(req.headers)) return new Response('not a tunnel', { status: 400 });
      const prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guestPort }).catch(() => null);
      if (!prepared) return new Response('guest down', { status: 502 });
      s.upgrade(req, { data: { upstreamUrl: 'tcp://guest', upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0, prepared } });
      return undefined as any;
    },
    websocket: makeWsProxyHandlers({ pendingBufferBytes: 4 << 20, log: () => {} }) as any,
  });
  cleanups.push(() => srv.stop(true));
  return srv;
}

async function freePort(): Promise<number> {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const p = l.port; l.stop(true); return p;
}

function ingress(bindings: TcpBinding[], edgeUrl: string | null) {
  const ing = createTcpIngress({
    hostname: '127.0.0.1',
    listBindings: async () => bindings,
    resolve: async (sbxId) => edgeUrl
      ? { ok: true, url: edgeUrl, headers: { 'x-pt-tcp': '1' }, sbxId, orgId: 'org_t', userId: null, internalOrg: false }
      : { ok: false, reason: 'port-not-tcp' },
    log: () => {},
  });
  cleanups.push(() => ing.stop());
  return ing;
}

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
});

test('public ports come from PT_TCP_PORT_RANGE, lowest free first', () => {
  expect(tcpPublicPortRange(undefined)).toEqual({ min: 20000, max: 29999 });
  expect(tcpPublicPortRange('30000-30002')).toEqual({ min: 30000, max: 30002 });
  expect(() => tcpPublicPortRange('80-90')).toThrow();
  expect(() => tcpPublicPortRange('5-x')).toThrow();
  expect(tcpPublicPortRange('')).toEqual({ min: 20000, max: 29999 });
  const r = { min: 30000, max: 30002 };
  expect(pickTcpPublicPort(r, new Set())).toBe(30000);
  expect(pickTcpPublicPort(r, new Set([30000, 30001]))).toBe(30002);
  expect(pickTcpPublicPort(r, new Set([30000, 30001, 30002]))).toBeNull();
});
