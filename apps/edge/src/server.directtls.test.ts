// THE REAL EDGE (src/server.ts), spawned with its direct listener on (EDGE_DIRECT_*): the wiring
// directListener.test.ts cannot see. The listener comes up on its certificate, asks a fake control
// plane with the host's key, serves through the same guest legs as :80, reports to the sync, and
// :80 takes the control plane's close only with a valid claim.
//
// A guest is dialled only at a guest address (upstreamPin.ts: 10.42.x). Where this machine has one
// (a Platinum box does), a real guest listens there and the whole path is asserted; elsewhere the
// route names an address nobody answers at, and the test asserts the request got past admission
// and the gate to the guest dial (an upstream verdict, the CP asked once).
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { signDirectClose } from './directRouting';

const HMAC_KEY = 'directtls-test-edge-hmac-key-0123456789abcdef';
const HOST_ID = 'host_01KDTLS0TEST0HOST0000000A';
const LABEL = '01kdtls0test0host0000000a';
const SUFFIX = 'h.sbx.example.com';
const SHORT = '01kdt1s0test0sandb0x00000a';
const SBX = `sbx_${SHORT.toUpperCase()}`;
const HOST = `8080-${SHORT}.${LABEL}.${SUFFIX}`;
const GUEST_IP = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && /^10\.42\.(?!0\.1$)\d+\.\d+$/.test(a.address))?.address;

let cp: ReturnType<typeof Bun.serve>;
let guest: ReturnType<typeof Bun.serve> | null = null;
let edge: { port: number; direct: number; proc: ReturnType<typeof Bun.spawn>; logs: () => string };
const admits: any[] = [];
const syncs: any[] = [];
const auths: string[] = [];
const guestSaw: Record<string, string>[] = [];

async function freePort(host = '127.0.0.1'): Promise<number> {
  const l = Bun.listen({ hostname: host, port: 0, socket: { data() {} } });
  const p = l.port; l.stop(true); return p;
}
async function token(s: string, p: number): Promise<string> {
  const payload = new TextEncoder().encode(JSON.stringify({ s, p, g: 0, x: Math.floor(Date.now() / 1000) + 600 }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(HMAC_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `${Buffer.from(payload).toString('base64url')}.${Buffer.from(await crypto.subtle.sign('HMAC', key, payload)).toString('base64url')}`;
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-directtls-'));
  const ssl = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.crt'), '-days', '2', '-subj', `/CN=*.${LABEL}.${SUFFIX}`]);
  if (ssl.exitCode !== 0) throw new Error(ssl.stderr.toString());
  let guestPort = 1;
  if (GUEST_IP) {
    guestPort = await freePort(GUEST_IP);
    guest = Bun.serve({
      hostname: GUEST_IP, port: guestPort,
      fetch(req, srv) {
        guestSaw.push(Object.fromEntries(req.headers));
        if (srv.upgrade(req, { data: undefined } as any)) return undefined as any;
        return new Response('guest says hi');
      },
      websocket: { message(ws, m) { ws.send(`echo ${m}`); } },
    });
  }
  cp = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      auths.push(req.headers.get('authorization') ?? '');
      if (url.pathname === '/internal/hosts/self/direct-admit') {
        admits.push(await req.json());
        return Response.json({ ok: true, browser: false, cache_ms: 1000, route: {
          id: SBX, internal_ip: GUEST_IP ?? '10.42.255.254', ports: [guest ? guestPort : 8080], org_id: 'org_t', state: 'running',
          deleted: false, exposures: { [String(guest ? guestPort : 8080)]: { public: false, generation: 0 } }, auto_resume: true,
        } });
      }
      if (url.pathname === '/internal/hosts/self/direct-sync') { syncs.push(await req.json()); return Response.json({ close: [] }); }
      if (url.pathname.startsWith('/v1/sandboxes/')) return new Response('{}', { status: 503 });
      return new Response('no', { status: 404 });
    },
  });
  const port = await freePort(), direct = await freePort();
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp',
      EDGE_PORT: String(port),
      DATABASE_URL: `postgres://edge:edge@127.0.0.1:${await freePort()}/none`,
      EDGE_HMAC_SECRET: HMAC_KEY, EDGE_HOST_ID: HOST_ID,
      CONTROL_PLANE_URL: `http://127.0.0.1:${cp.port}`, ADMIN_TOKEN: 'directtls-host-key',
      PT_DIRECT_TCP: '0', AUTO_RESUME_MS: '1000', EDGE_GUEST_RECHECK_MS: '0',
      EDGE_DIRECT_PORT: String(direct), EDGE_DIRECT_HOSTNAME: '127.0.0.1', EDGE_DIRECT_SUFFIX: SUFFIX,
      EDGE_DIRECT_TLS_CERT_FILE: join(dir, 'tls.crt'), EDGE_DIRECT_TLS_KEY_FILE: join(dir, 'tls.key'),
      EDGE_DIRECT_SYNC_MS: '200', EDGE_DIRECT_TLS_FROM_CP: '0', EDGE_ROLE: 'all',
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  let out = '';
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => { const d = new TextDecoder(); for await (const c of stream) out += d.decode(c); })();
  }
  for (let i = 0; i < 200 && !out.includes('[edge-direct] listening on'); i++) await Bun.sleep(25);
  if (!out.includes('[edge-direct] listening on')) throw new Error(`direct listener did not start:\n${out}`);
  edge = { port, direct, proc, logs: () => out };
});

