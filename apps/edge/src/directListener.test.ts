// THE DIRECT LISTENER, in process: a real TLS Bun.serve, real fetch and WebSocket clients, a fake
// control plane (its admission and sync answers) and fake guest legs that record what they were
// handed. What is asserted is the listener's half of directRouting.ts: the order a request is
// judged in, what reaches the guest legs, and what holds an open socket to its grant.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDirectRouting, directWsLimits, DIRECT_WS_MAX_MESSAGE_BYTES, DIRECT_WS_HELD_BUDGET_BYTES, type GuestCall } from './directListener';
import { signDirectClose, DIRECT_CLOSE_ACK_HEADER } from './directRouting';

const SECRET = 'direct-listener-test-secret-0123456789abcdef';
const HOST_ID = 'host_01KDIRECT0TEST0HOST00000AB';
const LABEL = '01kdirect0test0host00000ab';
const SUFFIX = 'h.sbx.test';
const SHORT = '01kdvrect0test0sandb0x0aaa'; // Crockford base32: no i, l, o, u
const SBX = `sbx_${SHORT.toUpperCase()}`;
const OTHER_SHORT = '01kdvrect0test0sandb0x0bbb';
const HOSTNAME = `8080-${SHORT}.${LABEL}.${SUFFIX}`;
const BROWSER_HOSTNAME = `3000-${SHORT}.${LABEL}.${SUFFIX}`;

const b64u = (u: Uint8Array) => Buffer.from(u).toString('base64url');
async function token(s: string, p: number, opts: { x?: number; g?: number; secret?: string } = {}): Promise<string> {
  const payload = new TextEncoder().encode(JSON.stringify({ s, p, g: opts.g ?? 0, x: opts.x ?? Math.floor(Date.now() / 1000) + 600 }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(opts.secret ?? SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `${b64u(payload)}.${b64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, payload)))}`;
}

// ── the fake control plane ─────────────────────────────────────────────────
type Admit = { short_id: string; port: number; token: string; upgrade: boolean; suffix?: string };
const admits: Admit[] = [];
const syncs: any[] = [];
let admitAnswer: (a: Admit) => { status: number; body: any } = () => ({ status: 200, body: okRoute() });
let syncAnswer: (b: any) => { status: number; body: any } = () => ({ status: 200, body: { close: [] } });
const okRoute = (over: Record<string, unknown> = {}) => ({
  ok: true, browser: false, cache_ms: 1000,
  route: { id: SBX, internal_ip: '10.42.7.9', ports: [8080, 3000], org_id: 'org_x', state: 'running', deleted: false,
    exposures: { '8080': { public: false, generation: 0 }, '3000': { public: false, generation: 0 } }, auto_resume: true },
  ...over,
});
const cpAuth: string[] = [];
const fakeCp: typeof fetch = (async (input: any, init?: any) => {
  const url = String(input);
  cpAuth.push(String(init?.headers?.authorization ?? ''));
  const body = JSON.parse(String(init?.body ?? '{}'));
  if (url.endsWith('/internal/hosts/self/direct-admit')) { admits.push(body); const a = admitAnswer(body); return Response.json(a.body, { status: a.status }); }
  if (url.endsWith('/internal/hosts/self/direct-sync')) { syncs.push(body); const a = syncAnswer(body); return Response.json(a.body, { status: a.status }); }
  return new Response('no', { status: 404 });
}) as any;

// ── the fake guest legs ────────────────────────────────────────────────────
const calls: GuestCall[] = [];
const wsEvents: string[] = [];
let wakes = 0;

let routing: ReturnType<typeof makeDirectRouting>;
let port = 0;
let dir = '';

function makeRouting(env: Record<string, string> = {}, over: Partial<Parameters<typeof makeDirectRouting>[0]> = {}) {
  return makeDirectRouting({
    env: {
      EDGE_DIRECT_PORT: String(port), EDGE_DIRECT_HOSTNAME: '127.0.0.1', EDGE_DIRECT_SUFFIX: SUFFIX,
      EDGE_DIRECT_TLS_CERT_FILE: join(dir, 'tls.crt'), EDGE_DIRECT_TLS_KEY_FILE: join(dir, 'tls.key'),
      EDGE_DIRECT_SYNC_MS: '60000', EDGE_DIRECT_LEASE_MS: '400', EDGE_DIRECT_TLS_FROM_CP: '0', ...env,
    },
    hostId: HOST_ID, hmacSecret: SECRET, cpBase: 'http://cp.test', cpToken: 'host-key', cpConfigured: true,
    isRevoked: (t) => t === revokedToken,
    verifyToken: async (t, s, p, g) => {
      const c = JSON.parse(Buffer.from(t.split('.')[0]!, 'base64url').toString());
      return c.s === s && c.p === p && (c.g ?? 0) === g;
    },
    wake: async (_s, r) => { wakes++; return { ...r, state: 'running', internalIp: '10.42.7.9' }; },
    notFound: async (reason) => new Response('not found', { status: 404, headers: { 'x-pt-edge-verdict': reason } }),
    forwardToGuest: async (_req, _srv, call) => {
      calls.push(call);
      call.direct?.served();
      return new Response('from guest', { headers: { 'x-pt-edge-served': '1', server: 'guest-server', 'content-security-policy': "default-src 'self'" } });
    },
    upgradeToGuest: async (req, srv, call) => {
      calls.push(call);
      const ok = srv.upgrade(req, { data: { direct: { fullId: call.direct!.fullId, port: call.direct!.port, token: call.direct!.token, plumbing: call.direct!.plumbing, leaseUntil: 0 }, release: call.direct!.release } });
      if (!ok) return new Response('upgrade failed', { status: 500 });
      call.direct!.served();
      return undefined as any;
    },
    wsHandlers: {
      open(ws: any) { wsEvents.push('open'); ws.send('hello from guest'); },
      message(ws: any, m: any) { ws.send(`echo ${m}`); },
      close(ws: any, code?: number) { wsEvents.push(`close ${code}`); ws.data.release?.(); },
    },
    idleTimeoutS: 30, maxRequestBodyBytes: 1 << 20,
    fetchImpl: fakeCp, log: () => {},
    ...over,
  });
}

let revokedToken = '';

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'edge-direct-'));
  const p = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.crt'), '-days', '2', '-subj', `/CN=*.${LABEL}.${SUFFIX}`,
    '-addext', `subjectAltName=DNS:*.${LABEL}.${SUFFIX}`]);
  if (p.exitCode !== 0) throw new Error(`openssl: ${p.stderr.toString()}`);
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  port = l.port; l.stop(true);
  routing = makeRouting();
  routing.start();
  expect(routing.listeningPort()).toBe(port);
});

