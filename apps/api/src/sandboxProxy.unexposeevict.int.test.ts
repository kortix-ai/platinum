// A revoked preview URL stops working the moment the revoke returns, even when
// this CP routed the sandbox a moment ago.
//
// The preview proxy caches each sandbox's route (with its exposures) for
// ROUTE_CACHE_TTL_MS, and the token check reads the generation from that route.
// Nothing dropped the entry on an unexpose, so a URL whose generation the
// unexpose had just killed kept working for up to a second (lane 2026-11-19
// 23:07:31, browsers.lifecycle: the CDP URL answered 200 right after
// POST /cdp-url {rotate}, from a route cached 0.85 s before). A private flip had
// the same window the other way: a cached public route served without a token.
//
// Real Postgres, the real expose/unexpose routes, the real resolver. Every step
// runs well inside one cache TTL of the request before it.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';

import { __setConfigLoadedForTest } from './config';

process.env.PT_SBX_DOMAIN = 'sbx.test';
// A host edge that accepts every upgrade and echoes: the open sockets below are
// real ones, client → this file's control plane → here. `holdUpgrade` holds the
// next upgrade until it is released (a guest slow to accept).
let holdUpgrade: { seen: () => void; release: Promise<void> } | null = null;
const edge = Bun.serve<{ echo: true }>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const hold = holdUpgrade;
    if (hold) { holdUpgrade = null; hold.seen(); await hold.release; }
    return srv.upgrade(req, { data: { echo: true } }) ? undefined : new Response('no upgrade', { status: 500 });
  },
  websocket: { message(ws, m) { ws.send(m); } },
});
process.env.PT_EDGE_PORT = String(edge.port);
__setConfigLoadedForTest(true);   // the request meter admits nothing before config is read
const { sandboxesRoute } = await import('./api/sandboxes');
const { claimAndEnqueueSandboxStop } = await import('./sandboxStopAdmission');
const { reapExpiredBrowsers } = await import('./browsers/expiry');
const { STOP_CLOSE } = await import('./browsers/cdpClose');
const { db } = await import('./db/client');
const {
  resolveSandboxWebSocketUpgrade, ROUTE_CACHE_TTL_MS, prepareSandboxProxyUpstream, openSandboxProxyUpstream,
  forwardSandboxProxyMessage, closeSandboxProxyUpstream, drainSandboxProxy, trackedProxySocketCount,
} = await import('./sandboxProxy');
const { mintHmacToken } = await import('./hmac');

// This file's control plane: server.ts's preview upgrade, without the rest of server.ts.
// The sandbox host rides in `?h=` (the client cannot set Host), the token in `?t=`.
const cp = Bun.serve<import('./sandboxProxy').SandboxProxyWSData>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const u = new URL(req.url);
    const host = u.searchParams.get('h') ?? '';
    // Only this file's sockets: a PTXP machine probes local ports on its own, and
    // a probe that threw here failed whichever test was running.
    if (!host) return new Response('not a test socket', { status: 400 });
    const t = u.searchParams.get('t');
    const headers = new Headers(req.headers);
    headers.set('host', host);
    const r = await resolveSandboxWebSocketUpgrade(new Request(`http://${host}/${t ? '?t=' + t : ''}`, { headers }));
    if (r.kind === 'response') return r.response;
    const up = await prepareSandboxProxyUpstream(r.data);
    if (!up.ok) { r.data.release?.(); return up.response; }
    return srv.upgrade(req, { data: r.data }) ? undefined : new Response('upgrade failed', { status: 500 });
  },
  websocket: {
    open(ws) { openSandboxProxyUpstream(ws); },
    message(ws, m) { forwardSandboxProxyMessage(ws, m); },
    drain(ws) { drainSandboxProxy(ws); },
    close(ws, code, reason) { closeSandboxProxyUpstream(ws, code, reason); },
  },
});

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const SBXS: string[] = [];
const BROWSERS: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null, userId: null, scopes: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