afterAll(() => { edge?.proc.kill(); cp?.stop(true); guest?.stop(true); });

test('the listener serves a direct request through the control plane\'s admission, with the host\'s key, to the guest', async () => {
  const gp = guest?.port ?? 8080;
  const host = `${gp}-${SHORT}.${LABEL}.${SUFFIX}`;
  const t = await token(SBX, gp);
  const res = await fetch(`https://127.0.0.1:${edge.direct}/hello?t=${t}`, {
    headers: { host, cookie: '__Secure-pt.session_token=secret; theirs=1', 'x-pt-route': 'forged', 'x-forwarded-proto': 'http' },
    tls: { rejectUnauthorized: false },
  } as any);
  const body = await res.text();
  expect(admits).toEqual([{ short_id: SHORT, port: gp, token: t, upgrade: false, suffix: SUFFIX }]);
  expect(auths).toContain('Bearer directtls-host-key');
  expect(res.headers.get('strict-transport-security')).toContain('max-age=31536000');
  if (guest) {
    expect(res.status).toBe(200);
    expect(body).toBe('guest says hi');
    const saw = guestSaw.at(-1)!;
    expect(saw['x-forwarded-proto']).toBe('https');
    expect(saw['cookie']).toBe('theirs=1');
    expect(saw['x-pt-route']).toBeUndefined();
    expect(saw['x-forwarded-for']).toBe('127.0.0.1');
    // A WebSocket through the same listener, and the sync reports it and what was served.
    const ws = new WebSocket(`wss://127.0.0.1:${edge.direct}/ws?t=${t}`, { headers: { host }, tls: { rejectUnauthorized: false } } as any);
    const got = await new Promise<string>((resolve, reject) => {
      ws.addEventListener('open', () => ws.send('ping'));
      ws.addEventListener('message', (e) => resolve(String(e.data)));
      ws.addEventListener('close', () => reject(new Error('closed')));
    });
    expect(got).toBe('echo ping');
    for (let i = 0; i < 40 && !syncs.some((s) => s.sockets?.length); i++) await Bun.sleep(50);
    const withSocket = syncs.find((s) => s.sockets?.length);
    expect(withSocket.sockets).toEqual([{ sandbox: SBX, port: gp, token: t, count: 1 }]);
    expect(syncs.reduce((n, s) => n + (s.served?.[SBX] ?? 0), 0)).toBe(2);
    ws.close();
  } else {
    // No guest address here: the request reached the guest dial, past admission and the gate.
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(res.headers.get('x-pt-edge-verdict') ?? '').toMatch(/^upstream-/);
  }
});