afterAll(() => { routing?.stop(); });

const reset = () => { admits.length = 0; syncs.length = 0; calls.length = 0; wsEvents.length = 0; admitAnswer = () => ({ status: 200, body: okRoute() }); syncAnswer = () => ({ status: 200, body: { close: [] } }); };

async function get(host: string, path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`https://127.0.0.1:${port}${path}`, { headers: { host, ...headers }, tls: { rejectUnauthorized: false } } as any);
  return { status: res.status, verdict: res.headers.get('x-pt-edge-verdict'), headers: res.headers, text: await res.text() };
}

function ws(host: string, path: string, headers: Record<string, string> = {}) {
  const sock = new WebSocket(`wss://127.0.0.1:${port}${path}`, { headers: { host, ...headers }, tls: { rejectUnauthorized: false } } as any);
  const got: string[] = [];
  const closed = new Promise<{ code: number; reason: string }>((r) => sock.addEventListener('close', (e) => r({ code: e.code, reason: e.reason })));
  const opened = new Promise<boolean>((r) => { sock.addEventListener('open', () => r(true)); sock.addEventListener('close', () => r(false)); });
  sock.addEventListener('message', (e) => got.push(String(e.data)));
  return { sock, got, closed, opened };
}

test('a valid token for this host is admitted once by the control plane, served through the guest leg with https and the client\'s peer, and gets the CP path\'s security headers', async () => {
  reset();
  const t = await token(SBX, 8080);
  const r = await get(HOSTNAME, `/page?x=1&t=${t}`, { 'x-forwarded-proto': 'http', 'x-forwarded-for': '6.6.6.6' });
  expect(r.status).toBe(200);
  expect(r.text).toBe('from guest');
  expect(admits).toEqual([{ short_id: SHORT, port: 8080, token: t, upgrade: false, suffix: SUFFIX }]);
  expect(cpAuth.at(-1)).toBe('Bearer host-key');
  const c = calls[0]!;
  expect(c.pathAndQs).toBe('/page?x=1');
  expect(c.incoming.get('x-forwarded-proto')).toBe('https');
  expect(c.clientIp).toBe('127.0.0.1');
  expect(c.route.internalIp).toBe('10.42.7.9');
  expect(r.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  expect(r.headers.get('server')).toBeNull();
  // Appended: the app's own policy is kept, the frame-ancestors one added.
  expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
  expect(r.headers.get('content-security-policy')).toContain('frame-ancestors https://platinum.dev');
  // A second request within the CP's TTL costs no round trip.
  expect((await get(HOSTNAME, `/again?t=${t}`)).status).toBe(200);
  expect(admits.length).toBe(1);
});

test('refused before any control-plane round trip: another host, no token, a live link, a forged or foreign token, a revoked one, a tunnel', async () => {
  reset();
  const t = await token(SBX, 8080);
  const cases: [string, string, Record<string, string>, string][] = [
    [`8080-${SHORT}.otherhost.${SUFFIX}`, `/?t=${t}`, {}, 'host-format'],
    [`8080-${SHORT}.sbx.test`, `/?t=${t}`, {}, 'host-format'],
    [`8080-${SHORT}.x.${LABEL}.${SUFFIX}`, `/?t=${t}`, {}, 'host-format'],
    [HOSTNAME, '/', {}, 'token-required'],
    [HOSTNAME, '/?t=lv1.abc.def', {}, 'live-link-not-direct'],
    [HOSTNAME, `/?t=${await token(SBX, 8080, { secret: 'not-ours-' + 'y'.repeat(40) })}`, {}, 'bad-token'],
    [HOSTNAME, `/?t=${await token(SBX, 9090)}`, {}, 'bad-token'],
    [HOSTNAME, `/?t=${await token(`sbx_${OTHER_SHORT.toUpperCase()}`, 8080)}`, {}, 'bad-token'],
    [HOSTNAME, `/?t=${await token(SBX, 8080, { x: 100 })}`, {}, 'bad-token'],
  ];
  for (const [host, path, headers, verdict] of cases) {
    const r = await get(host, path, headers);
    expect({ host, path, verdict: r.verdict }).toEqual({ host, path, verdict });
    expect(r.status).toBe(404);
  }
  revokedToken = await token(SBX, 8080, { g: 0, x: Math.floor(Date.now() / 1000) + 601 });
  expect((await get(HOSTNAME, `/?t=${revokedToken}`)).verdict).toBe('bad-token');
  revokedToken = '';
  // A raw TCP tunnel (tcpTunnel.ts) is the CP ingress's, never direct.
  const tunnel = ws(HOSTNAME, `/?t=${t}`, { 'x-pt-tcp': '1' });
  expect(await tunnel.opened).toBe(false);
  expect(admits).toEqual([]);
  expect(calls).toEqual([]);
});

test('the control plane\'s refusal is the answer, and a route hint in the request is never read', async () => {
  reset();
  const t = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 700 });
  admitAnswer = () => ({ status: 409, body: { ok: false, reason: 'handoff-active', cache_ms: 0 } });
  const r = await get(HOSTNAME, `/?t=${t}`, { 'x-pt-route': btoa(JSON.stringify({ id: SBX, internalIp: '10.42.0.66', ports: [8080], state: 'running' })), 'x-pt-route-sig': 'forged' });
  expect(r.status).toBe(409);
  expect(r.verdict).toBe('handoff-active');
  expect(calls).toEqual([]);
  // Admitted: the route served is the CP's, not the hint's.
  admitAnswer = () => ({ status: 200, body: okRoute() });
  const t2 = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 701 });
  await get(HOSTNAME, `/?t=${t2}`, { 'x-pt-route': btoa(JSON.stringify({ id: SBX, internalIp: '10.42.0.66' })) });
  expect(calls[0]!.route.internalIp).toBe('10.42.7.9');
  // A CP that does not answer is never an admission.
  admitAnswer = () => { throw new Error('down'); };
  const t3 = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 702 });
  expect((await get(HOSTNAME, `/?t=${t3}`)).verdict).toBe('direct-admission-unavailable');
  // A route for another sandbox than the token's is refused.
  admitAnswer = () => ({ status: 200, body: okRoute({ route: { ...okRoute().route, id: `sbx_${OTHER_SHORT.toUpperCase()}` } }) });
  const t4 = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 703 });
  expect((await get(HOSTNAME, `/?t=${t4}`)).verdict).toBe('no-such-sandbox');
});