async function box(): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { id: `sbx_${ulid()}`, state: 'running' });
  SBXS.push(id);
  await pg!`UPDATE sandboxes SET internal_ip = '10.42.9.9' WHERE id = ${id}`;
  return id;
}
/** `asBrowser`: the browsers service's own call for that browser (service metadata, as its in-process
 *  dispatch sends it): the only expose a browser's sandbox takes. */
async function expose(id: string, port: number, isPublic: boolean, asBrowser?: string): Promise<string | null> {
  const r = await app.request(`/v1/sandboxes/${id}/expose`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ port, public: isPublic, ...(isPublic ? {} : { ttl_seconds: 600 }) }),
  }, asBrowser ? { __serviceMetadata: { browser_id: asBrowser } } : undefined);
  expect(r.status).toBe(200);
  return ((await r.json()) as any).token ?? null;
}
async function unexpose(id: string, port: number) {
  expect((await app.request(`/v1/sandboxes/${id}/expose/${port}`, { method: 'DELETE' })).status).toBe(200);
}
const verdictOf = async (id: string, port: number, token: string | null) => {
  const host = `${port}-${id.slice(4).toLowerCase()}.sbx.test`;
  const r = await resolveSandboxWebSocketUpgrade(new Request(`http://${host}/${token ? '?t=' + token : ''}`, { headers: { host } }));
  if (r.kind === 'upgrade') return 'upgrade';
  return `${r.response.status} ${(await r.response.text()).match(/(token-required|bad-token|port-not-exposed|no-such-sandbox)/)?.[1] ?? '?'}`;
};
/** Run `steps` and fail if they took long enough for the cache to expire on its own. */
async function withinOneTtl(steps: () => Promise<void>) {
  const t0 = Date.now();
  await steps();
  expect(Date.now() - t0).toBeLessThan(ROUTE_CACHE_TTL_MS);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET public_ip = '127.0.0.1' WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  cp.stop(true);
  edge.stop(true);
  if (!pg) return;
  try {
    for (const id of BROWSERS) await pg`DELETE FROM browsers WHERE id = ${id}`.catch(() => {});
    for (const id of SBXS) {
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`.catch(() => {});
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('an unexposed port refuses the URL it routed a moment ago, and a re-expose (rotate) refuses it too', async () => {
  const id = await box();
  const old = await expose(id, 8080, false);
  expect(old).toBeTruthy();
  await withinOneTtl(async () => {
    expect(await verdictOf(id, 8080, old)).toBe('upgrade');          // routes, and caches the route
    await unexpose(id, 8080);
    expect(await verdictOf(id, 8080, old)).toBe('404 port-not-exposed');
  });
  // The rotate: unexpose, then expose again at the next generation.
  const fresh = await expose(id, 8080, false);
  await withinOneTtl(async () => {
    expect(await verdictOf(id, 8080, fresh)).toBe('upgrade');
    await unexpose(id, 8080);
    const next = await expose(id, 8080, false);
    expect(await verdictOf(id, 8080, fresh)).toBe('404 bad-token');
    expect(await verdictOf(id, 8080, next)).toBe('upgrade');
  });
}, 60_000);

dbTest('a port flipped private refuses a tokenless request it served public a moment ago', async () => {
  const id = await box();
  await expose(id, 8080, true);
  await withinOneTtl(async () => {
    expect(await verdictOf(id, 8080, null)).toBe('upgrade');
    await expose(id, 8080, false);
    expect(await verdictOf(id, 8080, null)).toBe('404 token-required');
  });
}, 60_000);

dbTest('a newly exposed port is served at once, not after the cached route expires', async () => {
  const id = await box();
  await expose(id, 8080, true);
  await withinOneTtl(async () => {
    expect(await verdictOf(id, 9090, null)).toBe('404 port-not-exposed');   // caches a route without 9090
    await expose(id, 9090, true);
    expect(await verdictOf(id, 9090, null)).toBe('upgrade');
  });
}, 60_000);

// ── sockets already open when the grant goes ───────────────────────────────
//
// The checks above are the upgrade's. A WebSocket upgraded before an unexpose,
// a rotate, a revoke or its token's expiry used to stay open for as long as
// either end kept it: a leaked CDP URL kept the browser after
// POST /cdp-url {rotate} (docs/browsers.md promises the rotate cuts it off).

type Opened = { ws: WebSocket; closed: Promise<{ code: number; reason: string; at: number }>; echo: (m: string) => Promise<string> };
async function openWs(id: string, port: number, token: string | null): Promise<Opened> {
  const host = `${port}-${id.slice(4).toLowerCase()}.sbx.test`;
  const ws = new WebSocket(`ws://127.0.0.1:${cp.port}/?h=${host}${token ? '&t=' + token : ''}`);
  const closed = new Promise<{ code: number; reason: string; at: number }>((res) => ws.addEventListener('close', (e) => res({ code: e.code, reason: e.reason, at: Date.now() })));
  await new Promise<void>((res, rej) => { ws.addEventListener('open', () => res()); ws.addEventListener('error', () => rej(new Error('ws did not open'))); });
  const echo = (m: string) => new Promise<string>((res) => {
    const on = (e: MessageEvent) => { ws.removeEventListener('message', on); res(String(e.data)); };
    ws.addEventListener('message', on);
    ws.send(m);
  });
  return { ws, closed, echo };
}
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<'still open'>((r) => setTimeout(() => r('still open'), ms))]);
const generationOf = async (id: string, port: number) =>
  Number((await pg!`SELECT metadata #>> ARRAY['exposures', ${String(port)}, 'generation'] AS g FROM sandboxes WHERE id = ${id}`)[0]?.g ?? 0);

