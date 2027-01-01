// A custom domain at the real front door: the whole server booted, asked the
// way Caddy asks it (loopback, the visitor in X-Real-IP, the name in Host).
// What only server.ts decides: a request the front proxy's site for customers'
// names sent is a custom domain's or nobody's, over HTTP and WebSocket; without
// its marker any name at all is the API's, exactly as before custom domains,
// with Apps on or off. And what a domain deleted on ANOTHER control plane still
// serves here: this process takes the delete, the servers are the others.
// Run: bun test src/apps/customDomainIngress.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { resolve } from 'node:path';
import { Hono } from 'hono';
import { ulid } from 'ulid';

// Both sides seal and read an app's access secret with these.
process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
process.env.EDGE_HINT_SECRET ||= 'ingress-test-hint';

import { url } from '../db/client';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';

setDefaultTimeout(90_000);
const pg = intPg(2);
const BURST = 5;
const name = `ingress-${process.pid}-${Date.now()}.example.com`;
const ids = { org: '', tpl: '', host: '', vm: '', app: `app_${ulid()}`, dom: `dom_${ulid()}` };
let edge: ReturnType<typeof Bun.serve>;
const servers: { port: number; proc: ReturnType<typeof Bun.spawn> }[] = [];

/** The API server on a free port, with only this environment. */
async function boot(env: Record<string, string>, wake: 'told' | 'untold' = 'untold'): Promise<number> {
  const free = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const port = free.port!;
  await free.stop(true);
  // Imported, not run as the main module: that would also start the background
  // loops and write the billing policy into the database other tests share.
  // The flags and the wake channel are main's to start too, so that is done here.
  const main = `await (await import('./src/config.ts')).loadConfig(); await import('./src/server.ts');
    const w = await import('./src/dbWake.ts'); (await import('./src/apps/accessChange.ts')).installAccessChangeWake(w); w.startDbWake();
    ${wake === 'told' ? "(await import('./src/sandboxProxy.ts')).APP_ACCESS_SWEEP.everyMs = 3600_000; while (!w.dbWakeHealthy()) await Bun.sleep(50);" : ''}
    console.log('READY');`;
  const proc = Bun.spawn([process.execPath, '--no-env-file', '-e', main], {
    cwd: resolve(import.meta.dir, '../..'), stdout: 'pipe', stderr: 'ignore',
    env: {
      PATH: process.env.PATH!, HOME: process.env.HOME!, DATABASE_URL: url, NODE_ENV: 'test', PORT: String(port), PT_SBX_DOMAIN: 'sbx.test',
      // Three servers share one test database: a few connections each.
      PT_DB_POOL_MAX: '4', PT_DB_POOL_CONTROL_MAX: '2',
      PT_EDGE_PORT: String(edge.port), EDGE_HINT_SECRET: process.env.EDGE_HINT_SECRET!, PT_SECRETS_KEY: process.env.PT_SECRETS_KEY!, PT_SHED_DELAY_MS: '0',
      PT_PREAUTH_MODE: 'enforce', PT_PREAUTH_RATE_PER_S: '1', PT_PREAUTH_BURST: String(BURST), ...(wake === 'told' ? {} : { PT_DB_LISTEN_URL: 'off' }), ...env,
    },
  });
  servers.push({ port, proc });
  const out = proc.stdout.getReader();
  let said = '';
  while (!said.includes('READY')) {
    const { done, value } = await out.read();
    if (done) throw new Error(`the server did not come up (exit ${await proc.exited})`);
    said += new TextDecoder().decode(value);
  }
  void (async () => { while (!(await out.read()).done); })().catch(() => {});
  return port;
}
let open = 0, told = 0, off = 0;
let api: Hono<{ Variables: { auth: any } }>;

