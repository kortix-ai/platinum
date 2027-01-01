// A verified custom domain serving its app: the TLS ask the edge makes before
// issuing a certificate, the proxy over HTTP and WebSocket, and how fast a
// deleted domain, a deleted app, a stopped app or an org without apps stops
// being served. The real routes, proxy and cache over a real Postgres
// (apps/testRig.ts), with DNS answered by a stand-in resolver.
// Run: bun test src/apps/customDomainProxy.int.test.ts
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig, openAppSocket, serveAppSockets } from './testRig';
import { __setDomainsDnsResolverForTests, type DomainsDnsResolver } from './domains';
import { MAX_QUERIES, MAX_WAITING, __tlsAskStateForTests } from './domainTls';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let proxy: typeof import('../sandboxProxy');
let ask: Hono;
let routeCache: Map<string, unknown>;
const LOOPBACK = { 'x-pt-peer-ip': '127.0.0.1' };

// DNS: every name carries whatever TXT the test published and points here by address.
const txt = new Map<string, string>();
const fakeDns: DomainsDnsResolver = {
  resolveTxt: async (n) => txt.has(n) ? [[txt.get(n)!]] : Promise.reject(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })),
  resolveCname: async () => [],
  resolve4: async () => ['203.0.113.7'],
  resolve6: async () => [],
};

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  __setDomainsDnsResolverForTests(fakeDns);
  proxy = await import('../sandboxProxy');
  ({ routeCache } = await import('../previewRouteCache'));
  const { appsTlsAsk, edgeTlsAsk, tlsAsk: previewAsk } = await import('../tlsAsk');
  ask = new Hono();
  ask.get('/internal/tls-ask', previewAsk).get('/internal/apps/tls-ask', appsTlsAsk).get('/internal/edge/tls-ask', edgeTlsAsk);
});
afterEach(() => { rig.builds.clear(); rig.answers.clear(); txt.clear(); });
afterAll(async () => {
  if (DB_READY) { __setDomainsDnsResolverForTests(null); await rig.down(); }
  await pg.end();
});

const name = (tag: string) => `${tag}-${process.pid}-${Math.random().toString(36).slice(2, 7)}.example.com`;
const live = async (release: string) => {
  const a = await rig.create('web:1', release);
  const d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  await rig.settled(a.id);
  return { ...a, vm: d.sandbox_id as string };
};
/** Add `hostname` to the app; verify it unless told not to. */
async function domain(appId: string, hostname: string, verify = true): Promise<{ id: string }> {
  const add = await rig.call('POST', `/${appId}/domains`, { hostname });
  expect(add.status).toBe(201);
  if (verify) {
    txt.set(add.body.dns_instructions.txt.host, add.body.dns_instructions.txt.value);
    expect((await rig.call('POST', `/${appId}/domains/${add.body.id}/verify`)).body.status).toBe('verified');
  }
  return { id: add.body.id };
}
const tlsAsk = async (domainName: string, headers: Record<string, string> = LOOPBACK, kind: '' | 'apps/' | 'edge/' = 'apps/') =>
  (await ask.request(`/internal/${kind}tls-ask?domain=${encodeURIComponent(domainName)}`, { headers })).status;
const visit = async (host: string) => {
  const r = await proxy.proxySandboxRequest(new Request(`http://${host}/page`, { headers: { host } }));
  return { status: r.status, body: await r.text() };
};
/** What the customers' site gets for a Host: 'serve', or the status it is answered. */
const bySite = async (host: string) => (await proxy.customSiteRefusal(host, new Headers()))?.status ?? 'serve';
const socket = async (host: string) => {
  const r = await proxy.resolveSandboxWebSocketUpgrade(new Request(`http://${host}/socket`, { headers: { host, upgrade: 'websocket' } }));
  if (r.kind === 'upgrade') { r.data.release?.(); return 101; }
  return r.response.status;
};
/** Every read of the custom-domains table fails while `during` runs, as with the database gone. */
async function withoutTheTable(during: () => Promise<void>): Promise<void> {
  await pg`ALTER TABLE app_custom_domains RENAME TO app_custom_domains_away`;
  try { await during(); } finally { await pg`ALTER TABLE app_custom_domains_away RENAME TO app_custom_domains`; }
}
/** Reads see the table as it was when they began and answer `seconds` later: `during` writes to app_custom_domains_real meanwhile. */
async function withSlowReads(during: () => Promise<void>, seconds = 0.4): Promise<void> {
  await pg.unsafe(`ALTER TABLE app_custom_domains RENAME TO app_custom_domains_real;
    CREATE VIEW app_custom_domains AS SELECT r.* FROM app_custom_domains_real r WHERE pg_sleep(${seconds})::text IS NOT NULL`);
  try { await during(); } finally {
    await pg.unsafe('DROP VIEW app_custom_domains; ALTER TABLE app_custom_domains_real RENAME TO app_custom_domains');
  }
}
/** Whether the proxy holds a cached route for the name, whatever its age. */
const cached = (host: string) => routeCache.has(`custom:${host}`);