dbTest('an open socket on a private port is closed 1008 within a second of the unexpose, and of a rotate', async () => {
  const id = await box();
  const token = await expose(id, 8080, false);
  const a = await openWs(id, 8080, token);
  expect(await a.echo('hi')).toBe('hi');
  const t0 = Date.now();
  await unexpose(id, 8080);
  const c = await within(a.closed, 1000);
  expect(c).not.toBe('still open');
  expect((c as any).code).toBe(1008);
  expect((c as any).at - t0).toBeLessThan(1000);
  expect(trackedProxySocketCount(id)).toBe(0);

  // The rotate the browsers API does: unexpose, then expose again at the next generation.
  const old = await expose(id, 8080, false);
  const b = await openWs(id, 8080, old);
  await unexpose(id, 8080);
  const fresh = await expose(id, 8080, false);
  expect((await within(b.closed, 1000) as any).code).toBe(1008);
  // The new URL opens and stays open.
  const n = await openWs(id, 8080, fresh);
  expect(await n.echo('still here')).toBe('still here');
  n.ws.close();
}, 60_000);

dbTest('an open socket outlives its token\'s expiry (expiry gates new connections); the expired URL opens nothing new', async () => {
  const id = await box();
  await expose(id, 8080, false);
  const short = await mintHmacToken(id, 8080, 1, await generationOf(id, 8080));
  const s = await openWs(id, 8080, short);
  expect(await s.echo('x')).toBe('x');
  // Past the 1 s token: the open socket is not cut mid-use (a dashboard live
  // view on a 15-minute URL, an agent's CDP session)...
  expect(await within(s.closed, 2500)).toBe('still open');
  expect(await s.echo('after expiry')).toBe('after expiry');
  // ...but the same URL no longer opens a connection.
  await expect(openWs(id, 8080, short)).rejects.toBeDefined();
  s.ws.close();
}, 60_000);