beforeAll(async () => {
  if (!DB_READY) return;
  edge = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch: (req, srv) => srv.upgrade(req, { data: undefined, headers: { 'x-pt-edge-served': '1' } })
      ? undefined : new Response(`app for ${req.headers.get('x-forwarded-host')}`, { headers: { 'x-pt-edge-served': '1' } }),
    websocket: { message: (ws, m) => { ws.send(`echo ${m}`); } },
  });
  const { K, cfgJson, setConfig } = await import('../config');
  ids.org = await makeOrg(pg);
  ids.tpl = await makeTemplate(pg);
  ids.host = await makeHost(pg);
  await pg`UPDATE hosts SET public_ip = '127.0.0.1' WHERE id = ${ids.host}`;
  ids.vm = await makeSandbox(pg, { orgId: ids.org, templateId: ids.tpl, hostId: ids.host }, { id: `sbx_${ulid()}` });
  await pg`UPDATE sandboxes SET internal_ip = '10.0.0.9', exposed_ports = ${pg.json([8080])} WHERE id = ${ids.vm}`;
  await pg`INSERT INTO apps (id, org_id, slug, source, port, state, current_sandbox_id)
           VALUES (${ids.app}, ${ids.org}, ${`ingress-${process.pid}`}, ${pg.json({ kind: 'image', image: 'web:1' })}, 8080, 'running', ${ids.vm})`;
  await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at)
           VALUES (${ids.dom}, ${ids.app}, ${ids.org}, ${name}, 'tok', 'verified', now())`;
  await setConfig(K.ORG_OVERRIDES, { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) ?? {}), [ids.org]: { apps: 5 } }, 'ingress-test');
  const { appsRoute } = await import('../api/apps');
  api = new Hono();
  api.use('*', async (c, next) => { c.set('auth', { orgId: ids.org, role: 'org', apiKeyId: null, userId: undefined }); await next(); });
  api.route('/', appsRoute);
  // As server.ts does: this process is a control plane too.
  const dbWake = await import('../dbWake');
  (await import('./accessChange')).installAccessChangeWake(dbWake);
  dbWake.startDbWake();
  // Each reads the flags once, as it starts. One has an API name in its settings: that changes nothing here.
  await setConfig(K.APPS_ENABLED, false, 'ingress-test');
  off = await boot({});
  await setConfig(K.APPS_ENABLED, true, 'ingress-test');
  [open, told] = await Promise.all([boot({}), boot({ PT_API_HOST: 'cp.acme.io:8443' }, 'told')]);
}, 90_000);
afterAll(async () => {
  for (const s of servers) { s.proc.kill('SIGKILL'); await s.proc.exited; }
  if (DB_READY) {
    await (await import('../dbWake')).stopDbWake();
    await edge.stop(true);
    const { K, resetConfig } = await import('../config');
    await resetConfig(K.APPS_ENABLED, 'ingress-test');
    await resetConfig(K.ORG_OVERRIDES, 'ingress-test');
    await pg.begin(async (t) => {
      await t`SET LOCAL session_replication_role = replica`;
      for (const [tbl, col, id] of [['app_custom_domains', 'org_id', ids.org], ['app_runtime', 'app_id', ids.app], ['app_deployments', 'org_id', ids.org], ['apps', 'org_id', ids.org],
        ['sandbox_billing_watermark', 'sandbox_id', ids.vm], ['billing_events', 'org_id', ids.org], ['host_commands', 'host_id', ids.host],
        ['sandboxes', 'org_id', ids.org], ['templates', 'id', ids.tpl], ['hosts', 'id', ids.host]] as const) await t`DELETE FROM ${t(tbl)} WHERE ${t(col)} = ${id}`;
    });
    await cleanupOrg(pg, ids.org);
  }
  await pg.end();
});

/** What the front proxy's site for customers' names adds. */
const SITE = { 'x-pt-custom-site': '1' };
/** A visitor's request to a customer's name, as that site sends it; `mark` null: as any other site would. */
const get = async (port: number, host: string, visitor: string, path = '/', mark: Record<string, string> | null = SITE) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { host, 'x-real-ip': visitor, ...mark }, redirect: 'manual' });
  return { status: r.status, body: await r.text() };
};
type Socket = { closed: null | { code: number; at: number }; echo(m: string): Promise<void>; close(): void };
/** A WebSocket to the app by its custom domain, from a visitor of its own; rejects when the upgrade is refused. */
let sockets = 0;
function socket(port: number, host: string): Promise<Socket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/socket`, { headers: { host, 'x-real-ip': `198.18.${128 + (++sockets >> 8)}.${sockets & 255}`, ...SITE } } as any);
  let last = '';
  const s: Socket = {
    closed: null, close: () => ws.close(),
    async echo(m) {
      ws.send(m);
      for (const by = Date.now() + 5000; last !== `echo ${m}`; await Bun.sleep(10)) if (s.closed || Date.now() > by) throw new Error(`no echo; closed: ${JSON.stringify(s.closed)}`);
    },
  };
  ws.onmessage = (e) => { last = String(e.data); };
  return new Promise((ok, no) => {
    ws.onopen = () => ok(s);
    ws.onclose = (e) => { s.closed = { code: e.code, at: Date.now() }; no(new Error('refused')); };
    ws.onerror = () => no(new Error('refused'));
  });
}
/** Another verified domain of the app, or of a second app on the same VM. */
async function addDomain(tag: string, appId = ids.app): Promise<{ id: string; host: string }> {
  const id = `dom_${ulid()}`, host = `${tag}-${name}`;
  await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at) VALUES (${id}, ${appId}, ${ids.org}, ${host}, 'tok', 'verified', now())`;
  return { id, host };
}
const many = async (n: number, one: () => Promise<{ status: number }>) => { const s: number[] = []; for (let i = 0; i < n; i++) s.push((await one()).status); return s; };

dbTest('a custom domain that routes is its app, over HTTP and WebSocket, however many requests a page makes', async () => {
  expect(await get(open, name, '198.51.100.1')).toEqual({ status: 200, body: `app for ${name}` });
  expect(new Set(await many(BURST * 6, () => get(open, name, '198.51.100.1')))).toEqual(new Set([200]));
  const ws = await socket(open, name);
  await ws.echo('hi');
  ws.close();
});

dbTest('without the site\'s marker every name is the API\'s as ever; with it none is', async () => {
  let n = 0;
  const visitor = () => `198.19.0.${++n}`;
  const pending = `pending-${name}`, suspended = `suspended-${name}`, unlisted = `unlisted-${name}`;
  await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at) VALUES
    (${`dom_${ulid()}`}, ${ids.app}, ${ids.org}, ${pending}, 'tok', 'pending', NULL), (${`dom_${ulid()}`}, ${ids.app}, ${ids.org}, ${suspended}, 'tok', 'suspended', now())`;
  for (const [what, port] of [['on', open], ['on, API named', told], ['off', off]] as const) {
    // What the API answers by an address, which is what main answers by any name.
    for (const path of ['/', '/health', '/v1/apps', '/nowhere']) {
      const answer = async (host: string) => { const r = await get(port, host, visitor(), path, null); return { ...r, body: r.body.replace(/"ts":"[^"]*"/, '') }; };
      const api = await answer('127.0.0.1:3000');
      for (const host of [unlisted, pending, suspended, name]) expect([what, host, path, await answer(host)]).toEqual([what, host, path, api]);
    }
    expect(await many(BURST * 3, () => get(port, unlisted, '198.51.100.2', '/v1/apps', null))).toContain(429);
    // By the site: a 404 for whatever is no custom domain that serves, the API's own names too.
    for (const host of [unlisted, pending, suspended, 'cp.acme.io:8443', 'platinum.dev', '127.0.0.1:3000', ...(port === off ? [name] : [])]) {
      const r = await get(port, host, visitor(), '/v1/apps');
      expect([what, host, r.status, r.body.includes('no-such-app')]).toEqual([what, host, 404, true]);
    }
  }
});