test('a browser\'s display stream never goes direct; the edge\'s own gate judges the CP\'s route (generation) and wakes only after it', async () => {
  reset();
  admitAnswer = () => ({ status: 200, body: okRoute({ browser: true }) });
  const t = await token(SBX, 3000);
  for (const p of ['/.pt/screen', '/%2Ept/screen', '/.PT/screen']) {
    expect((await get(BROWSER_HOSTNAME, `${p}?t=${t}`)).verdict).toBe('live-screen-needs-live-link');
  }
  // A rotated port: the CP's route says generation 1, the token carries 0.
  admitAnswer = () => ({ status: 200, body: okRoute({ route: { ...okRoute().route, exposures: { '8080': { public: false, generation: 1 } } } }) });
  const t0 = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 800 });
  expect((await get(HOSTNAME, `/?t=${t0}`)).verdict).toBe('bad-token');
  // Stopped: woken (through the gate) only for an admitted, valid token.
  const before = wakes;
  admitAnswer = () => ({ status: 200, body: okRoute({ route: { ...okRoute().route, state: 'stopped', internal_ip: null } }) });
  const t1 = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 801 });
  expect((await get(HOSTNAME, `/?t=${t1}`)).status).toBe(200);
  expect(wakes).toBe(before + 1);
  expect(calls.at(-1)!.justWoke).toBe(true);
});

