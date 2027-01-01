// The edge's raw TCP leg, proved in the edge's own suite: which upgrades may
// tunnel, the exact PROXY v1 bytes a guest receives, and that a client's last
// bytes reach a slow guest before the guest socket ends.
import { test, expect, afterEach, describe } from 'bun:test';
import type { ServerWebSocket, Socket } from 'bun';
import { ENDING_MAX_EACH, endsWaiting, unfinished } from './endSocket';
import { isTcpExposure, isTcpTunnelRequest, makeTcpClaimVerifier, prepareTcpTunnel, proxyV1Line, signProxyClaim, signTcpClaim, trustedProxyV1Line, PROXY_CLAIM_MAX_AGE_MS, TCP_CLAIM_MAX_AGE_MS } from './tcpTunnel';
import { PREVIEW_WS_BACKPRESSURE_BYTES, PREVIEW_WS_SERVE_LIMITS, prepareGuestWebSocket } from './guestWebSocket';
import { callsTo, ciReceiveBuffer, slowLinkSendBuffer, smallSendBuffer } from './receiveBuffer.fixture';
import { makeWsProxyHandlers, type ClientSocket, type WsProxyData } from './wsProxy';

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

// Local connections have the CI machines' receive buffer here, so that the 4 MiB are not simply with the guest's kernel already.
test('the PROXY line comes first, then client bytes, and a client close still delivers its tail to a slow guest that answers', async () => {
  const chunks: Uint8Array[] = [], open = unfinished.size; let ended = false;
  const guest = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
    open(s) { ciReceiveBuffer(s); s.pause(); setTimeout(() => s.resume(), 500); },
    data(s, b) { chunks.push(b.slice()); s.write('ok'); },
    close() { ended = true; },
  } });
  cleanups.push(() => guest.stop(true));
  const prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guest.port }, { proxyLine: 'PROXY TCP4 1.2.3.4 5.6.7.8 1111 2222\r\n' });
  const client = { data: { upstreamUrl: '', upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0 }, send: () => 0, close() {} } as unknown as ClientSocket;
  prepared.attach(client);
  const body = new Uint8Array(4 << 20).map((_, i) => i & 0xff);
  (client.data.upstream as unknown as { send(b: Uint8Array): void }).send(body);
  prepared.close(1000, 'client closed');
  for (let i = 0; i < 200 && !ended; i++) await Bun.sleep(25);
  const got = Buffer.concat(chunks);
  expect(got.subarray(0, 38).toString()).toBe('PROXY TCP4 1.2.3.4 5.6.7.8 1111 2222\r\n');
  expect(got.byteLength).toBe(38 + body.byteLength);
  expect(Bun.hash(got.subarray(38))).toBe(Bun.hash(body));
  expect(ended).toBe(true);
  for (let i = 0; i < 40 && endsWaiting(); i++) await Bun.sleep(25);
  expect(endsWaiting()).toBe(0);   // the guest has closed, so nothing waits for it any more
  expect(unfinished.size).toBeLessThanOrEqual(open);
});

