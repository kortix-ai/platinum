// The edge's raw TCP leg, proved in the edge's own suite: which upgrades may
// tunnel, the exact PROXY v1 bytes a guest receives, and that a client's last
// bytes reach a slow guest before the guest socket ends.
import { test, expect, afterEach } from 'bun:test';
import { isTcpExposure, isTcpTunnelRequest, prepareTcpTunnel, proxyV1Line } from './tcpTunnel';
import type { ClientSocket } from './wsProxy';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) try { cleanups.pop()!(); } catch {} });

test('only a CP-marked WebSocket upgrade is a tunnel, and only to a tcp exposure', () => {
  expect(isTcpTunnelRequest(new Headers({ 'x-pt-tcp': '1', upgrade: 'WebSocket' }))).toBe(true);
  expect(isTcpTunnelRequest(new Headers({ 'x-pt-tcp': 'true', upgrade: 'websocket' }))).toBe(false);
  expect(isTcpTunnelRequest(new Headers({ upgrade: 'websocket' }))).toBe(false);
  expect(isTcpExposure({ '25565': { public: true, protocol: 'tcp', public_port: 20001 } }, 25565)).toBe(true);
  expect(isTcpExposure({ '8080': { public: true } }, 8080)).toBe(false);
  expect(isTcpExposure({ '25565': { public: true, protocol: 'tcp' } }, 25566)).toBe(false);
});

test('PROXY v1: exact for v4 and v6, UNKNOWN for anything a header could smuggle', () => {
  expect(proxyV1Line('203.0.113.7 51234', '51.158.243.127 20001')).toBe('PROXY TCP4 203.0.113.7 51.158.243.127 51234 20001\r\n');
  expect(proxyV1Line('2001:db8::1 443', '2001:db8::2 20001')).toBe('PROXY TCP6 2001:db8::1 2001:db8::2 443 20001\r\n');
  for (const bad of [null, '', '1.2.3.4', '1.2.3.4 70000', '1.2.3.4 1\r\nGET / HTTP/1.1', 'evil.example 1']) {
    expect(proxyV1Line(bad, '1.2.3.4 2')).toBe('PROXY UNKNOWN\r\n');
  }
  expect(proxyV1Line('1.2.3.4 1', '2001:db8::2 2')).toBe('PROXY UNKNOWN\r\n');
});

test('a guest that is not listening rejects before the edge would answer 101', async () => {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = l.port; l.stop(true);
  await expect(prepareTcpTunnel({ hostname: '127.0.0.1', port })).rejects.toThrow(/guest refused/);
});

test('the PROXY line comes first, then client bytes, and a client close still delivers its tail to a slow guest', async () => {
  const chunks: Uint8Array[] = []; let ended = false;
  const guest = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
    open(s) { s.pause(); setTimeout(() => s.resume(), 500); },
    data(_s, b) { chunks.push(b.slice()); },
    close() { ended = true; },
  } });
  cleanups.push(() => guest.stop(true));
  const prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guest.port }, { proxyLine: 'PROXY TCP4 1.2.3.4 5.6.7.8 1111 2222\r\n' });
  const client = { data: { upstreamUrl: '', upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 }, send: () => 1, close() {} } as unknown as ClientSocket;
  prepared.attach(client);
  const body = new Uint8Array(4 << 20).map((_, i) => i & 0xff);
  (client.data.upstream as unknown as { send(b: Uint8Array): void }).send(body);
  prepared.close();
  for (let i = 0; i < 200 && !ended; i++) await Bun.sleep(25);
  const got = Buffer.concat(chunks);
  expect(got.subarray(0, 38).toString()).toBe('PROXY TCP4 1.2.3.4 5.6.7.8 1111 2222\r\n');
  expect(got.byteLength).toBe(38 + body.byteLength);
  expect(Bun.hash(got.subarray(38))).toBe(Bun.hash(body));
  expect(ended).toBe(true);
});
