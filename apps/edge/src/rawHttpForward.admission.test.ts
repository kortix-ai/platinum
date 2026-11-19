import { afterAll, expect, test } from 'bun:test';
import net from 'node:net';
import { forwardViaRawSocket, rawHttpForwardDiagnostics } from './rawHttpForward';
import { createEdgeTransportAdmission, edgeTransportLimitsFromEnv } from './transportAdmission';
import { createBackpressuredWriter, type BackpressuredWriter } from './socketWrite';
import { constrainClientReceiveBuffer } from '../../../tests/socket-receive-buffer.fixture';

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
const RESPONSE_BYTES = 64 * MiB;
const responseHead = new TextEncoder().encode(`HTTP/1.1 200 OK\r\ncontent-length: ${RESPONSE_BYTES}\r\n\r\n`);
const responseChunk = new Uint8Array(256 * 1024);
for (let i = 0; i < responseChunk.length; i++) responseChunk[i] = (i * 13 + 7) % 251;
const expectedChunk = Buffer.from(responseChunk.buffer);
type GuestResponse = {
  sandbox: string;
  sent: number;
  head: BackpressuredWriter;
  headBytes: number;
  headWrites: number;
  shortWrites: number;
  error: string | null;
  ended: boolean;
  closed: Promise<void>;
  onClosed: () => void;
  closeCount: number;
};
const responses: GuestResponse[] = [];
const requests = new WeakMap<Bun.Socket<GuestResponse>, string>();
// Raw guest app: account for every accepted header/body byte, and end only
// once. A positive short write is backpressure too: resume on drain.
const app = Bun.listen<GuestResponse>({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s, chunk) {
      if (s.data) return;
      const request = (requests.get(s) ?? '') + Buffer.from(chunk).toString('latin1');
      if (!request.includes('\r\n\r\n')) { requests.set(s, request); return; }
      requests.delete(s);
      const sandbox = decodeURIComponent(/^GET \/([^ ]+) /.exec(request)![1]);
      const closed = Promise.withResolvers<void>();
      s.data = { sandbox, sent: 0, head: createBackpressuredWriter([responseHead]), headBytes: 0, headWrites: 0, shortWrites: 0, error: null, ended: false, closed: closed.promise, onClosed: closed.resolve, closeCount: 0 };
      responses.push(s.data);
      pump(s);
    },
    drain(s) { if (s.data) pump(s); },
    close(s) { if (s.data) { s.data.closeCount++; s.data.onClosed(); } },
    error(s, error) { if (s.data) s.data.error = String(error); },
  },
});
function pump(s: Bun.Socket<GuestResponse>) {
  const state = s.data;
  if (state.ended) return;
  // Deliberately fragment actual socket writes, not their return values. This
  // makes lost response-header tails a deterministic wire-level regression.
  if (!state.head.pump((bytes) => {
    const n = s.write(bytes.subarray(0, 7));
    state.headWrites++;
    if (n > 0) state.headBytes += n;
    return n;
  })) return;
  while (state.sent < RESPONSE_BYTES) {
    const offset = state.sent % responseChunk.length;
    const bytes = responseChunk.subarray(offset, Math.min(responseChunk.length, offset + RESPONSE_BYTES - state.sent));
    const n = s.write(bytes);
    if (!(n > 0)) return;
    state.sent += n;
    if (n < bytes.length) { state.shortWrites++; return; }
  }
  state.ended = true;
  s.end();
}
const edge = Bun.serve({
  hostname: '127.0.0.1', port: 0, idleTimeout: 60,
  fetch(req) {
    const sandbox = req.headers.get('x-sandbox') ?? '';
    return forwardViaRawSocket({
      method: req.method, hostname: '127.0.0.1', port: app.port, pathAndQs: `/${encodeURIComponent(sandbox)}`,
      headers: new Headers(), body: null, signal: req.signal,
      sandboxKey: sandbox, admission,
    });
  },
});
afterAll(() => { edge.stop(true); app.stop(true); });