test.skipIf(process.platform !== 'linux')('tunnels to two ports of a sandbox share its places among those that wait for their end', async () => {
  const quiet = [0, 1].map(() => Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { data() {}, end() {} } }));
  cleanups.push(...quiet.map((l) => () => l.stop(true)));
  await Promise.all(Array.from({ length: ENDING_MAX_EACH + 20 }, async (_, i) => (await prepareTcpTunnel({ hostname: '127.0.0.1', port: quiet[i % 2]!.port }, { sandboxKey: 'two-ports' })).close(1000, 'client closed')));
  expect(endsWaiting()).toBe(ENDING_MAX_EACH);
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
    // Was 60 s inside a 5-minute window. The window is 30 s now (replay
    // finding below); 20 s still covers skew that measures in milliseconds.
    const skewed = await signProxyClaim(KEY, HOST, CLIENT, DST, now - 20_000);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': skewed }), HOST, KEY, { nowMs: now })).toBe(REAL);
  });

  test('REPLAY: a claim read off the plain-HTTP CP → edge leg a minute ago no longer names the player', async () => {
    // The CP signs the claim milliseconds before the edge reads it. A 5-minute
    // window let anyone who saw one hand a guest that player's address for 5
    // minutes; CP and host clocks agree to a few ms (measured 2026-10-23).
    const now = Date.now();
    const minuteOld = await signProxyClaim(KEY, HOST, CLIENT, DST, now - 60_000);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': minuteOld }), HOST, KEY, { nowMs: now })).toBe(UNKNOWN);
    expect(PROXY_CLAIM_MAX_AGE_MS).toBeLessThanOrEqual(30_000);
  });

  test('a verified tunnel claim decides the address; a failed one falls back to v1 (an older CP)', async () => {
    const verify = makeTcpClaimVerifier(KEY);
    const tc = await signTcpClaim(KEY, HOST, CLIENT, DST);
    const h = hdrs({ 'x-pt-tcp-claim': tc });
    const claim = await verify(h, HOST);
    expect(claim.ok).toBe(true);
    expect(await trustedProxyV1Line(h, HOST, KEY, { claim })).toBe(REAL);
    // Replayed: not believed through the claim, and no v1 signature to fall back on.
    const again = await verify(h, HOST);
    expect(again).toEqual({ ok: false, reason: 'replayed' });
    expect(await trustedProxyV1Line(h, HOST, KEY, { claim: again })).toBe(UNKNOWN);
    // No tunnel claim (an older CP), a valid v1: v1 still names the player.
    const v1 = await signProxyClaim(KEY, HOST, CLIENT, DST);
    expect(await trustedProxyV1Line(hdrs({ 'x-pt-proxy-sig': v1 }), HOST, KEY, { claim: { ok: false, reason: 'missing' } })).toBe(REAL);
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

// ── the tunnel claim: only the CP opens a tunnel, and each claim opens one ──
// Measured 2026-10-23: a tunnel-shaped upgrade straight to a host edge's :80
// got the edge's own route verdict back from EU prod, US prod and Dev, and EU
// and US prod edges read Postgres themselves — a Host header was all a tunnel
// needed, skipping the CP's per-address connection caps and its request meter.
// And a claim the CP sent over that plain-HTTP leg could be replayed.
describe('tunnel claim (x-pt-tcp-claim)', () => {
  const KEY = 'edge-hmac-test-secret';
  const HOST = '25565-01m5cj7thefw06b513q5sejpgq.sbx.example.com';
  const CLIENT = '203.0.113.7 51234', DST = '51.158.243.127 20001';
  const hdrs = (claim: string | null, over: Record<string, string> = {}) => new Headers({
    'x-pt-tcp': '1', upgrade: 'websocket', 'x-pt-client': CLIENT, 'x-pt-dst': DST, ...(claim === null ? {} : { 'x-pt-tcp-claim': claim }), ...over,
  });

  test('a CP-signed claim opens one tunnel; the same claim again is a replay', async () => {
    const verify = makeTcpClaimVerifier(KEY);
    const c = await signTcpClaim(KEY, HOST, CLIENT, DST);
    expect(await verify(hdrs(c), HOST)).toEqual({ ok: true, client: CLIENT, dst: DST });
    expect(await verify(hdrs(c), HOST)).toEqual({ ok: false, reason: 'replayed' });
    // Host case does not matter, and does not make a second use.
    expect(await verify(hdrs(c), HOST.toUpperCase())).toEqual({ ok: false, reason: 'replayed' });
    // Two tunnels from the CP are two claims: each nonce is fresh.
    expect((await verify(hdrs(await signTcpClaim(KEY, HOST, CLIENT, DST)), HOST)).ok).toBe(true);
  });

  test('two copies of one claim racing in: exactly one opens', async () => {
    const verify = makeTcpClaimVerifier(KEY);
    const c = await signTcpClaim(KEY, HOST, CLIENT, DST);
    const r = await Promise.all(Array.from({ length: 8 }, () => verify(hdrs(c), HOST)));
    expect(r.filter((x) => x.ok).length).toBe(1);
  });

  test('no claim, or anything that is not one, opens nothing — and never throws', async () => {
    const verify = makeTcpClaimVerifier(KEY);
    expect(await verify(hdrs(null), HOST)).toEqual({ ok: false, reason: 'missing' });
    const now = Date.now();
    for (const bad of ['', 'x', `${now}`, `${now}.abc`, `${now}.${'n'.repeat(22)}`, `${now}.${'n'.repeat(22)}.!!!!!!!!!!!!!!!!!!!!`, `x.${'n'.repeat(22)}.${'A'.repeat(43)}`]) {
      expect(await verify(hdrs(bad), HOST)).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(await verify(hdrs(`${now}.${'n'.repeat(22)}.${'A'.repeat(43)}`), HOST)).toEqual({ ok: false, reason: 'bad-sig' });
    // The addresses it binds must be present.
    const c = await signTcpClaim(KEY, HOST, CLIENT, DST);
    const noClient = hdrs(c); noClient.delete('x-pt-client');
    expect(await verify(noClient, HOST)).toEqual({ ok: false, reason: 'malformed' });
  });

  test('it is bound to its sandbox, port, player, public address and key', async () => {
    const verify = makeTcpClaimVerifier(KEY);
    const c = () => signTcpClaim(KEY, HOST, CLIENT, DST);
    expect(await verify(hdrs(await c()), '25565-othersandbox00000000000000.sbx.example.com')).toEqual({ ok: false, reason: 'bad-sig' });
    expect(await verify(hdrs(await c()), '22-01m5cj7thefw06b513q5sejpgq.sbx.example.com')).toEqual({ ok: false, reason: 'bad-sig' });
    expect(await verify(hdrs(await c(), { 'x-pt-client': '198.51.100.9 51234' }), HOST)).toEqual({ ok: false, reason: 'bad-sig' });
    expect(await verify(hdrs(await c(), { 'x-pt-dst': '51.158.243.127 20002' }), HOST)).toEqual({ ok: false, reason: 'bad-sig' });
    expect(await makeTcpClaimVerifier('another-key')(hdrs(await c()), HOST)).toEqual({ ok: false, reason: 'bad-sig' });
    // Signed with the source-published dev default while the edge holds a real key.
    const dflt = await signTcpClaim('dev-hmac-secret-change-in-production-please', HOST, CLIENT, DST);
    expect(await verify(hdrs(dflt), HOST)).toEqual({ ok: false, reason: 'bad-sig' });
    // A v1 PROXY signature is not a tunnel claim, and the other way round.
    const v1 = await signProxyClaim(KEY, HOST, CLIENT, DST);
    expect((await verify(hdrs(null, { 'x-pt-proxy-sig': v1 }), HOST)).ok).toBe(false);
    const tc = await c();
    const [iat, , mac] = tc.split('.');
    expect(await trustedProxyV1Line(hdrs(null, { 'x-pt-proxy-sig': `${Math.floor(Number(iat) / 1000)}.${mac}` }), HOST, KEY)).toBe('PROXY UNKNOWN\r\n');
  });

  test('30 s either side of the edge clock; skew measured on the fleet is a few ms', async () => {
    const verify = makeTcpClaimVerifier(KEY);
    const now = Date.now();
    expect(TCP_CLAIM_MAX_AGE_MS).toBe(30_000);
    expect(await verify(hdrs(await signTcpClaim(KEY, HOST, CLIENT, DST, now - 31_000)), HOST, now)).toEqual({ ok: false, reason: 'stale' });
    expect(await verify(hdrs(await signTcpClaim(KEY, HOST, CLIENT, DST, now + 31_000)), HOST, now)).toEqual({ ok: false, reason: 'stale' });
    expect((await verify(hdrs(await signTcpClaim(KEY, HOST, CLIENT, DST, now - 20_000)), HOST, now)).ok).toBe(true);
    expect((await verify(hdrs(await signTcpClaim(KEY, HOST, CLIENT, DST, now + 20_000)), HOST, now)).ok).toBe(true);
  });

  test('an edge with no real key accepts no claim', async () => {
    const c = await signTcpClaim(KEY, HOST, CLIENT, DST);
    expect(await makeTcpClaimVerifier(null)(hdrs(c), HOST)).toEqual({ ok: false, reason: 'no-key' });
  });

  test('a nonce is remembered exactly as long as its claim could be used', async () => {
    const verify = makeTcpClaimVerifier(KEY, { maxAgeMs: 1_000 });
    const t0 = Date.now();
    const c = await signTcpClaim(KEY, HOST, CLIENT, DST, t0);
    expect((await verify(hdrs(c), HOST, t0)).ok).toBe(true);
    expect(await verify(hdrs(c), HOST, t0 + 1_000)).toEqual({ ok: false, reason: 'replayed' }); // last usable ms
    expect(await verify(hdrs(c), HOST, t0 + 1_001)).toEqual({ ok: false, reason: 'stale' });
    // Later claims prune the expired nonce: memory follows the live window.
    expect((await verify(hdrs(await signTcpClaim(KEY, HOST, CLIENT, DST, t0 + 5_000)), HOST, t0 + 5_000)).ok).toBe(true);
    expect(verify.remembered()).toBe(1);
  });

  test('a full nonce cache drops its oldest entry, never the next tunnel', async () => {
    const verify = makeTcpClaimVerifier(KEY, { maxRemembered: 2 });
    for (let i = 0; i < 5; i++) expect((await verify(hdrs(await signTcpClaim(KEY, HOST, CLIENT, DST)), HOST)).ok).toBe(true);
    expect(verify.remembered()).toBe(2);
  });
});

// The client leaving used to end the guest leg only once the guest had read
// everything queued for it (drain): a guest that never reads kept its socket,
// the kernel buffers and the bytes charged to the edge budget for good, while
// wsProxy had already released the client's admission slot. Repeated, that
// exhausts the process budget and every sandbox on the host gets 1013.
test('a client that leaves a guest that never reads: the guest leg is cut after the wait and its charged bytes are released', async () => {
  const { createWsBudget } = await import('./wsBudget');
  const budget = createWsBudget({ maxBytes: 256 << 20, maxPerSandboxBytes: 64 << 20 });
  // A guest that accepts and never reads, and never closes.
  const guest = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(s) { s.pause(); }, data() {} } });
  // Watch the edge's own guest socket: its close handler runs once it is gone.
  let edgeGuestClosedAt = 0;
  const connect = ((o: Parameters<typeof Bun.connect>[0]) => Bun.connect({
    ...o, socket: { ...o.socket, close(s: any, e: any) { edgeGuestClosedAt ||= Date.now(); return (o.socket.close as any)?.(s, e); } },
  } as any)) as typeof Bun.connect;
  try {
    const lingerMs = 300;   // 15 s in production (endSocket.ts), counted from the last byte that the guest took
    const prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guest.port },
      { budget, sandboxKey: 'sbx_tcp_linger', log: () => {}, connect, closeLingerMs: lingerMs } as Parameters<typeof prepareTcpTunnel>[1]);
    const ws: any = { data: {}, send() { return 1; }, close() {} };
    prepared.attach(ws);
    const chunk = new Uint8Array(1 << 20);
    for (let i = 0; i < 48 && budget.diagnostics().heldBytes < 12 << 20; i++) { ws.data.upstream.send(chunk); await Bun.sleep(1); }
    expect(budget.diagnostics().heldBytes).toBeGreaterThanOrEqual(12 << 20);   // the kernels are full, and this is more than they can still take
    const leftAt = Date.now();
    prepared.close(1000, 'client closed');   // the client left (wsProxy close)
    // The tail a reading guest still takes is the next test. What this pins:
    // the leg is gone after the wait, and its charge with it.
    while (!edgeGuestClosedAt && Date.now() - leftAt < 15_000) await Bun.sleep(20);
    expect(edgeGuestClosedAt - leftAt).toBeGreaterThanOrEqual(lingerMs);
    expect(budget.diagnostics().heldBytes).toBe(0);
  } finally { guest.stop(true); }
}, 20_000);