dbTest('a revoked token closes the socket it opened; a socket on another token stays', async () => {
  const id = await box();
  const t1 = await expose(id, 8080, false);
  const t2 = await mintHmacToken(id, 8080, 900, await generationOf(id, 8080));   // not 600: the same second would mint t1 again
  expect(t2).not.toBe(t1);
  const a = await openWs(id, 8080, t1);
  const b = await openWs(id, 8080, t2);
  const r = await app.request(`/v1/sandboxes/${id}/expose/revoke`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: t1 }),
  });
  expect(r.status).toBe(200);
  expect((await within(a.closed, 1000) as any).code).toBe(1008);
  expect(await b.echo('other token')).toBe('other token');
  b.ws.close();
}, 60_000);

dbTest('what does not take a grant away closes nothing: another port exposed or unexposed, a token still current', async () => {
  const id = await box();
  await expose(id, 8080, true);
  const token = await expose(id, 3000, false);
  const pub = await openWs(id, 8080, null);
  const priv = await openWs(id, 3000, token);
  await expose(id, 9090, true);        // forgetRoute: nothing changed for 8080 or 3000
  await unexpose(id, 9090);
  expect(await within(pub.closed, 300)).toBe('still open');
  expect(await pub.echo('public')).toBe('public');
  expect(await priv.echo('private')).toBe('private');
  // A public port flipped private: the tokenless socket's grant is gone, the token-bearing one's is not.
  await expose(id, 8080, false);
  expect((await within(pub.closed, 1000) as any).code).toBe(1008);
  expect(await priv.echo('still')).toBe('still');
  priv.ws.close();
}, 60_000);

// ── a browser that stops or is deleted ──────────────────────────────────────
//
// A stop freezes the guest, so a CDP client's socket on a paused browser stayed
// open with every command timing out (65-120 s on Dev), and past a delete too,
// until a later resume reset it (docs/browsers-manage.md promises a pause closes it).
// The claiming process closes a stopping browser's CDP sockets, and its URLs
// stay valid: connecting again wakes it. A delete re-judges the sockets against
// the deleted route (browsers/cdpClose.ts).

/** A sandbox the browsers service made: it carries the browser_id tag. */
async function browserBox(): Promise<string> {
  const id = await box();
  await pg!`UPDATE sandboxes SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('browser_id', ${`brw_${ulid()}`}::text) WHERE id = ${id}`;
  return id;
}

dbTest('a browser\'s stop closes its open CDP socket within a second; the same URL opens again; its other ports and a plain sandbox keep theirs', async () => {
  const id = await browserBox();
  const token = await expose(id, 3000, false);
  const cdp = await openWs(id, 3000, token);
  expect(await cdp.echo('Browser.getVersion')).toBe('Browser.getVersion');
  // Another port of the same browser sandbox, and a plain sandbox's port 3000: not CDP, not closed.
  const sideToken = await expose(id, 8080, false);
  const side = await openWs(id, 8080, sideToken);
  const plain = await box();
  const plainToken = await expose(plain, 3000, false);
  const other = await openWs(plain, 3000, plainToken);
  const gen = await generationOf(id, 3000);

  const t0 = Date.now();
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: id, hostId: HOST })).toBeTruthy();
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: plain, hostId: HOST })).toBeTruthy();
  const c = await within(cdp.closed, 1000);
  expect(c).not.toBe('still open');
  expect(c).toMatchObject({ code: STOP_CLOSE.code, reason: STOP_CLOSE.reason });
  console.log(`[metric] open CDP socket closed ${(c as any).at - t0} ms after the stop claim`);
  expect(trackedProxySocketCount(id)).toBe(1);   // the other port's
  // Nothing about the grant changed: the URL the client holds opens a new connection (on a
  // paused browser, the edge wakes it).
  expect(await generationOf(id, 3000)).toBe(gen);
  expect(await verdictOf(id, 3000, token)).toBe('upgrade');
  const again = await openWs(id, 3000, token);
  expect(await again.echo('reconnected')).toBe('reconnected');
  again.ws.close();
  expect(await within(side.closed, 300)).toBe('still open');
  expect(await side.echo('side')).toBe('side');
  expect(await other.echo('still here')).toBe('still here');
  side.ws.close();
  other.ws.close();
}, 60_000);