test('an open direct socket: metered and reported, closed when the CP names it, and closed when no report confirms it for the lease', async () => {
  reset();
  await routing.sync(); // what earlier tests served
  syncs.length = 0;
  const t = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 900 });
  const a = ws(HOSTNAME, `/socket?t=${t}`);
  expect(await a.opened).toBe(true);
  a.sock.send('ping');
  for (let i = 0; i < 50 && a.got.length < 2; i++) await Bun.sleep(10);
  expect(a.got).toEqual(['hello from guest', 'echo ping']);
  expect(admits.at(-1)!.upgrade).toBe(true);
  // The report: the grant, the request served, the sandbox active.
  syncAnswer = (b) => ({ status: 200, body: { close: [] } });
  await routing.sync();
  expect(syncs[0].sockets).toEqual([{ sandbox: SBX, port: 8080, token: t, count: 1 }]);
  expect(syncs[0].served).toEqual({ [SBX]: 1 });
  expect(syncs[0].active).toEqual([SBX]);
  // The CP names it: closed 1008.
  syncAnswer = (b) => ({ status: 200, body: { close: [{ sandbox: SBX, port: 8080, token: t, reason: 'revoked' }] } });
  await routing.sync();
  expect((await a.closed).code).toBe(1008);
  // Another socket, and a CP that stops answering: the lease (400 ms here) closes it.
  const t2 = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 901 });
  const b = ws(HOSTNAME, `/socket?t=${t2}`);
  expect(await b.opened).toBe(true);
  syncAnswer = () => ({ status: 503, body: {} });
  await Bun.sleep(450);
  await routing.sync();
  const c = await b.closed;
  expect(c.code).toBe(1012);
  expect(c.reason).toContain('lease expired');
});

test('the CP\'s close (a handoff): open sockets close, new requests are refused while it holds, and only a valid claim does it', async () => {
  reset();
  // A sandbox of its own: the close holds it for the rest of the file.
  const SBX = `sbx_${OTHER_SHORT.toUpperCase()}`, HOSTNAME = `8080-${OTHER_SHORT}.${LABEL}.${SUFFIX}`;
  admitAnswer = () => ({ status: 200, body: okRoute({ route: { ...okRoute().route, id: SBX } }) });
  const t = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 1000 });
  const a = ws(HOSTNAME, `/socket?t=${t}`);
  expect(await a.opened).toBe(true);
  const req = (h: string | null) => new Request('http://edge/close', { method: 'POST', headers: h ? { 'x-pt-direct-close': h } : {} });
  // A claim under another key, or a stale one, does nothing.
  expect((await routing.control(req(await signDirectClose('wrong-' + 'z'.repeat(40), { s: SBX, b: 5000, iat: Math.floor(Date.now() / 1000) })), new URL('http://edge/close'))).status).toBe(403);
  expect((await routing.control(req(await signDirectClose(SECRET, { s: SBX, b: 5000, iat: Math.floor(Date.now() / 1000) - 600 })), new URL('http://edge/close'))).status).toBe(403);
  expect((await routing.control(req(null), new URL('http://edge/close'))).status).toBe(403);
  expect(a.sock.readyState).toBe(WebSocket.OPEN);
  const res = await routing.control(req(await signDirectClose(SECRET, { s: SBX, b: 5000, iat: Math.floor(Date.now() / 1000) })), new URL('http://edge/close'));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ closed: 1, blocked_ms: 5000 });
  expect((await a.closed).code).toBe(1008);
  // Held: refused before the CP is asked, even with an admission the edge has cached.
  const n = admits.length;
  expect((await get(HOSTNAME, `/?t=${t}`)).verdict).toBe('direct-held');
  const b = ws(HOSTNAME, `/socket?t=${t}`);
  expect(await b.opened).toBe(false);
  expect(admits.length).toBe(n);
});