dbTest('names held up in the database hold up nothing else', async () => {
  let n = 0;
  const visitor = () => `198.19.1.${++n}`;
  const preview = `8080-${ids.vm.replace(/^sbx_/, '').toLowerCase()}.sbx.test`;
  // A read on the same pool, of a table nobody holds.
  const unrelated = async (port: number) => { const t = Date.now(); const r = await fetch(`http://127.0.0.1:${port}/internal/tls-ask?domain=${preview}`); return [r.status, Date.now() - t] as const; };
  for (const port of [open, off]) expect((await unrelated(port))[0]).toBe(200);
  await pg.begin(async (tx) => {
    await tx`LOCK TABLE app_custom_domains IN ACCESS EXCLUSIVE MODE`;
    for (const [port, mark] of [[off, null], [open, null], [open, SITE]] as const) {
      const asked = Array.from({ length: 12 }, (_, i) => get(port, `held${i}-${name}`, visitor(), '/v1/apps', mark));
      await Bun.sleep(150);
      const [status, ms] = await unrelated(port);
      expect([status, ms < 1000]).toEqual([200, true]);
      expect(new Set((await Promise.all(asked)).map((r) => r.status))).toEqual(new Set([mark ? 503 : 401]));
    }
  });
});

dbTest('the TLS ask is answered to this machine, and to nobody it forwards for', async () => {
  const ask = async (kind: string, headers: Record<string, string>) =>
    (await fetch(`http://127.0.0.1:${told}/internal/${kind}/tls-ask?domain=${name}`, { headers })).status;
  for (const kind of ['apps', 'edge']) {
    expect(await ask(kind, {})).toBe(200);
    expect(await ask(kind, { 'x-forwarded-for': '127.0.0.1' })).toBe(403);
    expect(await ask(kind, { 'x-real-ip': '198.51.100.4', 'x-pt-peer-ip': '127.0.0.1' })).toBe(403);
  }
});