test.skipIf(process.platform !== 'linux')('a client that leaves a guest that reads slowly: what is still queued here arrives too, however long that takes, and so does a normal end', async () => {
  const { createWsBudget } = await import('./wsBudget');
  const budget = createWsBudget({ maxBytes: 256 << 20, maxPerSandboxBytes: 64 << 20 }), got = new Bun.CryptoHasher('sha256');
  let bytes = 0, end = '', calls: string[] = [];
  const guest = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
    open(s) { ciReceiveBuffer(s); },
    data(s, b) { got.update(b); bytes += b.byteLength; s.pause(); setTimeout(() => s.resume(), 200); },
    close(_s, e: any) { end = e ? e.code : 'normal end'; },
  } });
  cleanups.push(() => guest.stop(true));
  const connect = ((o: any) => Bun.connect({ ...o, socket: { ...o.socket, open(s: Socket<any>) { smallSendBuffer(s); calls = callsTo(s, 'shutdown', 'end', 'terminate'); o.socket.open(s); } } })) as typeof Bun.connect;
  const prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guest.port }, { budget, sandboxKey: 's', log: () => {}, connect, closeLingerMs: 1000 });
  const ws: any = { data: {}, send() { return 1; }, close() {} }, body = crypto.getRandomValues(new Uint8Array(64 << 10)), all = new Bun.CryptoHasher('sha256');
  prepared.attach(ws);
  for (let i = 0; i < 64; i++) { ws.data.upstream.send(body); all.update(body); }
  prepared.close(1000, 'client closed');
  const leftAt = performance.now();
  expect(budget.diagnostics().heldBytes).toBeGreaterThan(2 << 20);
  while (!end && performance.now() - leftAt < 15_000) await Bun.sleep(10);
  expect({ bytes, whole: got.digest('hex') === all.digest('hex'), end, calls, held: budget.diagnostics().heldBytes }).toEqual({ bytes: 4 << 20, whole: true, end: 'normal end', calls: ['shutdown'], held: 0 });
  expect(performance.now() - leftAt).toBeGreaterThan(1500);
}, 20_000);