describe('which Host headers are custom-domain candidates', () => {
  test('only a public name that is none of ours', async () => {
    const { customDomainOf } = await import('../sandboxProxy');
    const isCustomDomainCandidate = (h: string) => customDomainOf(h) !== null;
    for (const h of ['shop.example.com', 'Shop.Example.com:443', 'shop.example.com.', 'www.shop.co.uk']) expect([h, isCustomDomainCandidate(h)]).toEqual([h, true]);
    for (const h of [
      '', 'localhost', 'localhost:3000', 'x.localhost', 'nas.local', 'db.internal', '127.0.0.1', '127.0.0.1:3000', '[::1]:3000', '10.0.0.5',
      'server', 'server:3000', 'cp.tail1234.ts.net', 'platinum.dev', 'api.platinum.dev', 'eu-west.api.platinum.dev',
      'myapp.apps.sbx.test', '3000-01jabcdefghjkmnpqrstvwxyz0.sbx.test',
    ]) expect([h, isCustomDomainCandidate(h)]).toEqual([h, false]);
    const hadHost = process.env.PT_API_HOST;
    process.env.PT_API_HOST = 'cp.acme.io:8443';
    try { expect(isCustomDomainCandidate('cp.acme.io:8443')).toBe(false); }
    finally { if (hadHost === undefined) delete process.env.PT_API_HOST; else process.env.PT_API_HOST = hadHost; }
    const was = process.env.PT_PUBLIC_API_URL;
    process.env.PT_PUBLIC_API_URL = 'https://api.acme.io';
    try {
      expect(isCustomDomainCandidate('api.acme.io')).toBe(false);
      expect(isCustomDomainCandidate('us.api.acme.io:8443')).toBe(false);
      expect(isCustomDomainCandidate('www.acme.io')).toBe(true);
    } finally { if (was === undefined) delete process.env.PT_PUBLIC_API_URL; else process.env.PT_PUBLIC_API_URL = was; }
  });
});