test('off unless every piece is there, each named', () => {
  const off = makeRouting({ EDGE_DIRECT_SUFFIX: '' }, { hmacSecret: null, cpConfigured: false, hostId: 'h_1.bad' });
  expect(off.enabled).toBe(false);
  expect(off.problems.join('; ')).toContain('EDGE_DIRECT_SUFFIX');
  expect(off.problems.join('; ')).toContain('EDGE_HMAC_SECRET');
  expect(off.problems.join('; ')).toContain('CONTROL_PLANE_URL');
  expect(off.problems.join('; ')).toContain('host label');
  expect(makeRouting({ EDGE_DIRECT_PORT: '' }).enabled).toBe(false);
});

test('a new certificate on disk is picked up without dropping the listener; a broken one keeps the old one serving', async () => {
  const p2 = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(dir, 'tls2.key'), '-out', join(dir, 'tls2.crt'), '-days', '3', '-subj', `/CN=*.${LABEL}.${SUFFIX}`]);
  expect(p2.exitCode).toBe(0);
  // A key that does not match the certificate: refused, the old listener serves on.
  writeFileSync(join(dir, 'tls.crt'), await Bun.file(join(dir, 'tls2.crt')).text());
  expect(routing.listen()).toBe(true);
  reset();
  const t = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 1100 });
  expect((await get(HOSTNAME, `/?t=${t}`)).status).toBe(200);
  // The matching pair: swapped in.
  writeFileSync(join(dir, 'tls.key'), await Bun.file(join(dir, 'tls2.key')).text());
  expect(routing.listen()).toBe(true);
  const t2 = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 1101 });
  expect((await get(HOSTNAME, `/?t=${t2}`)).status).toBe(200);
});

test('no certificate yet: the edge asks its control plane with a CSR and starts serving on what comes back', async () => {
  const { makeTestCa } = await import('./testCa.fixture');
  const ca = makeTestCa();
  const empty = mkdtempSync(join(tmpdir(), 'edge-direct-cp-cert-'));
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const p2 = l.port; l.stop(true);
  let asked = 0;
  const cpWithCerts: typeof fetch = (async (input: any, init?: any) => {
    if (String(input).endsWith('/internal/hosts/self/direct-cert')) {
      asked++;
      const b = JSON.parse(init.body);
      expect(b.name).toBe(`*.${LABEL}.${SUFFIX}`);
      return Response.json({ certificate: ca.sign(new Uint8Array(Buffer.from(b.csr, 'base64url'))) });
    }
    return fakeCp(input, init);
  }) as any;
  const r = makeRouting({ EDGE_DIRECT_PORT: String(p2), EDGE_DIRECT_TLS_FROM_CP: '1',
    EDGE_DIRECT_TLS_CERT_FILE: join(empty, 'direct', 'tls.crt'), EDGE_DIRECT_TLS_KEY_FILE: join(empty, 'direct', 'tls.key') }, { fetchImpl: cpWithCerts });
  r.start();
  for (let i = 0; i < 100 && r.listeningPort() !== p2; i++) await Bun.sleep(20);
  try {
    expect(asked).toBe(1);
    expect(r.listeningPort()).toBe(p2);
    reset();
    const t = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 1200 });
    const res = await fetch(`https://127.0.0.1:${p2}/?t=${t}`, { headers: { host: HOSTNAME }, tls: { rejectUnauthorized: false } } as any);
    expect(res.status).toBe(200);
  } finally { r.stop(); }
});

