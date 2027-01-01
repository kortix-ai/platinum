// Run in its own process by sandboxProxy.stall.int.test.ts: a fast upstream
// that would send 256 MiB, proxied by forwardOverTcp behind Bun.serve, to a raw
// TCP client that stops reading after its first bytes.
import { release as kernelRelease } from 'node:os';
import { connectStalledClient, eagerlyBuffer } from './stalledTcpClient.fixture';
import { forwardOverTcp, sandboxProxyMeteringDiagnostics } from './sandboxProxy';

const MiB = 1024 * 1024;
const greedy = process.argv.includes('--greedy');
const enc = (s: string) => new TextEncoder().encode(s);

type Up = { total: number; sent: number; seed: number };
let produced = 0;
let upstreamClosed = 0;
const block = (offset: number, size: number, seed: number) => {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = ((offset + i) * seed + 7) % 251;
  return b;
};
const pump = (s: any) => {
  const st = s.data as Up;
  while (st.sent < st.total) {
    const n = Math.min(MiB, st.total - st.sent);
    const chunk = st.seed ? block(st.sent, n, st.seed) : new Uint8Array(n).fill(st.sent & 0xff);
    const wrote = s.write(chunk);
    if (!(wrote > 0)) return;
    st.sent += wrote;
    produced += st.seed ? 0 : wrote;
    if (wrote < n) return;
  }
  s.end();
};
const upstream = Bun.listen<Up>({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s, chunk) {
      if (s.data) return;
      const checksum = Buffer.from(chunk).toString('latin1').startsWith('GET /checksum');
      const total = checksum ? 32 * MiB + 19 : 256 * MiB;
      s.data = { total, sent: 0, seed: checksum ? 13 : 0 };
      s.write(enc(`HTTP/1.1 200 OK\r\ncontent-length: ${total}\r\nx-pt-edge-served: 1\r\n\r\n`));
      pump(s);
    },
    drain(s) { if (s.data) pump(s); },
    close(s) { if (s.data && !s.data.seed) upstreamClosed++; },
    error() {},
  },
});

let settled = 0;
const proxy = Bun.serve({
  hostname: '127.0.0.1', port: 0, idleTimeout: 60,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    const response = await forwardOverTcp({
      hostname: '127.0.0.1', port: upstream.port,
      reqBytes: enc(`GET ${path} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`), reqBodyBytes: null,
      signal: req.signal, onTransferSettled: () => { settled++; },
    });
    if (greedy && path === '/') {
      return new Response(eagerlyBuffer(response.body!), { status: response.status, headers: response.headers });
    }
    return response;
  },
});
if (proxy.port == null) throw new Error('fixture proxy did not bind');

const rssBefore = process.memoryUsage().rss;
const { client, diagnostics: clientDiagnostics } = await connectStalledClient(proxy.port);

await Bun.sleep(1_500);
const producedBeforeStall = produced;
await Bun.sleep(500);
const stalled = {
  producedBeforeStall,
  producedBytes: produced,
  ...clientDiagnostics(),
  rssGrowthBytes: process.memoryUsage().rss - rssBefore,
  pausedTcpForwards: sandboxProxyMeteringDiagnostics().pausedTcpForwards,
  settled,
};
client.destroy();
const deadline = Date.now() + 3_000;
while ((settled === 0 || upstreamClosed === 0) && Date.now() < deadline) await Bun.sleep(20);
const producedAtCancel = produced;
await Bun.sleep(300);

// A slow but live reader still gets every byte, in order, across pauses.
const res = await fetch(`http://127.0.0.1:${proxy.port}/checksum`);
const reader = res.body!.getReader();
let checksumBytes = 0;
let checksum = 0;
let expected = 0;
let reads = 0;
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  for (let i = 0; i < value.length; i++) {
    checksum = (checksum + value[i] * ((checksumBytes + i) % 7 + 1)) >>> 0;
    expected = (expected + (((checksumBytes + i) * 13 + 7) % 251) * ((checksumBytes + i) % 7 + 1)) >>> 0;
  }
  checksumBytes += value.length;
  if (++reads % 64 === 0) await Bun.sleep(5);
}
for (let i = 0; i < 50 && settled < 2; i++) await Bun.sleep(10);

console.log(JSON.stringify({
  bun: Bun.version,
  kernel: kernelRelease(),
  greedy,
  stalled,
  producedAtCancel,
  producedAfterCancel: produced,
  upstreamClosed,
  settled,
  diagnostics: sandboxProxyMeteringDiagnostics(),
  checksumBytes, checksum, expected,
}));
proxy.stop(true);
upstream.stop(true);