describe('custom domains at the edge', () => {
  dbTest('the TLS ask answers the edge itself only, and only for a verified domain of a live app', async () => {
    const a = await live('one');
    const good = name('good'), pending = name('pending');
    await domain(a.id, good);
    await domain(a.id, pending, false);
    expect(await tlsAsk(good)).toBe(200);
    expect(await tlsAsk(`${good.toUpperCase()}.`)).toBe(200);
    expect(await tlsAsk(pending)).toBe(403);
    expect(await tlsAsk(name('unknown'))).toBe(403);
    expect(await tlsAsk(`${a.slug}.apps.sbx.test`)).toBe(403);
    expect(await tlsAsk('')).toBe(403);
    // Not the edge: a public peer, a public peer claiming loopback, loopback
    // forwarding someone else (the catch-all site proxying a request), no peer.
    expect(await tlsAsk(good, { 'x-pt-peer-ip': '203.0.113.5' })).toBe(403);
    expect(await tlsAsk(good, { 'x-pt-peer-ip': '203.0.113.5', 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1' })).toBe(403);
    expect(await tlsAsk(good, { 'x-pt-peer-ip': '127.0.0.1', 'x-forwarded-for': '127.0.0.1, 198.51.100.4' })).toBe(403);
    expect(await tlsAsk(good, { 'x-pt-peer-ip': '127.0.0.1', 'x-real-ip': '198.51.100.4' })).toBe(403);
    expect(await tlsAsk(good, { 'x-forwarded-for': '127.0.0.1' })).toBe(403);
    expect(await tlsAsk(good, {})).toBe(403);
    // This machine only: not the private network either.
    for (const kind of ['apps/', 'edge/'] as const) {
      expect(await tlsAsk(good, { 'x-pt-peer-ip': '10.1.2.3' }, kind)).toBe(403);
      expect(await tlsAsk(good, { 'x-pt-peer-ip': '172.18.0.3' }, kind)).toBe(403);
      expect(await tlsAsk(good, { 'x-pt-peer-ip': '127.0.0.1', 'x-forwarded-for': '127.0.0.1' }, kind)).toBe(403);
      expect(await tlsAsk(good, { 'x-pt-peer-ip': '::ffff:127.0.0.1' }, kind)).toBe(200);
    }
    // The one ask Caddy has answers for sandbox previews too, exactly as their own does.
    const preview = `8080-${a.vm.replace(/^sbx_/, '').toLowerCase()}.sbx.test`;
    await pg`UPDATE sandboxes SET exposed_ports = ${pg.json([8080])} WHERE id = ${a.vm}`;
    for (const [name, want] of [[preview, 200], [preview.replace('8080', '8081'), 403], ['8080-01zzzzzzzzzzzzzzzzzzzzzzzz.sbx.test', 403]] as const) {
      expect([name, await tlsAsk(name, LOOPBACK, 'edge/'), await tlsAsk(name, LOOPBACK, '')]).toEqual([name, want, want]);
    }
    // The new ask stands behind a site that takes any name: only shapes we hand out. The one there was
    // answers for sites that name their hosts, a wildcard for a region no longer on the map among them.
    const id = preview.split('.')[0]!;
    const { K, cfgJson, setConfig, resetConfig } = await import('../config');
    const { DEFAULT_REGIONS } = await import('../regionsDefault');
    const asks = async (n: string) => [n, await tlsAsk(n, LOOPBACK, 'edge/'), await tlsAsk(n, LOOPBACK, '')];
    expect(await asks(`${id}.us-east.sbx.test`)).toEqual([`${id}.us-east.sbx.test`, 200, 200]);
    const { 'us-east': _gone, ...map } = { ...DEFAULT_REGIONS, ...(cfgJson<Record<string, any>>(K.REGIONS) ?? {}) } as Record<string, any>;
    await setConfig(K.REGIONS, map, 'apps-rig');
    try {
      for (const [n, edge, old] of [[`${id}.eu-west.sbx.test`, 200, 200], [`${id}.us-east.sbx.test`, 403, 200], [`${id}.nowhere.sbx.test`, 403, 200], [`${id}.a.eu-west.sbx.test`, 403, 200], [`0${preview}`, 403, 403]] as const) {
        expect(await asks(n)).toEqual([n, edge, old]);
      }
    } finally { await resetConfig(K.REGIONS, 'apps-rig'); }
    expect(proxy.matchSandboxHost(`${id}.nowhere.sbx.test`)).toEqual({ port: 8080, shortId: id.slice(5) });
    expect(await tlsAsk(preview)).toBe(403);
    // No certificate for a name whose app's VM is deleted: it could only answer 404.
    await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${a.vm}`;
    expect(await tlsAsk(good)).toBe(403);
    await pg`UPDATE sandboxes SET deleted_at = NULL WHERE id = ${a.vm}`;
    expect(await tlsAsk(good)).toBe(403); // remembered for a moment
    proxy.evictCustomDomainRoute(good, a.id);
    expect(await tlsAsk(good)).toBe(200);
    expect(await tlsAsk(good, LOOPBACK, '')).toBe(403);
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('HTTP and WebSocket reach the app, told the custom domain is its host', async () => {
    const a = await live('web');
    const host = name('www');
    // Pending: nothing routes yet.
    const d = await domain(a.id, host, false);
    expect(await visit(host)).toMatchObject({ status: 404 });
    expect((await visit(host)).body).toContain('no-such-app');
    txt.set(`_platinum-verify.${host}`, (await rig.call('GET', `/${a.id}/domains`)).body[0].dns_instructions.txt.value);
    expect((await rig.call('POST', `/${a.id}/domains/${d.id}/verify`)).body.status).toBe('verified');

    // The miss cached a moment ago was dropped by the verify: it serves at once.
    rig.seen.length = 0;
    const v = await visit(`${host}:443`);
    expect([v.status, v.body]).toEqual([200, `sandbox ${a.vm}`]);
    expect(rig.seen.at(-1)).toMatchObject({ sandboxId: a.vm, path: '/page', forwardedHost: host });
    expect([await bySite(host), await bySite(name('never'))]).toEqual(['serve', 404]);

    const ws = await proxy.resolveSandboxWebSocketUpgrade(new Request(`http://${host}/socket`, { headers: { host, upgrade: 'websocket' } }));
    expect(ws.kind).toBe('upgrade');
    if (ws.kind !== 'upgrade') return;
    expect(ws.data.sbxId).toBe(a.vm);
    expect(ws.data.upstreamHeaders['x-forwarded-host']).toBe(host);
    expect(ws.data.upstreamHeaders.host).toMatch(/^8080-[0-9a-z]{26}\.sbx\.test$/);
    expect(JSON.parse(atob(ws.data.upstreamHeaders['x-pt-route']!))).toMatchObject({ id: a.vm, publicHost: host });
    ws.data.release?.();
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('a sleeping app wakes for a visit to its custom domain, and a stopped one does not', async () => {
    const { monitorPass } = await import('./monitor');
    const { enforceIdleStop } = await import('../reconciler');
    const a = await rig.create('web:1', 'zz', { sleep_after_minutes: 5 });
    const d = await rig.ended(a.d);
    expect(d.status).toBe('live');
    await rig.settled(a.id);
    const host = name('zz'), vm = d.sandbox_id as string;
    const state = async () => (await pg`SELECT state FROM sandboxes WHERE id = ${vm}`)[0]!.state;
    const starts = async () => (await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${vm} AND op = 'sandbox.start'`)[0]!.n;
    await domain(a.id, host);
    await monitorPass();
    await pg`UPDATE sandboxes SET created_at = now() - interval '1 hour', started_at = now() - interval '1 hour', last_activity_at = now() - interval '1 hour' WHERE id = ${vm}`;
    await enforceIdleStop();
    await rig.until('the VM to sleep', async () => await state() === 'stopped');

    expect(await visit(host)).toEqual({ status: 200, body: `sandbox ${vm}` });
    expect([await state(), await starts()]).toEqual(['running', 1]);

    expect((await rig.call('POST', `/${a.id}/stop`)).status).toBe(200);
    await rig.until('the VM to stop', async () => await state() === 'stopped');
    expect((await visit(host)).status).toBe(503);
    expect(await starts()).toBe(1);
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('a deleted domain stops at once: no certificate, no route', async () => {
    const a = await live('del');
    const host = name('gone');
    const d = await domain(a.id, host);
    expect((await visit(host)).status).toBe(200);
    expect(cached(host)).toBe(true);
    expect((await rig.call('DELETE', `/${a.id}/domains/${d.id}`)).status).toBe(200);
    // Inside the cache's one second: the delete dropped the entry, not the clock.
    expect(cached(host)).toBe(false);
    expect((await visit(host)).status).toBe(404);
    expect(await tlsAsk(host)).toBe(403);
    expect(await bySite(host)).toBe(404);
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('a deleted app stops at once, a stopped one says so, an org without apps serves nothing', async () => {
    const a = await live('stop');
    const host = name('stopped');
    await domain(a.id, host);
    expect((await visit(host)).status).toBe(200);
    expect((await rig.call('POST', `/${a.id}/stop`)).status).toBe(200);
    await rig.until('the VM to stop', async () => (await pg`SELECT state FROM sandboxes WHERE id = ${a.vm}`)[0]!.state === 'stopped');
    const s = await visit(host);
    expect([s.status, s.body.includes('This app is stopped')]).toEqual([503, true]);
    expect(await tlsAsk(host)).toBe(200);
    expect((await rig.call('POST', `/${a.id}/start`)).status).toBe(200);
    await rig.until('the app to serve again', async () => (await visit(host)).status === 200);

    // Apps taken away from the org: neither a certificate nor a route.
    const { K, cfgJson, setConfig } = await import('../config');
    const overrides = cfgJson<Record<string, any>>(K.ORG_OVERRIDES);
    await setConfig(K.ORG_OVERRIDES, { ...overrides, [rig.org]: { ...overrides[rig.org], apps: 0 } }, 'apps-rig');
    try {
      expect(await tlsAsk(host)).toBe(403);
      expect((await visit(host)).status).toBe(404);
      // The route is still cached, and buys nothing.
      expect([cached(host), await bySite(host)]).toEqual([true, 404]);
      await setConfig(K.APPS_ENABLED, false, 'apps-rig');
      expect(await bySite(host)).toBe(404);
    } finally { await setConfig(K.APPS_ENABLED, true, 'apps-rig'); await setConfig(K.ORG_OVERRIDES, overrides, 'apps-rig'); }
    expect((await visit(host)).status).toBe(200);

    // The app deleted: its names go with it, inside the cache's second.
    expect(cached(host)).toBe(true);
    expect((await rig.call('DELETE', `/${a.id}`)).status).toBe(200);
    expect(cached(host)).toBe(false);
    expect((await visit(host)).status).toBe(404);
    expect(await tlsAsk(host)).toBe(403);
    await rig.settled(a.id);
  });

  dbTest('deleted elsewhere, then no database: nothing is served from memory', async () => {
    const a = await live('outage');
    const host = name('outage');
    const d = await domain(a.id, host);
    expect([(await visit(host)).status, await socket(host)]).toEqual([200, 101]);
    // Another control plane deleted it: this one is not told.
    await pg`DELETE FROM app_custom_domains WHERE id = ${d.id}`;
    await Bun.sleep(1100);
    expect(cached(host)).toBe(true);
    await withoutTheTable(async () => {
      expect([(await visit(host)).status, await socket(host)]).toEqual([503, 503]);
      expect([await bySite(host), await tlsAsk(host)]).toEqual([503, 503]);
    });
    expect([(await visit(host)).status, await socket(host)]).toEqual([404, 404]);
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('a route read that began before a delete, or before its VM changed, is read again', async () => {
    const a = await live('fence');
    const host = name('fence');
    const d = await domain(a.id, host);
    const { forgetPreviewRoute } = await import('../previewRouteCache');
    await withSlowReads(async () => {
      const stopped = visit(host);
      await Bun.sleep(150);
      await pg`UPDATE apps SET stopped_at = now() WHERE id = ${a.id}`;
      forgetPreviewRoute(a.vm);
      expect((await stopped).body).toContain('This app is stopped');
      await pg`UPDATE apps SET stopped_at = NULL WHERE id = ${a.id}`;
      proxy.evictCustomDomainRoute(host, a.id);
      const gone = visit(host);
      await Bun.sleep(150);
      await pg`DELETE FROM app_custom_domains_real WHERE id = ${d.id}`;
      proxy.evictCustomDomainRoute(host, a.id);
      expect((await gone).status).toBe(404);
    });
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('TLS asks cost one query per name, a few at once, and none for a name just refused', async () => {
    const a = await live('asks');
    // A refusal stands: a row nobody told this process about is not seen yet. A verify ends it at once.
    const host = name('refused');
    const d = await domain(a.id, host, false);
    expect(await tlsAsk(host)).toBe(403);
    await pg`UPDATE app_custom_domains SET status = 'verified' WHERE id = ${d.id}`;
    expect(await tlsAsk(host)).toBe(403);
    await pg`UPDATE app_custom_domains SET status = 'pending' WHERE id = ${d.id}`;
    txt.set(`_platinum-verify.${host}`, (await rig.call('GET', `/${a.id}/domains`)).body[0].dns_instructions.txt.value);
    expect((await rig.call('POST', `/${a.id}/domains/${d.id}/verify`)).status).toBe(200);
    expect(await tlsAsk(host)).toBe(200);

    // An ask that was reading when the verify landed does not leave its "no" behind.
    const late = name('late');
    const l = await domain(a.id, late, false);
    await withSlowReads(async () => {
      const early = tlsAsk(late);
      await Bun.sleep(150);
      await pg`UPDATE app_custom_domains_real SET status = 'verified' WHERE id = ${l.id}`;
      proxy.evictCustomDomainRoute(late, a.id);
      expect(await early).toBe(403);
      expect(await tlsAsk(late)).toBe(200);
    });

    // The database held up: many asks for one name are one query, many names a bounded number.
    let same: Promise<number>[] = [], many: Promise<number>[] = [];
    await pg.begin(async (tx) => {
      await tx`LOCK TABLE app_custom_domains IN ACCESS EXCLUSIVE MODE`;
      same = Array.from({ length: 20 }, () => tlsAsk(host));
      await rig.until('the one query', async () => __tlsAskStateForTests().running === 1);
      expect(__tlsAskStateForTests()).toMatchObject({ asking: 1, running: 1, waiting: 0 });
      many = Array.from({ length: 100 }, (_, i) => tlsAsk(name(`flood${i}`)));
      const held = async () => (await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM app_custom_domains cd%'`)[0]!.n;
      await rig.until('the queries to reach the database', async () => __tlsAskStateForTests().waiting === MAX_WAITING && await held() === MAX_QUERIES);
      expect(__tlsAskStateForTests()).toMatchObject({ running: MAX_QUERIES, waiting: MAX_WAITING });
    });
    expect(new Set(await Promise.all(same))).toEqual(new Set([200]));
    const got = await Promise.all(many);
    const answered = MAX_QUERIES - 1 + MAX_WAITING;
    expect([got.filter((x) => x === 403).length, got.filter((x) => x === 503).length]).toEqual([answered, 100 - answered]);
    expect(__tlsAskStateForTests()).toMatchObject({ asking: 0, running: 0, waiting: 0 });
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('a slow table is the custom domains\' problem alone: a 503 in time, and the API\'s connections left to it', async () => {
    const a = await live('slowtable');
    const host = name('slowtable');
    await domain(a.id, host);
    await Bun.sleep(1100); // nothing cached
    const { sql } = await import('../db/client');
    const unrelated = async () => { const t = performance.now(); await sql`SELECT 1`; return performance.now() - t; };
    await unrelated();
    await pg.begin(async (tx) => {
      await tx`LOCK TABLE app_custom_domains IN ACCESS EXCLUSIVE MODE`;
      // Asked outside this transaction, which would see one frozen answer.
      const blocked = async () => (await pg`SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE relation = 'app_custom_domains'::regclass AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)[0]!.n as number;
      // Far more names than the pool has connections, for longer than any read may take, and than it
      // takes the database client to send an unanswered read again (5 s).
      const asked: Promise<{ got: number | 'serve'; ms: number }>[] = [], certs: Promise<number>[] = [];
      const ask = (h: string) => { const t = Date.now(); asked.push(bySite(h).then((got) => ({ got, ms: Date.now() - t }))); };
      let most = 0, slowest = 0, n = 0;
      for (const until = Date.now() + 8000; Date.now() < until; await Bun.sleep(100)) {
        ask(host);
        for (let i = 0; i < 3; i++) { ask(name(`q${n++}`)); certs.push(tlsAsk(name(`c${n}`))); }
        most = Math.max(most, await blocked());
        slowest = Math.max(slowest, await unrelated());
      }
      expect(most).toBe(4); // two for visitors, two for certificates
      expect(slowest).toBeLessThan(1000);
      // Every one is answered while the table is still locked.
      const got = await Promise.all(asked);
      expect(new Set(got.map((r) => r.got))).toEqual(new Set([503]));
      expect(Math.max(...got.map((r) => r.ms))).toBeLessThan(5000);
      expect(new Set(await Promise.all(certs))).toEqual(new Set([503]));
    });
    await rig.until('it to serve again', async () => await bySite(host) === 'serve');
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('a region\'s API origin is never a customer\'s, though it was proved before it was configured', async () => {
    const { K, cfgJson, setConfig, resetConfig } = await import('../config');
    const { DEFAULT_REGIONS } = await import('../regionsDefault');
    const a = await live('region');
    const host = name('region-api');
    await domain(a.id, host);
    expect([await bySite(host), (await visit(host)).status, await tlsAsk(host)]).toEqual(['serve', 200, 200]);
    const cp = await serveAppSockets();
    const open = await openAppSocket(cp.port!, host);
    await open.echo('before');
    const map = { ...DEFAULT_REGIONS, ...(cfgJson<Record<string, any>>(K.REGIONS) ?? {}) } as Record<string, any>;
    await setConfig(K.REGIONS, { ...map, 'eu-west': { ...map['eu-west'], api_origin: `https://${host}` } }, 'apps-rig');
    try {
      // At once, its route still in the cache.
      expect(cached(host)).toBe(true);
      expect([await bySite(host), (await visit(host)).status, await tlsAsk(host), await tlsAsk(host, LOOPBACK, 'edge/')]).toEqual([404, 404, 403, 403]);
      await rig.until('its open socket to be closed', async () => open.closed, 8000);
    } finally { await resetConfig(K.REGIONS, 'apps-rig'); await cp.stop(true); }
    expect(await bySite(host)).toBe('serve');
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('deleting a claim that lost the name leaves the holder\'s visitors connected', async () => {
    const holder = await live('holder'), former = await live('former'), leaving = await live('leaving');
    const host = name('contested');
    const { id } = await domain(holder.id, host);
    const lost = async (app: string) => {
      const d = `dom_${Math.random().toString(36).slice(2)}`;
      await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at) VALUES (${d}, ${app}, ${rig.org}, ${host}, 'tok', 'suspended', now())`;
      return d;
    };
    const d = await lost(former.id);
    await lost(leaving.id);
    const cp = await serveAppSockets();
    try {
      const visitor = await openAppSocket(cp.port!, host);
      await visitor.echo('one');
      expect((await rig.call('DELETE', `/${former.id}/domains/${d}`)).status).toBe(200);
      expect((await rig.call('DELETE', `/${leaving.id}`)).status).toBe(200);
      await Bun.sleep(300);
      await visitor.echo('two');
      expect(visitor.closed).toBeNull();
      // Its own deletion does close it.
      expect((await rig.call('DELETE', `/${holder.id}/domains/${id}`)).status).toBe(200);
      await rig.until('the socket to be closed', async () => visitor.closed);
      expect(visitor.closed).toMatchObject({ code: 1008 });
    } finally { await cp.stop(true); }
    for (const x of [holder, former]) await rig.call('DELETE', `/${x.id}`);
    for (const x of [holder, former, leaving]) await rig.settled(x.id);
  });

  dbTest('a WebSocket whose domain goes to another app while it is being opened is closed, and a new release alone closes none', async () => {
    const mine = await live('mine'), theirs = await live('theirs');
    const { appRouteChanged } = await import('../previewRouteCache');
    const released = () => appRouteChanged({ id: mine.id, slug: mine.slug });
    const GONE = 'this domain no longer serves this app', CHANGED = "the app's access changed";
    const cases: [string, (move: (how: 'here' | 'elsewhere') => Promise<void>) => unknown, closed: string[]][] = [
      ['a new release', released, []],
      ['the domain moved', (move) => move('here'), [GONE]],
      ['the domain moved, then a new release', async (move) => { await move('here'); released(); }, [CHANGED]],
      ['a new release, then the domain moved', async (move) => { released(); await move('here'); }, [CHANGED]],
      ['a new release, and nobody said here that the domain moved', async (move) => { await move('elsewhere'); released(); }, [CHANGED]],
    ];
    for (const [what, meanwhile, closed] of cases) {
      const host = name('moves'), { id } = await domain(mine.id, host), was: string[] = [];
      const r = await proxy.resolveSandboxWebSocketUpgrade(new Request(`http://${host}/socket`, { headers: { host, upgrade: 'websocket' } }));
      if (r.kind !== 'upgrade') throw new Error(`${what}: not let in, ${r.response.status}`);
      await meanwhile(async (how) => {
        if (how === 'elsewhere') return void await pg`UPDATE app_custom_domains SET app_id = ${theirs.id} WHERE id = ${id}`;
        expect((await rig.call('DELETE', `/${mine.id}/domains/${id}`)).status).toBe(200);
        await domain(theirs.id, host);
      });
      expect(await proxy.prepareSandboxProxyUpstream(r.data)).toMatchObject({ ok: true });
      const ws = { data: r.data, close: (_: number, why: string) => { was.push(why); }, send: () => 1, getBufferedAmount: () => 0 } as any;
      proxy.openSandboxProxyUpstream(ws);
      if (closed.length) await rig.until(`the socket to be closed: ${what}`, async () => was.length > 0, 3000); else await Bun.sleep(300);
      expect([what, was]).toEqual([what, closed]);
      proxy.closeSandboxProxyUpstream(ws, 1000);
    }
    for (const x of [mine, theirs]) await rig.call('DELETE', `/${x.id}`);
    for (const x of [mine, theirs]) await rig.settled(x.id);
  });

  dbTest('a protected app is protected on its own domain too: token and password, HTTP and WebSocket', async () => {
    const a = await live('guarded');
    const host = name('guarded');
    await domain(a.id, host);
    const patch = async (body: unknown) => expect((await rig.call('PATCH', `/${a.id}`, body)).status).toBe(200);
    const ask = (headers: Record<string, string> = {}, init: RequestInit = {}, path = '/page') =>
      proxy.proxySandboxRequest(new Request(`http://${host}${path}`, { ...init, headers: { host, 'x-forwarded-proto': 'https', ...headers } }));
    const ws = async (headers: Record<string, string> = {}) => {
      const r = await proxy.resolveSandboxWebSocketUpgrade(new Request(`http://${host}/ws`, { headers: { host, upgrade: 'websocket', 'x-forwarded-proto': 'https', ...headers } }));
      if (r.kind === 'response') return r.response.status;
      r.data.release?.();
      return r.data.upstreamHeaders;
    };
    expect((await ask()).status).toBe(200);
    expect(typeof await ws()).toBe('object');

    // At once, though its public route was cached a moment ago.
    const token = ['made', 'up', 'token'].join('-');
    await patch({ access_mode: 'token', access_secret: token });
    rig.seen.length = 0;
    expect([(await ask()).status, (await ask({ 'x-pt-app-token': 'wrong' })).status, await ws(), await ws({ authorization: 'Bearer wrong' })]).toEqual([401, 401, 401, 401]);
    expect(rig.seen).toEqual([]);
    expect((await ask({ 'x-pt-app-token': token })).status).toBe(200);
    expect(rig.seen.at(-1)).toMatchObject({ forwardedHost: host });
    expect(JSON.stringify(rig.seen.at(-1)!.received)).not.toContain(token);
    const up = await ws({ authorization: `Bearer ${token}`, 'x-pt-app-token': token }) as Record<string, string>;
    expect([up['x-forwarded-host'], JSON.stringify(up).includes(token)]).toEqual([host, false]);

    const password = ['made', 'up', 'password'].join('-');
    await patch({ access_mode: 'password', access_secret: password });
    const page = await ask({ accept: 'text/html' });
    expect([page.status, (await page.text()).includes('Password required')]).toEqual([401, true]);
    expect([(await ask({ 'x-pt-app-token': token })).status, await ws()]).toEqual([401, 401]);
    const login = await ask({ 'content-type': 'application/x-www-form-urlencoded', origin: `https://${host}` }, { method: 'POST', body: new URLSearchParams({ password, next: '/page' }).toString() }, '/__pt_access/login');
    expect([login.status, login.headers.get('location')]).toEqual([303, '/page']);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    expect((await ask({ cookie })).status).toBe(200);
    expect(JSON.stringify(rig.seen.at(-1)!.received)).not.toContain('pt_app_access');
    expect(typeof await ws({ cookie })).toBe('object');
    // The same cookie is no good once the password changes.
    await patch({ access_secret: `${password}-2` });
    expect([(await ask({ cookie })).status, await ws({ cookie })]).toEqual([401, 401]);
    await patch({ access_mode: 'public' });
    expect((await ask()).status).toBe(200);
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('a route is never served on a read older than the cache allows, however slow the database', async () => {
    const a = await live('slow');
    const host = name('slow');
    const d = await domain(a.id, host);
    await withSlowReads(async () => {
      const t = Date.now();
      const v = visit(host);
      await Bun.sleep(200);
      await pg`DELETE FROM app_custom_domains_real WHERE id = ${d.id}`; // nobody tells this process
      expect((await v).status).not.toBe(200);
      expect(Date.now() - t).toBeGreaterThan(1200);
    }, 1.2);
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
  });

  dbTest('a lookup that began before the app had a release live is neither joined nor kept by who asks after', async () => {
    const { forgetAppRoute } = await import('../previewRouteCache');
    const a = await live('one'), host = name('early');
    await domain(a.id, host);
    const [was] = await pg`SELECT current_deployment_id AS release FROM apps WHERE id = ${a.id}`;
    await pg`UPDATE apps SET current_sandbox_id = NULL, current_deployment_id = NULL WHERE id = ${a.id}`;
    forgetAppRoute(a);
    await withSlowReads(async () => {
      const before = visit(host);
      await Bun.sleep(150);
      await pg`UPDATE apps SET current_sandbox_id = ${a.vm}, current_deployment_id = ${was!.release} WHERE id = ${a.id}`;
      forgetAppRoute(a);
      const after = visit(host);
      expect((await before).status).toBe(404);
      expect(cached(host)).toBe(false);
      expect(await after).toEqual({ status: 200, body: `sandbox ${a.vm}` });
    });
  });

  dbTest('the index of a VM\'s cached hostnames forgets the ones dropped', async () => {
    const { __appKeysOf } = await import('../previewRouteCache');
    const a = await live('index');
    const names = [name('i1'), name('i2')];
    for (const h of names) { await domain(a.id, h); expect((await visit(h)).status).toBe(200); }
    expect(__appKeysOf(a.vm).sort()).toEqual(names.map((h) => `custom:${h}`).sort());
    proxy.evictCustomDomainRoute(names[0]!, a.id);
    expect(__appKeysOf(a.vm)).toEqual([`custom:${names[1]}`]);
    await rig.call('DELETE', `/${a.id}`);
    await rig.settled(a.id);
    expect(__appKeysOf(a.vm)).toEqual([]);
  });

  /** An app with `n` verified domains; and the PATCH that says where one sends its visitors. */
  const withDomains = async (n: number) => {
    const a = await live('one'), d: { id: string; host: string }[] = [];
    for (let i = 0; i < n; i++) { const host = name(`r${i}`); d.push({ host, ...await domain(a.id, host) }); }
    return { a, d };
  };
  const send = (appId: string, from: { id: string }, redirect_to: unknown) => rig.call('PATCH', `/${appId}/domains/${from.id}`, { redirect_to });
  const ask308 = async (host: string, init: RequestInit = {}, path = '/page') => {
    await Bun.sleep(1050); // a route is read again after ROUTE_CACHE_TTL_MS
    const r = await proxy.proxySandboxRequest(new Request(`http://${host}${path}`, { ...init, headers: { host } }));
    return [r.status, r.headers.get('location')];
  };

  dbTest('a domain sends its visitors to another of the app: 308 to the same address, before its gate, and no VM is asked', async () => {
    const { a, d: [apex, www] } = await withDomains(2);
    expect((await visit(apex!.host)).status).toBe(200);
    const set = await send(a.id, apex!, ` ${www!.host.toUpperCase()}. `);
    expect([set.status, set.body.redirect_to, set.body.status]).toEqual([200, www!.host, 'verified']);
    expect((await rig.call('GET', `/${a.id}/domains`)).body.map((x: any) => x.redirect_to)).toEqual([www!.host, null]);
    rig.seen.length = 0;
    const there = `https://${www!.host}/a%20b//c?x=1&y=%2F&z`;
    expect(await ask308(apex!.host, {}, '/a%20b//c?x=1&y=%2F&z')).toEqual([308, there]);
    const post = await proxy.proxySandboxRequest(new Request(`http://${apex!.host}//evil.example/`, { method: 'POST', body: 'x', headers: { host: apex!.host } }));
    expect([post.status, post.headers.get('location'), post.headers.get('cache-control')]).toEqual([308, `https://${www!.host}//evil.example/`, 'no-store']);
    await rig.call('PATCH', `/${a.id}`, { access_mode: 'password', access_secret: ['made', 'up', 'one'].join('-') });
    expect((await ask308(apex!.host))[0]).toBe(308);
    expect(rig.seen).toEqual([]);
    expect((await visit(www!.host)).status).toBe(401);
    await rig.call('PATCH', `/${a.id}`, { access_mode: 'public' });
    // The name keeps its certificate and its sockets, and the other one serves.
    expect([await tlsAsk(apex!.host), await bySite(apex!.host), await socket(apex!.host), (await visit(www!.host)).status]).toEqual([200, 'serve', 101, 200]);
    expect([(await send(a.id, apex!, null)).body.redirect_to, (await ask308(apex!.host))[0]]).toEqual([null, 200]);
  });

  dbTest('a target that is removed, suspended, another app\'s or sends on itself redirects nobody: the domain serves the app', async () => {
    const { a, d: [apex, www] } = await withDomains(2), other = await withDomains(1);
    const to308 = async () => (await ask308(apex!.host))[0];
    await send(a.id, apex!, www!.host);
    expect(await to308()).toBe(308);
    await pg`UPDATE app_custom_domains SET status = 'suspended' WHERE id = ${www!.id}`;
    expect(await to308()).toBe(200);
    await pg`UPDATE app_custom_domains SET status = 'verified', redirect_to = ${apex!.id} WHERE id = ${www!.id}`;
    expect([await to308(), (await visit(www!.host)).status]).toEqual([200, 200]); // a loop nobody can make through the API
    await pg`UPDATE app_custom_domains SET redirect_to = NULL WHERE id = ${www!.id}`;
    expect(await to308()).toBe(308);
    expect((await rig.call('DELETE', `/${a.id}/domains/${www!.id}`)).status).toBe(200);
    expect(await to308()).toBe(200);
    expect((await rig.call('GET', `/${a.id}/domains`)).body.map((x: any) => x.redirect_to)).toEqual([null]);
    // Added again it is a new domain: nothing goes to it unasked.
    await domain(a.id, www!.host);
    expect(await to308()).toBe(200);
    await pg`UPDATE app_custom_domains SET redirect_to = ${other.d[0]!.id} WHERE id = ${apex!.id}`;
    expect(await to308()).toBe(200);
  });

  dbTest('only to a domain of the same app that serves, and in one step', async () => {
    const { a, d: [one, two, three] } = await withDomains(3), other = await withDomains(1);
    const waiting = name('waiting'); await domain(a.id, waiting, false);
    const says = async (from: { id: string }, to: unknown) => { const r = await send(a.id, from, to); return [r.status, r.body.code ?? r.body.redirect_to]; };
    for (const bad of [undefined, 7, '', 'https://x.example.com/', 'api.platinum.dev']) expect(await says(one!, bad)).toEqual([400, 'invalid_redirect']);
    expect(await says(one!, one!.host)).toEqual([409, 'redirect_loop']);
    for (const h of [waiting, name('nobody'), other.d[0]!.host]) expect(await says(one!, h)).toEqual([409, 'redirect_not_serving']);
    expect((await send(a.id, other.d[0]!, one!.host)).status).toBe(404);
    expect(await says(one!, two!.host)).toEqual([200, two!.host]);
    expect([await says(two!, one!.host), await says(two!, three!.host), await says(three!, one!.host)]).toEqual([[409, 'redirect_chain'], [409, 'redirect_chain'], [409, 'redirect_chain']]);
    expect(await says(three!, two!.host)).toEqual([200, two!.host]);
    for (const d of [one!, three!]) expect(await says(d, null)).toEqual([200, null]);
    // Each at the other, at once: one of them.
    const both = await Promise.all([send(a.id, one!, two!.host), send(a.id, two!, one!.host)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  dbTest('a domain removed while a redirect from or to it is set: one after the other, and never an error of ours', async () => {
    const { a, d: [from, to, last] } = await withDomains(3);
    const remove = (d: { id: string }) => rig.call('DELETE', `/${a.id}/domains/${d.id}`);
    const waits = (n: number) => rig.until(`${n} to wait`, async () => (await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0]!.n >= n);
    /** Both under way before either can write `d`: the first is there first. */
    const at = async (d: { id: string }, first: () => Promise<any>, second: () => Promise<any>) => {
      let letGo!: () => void, held!: () => void;
      const open = new Promise<void>((r) => { letGo = r; }), has = new Promise<void>((r) => { held = r; });
      const holder = pg.begin(async (t: any) => { await t`SELECT 1 FROM app_custom_domains WHERE id = ${d.id} FOR UPDATE`; held(); await open; });
      await has;
      const one = first();
      await waits(1);
      const two = second();
      await Promise.race([two, waits(2)]);
      letGo();
      await holder;
      return (await Promise.all([one, two])).map((r) => r.status);
    };
    // The target goes while the redirect is written: it is written, and then lost with its target.
    expect(await at(from!, () => send(a.id, from!, to!.host), () => remove(to!))).toEqual([200, 200]);
    expect((await rig.call('GET', `/${a.id}/domains`)).body.map((x: any) => [x.hostname, x.redirect_to])).toEqual([[from!.host, null], [last!.host, null]]);
    // The domain itself goes first: there is none to set.
    expect(await at(from!, () => remove(from!), () => send(a.id, from!, last!.host))).toEqual([200, 404]);
    expect((await send(a.id, last!, to!.host)).status).toBe(409);
  });
});