test(':80 takes the control plane\'s close only with a valid claim, before any host parse', async () => {
  const post = (claim?: string) => fetch(`http://127.0.0.1:${edge.port}/close`, {
    method: 'POST', headers: { host: 'direct-control.pt.invalid', ...(claim ? { 'x-pt-direct-close': claim } : {}) },
  });
  const now = Math.floor(Date.now() / 1000);
  expect((await post()).status).toBe(403);
  expect((await post(await signDirectClose('not-the-key-' + 'q'.repeat(40), { s: SBX, b: 1000, iat: now }))).status).toBe(403);
  const ok = await post(await signDirectClose(HMAC_KEY, { s: SBX, b: 1000, iat: now }));
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ blocked_ms: 1000 });
  // While it holds, the listener refuses the sandbox without asking the control plane.
  const n = admits.length;
  const t = await token(SBX, 8080);
  const held = await fetch(`https://127.0.0.1:${edge.direct}/?t=${t}`, { headers: { host: HOST }, tls: { rejectUnauthorized: false } } as any);
  expect(held.status).toBe(409);
  expect(held.headers.get('x-pt-edge-verdict')).toBe('direct-held');
  expect(admits.length).toBe(n);
});

test('the listener is off, and says why, when a piece is missing', async () => {
  const port = await freePort();
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp', EDGE_PORT: String(port),
      DATABASE_URL: `postgres://edge:edge@127.0.0.1:${await freePort()}/none`, EDGE_HMAC_SECRET: HMAC_KEY,
      CONTROL_PLANE_URL: `http://127.0.0.1:${cp.port}`, ADMIN_TOKEN: 'x', PT_DIRECT_TCP: '0',
      EDGE_DIRECT_PORT: String(await freePort()), EDGE_ROLE: 'direct',
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  let out = '';
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => { const d = new TextDecoder(); for await (const c of stream) out += d.decode(c); })();
  }
  for (let i = 0; i < 200 && !out.includes('direct listener OFF'); i++) await Bun.sleep(25);
  proc.kill();
  expect(out).toContain('direct listener OFF');
  expect(out).toContain('EDGE_DIRECT_SUFFIX');
  expect(out).toContain('host label');
});

async function spawnRole(env: Record<string, string>, ready: string) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp',
      DATABASE_URL: `postgres://edge:edge@127.0.0.1:${await freePort()}/none`, EDGE_HMAC_SECRET: HMAC_KEY, EDGE_HOST_ID: HOST_ID,
      CONTROL_PLANE_URL: `http://127.0.0.1:${cp.port}`, ADMIN_TOKEN: 'directtls-host-key', PT_DIRECT_TCP: '0', ...env,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  let out = '';
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => { const d = new TextDecoder(); for await (const c of stream) out += d.decode(c); })();
  }
  for (let i = 0; i < 200 && !out.includes(ready); i++) await Bun.sleep(25);
  if (!out.includes(ready)) { proc.kill(); throw new Error(`${env.EDGE_ROLE ?? 'proxy'} edge did not start:\n${out}`); }
  return { proc, logs: () => out };
}

