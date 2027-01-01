// Run in its own process by rawHttpForward.stall.test.ts: a fast guest that
// would send 256 MiB, forwarded by the edge behind Bun.serve, to a raw TCP
// client that stops reading after its first bytes.
import net from 'node:net';
import { once } from 'node:events';
import { forwardViaRawSocket, rawHttpForwardDiagnostics } from './rawHttpForward';
import { edgeTransportDiagnostics } from './transportAdmission';
import { constrainClientReceiveBuffer } from '../../../tests/socket-receive-buffer.fixture';

// Deliberately broken consumer: the unchanged producer bound must catch a
// forwarder that eagerly buffers the whole guest body despite a stalled client.
const greedyNegativeControl = process.argv.includes('--greedy-negative-control');

const MiB = 1024 * 1024;
type Up = { total: number; sent: number; seed: number };
let produced = 0;
let guestClosed = 0;
const block = (offset: number, size: number, seed: number) => {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = ((offset + i) * seed + 7) % 251;
  return b;
};
const pump = (s: any) => {
  const st = s.data as Up;
  while (st.sent < st.total) {
    const n = Math.min(MiB, st.total - st.sent);
    const wrote = s.write(st.seed ? block(st.sent, n, st.seed) : new Uint8Array(n).fill(st.sent & 0xff));
    if (!(wrote > 0)) return;
    st.sent += wrote;
    if (!st.seed) produced += wrote;
    if (wrote < n) return;
  }
  s.end();
};
const guest = Bun.listen<Up>({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s, chunk) {
      if (s.data) return;
      const head = Buffer.from(chunk).toString('latin1');
      // Only the edge's two requests. A PTXP box's port forwarder probes every
      // new localhost listener with HEAD and GET / (User-Agent ptxp-link-probe);
      // answered, that probe added ~31 MiB to producedBytes.
      if (!/^GET \/(stall|checksum) /.test(head)) { s.end(); return; }
      const checksum = head.startsWith('GET /checksum');
      const total = checksum ? 32 * MiB + 19 : 256 * MiB;
      s.data = { total, sent: 0, seed: checksum ? 13 : 0 };
      s.write(new TextEncoder().encode(`HTTP/1.1 200 OK\r\ncontent-length: ${total}\r\n\r\n`));
      pump(s);
    },
    drain(s) { if (s.data) pump(s); },
    close(s) { if (s.data && !s.data.seed) guestClosed++; },
    error() {},
  },
});

const edge = Bun.serve({
  hostname: '127.0.0.1', port: 0, idleTimeout: 60,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path !== '/stall' && path !== '/checksum') return new Response(null, { status: 404 });
    // Exercise response startup longer than the stalled observation interval.
    if (greedyNegativeControl && path === '/stall') await Bun.sleep(2_200);
    const response = await forwardViaRawSocket({
      method: req.method, hostname: '127.0.0.1', port: guest.port, pathAndQs: path,
      headers: new Headers({ host: 'guest' }), body: null, signal: req.signal, sandboxKey: 'sbx-stall',
    });
    return greedyNegativeControl && path === '/stall'
      ? new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers })
      : response;
  },
});
if (edge.port == null) throw new Error('fixture edge did not bind');

const rssBefore = process.memoryUsage().rss;
const client = net.createConnection({ host: '127.0.0.1', port: edge.port });
client.on('error', () => {});
await once(client, 'connect');
const receiveBufferBytes = constrainClientReceiveBuffer(client);
let clientBytes = 0;
client.on('data', (d) => { clientBytes += d.length; client.pause(); });
const firstData = once(client, 'data');
client.write('GET /stall HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');

// Observe an actually stalled reader, not response startup. The unchanged
// subprocess watchdog bounds readiness if the response never arrives.
await firstData;
await Bun.sleep(2_000);
const stalled = {
  producedBytes: produced,
  clientBytes,
  receiveBufferBytes,
  rssGrowthBytes: process.memoryUsage().rss - rssBefore,
  pausedForwards: rawHttpForwardDiagnostics().pausedForwards,
  active: edgeTransportDiagnostics().active,
};
client.destroy();
const deadline = Date.now() + 3_000;
while ((edgeTransportDiagnostics().active > 0 || guestClosed === 0) && Date.now() < deadline) await Bun.sleep(20);
const producedAtCancel = produced;
const activeAfterCancel = edgeTransportDiagnostics().active;
await Bun.sleep(300);

const res = await fetch(`http://127.0.0.1:${edge.port}/checksum`);
const reader = res.body!.getReader();
let checksumBytes = 0;
let checksum = 0;
let expected = 0;
let reads = 0;
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  for (let i = 0; i < value.length; i++) {
    const at = checksumBytes + i;
    checksum = (checksum + value[i] * (at % 7 + 1)) >>> 0;
    expected = (expected + ((at * 13 + 7) % 251) * (at % 7 + 1)) >>> 0;
  }
  checksumBytes += value.length;
  if (++reads % 64 === 0) await Bun.sleep(5);
}
for (let i = 0; i < 50 && edgeTransportDiagnostics().active > 0; i++) await Bun.sleep(10);

console.log(JSON.stringify({
  bun: Bun.version,
  greedyNegativeControl,
  stalled,
  producedAtCancel,
  producedAfterCancel: produced,
  activeAfterCancel,
  guestClosed,
  final: { ...edgeTransportDiagnostics(), ...rawHttpForwardDiagnostics() },
  checksumBytes, checksum, expected,
}));
edge.stop(true);
guest.stop(true);