function stalledClient(sandbox: string): Promise<net.Socket> {
  const { promise, resolve, reject } = Promise.withResolvers<net.Socket>();
  const socket = net.createConnection({ host: '127.0.0.1', port: edge.port! });
  socket.on('error', reject);
  socket.once('connect', () => {
    try {
      constrainClientReceiveBuffer(socket);
      socket.write(`GET / HTTP/1.1\r\nHost: guest\r\nx-sandbox: ${sandbox}\r\n\r\n`);
    } catch (error) {
      socket.destroy();
      reject(error);
    }
  });
  socket.once('data', () => { socket.pause(); resolve(socket); });
  return promise;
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
  const clients = ['sbx-a', 'sbx-b', 'sbx-c'].map((sandbox) => ({
    sandbox, status: null as number | null, bytes: null as number | null, error: null as string | null,
  }));
  const outcomes = await Promise.allSettled(clients.map(async (client) => {
    try {
      const res = await fetch(`http://127.0.0.1:${edge.port}/`, { headers: { 'x-sandbox': client.sandbox } });
      client.status = res.status;
      const body = Buffer.from(await res.arrayBuffer());
      client.bytes = body.byteLength;
      for (let offset = 0; offset < body.length; offset += expectedChunk.length) {
        expect(body.subarray(offset, offset + expectedChunk.length).equals(expectedChunk)).toBe(true);
      }
      return { status: res.status, bytes: client.bytes };
    } catch (error) {
      client.error = String(error);
      throw error;
    }
  }));
  const victims: Array<{ status: number; bytes: number }> = [];
  const failures: unknown[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') victims.push(outcome.value);
    else failures.push(outcome.reason);
  }
  if (failures.length) {
    // Settle every victim before teardown; one error must not cut the other
    // downloads and erase their diagnostic byte counts.
    for (const s of guest) s.destroy();
    await Promise.all(responses.map((response) => response.closed));
    const wire = responses.map(({ sandbox, sent, headBytes, headWrites, shortWrites, ended, closeCount, error }) => ({
      sandbox, acceptedBodyBytes: sent, acceptedHeadBytes: headBytes, headWrites, shortWrites, ended, closeCount, error,
    }));
    const diagnostics = JSON.stringify({
      clients, wire, expectedBodyBytes: RESPONSE_BYTES, expectedHeadBytes: responseHead.length,
      admission: edgeTransportDiagnostics(), forward: rawHttpForwardDiagnostics(),
    });
    console.error(`[edge admission wire failure] ${diagnostics}`);
    throw new AggregateError(failures, diagnostics);
  }
  expect(victims).toEqual([0, 1, 2].map(() => ({ status: 200, bytes: 64 * MiB })));
  expect(edgeTransportDiagnostics()).toMatchObject({ active: 3, sandboxes: 1, busiestSandbox: 3 });
  for (const response of responses.filter((response) => response.sandbox === 'sbx-guest')) {
    expect(response.ended).toBe(false);
    expect(response.sent).toBeLessThanOrEqual(32 * MiB);
  }

  // The guest's streams are released when it goes away.
  for (const s of guest) s.destroy();
  await waitActive(0);
  expect(edgeTransportDiagnostics().sandboxes).toBe(0);
  // The producer itself must have put the full responses on the wire. Header
  // fragmentation cannot be "fixed" by ignoring a failed victim download.
  const complete = responses.filter((response) => response.ended);
  expect(complete).toHaveLength(3);
  expect(complete.map((response) => response.sent)).toEqual([64 * MiB, 64 * MiB, 64 * MiB]);
  expect(responses).toHaveLength(6); // Refusals never dialed the guest.
  for (const response of responses) {
    expect(response.headBytes).toBe(responseHead.length);
    expect(response.headWrites).toBeGreaterThan(1);
  }
  await Promise.all(responses.map((response) => response.closed));
  expect(responses.map((response) => response.closeCount)).toEqual([1, 1, 1, 1, 1, 1]);
}, 30_000);
