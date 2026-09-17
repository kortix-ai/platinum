import { afterAll, expect, test } from 'bun:test';
import net from 'node:net';
import { forwardViaRawSocket } from './rawHttpForward';
import { createEdgeTransportAdmission, edgeTransportLimitsFromEnv } from './transportAdmission';

// The edge listens on the guest bridge, so a guest can drive requests here
// itself. A guest that opens streams against its own sandbox and never reads
// them must hit its per-sandbox cap and nothing else: every other sandbox on
// the host keeps being served. Real Bun.serve edge, real guest sockets, stalled
// raw TCP clients.
//
// The admission is this file's own (the edge lane runs every file in one
// process), with the same code and small caps.

const admission = createEdgeTransportAdmission(
  edgeTransportLimitsFromEnv({ PT_EDGE_TRANSPORT_MAX_ACTIVE: '8', PT_EDGE_MAX_ACTIVE_PER_SANDBOX: '3' }),
);
const edgeTransportDiagnostics = admission.diagnostics;

const MiB = 1024 * 1024;
// Guest app: an endless 64 MiB download, written as fast as the socket takes it.
const app = Bun.listen<{ sent: number }>({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s) {
      if (s.data) return;
      s.data = { sent: 0 };
      s.write(new TextEncoder().encode(`HTTP/1.1 200 OK\r\ncontent-length: ${64 * MiB}\r\n\r\n`));
      pump(s);
    },
    drain(s) { if (s.data) pump(s); },
    close() {}, error() {},
  },
});
function pump(s: any) {
  while (s.data.sent < 64 * MiB) {
    const n = s.write(new Uint8Array(Math.min(256 * 1024, 64 * MiB - s.data.sent)));
    if (!(n > 0)) return;
    s.data.sent += n;
  }
  s.end();
}
const edge = Bun.serve({
  hostname: '127.0.0.1', port: 0, idleTimeout: 60,
  fetch: (req) => forwardViaRawSocket({
    method: req.method, hostname: '127.0.0.1', port: app.port, pathAndQs: '/',
    headers: new Headers(), body: null, signal: req.signal,
    sandboxKey: req.headers.get('x-sandbox') ?? '', admission,
  }),
});
afterAll(() => { edge.stop(true); app.stop(true); });

function stalledClient(sandbox: string): Promise<net.Socket> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: edge.port! });
    socket.on('error', () => {});
    socket.write(`GET / HTTP/1.1\r\nHost: guest\r\nx-sandbox: ${sandbox}\r\n\r\n`);
    socket.once('data', () => { socket.pause(); resolve(socket); });
  });
}
const waitActive = async (n: number) => {
  for (let i = 0; i < 100 && edgeTransportDiagnostics().active !== n; i++) await Bun.sleep(10);
  expect(edgeTransportDiagnostics().active).toBe(n);
};

test('a guest stalling streams on its own sandbox cannot exhaust admission for the others', async () => {
  const guest = [];
  for (let i = 0; i < 3; i++) guest.push(await stalledClient('sbx-guest'));
  await waitActive(3);

  // Past its cap the guest is refused immediately, before any guest dial.
  for (let i = 0; i < 20; i++) {
    const refused = await fetch(`http://127.0.0.1:${edge.port}/`, { headers: { 'x-sandbox': 'sbx-guest' } });
    expect(refused.status).toBe(503);
    expect(refused.headers.get('x-pt-edge-verdict')).toBe('edge-transport-overloaded');
    expect(refused.headers.get('retry-after')).toBe('1');
    await refused.arrayBuffer();
  }
  expect(edgeTransportDiagnostics()).toMatchObject({ active: 3, refusedSandboxCap: 20 });

  // Every other sandbox on the host is still served, whole.
  const victims = await Promise.all(['sbx-a', 'sbx-b', 'sbx-c'].map(async (sandbox) => {
    const res = await fetch(`http://127.0.0.1:${edge.port}/`, { headers: { 'x-sandbox': sandbox } });
    return { status: res.status, bytes: (await res.arrayBuffer()).byteLength };
  }));
  expect(victims).toEqual([0, 1, 2].map(() => ({ status: 200, bytes: 64 * MiB })));

  // The guest's streams are released when it goes away.
  for (const s of guest) s.destroy();
  await waitActive(0);
  expect(edgeTransportDiagnostics().sandboxes).toBe(0);
}, 30_000);