dbTest('a CDP socket still in its handshake when the stop is claimed is closed as it opens; a client that connects after the stop is not', async () => {
  const id = await browserBox();
  const token = await expose(id, 3000, false);
  // The route is read, then the edge holds the upgrade: the stop is claimed in between.
  let seen!: () => void;
  const arrived = new Promise<void>((r) => { seen = r; });
  let release!: () => void;
  holdUpgrade = { seen, release: new Promise<void>((r) => { release = r; }) };
  const opening = openWs(id, 3000, token);
  await arrived;
  expect(await claimAndEnqueueSandboxStop(db, { sandboxId: id, hostId: HOST })).toBeTruthy();
  await Bun.sleep(100);   // the claim's close runs once the proxy module resolves
  release();
  const late = await opening;
  const c = await within(late.closed, 1000);
  expect(c).not.toBe('still open');
  expect(c).toMatchObject({ code: STOP_CLOSE.code, reason: STOP_CLOSE.reason });
  expect(trackedProxySocketCount(id)).toBe(0);
  // A connect after the stop reads it and is let through: on a paused browser, the edge wakes it.
  const after = await openWs(id, 3000, token);
  expect(await after.echo('wake')).toBe('wake');
  expect(await within(after.closed, 300)).toBe('still open');
  after.ws.close();
}, 60_000);

dbTest('the max_duration expiry pause closes the browser\'s open CDP socket too, and its URL opens again', async () => {
  const id = await box();
  const browserId = `brw_${ulid()}`;
  BROWSERS.push(browserId);
  // Ready, capped at a minute, started five minutes ago: the sweep pauses it.
  await pg!`UPDATE sandboxes SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('browser_id', ${browserId}::text, 'browser_lifetime',
              jsonb_build_object('max_duration_minutes', 1, 'on_expire', 'pause', 'started_ms', ${Date.now() - 5 * 60_000}::bigint))
            WHERE id = ${id}`;
  await pg!`INSERT INTO browsers (id, org_id, sandbox_id, name, ready_at) VALUES (${browserId}, ${ORG}, ${id}, 'expiring', now())`;
  const token = await expose(id, 3000, false, browserId);
  const cdp = await openWs(id, 3000, token);
  expect(await cdp.echo('x')).toBe('x');
  const t0 = Date.now();
  expect((await reapExpiredBrowsers()).paused).toContain(browserId);
  const c = await within(cdp.closed, 1000);
  expect(c).not.toBe('still open');
  expect(c).toMatchObject({ code: STOP_CLOSE.code, reason: STOP_CLOSE.reason });
  console.log(`[metric] open CDP socket closed ${(c as any).at - t0} ms after the expiry pass began`);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0].state).toBe('stopping');
  expect(await verdictOf(id, 3000, token)).toBe('upgrade');
}, 60_000);

dbTest('a browser\'s sandbox deleted through the sandbox route closes its open CDP socket within a second', async () => {
  const id = await browserBox();
  const token = await expose(id, 3000, false);
  const cdp = await openWs(id, 3000, token);
  expect(await cdp.echo('x')).toBe('x');
  const t0 = Date.now();
  const r = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
  expect(r.status).toBe(200);
  const c = await within(cdp.closed, 1000);
  expect(c).not.toBe('still open');
  expect((c as any).code).toBe(1008);
  expect((c as any).reason).toBe('sandbox no longer routable');
  console.log(`[metric] open CDP socket closed ${(c as any).at - t0} ms after the delete`);
  expect(trackedProxySocketCount(id)).toBe(0);
}, 60_000);