// ── what one tenant can make this listener hold (security review of #4305) ──────

test('limits: client messages at most 1 MiB, and only as many sockets as fit a 512 MiB budget at that size', () => {
  const d = directWsLimits({});
  expect(d).toEqual({ maxMessageBytes: 1024 * 1024, heldBudgetBytes: 512 * 1024 * 1024, maxActive: 512, maxPerSandbox: 64, maxPerAddr: 384, maxPerOrg: 384 });
  // The env may lower the message cap, never raise it; every count stays inside the budget.
  for (const env of [{ EDGE_DIRECT_WS_MAX_MESSAGE_BYTES: String(64 << 20) }, { EDGE_DIRECT_WS_MAX_PER_SANDBOX: '100000' }, { EDGE_DIRECT_WS_HELD_BUDGET_BYTES: String(64 << 30) }, { EDGE_DIRECT_WS_MAX_PER_ADDR: 'x' }]) {
    const l = directWsLimits(env);
    expect(l.maxMessageBytes).toBeLessThanOrEqual(DIRECT_WS_MAX_MESSAGE_BYTES);
    expect(l.maxActive * l.maxMessageBytes).toBeLessThanOrEqual(2 * 1024 * 1024 * 1024);
    expect(Math.max(l.maxPerSandbox, l.maxPerAddr, l.maxPerOrg)).toBeLessThanOrEqual(l.maxActive);
  }
  expect(directWsLimits({ EDGE_DIRECT_WS_MAX_MESSAGE_BYTES: String(256 << 10) }).maxActive).toBe(DIRECT_WS_HELD_BUDGET_BYTES / (256 << 10));
});

test('a client message over 1 MiB ends the socket and never reaches the guest; one under it does', async () => {
  reset();
  const t = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 1300 });
  const a = ws(HOSTNAME, `/socket?t=${t}`);
  expect(await a.opened).toBe(true);
  a.sock.send('x'.repeat(900 * 1024));
  for (let i = 0; i < 100 && a.got.length < 2; i++) await Bun.sleep(10);
  expect(a.got[1]?.length).toBe('echo '.length + 900 * 1024);
  a.sock.send('y'.repeat(2 * 1024 * 1024));
  // Bun drops the connection (1006 at the client) rather than send 1009; either way it is over.
  expect([1006, 1009]).toContain((await a.closed).code);
  expect(a.got.some((m) => m.length > 2 * 1024 * 1024)).toBe(false);
});

test('per sandbox: the socket over the cap is refused 503 before any guest is dialled', async () => {
  reset();
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const p2 = l.port; l.stop(true);
  const r = makeRouting({ EDGE_DIRECT_PORT: String(p2), EDGE_DIRECT_WS_MAX_PER_SANDBOX: '2' });
  r.start();
  try {
    const t = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 1400 });
    const open = () => new WebSocket(`wss://127.0.0.1:${p2}/s?t=${t}`, { headers: { host: HOSTNAME }, tls: { rejectUnauthorized: false } } as any);
    const opened = (w: WebSocket) => new Promise<boolean>((res) => { w.addEventListener('open', () => res(true)); w.addEventListener('close', () => res(false)); });
    const [a, b, c] = [open(), open(), open()];
    const results = await Promise.all([opened(a), opened(b), opened(c)]);
    expect(results.filter(Boolean).length).toBe(2);
    const n = calls.length;
    const d = open();
    expect(await opened(d)).toBe(false);
    expect(calls.length).toBe(n);
    for (const w of [a, b, c, d]) w.close();
  } finally { r.stop(); }
});