test.skipIf(process.platform !== 'linux')('a client that leaves a guest that sends on and on: that is not read at full speed, and the guest is let go after the wait', async () => {
  const block = new Uint8Array(1 << 20), pour = (s: Socket<any>) => { while (s.write(block) === block.byteLength); };
  const guest = Bun.listen({ hostname: '127.0.0.1', port: 0, allowHalfOpen: true, socket: { open: pour, drain: pour, data() {}, end() {} } });
  cleanups.push(() => guest.stop(true));
  let read = 0, gone = 0, calls: string[] = [];
  const connect = ((o: any) => Bun.connect({ ...o, socket: { ...o.socket,
    open(s: Socket<any>) { calls = callsTo(s, 'shutdown', 'end', 'terminate'); o.socket.open(s); },
    data(s: Socket<any>, b: Buffer) { read += b.byteLength; o.socket.data(s, b); }, close(s: Socket<any>, e: any) { gone = performance.now(); o.socket.close(s, e); } } })) as typeof Bun.connect;
  const prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guest.port }, { sandboxKey: 's', log: () => {}, connect, closeLingerMs: 1000 });
  prepared.attach({ data: {}, send: () => 1, close() {} } as unknown as ClientSocket);
  for (let i = 0; i < 2; i++) prepared.close(1000, 'client closed');   // the second one changes nothing
  expect(calls).toEqual(['shutdown']);
  const leftAt = performance.now();
  while (!gone && performance.now() - leftAt < 15_000) await Bun.sleep(10);
  expect([gone - leftAt > 1000, read / (gone - leftAt) < 100_000]).toEqual([true, true]);   // bytes per ms
}, 20_000);

