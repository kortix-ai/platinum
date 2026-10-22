// The edge's raw TCP leg, proved in the edge's own suite: which upgrades may
// tunnel, the exact PROXY v1 bytes a guest receives, and that a client's last
// bytes reach a slow guest before the guest socket ends.
import { test, expect, afterEach, describe } from 'bun:test';
import { isTcpExposure, isTcpTunnelRequest, prepareTcpTunnel, proxyV1Line, signProxyClaim, trustedProxyV1Line, PROXY_CLAIM_MAX_AGE_MS } from './tcpTunnel';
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

// ── LM2: only the CP may name the client ─────────────────────────────────────
// The edge's :80 is reachable from the internet. It built the guest's PROXY
// line from whatever `x-pt-client`/`x-pt-dst` a caller sent, so anyone could
// tunnel straight to the edge and hand a proxy_protocol guest a made-up source
// address. The pair now counts only when the CP signed it (tcpIngress.ts).
describe('trustedProxyV1Line', () => {
  const KEY = 'edge-hmac-test-secret';
  const HOST = '25565-01m5cj7thefw06b513q5sejpgq.sbx.example.com';
  const CLIENT = '203.0.113.7 51234', DST = '51.158.243.127 20001';
  const REAL = 'PROXY TCP4 203.0.113.7 51.158.243.127 51234 20001\r\n';
  const UNKNOWN = 'PROXY UNKNOWN\r\n';
  const hdrs = (over: Record<string, string> = {}) => new Headers({ 'x-pt-tcp': '1', upgrade: 'websocket', 'x-pt-client': CLIENT, 'x-pt-dst': DST, ...over });

  test('a caller-supplied address with no signature is NOT believed', async () => {
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-client': '10.0.0.1 1' }), HOST, KEY)).toBe(UNKNOWN);
    expect(await trustedProxyV1Line(hdrs(), HOST, KEY)).toBe(UNKNOWN);
  });

  test('the CP-signed address reaches the guest exactly', async () => {
    const sig = await signProxyClaim(KEY, HOST, CLIENT, DST);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': sig }), HOST, KEY)).toBe(REAL);
    // Host case does not matter (the edge lowercases what it parses, so does the claim).
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': sig }), HOST.toUpperCase(), KEY)).toBe(REAL);
    const v6 = await signProxyClaim(KEY, HOST, '2001:db8::1 443', '2001:db8::2 20001');
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-client': '2001:db8::1 443', 'x-pt-dst': '2001:db8::2 20001', 'x-pt-proxy-sig': v6 }), HOST, KEY))
      .toBe('PROXY TCP6 2001:db8::1 2001:db8::2 443 20001\r\n');
  });

  test('a real signature does not carry over to another address, destination, Host or key', async () => {
    const sig = await signProxyClaim(KEY, HOST, CLIENT, DST);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': sig, 'x-pt-client': '198.51.100.9 51234' }), HOST, KEY)).toBe(UNKNOWN);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': sig, 'x-pt-dst': '51.158.243.127 20002' }), HOST, KEY)).toBe(UNKNOWN);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': sig }), '25565-othersandbox.sbx.example.com', KEY)).toBe(UNKNOWN);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': sig }), HOST, 'another-key')).toBe(UNKNOWN);
    // Signed with the source-published dev default while the edge holds a real key.
    const dflt = await signProxyClaim('dev-hmac-secret-change-in-production-please', HOST, CLIENT, DST);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': dflt }), HOST, KEY)).toBe(UNKNOWN);
  });

  test('a stale or future-dated claim is refused; a fresh one inside the window is fine', async () => {
    const now = Date.now();
    const old = await signProxyClaim(KEY, HOST, CLIENT, DST, now - PROXY_CLAIM_MAX_AGE_MS - 2_000);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': old }), HOST, KEY, { nowMs: now })).toBe(UNKNOWN);
    const future = await signProxyClaim(KEY, HOST, CLIENT, DST, now + PROXY_CLAIM_MAX_AGE_MS + 2_000);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': future }), HOST, KEY, { nowMs: now })).toBe(UNKNOWN);
    const skewed = await signProxyClaim(KEY, HOST, CLIENT, DST, now - 60_000);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': skewed }), HOST, KEY, { nowMs: now })).toBe(REAL);
  });

  test('an edge with no real key (null) believes no claim; garbage signatures are UNKNOWN, never a throw', async () => {
    const sig = await signProxyClaim(KEY, HOST, CLIENT, DST);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': sig }), HOST, null)).toBe(UNKNOWN);
    for (const bad of ['', 'x', '123', '123.', '.abc', `${Math.floor(Date.now() / 1000)}.!!!!!!!!!!!!!!!!!!!!`, `${Math.floor(Date.now() / 1000)}.${'A'.repeat(43)}`]) {
      expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': bad }), HOST, KEY)).toBe(UNKNOWN);
    }
    // A signed but malformed pair still falls back on proxyV1Line's own shape check.
    const odd = await signProxyClaim(KEY, HOST, 'evil.example 1', DST);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-client': 'evil.example 1', 'x-pt-proxy-sig': odd }), HOST, KEY)).toBe(UNKNOWN);
  });
});