test('idle connections: a kept-alive one closes after the direct listener\'s short timeout, one that never sends a request or a handshake by ~10 s', async () => {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const p2 = l.port; l.stop(true);
  // The :80 edge's idle timeout is the 30 s the factory passes; the direct listener's own is 2 s here.
  const r = makeRouting({ EDGE_DIRECT_PORT: String(p2), EDGE_DIRECT_IDLE_TIMEOUT_S: '2' });
  r.start();
  try {
    const t = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 1600 });
    const conn = (mode: 'request' | 'handshake-only' | 'no-handshake') => new Promise<{ ok: boolean; ms: number }>((resolve) => {
      let ok = false;
      let t0 = Date.now();
      const done = () => resolve({ ok, ms: Date.now() - t0 });
      void Bun.connect({
        hostname: '127.0.0.1', port: p2, ...(mode === 'no-handshake' ? {} : { tls: { rejectUnauthorized: false } }),
        socket: {
          open() { if (mode === 'no-handshake') ok = true; },
          handshake(s) {
            if (mode === 'handshake-only') { ok = true; return; }
            s.write(`GET /k?t=${t} HTTP/1.1\r\nhost: ${HOSTNAME}\r\n\r\n`);
          },
          data(_s, d) { if (mode === 'request' && d.toString().startsWith('HTTP/1.1 200')) { ok = true; t0 = Date.now(); } },
          close: done, error: done,
        },
      }).catch(done);
      setTimeout(done, 25_000);
    });
    const [kept, hs, raw] = await Promise.all([conn('request'), conn('handshake-only'), conn('no-handshake')]);
    // After its response, kept alive and silent: closed in the listener's 2 s (Bun sweeps every few
    // seconds), not the 30 s the :80 edge would give it.
    expect(kept.ok).toBe(true);
    expect(kept.ms).toBeLessThan(8_000);
    // Before any request Bun holds a connection ~10 s whatever idleTimeout is: TLS done and silent,
    // or the handshake never started. That, with the per-source cap in nftables, bounds a slow client.
    for (const c of [hs, raw]) { expect(c.ok).toBe(true); expect(c.ms).toBeLessThan(15_000); }
  } finally { r.stop(); }
}, 30_000);

test('requests in flight past the cap are answered 503 at once', async () => {
  reset();
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const p2 = l.port; l.stop(true);
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  const r = makeRouting({ EDGE_DIRECT_PORT: String(p2), EDGE_DIRECT_MAX_PENDING_REQUESTS: '1' }, {
    forwardToGuest: async () => { await held; return new Response('late', { headers: { 'x-pt-edge-served': '1' } }); },
  });
  r.start();
  try {
    const t = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 1500 });
    const get2 = (path: string) => fetch(`https://127.0.0.1:${p2}${path}?t=${t}`, { headers: { host: HOSTNAME }, tls: { rejectUnauthorized: false } } as any);
    const first = get2('/a');
    await Bun.sleep(100);
    const second = await get2('/b');
    expect(second.status).toBe(503);
    expect(second.headers.get('x-pt-edge-verdict')).toBe('direct-busy');
    open();
    expect((await first).status).toBe(200);
  } finally { r.stop(); }
});

test('its own process: :80 relays the CP\'s close over the unix socket, and passes on only an answer the direct process signed', async () => {
  // Short: a unix socket path is at most ~108 bytes.
  const sockDir = mkdtempSync('/tmp/edc-');
  const sock = join(sockDir, 'c.sock');
  const directProc = makeRouting({ EDGE_DIRECT_CONTROL_SOCKET: sock });
  await directProc.startControl();
  const proxyProc = makeRouting({ EDGE_DIRECT_CONTROL_SOCKET: sock }, { fetchImpl: fetch });
  const SBX2 = `sbx_${'01kdvrect0test0sandb0x0ccc'.toUpperCase()}`;
  const claim = await signDirectClose(SECRET, { s: SBX2, b: 1000, iat: Math.floor(Date.now() / 1000) });
  const req = (h: Record<string, string>) => new Request('http://edge/close', { method: 'POST', headers: h });
  let squatter: { stop(force?: boolean): unknown } | null = null;
  try {
    expect((statSync(sock).mode & 0o777).toString(8)).toBe('600');
    const relayed = await proxyProc.forwardControl(req({ 'x-pt-direct-close': claim }), new URL('http://edge/close'));
    expect(relayed.status).toBe(200);
    expect(await relayed.json()).toEqual({ closed: 0, blocked_ms: 1000 });
    expect(directProc.sockets.isBlocked(SBX2)).toBe(true);
    // A forged claim is refused by the listener's process (its 403 is signed too).
    expect((await proxyProc.forwardControl(req({ 'x-pt-direct-close': 'a.b' }), new URL('http://edge/close'))).status).toBe(403);
    // The watchdog's probe.
    const probe = () => fetch(`http://direct-control.pt.invalid/health`, { unix: sock } as any);
    expect(await (await probe()).text()).toBe('ok 0\n');
    directProc.stop();
    // fetch keeps its connection to the socket, and its own thread learns a moment later that it was closed. A
    // request sent before that is reset, which is a 503 as it must be, and not yet the case below. So wait until a
    // request finds no connection to reuse and has to open one.
    for (let i = 0, reset = true; i < 200 && reset; i++) {
      reset = await probe().then(() => true, (e) => e?.code === 'ECONNRESET');
      if (reset) await Bun.sleep(25);
    }
    // Nobody on the socket: a process that holds no direct socket.
    const nobody = await proxyProc.forwardControl(req({ 'x-pt-direct-close': claim }), new URL('http://edge/close'));
    expect(nobody.status).toBe(200);
    expect(await nobody.json()).toEqual({ closed: 0, listener: 'not running' });
    // Something else on that path answering "closed": not signed, so not believed.
    squatter = Bun.serve({ unix: sock, fetch: () => Response.json({ closed: 5, blocked_ms: 1000 }, { headers: { [DIRECT_CLOSE_ACK_HEADER]: 'A'.repeat(43) } }) });
    const fake = await proxyProc.forwardControl(req({ 'x-pt-direct-close': claim }), new URL('http://edge/close'));
    expect(fake.status).toBe(503);
    expect(fake.headers.get('x-pt-edge-verdict')).toBe('direct-close-unverified');
  } finally { directProc.stop(); squatter?.stop(true); }
});