test('bytes queued for a guest that is not reading are charged to the sandbox budget: past it the tunnel closes 1013, and the charge is released', async () => {
  const { createWsBudget } = await import('./wsBudget');
  const budget = createWsBudget({ maxBytes: 64 << 20, maxPerSandboxBytes: 1 << 20 });
  let end = '';   // a guest that accepts and never reads
  const guest = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(s) { s.pause(); }, data() {}, close(_s, e: any) { end = e ? e.code : 'normal end'; } } });
  try {
    const prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guest.port }, { budget, sandboxKey: 'sbx_tcp_budget', log: () => {} });
    const closed: Array<[number, string]> = [];
    const ws: any = { data: {}, send() { return 1; }, close(code: number, reason: string) { closed.push([code, reason]); } };
    prepared.attach(ws);
    const chunk = new Uint8Array(256 << 10);
    for (let i = 0; i < 64 && closed.length === 0; i++) { ws.data.upstream.send(chunk); await Bun.sleep(1); }
    expect(closed[0]).toEqual([1013, 'edge memory budget']);
    expect(budget.diagnostics().busiestSandboxBytes).toBeLessThanOrEqual(1 << 20);
    await Bun.sleep(200);
    expect(budget.diagnostics().heldBytes).toBe(0);
    expect(end).toBe('ECONNRESET');   // it has a part of the stream only
  } finally { guest.stop(true); }
});