/** How long after `gone` resolved a server still let anything new through, asking all the time. */
async function outlives(port: number, host: string, gone: () => Promise<void>) {
  let http = 0, ws = 0, stop = false, refused = 0, n = 0;
  const app = `app for ${host}`;
  const asking = Promise.all([
    ...Array.from({ length: 2 }, async () => { while (!stop) { const at = Date.now(); const r = await get(port, host, `198.18.${++n >> 8}.${n & 255}`); if (r.body === app) http = Math.max(http, at); else refused = r.status; await Bun.sleep(5); } }),
    (async () => { while (!stop) { const at = Date.now(); try { (await socket(port, host)).close(); ws = Math.max(ws, at); } catch { /* refused */ } await Bun.sleep(10); } })(),
  ]);
  await Bun.sleep(300);
  expect(http).toBeGreaterThan(0);
  expect(ws).toBeGreaterThan(0);
  await gone();
  const from = Date.now();
  await Bun.sleep(2000);
  stop = true;
  await asking;
  return { http: http - from, ws: ws - from, refused };
}
const removed = async (path: string) => { expect((await api.request(path, { method: 'DELETE' })).status).toBe(200); };

for (const how of ['told', 'untold'] as const) {
  dbTest(`a domain deleted on another control plane is gone here within a second (${how})`, async () => {
    const port = how === 'told' ? told : open;
    const d = await addDomain(how), stays = await addDomain(`${how}-stays`);
    const held = await socket(port, d.host), other = await socket(port, stays.host);
    await held.echo('before');
    let at = 0;
    const left = await outlives(port, d.host, async () => { await removed(`/${ids.app}/domains/${d.id}`); at = Date.now(); });
    expect(left.http).toBeLessThanOrEqual(1000);
    expect(left.ws).toBeLessThanOrEqual(1000);
    expect(left.refused).toBe(404);
    // The socket already open: at once when told, by the sweep when not. No other domain's.
    for (const by = at + 7000; !held.closed && Date.now() < by;) await Bun.sleep(20);
    expect(held.closed?.code).toBe(1008);
    expect(held.closed!.at - at).toBeLessThan(how === 'told' ? 2000 : 7000);
    await other.echo('still here');
    other.close();
  });
}

for (const how of ['told', 'untold'] as const) {
  dbTest(`an app protected on another control plane is protected here on its domain, sockets included (${how})`, async () => {
    const port = how === 'told' ? told : open;
    const d = await addDomain(`guard-${how}`);
    const patch = async (body: unknown) => expect((await api.request(`/${ids.app}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status).toBe(200);
    const held = await socket(port, d.host);
    await held.echo('public');
    try {
      const left = await outlives(port, d.host, () => patch({ access_mode: 'token', access_secret: ['made', 'up', 'token'].join('-') }));
      expect(left.http).toBeLessThanOrEqual(1000);
      expect(left.ws).toBeLessThanOrEqual(1000);
      expect(left.refused).toBe(401);
      for (const by = Date.now() + 5000; !held.closed && Date.now() < by;) await Bun.sleep(20);
      expect(held.closed?.code).toBe(1008);
    } finally { await patch({ access_mode: 'public' }); }
  });
}

dbTest('an app deleted on another control plane, and then no database: gone within a second all the same', async () => {
  const app = `app_${ulid()}`;
  await pg`INSERT INTO apps (id, org_id, slug, source, port, state, current_sandbox_id)
           VALUES (${app}, ${ids.org}, ${`second-${process.pid}`}, ${pg.json({ kind: 'image', image: 'web:1' })}, 8080, 'running', ${ids.vm})`;
  const d = await addDomain('second', app);
  try {
    const left = await outlives(open, d.host, async () => {
      await removed(`/${app}`);
      await pg`ALTER TABLE app_custom_domains RENAME TO app_custom_domains_away`;
    });
    expect(left.http).toBeLessThanOrEqual(1000);
    expect(left.ws).toBeLessThanOrEqual(1000);
    expect(left.refused).toBe(503);
    // A name that is not a customer's does not notice.
    expect((await get(open, `unlisted-${name}`, '198.51.100.9', '/v1/apps', null)).status).toBe(401);
  } finally { await pg`ALTER TABLE IF EXISTS app_custom_domains_away RENAME TO app_custom_domains`; }
});