test('the close socket cannot be bound: startControl throws (server.ts exits), it never serves without one', async () => {
  const r = makeRouting({ EDGE_DIRECT_CONTROL_SOCKET: '/tmp/edc-no-such-dir-x9/c.sock' });
  await expect(r.startControl()).rejects.toThrow();
});

test('WebSocket caps per org and per address, not per /24: the org past its cap is refused, another address of the same /24 is not', async () => {
  reset();
  const r = makeRouting({ EDGE_DIRECT_WS_MAX_PER_ORG: '2', EDGE_DIRECT_WS_MAX_PER_ADDR: '3' });
  const t = await token(SBX, 8080, { x: Math.floor(Date.now() / 1000) + 1700 });
  const up = (addr: string) => r.fetch(new Request(`https://${HOSTNAME}/ws?t=${t}`, {
    headers: { host: HOSTNAME, upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
  }), { requestIP: () => ({ address: addr }), upgrade: () => true, pendingRequests: 0 } as any);
  expect(await up('198.51.100.7')).toBeUndefined();
  expect(await up('198.51.100.8')).toBeUndefined();
  // The org (org_x, from the CP's admission) has its 2.
  const third = await up('198.51.100.9');
  expect(third?.status).toBe(503);
  expect(third?.headers.get('x-pt-edge-verdict')).toBe('direct-websockets-org-cap');
  // Per address: a second org's sockets from one address stop at 3, while a neighbour in the same
  // /24 is not counted against it (before: one /24 cap for both).
  const r2 = makeRouting({ EDGE_DIRECT_WS_MAX_PER_ORG: '100', EDGE_DIRECT_WS_MAX_PER_ADDR: '2' });
  const up2 = (addr: string) => r2.fetch(new Request(`https://${HOSTNAME}/ws?t=${t}`, {
    headers: { host: HOSTNAME, upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
  }), { requestIP: () => ({ address: addr }), upgrade: () => true, pendingRequests: 0 } as any);
  expect(await up2('203.0.113.7')).toBeUndefined();
  expect(await up2('203.0.113.7')).toBeUndefined();
  expect((await up2('203.0.113.7'))?.headers.get('x-pt-edge-verdict')).toBe('direct-websockets-ip-cap');
  expect(await up2('203.0.113.8')).toBeUndefined();
});

test('EDGE_DIRECT_PORT on SSH, :80, 8080 or the edge\'s own port: refused, the listener stays off', () => {
  for (const p of ['22', '80', '8080']) {
    const r = makeRouting({ EDGE_DIRECT_PORT: p });
    expect(r.enabled).toBe(false);
    expect(r.problems.join(' ')).toContain(`EDGE_DIRECT_PORT ${p} is refused`);
  }
  expect(makeRouting({ EDGE_DIRECT_PORT: '8081', EDGE_PORT: '8081' }).enabled).toBe(false);
  expect(makeRouting({ EDGE_DIRECT_PORT: '443' }).enabled).toBe(true);
});