// A download over a link slower than the guest lost bytes and then ended like a
// complete one. Bun calls drain on every flush, however small, and the tunnel read
// the guest again each time: 512 KiB more for the 64 KiB that went out, up to the
// limit at which send() drops the bytes and says so only with a 0.
describe('a link slower than the guest: every byte arrives before the close, and the edge holds a read or two', () => {
  /** A guest that writes `total` bytes, no two words of them alike, and closes. */
  const sends = (total: number) => {
    const all = new Uint8Array(new Uint32Array(total / 4).map((_, i) => i).buffer);
    const pump = (s: Socket<{ off: number }>) => {
      while (s.data.off < total) {
        const rest = all.subarray(s.data.off, s.data.off + (64 << 10)), n = s.write(rest);
        s.data.off += Math.max(n, 0);
        if (n < rest.byteLength) return;
      }
      s.end(); guest.closed = true;
    };
    const l = Bun.listen<{ off: number }>({ hostname: '127.0.0.1', port: 0, socket: { open(s) { s.data = { off: 0 }; pump(s); }, drain(s) { pump(s); }, data() {} } });
    cleanups.push(() => l.stop(true));
    const guest = { port: l.port, closed: false, hash: new Bun.CryptoHasher('sha256').update(all).digest('hex') };
    return guest;
  };
  /** What is sent to this player waits in a queue, of which it takes 64 KiB at a time. `left`: what is still in there when the close comes. */
  const slowPlayer = (limit: number) => {
    const queue: Uint8Array[] = [], got = new Bun.CryptoHasher('sha256');
    const p = {
      data: {}, held: 0, most: 0, left: -1, closed: undefined as [number, string] | undefined, hash: () => got.digest('hex'),
      getBufferedAmount: () => p.held,
      send(b: Uint8Array) { if (p.closed || p.held >= limit) return 0; queue.push(b.slice()); p.most = Math.max(p.most, p.held += b.byteLength); return -1; },
      close(code: number, reason: string) { p.closed ??= [code, reason]; p.left = p.held; },
      /** Until all of it has arrived, or 15 s. `drain`: something has left the queue. */
      async takes(drain: () => void) {
        for (const end = Date.now() + 15_000; (p.held || !p.closed) && Date.now() < end; await Bun.sleep(0)) {
          if (!p.held) continue;
          for (let room = 64 << 10; room && queue.length;) {
            const out = queue[0]!.subarray(0, room);
            got.update(out); p.held -= out.byteLength; room -= out.byteLength;
            if (out.byteLength < queue[0]!.byteLength) queue[0] = queue[0]!.subarray(out.byteLength); else queue.shift();
          }
          if (!p.closed) drain();
        }
      },
    };
    return p;
  };
  /** The client is attached `late` ms after the guest connected. It is Bun's ServerWebSocket as measured on 1.4.2: it queues while less than the limit is held, and drops from there on. */
  const download = async (total: number, late: number) => {
    const guest = sends(total), prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guest.port }, { log: () => {} });
    if (late) await Bun.sleep(late);
    const closedBefore = guest.closed, client = slowPlayer(PREVIEW_WS_BACKPRESSURE_BYTES);
    prepared.attach(client as any);
    await client.takes(() => prepared.drain());
    return { closed: client.closed, left: client.left, whole: client.hash() === guest.hash, most: client.most <= 2 << 20, closedBefore };
  };
  const good = { closed: [1000, 'guest closed'], left: 0, whole: true, most: true };

  test('48 MiB', async () => { expect(await download(48 << 20, 0)).toMatchObject(good); }, 20_000);
  test('24 MiB, the client attached late', async () => { expect(await download(24 << 20, 100)).toMatchObject(good); }, 20_000);
  test('640 KiB from a guest that had closed before the client was attached', async () => {
    expect(await download(640 << 10, 100)).toEqual({ ...good, closedBefore: true } as any);
  }, 20_000);
  test('48 MiB through a real WebSocket, served as the edge serves it, to the control plane\'s end of the tunnel', async () => {
    const guest = sends(48 << 20), prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guest.port }, { log: () => {} });
    const handlers = makeWsProxyHandlers({ pendingBufferBytes: 1 << 20, log: () => {} });
    let ws: ServerWebSocket<WsProxyData> | undefined, most = 0;
    const edge = Bun.serve<WsProxyData>({
      hostname: '127.0.0.1', port: 0,
      fetch: (req, srv) => srv.upgrade(req, { data: { upstreamUrl: '', upstreamHeaders: {}, pendingFromClient: [], pendingBytes: 0, prepared } }) ? undefined : new Response('not a WebSocket', { status: 400 }),
      websocket: { ...handlers, ...PREVIEW_WS_SERVE_LIMITS, open(s) { ws = s; handlers.open(s); } },
    });
    cleanups.push(() => edge.stop(true));
    slowLinkSendBuffer(edge.port!);
    const limits = { maxMessageBytes: 8 << 20, answerMs: 10_000, pendingBufferBytes: 1 << 20 };
    const leg = await prepareGuestWebSocket({ hostname: '127.0.0.1', port: edge.port!, pathAndQs: '/', headers: {} }, limits, { log: () => {} });
    const player = slowPlayer(Infinity);
    leg.attach(player as any);
    await player.takes(() => { most = Math.max(most, ws!.getBufferedAmount()); if (!player.held) leg.drain(); });
    expect({ closed: player.closed, left: player.left, whole: player.hash() === guest.hash, most: most <= 2 << 20 }).toEqual(good as any);
  }, 20_000);
});