test('two processes: the proxy (:80) never serves direct, the direct one has no :80, and the CP\'s close on :80 reaches the direct one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-roles-'));
  const ssl = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.crt'), '-days', '2', '-subj', `/CN=*.${LABEL}.${SUFFIX}`]);
  expect(ssl.exitCode).toBe(0);
  const [p80, pDirect, pDirect80] = [await freePort(), await freePort(), await freePort()];
  const sock = join(mkdtempSync('/tmp/edr-'), 'c.sock');
  const shared = { EDGE_DIRECT_PORT: String(pDirect), EDGE_DIRECT_HOSTNAME: '127.0.0.1', EDGE_DIRECT_SUFFIX: SUFFIX, EDGE_DIRECT_TLS_FROM_CP: '0',
    EDGE_DIRECT_TLS_CERT_FILE: join(dir, 'tls.crt'), EDGE_DIRECT_TLS_KEY_FILE: join(dir, 'tls.key'), EDGE_DIRECT_CONTROL_SOCKET: sock };
  const proxy = await spawnRole({ ...shared, EDGE_PORT: String(p80) }, '[edge-proxy] listening on');
  const direct = await spawnRole({ ...shared, EDGE_PORT: String(pDirect80), EDGE_ROLE: 'direct' }, '[edge-direct] listening on');
  try {
    expect(proxy.logs()).toContain('runs in its own process');
    expect(direct.logs()).not.toContain('[edge-proxy] listening on');
    // The close socket is bound before the direct listener serves anything.
    const d = direct.logs();
    expect(d.indexOf(`[edge-direct] control on unix:${sock}`)).toBeGreaterThanOrEqual(0);
    expect(d.indexOf(`[edge-direct] control on unix:${sock}`)).toBeLessThan(d.indexOf('[edge-direct] listening on'));
    // No :80 in the direct process; the direct port answers TLS.
    expect(await fetch(`http://127.0.0.1:${pDirect80}/`).then(() => 'open', () => 'refused')).toBe('refused');
    const t = await token(SBX, 8080);
    const tls = await fetch(`https://127.0.0.1:${pDirect}/?t=${t}`, { headers: { host: HOST }, tls: { rejectUnauthorized: false } } as any);
    expect(tls.headers.get('strict-transport-security')).toContain('max-age');
    // The CP's close goes to :80 as before and lands in the direct process.
    const now = Math.floor(Date.now() / 1000);
    const close = await fetch(`http://127.0.0.1:${p80}/close`, { method: 'POST',
      headers: { host: 'direct-control.pt.invalid', 'x-pt-direct-close': await signDirectClose(HMAC_KEY, { s: SBX, b: 2000, iat: now }) } });
    expect(close.status).toBe(200);
    expect(await close.json()).toMatchObject({ blocked_ms: 2000 });
    for (let i = 0; i < 40 && !direct.logs().includes(`control plane closed ${SBX}`); i++) await Bun.sleep(25);
    expect(direct.logs()).toContain(`control plane closed ${SBX}`);
    const held = await fetch(`https://127.0.0.1:${pDirect}/?t=${await token(SBX, 8080)}`, { headers: { host: HOST }, tls: { rejectUnauthorized: false } } as any);
    expect(held.headers.get('x-pt-edge-verdict')).toBe('direct-held');
  } finally { proxy.proc.kill(); direct.proc.kill(); }
});

test('the direct process cannot bind its close socket: it exits, and never serves TLS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-roles-fail-'));
  const ssl = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(dir, 'tls.key'), '-out', join(dir, 'tls.crt'), '-days', '2', '-subj', `/CN=*.${LABEL}.${SUFFIX}`]);
  expect(ssl.exitCode).toBe(0);
  const pDirect = await freePort();
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp',
      DATABASE_URL: `postgres://edge:edge@127.0.0.1:${await freePort()}/none`, EDGE_HMAC_SECRET: HMAC_KEY, EDGE_HOST_ID: HOST_ID,
      CONTROL_PLANE_URL: `http://127.0.0.1:${cp.port}`, ADMIN_TOKEN: 'directtls-host-key', PT_DIRECT_TCP: '0', EDGE_PORT: String(await freePort()),
      EDGE_ROLE: 'direct', EDGE_DIRECT_PORT: String(pDirect), EDGE_DIRECT_HOSTNAME: '127.0.0.1', EDGE_DIRECT_SUFFIX: SUFFIX, EDGE_DIRECT_TLS_FROM_CP: '0',
      EDGE_DIRECT_TLS_CERT_FILE: join(dir, 'tls.crt'), EDGE_DIRECT_TLS_KEY_FILE: join(dir, 'tls.key'),
      EDGE_DIRECT_CONTROL_SOCKET: '/tmp/edr-no-such-dir-q7/c.sock',
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  const code = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => 'still running' as const)]);
  if (code === 'still running') proc.kill();
  const err = await new Response(proc.stderr as ReadableStream).text();
  expect(code).toBe(1);
  expect(err).toContain('the close socket could not be bound');
  expect(await fetch(`https://127.0.0.1:${pDirect}/`, { tls: { rejectUnauthorized: false } } as any).then(() => 'served', () => 'refused')).toBe('refused');
});