test('a tunnel that loses bytes ends with a reset, never like a complete stream', async () => {
  const tunnel = async (sent: number, opts: { reads?: boolean; onOpen?: (s: any) => void } = {}) => {
    const saw: { guest?: string; client?: [number, string] } = {};
    let accepted = false;
    const guest = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
      open(s) { accepted = true; opts.onOpen?.(s); if (opts.reads === false) s.pause(); },
      data(s) { if (opts.reads !== false) s.write('answer'); },
      close(_s, e: any) { saw.guest = e ? e.code : 'normal end'; },
    } });
    cleanups.push(() => guest.stop(true));
    const prepared = await prepareTcpTunnel({ hostname: '127.0.0.1', port: guest.port }, { log: () => {} });
    while (!accepted) await Bun.sleep(1);
    if (opts.onOpen) await Bun.sleep(50);   // what the guest did on open comes before the attach
    const ws: any = { data: {}, send: () => sent, close(code: number, reason: string) { saw.client ??= [code, reason]; } };
    prepared.attach(ws);
    const end = async () => { for (let i = 0; i < 200 && !(saw.guest && saw.client); i++) await Bun.sleep(10); return saw; };
    return { saw, prepared, end, toGuest: (b: Uint8Array) => ws.data.upstream.send(b) };
  };
  // send() drops the guest's answer, or what it said before the client was attached.
  const dropped = await tunnel(0);
  dropped.toGuest(new Uint8Array(1));
  expect(await dropped.end()).toEqual({ guest: 'ECONNRESET', client: [1011, 'client not reading'] });
  const first = await tunnel(0, { onOpen: (s) => s.write('hello') });
  expect(await first.end()).toEqual({ guest: 'ECONNRESET', client: [1011, 'client not reading'] });
  // The guest itself resets before the client is attached.
  const reset = await tunnel(1, { onOpen: (s) => { s.write('hello'); s.terminate(); } });
  expect((await reset.end()).client).toEqual([1011, 'guest reset']);
  // The guest does not read, and what is queued for it goes over the cap.
  const unread = await tunnel(1, { reads: false });
  for (let i = 0; i < 128 && !unread.saw.client; i++) { unread.toGuest(new Uint8Array(1 << 20)); await Bun.sleep(1); }
  expect(await unread.end()).toEqual({ guest: 'ECONNRESET', client: [1011, 'guest not reading'] });
  // The control plane is gone without a close frame, or nobody says why it ended; then one whose player finished.
  for (const code of [1006, undefined]) {
    const broke = await tunnel(1);
    broke.prepared.close(code);
    expect((await broke.end()).guest).toBe('ECONNRESET');
  }
  const finished = await tunnel(1);
  finished.prepared.close(1000, 'client closed');
  expect((await finished.end()).guest).toBe('normal end');
});

// The kernel says only once that a guest was reset: to close(), or to a write that comes first.
test('a guest that is reset in the middle of its answer: the client gets all that arrived and then an error, and nothing stays charged. One that had ended before gives a normal close', async () => {
  const answer = new Uint8Array(100_000).fill(1), { createWsBudget } = await import('./wsBudget');
  const saw = async (goes: (guest: Socket<any>, say: () => void) => unknown) => {
    let guest!: Socket<any>, got = 0, closed: [number, string] | undefined;
    const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(s) { guest = s; s.write(answer); }, data() {} } });
    cleanups.push(() => l.stop(true));
    const budget = createWsBudget({ maxBytes: 1 << 20, maxPerSandboxBytes: 1 << 20 });
    const ws: any = { data: {}, send(b: Uint8Array) { return got += b.byteLength; }, close(code: number, reason: string) { closed ??= [code, reason]; } };
    (await prepareTcpTunnel({ hostname: '127.0.0.1', port: l.port }, { log: () => {}, budget })).attach(ws);
    while (got < answer.byteLength) await Bun.sleep(1);
    await goes(guest, () => ws.data.upstream.send(new Uint8Array(10)));
    while (!closed) await Bun.sleep(1);
    return [got, ...closed, budget.diagnostics().heldBytes];
  };
  const reset = [answer.byteLength, 1011, 'guest reset', 0], normal = [answer.byteLength, 1000, 'guest closed', 0];
  expect(await saw((guest) => guest.terminate())).toEqual(reset);
  expect(await saw((guest, say) => { guest.terminate(); say(); })).toEqual(reset);
  expect(await saw(async (guest, say) => { guest.pause(); say(); await Bun.sleep(20); guest.end(); })).toEqual(reset);   // it leaves something unread
  expect(await saw((guest) => guest.end())).toEqual(normal);
  if (process.platform === 'linux') expect(await saw((guest, say) => { guest.end(); say(); say(); })).toEqual(normal);   // the first brings a reset, the second meets it
});
