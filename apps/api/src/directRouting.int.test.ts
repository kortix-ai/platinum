// DIRECT ROUTING, THE CONTROL PLANE'S DECISIONS (directRouting.ts), through the real host routes
// (api/hosts.ts POST /internal/hosts/:id/direct-admit and /direct-sync) against a real Postgres.
//
// Each row of the permission table is one assertion: a direct admission or an open direct socket
// is refused or closed for every reason the control-plane path would refuse it (no grant, another
// host's sandbox, an unexposed or rotated port, a revoked token, a browser under a handoff, a
// restricted browser not yet current), and metering and activity reach only sandboxes on the
// asking host. On main neither route exists (404 from the router), so every test here fails.

import { test, expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';

process.env.EDGE_HMAC_SECRET ??= 'direct-routing-int-' + 'x'.repeat(40);
// Direct names on their own registrable domain (directSuffix.ts), never the dashboard's.
const SUFFIX = 'h.direct-int.example';
process.env.PT_DIRECT_SUFFIX = SUFFIX;
process.env.PT_COOKIE_DOMAIN = '.platinum.dev';

const metered: string[] = [];
const realMeter = await import('./requestMeter');
mock.module('./requestMeter', () => ({
  ...realMeter,
  bumpRequests: (sandboxId: string) => { metered.push(sandboxId); },
}));

const { dbTest, intPg, DB_READY } = await import('./test/integration');
const { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } = await import('./test/factories');
const { hostsRoute } = await import('./api/hosts');
const { K, __setConfigValueForTest } = await import('./config');
const { mintHmacToken } = await import('./hmac');
const { RESTRICTED_GENERATION, CDP_ACCESS_ENV } = await import('./browsers/image');
const { _forgetDirectMarks } = await import('./directClose');

let pg: ReturnType<typeof postgres> | null = null;
let orgA = '', orgB = '', tpl = '', h1 = '', h2 = '';
let sA = '', sB = '', sElsewhere = '', sBrowser = '', sRestricted = '';
const extraOrgs: string[] = [];
const sbxIds: string[] = [];
const browserIds: string[] = [];

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);

const asHost = (host: string) => { currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: host, scopes: ['host:*'] }; };
async function call(path: string, body: unknown) {
  const res = await app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() as any };
}
const shortOf = (id: string) => id.replace(/^sbx_/, '').toLowerCase();
const admit = (host: string, sbx: string, port: number, token: string, upgrade = false) => {
  asHost(host);
  return call('/self/direct-admit', { short_id: shortOf(sbx), port, token, upgrade, suffix: SUFFIX });
};
const sync = (host: string, body: unknown) => { asHost(host); return call('/self/direct-sync', body); };

/** A real sandbox id shape (sbx_ + 26 Crockford base32): the routes refuse anything else. */
const ulidish = () => 'sbx_01K' + Array.from({ length: 23 }, () => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[Math.floor(Math.random() * 32)]).join('');

async function sandboxOn(org: string, host: string, ports: number[], opts: { browser?: boolean; restrictedVersion?: number | null } = {}) {
  const id = await makeSandbox(pg!, { orgId: org, templateId: tpl, hostId: host }, { id: ulidish(), state: 'running' });
  sbxIds.push(id);
  const exposures = Object.fromEntries(ports.map((p) => [String(p), { public: false, generation: 0 }]));
  await pg!`UPDATE sandboxes SET internal_ip = '10.42.0.9', exposed_ports = ${ports}, metadata = ${pg!.json({ exposures })} WHERE id = ${id}`;
  if (opts.browser) {
    const bid = 'brw_' + id.slice(4);
    browserIds.push(bid);
    await pg!`INSERT INTO browsers (id, org_id, sandbox_id, name, created_at, updated_at, ready_at, restricted_cdp_version)
              VALUES (${bid}, ${org}, ${id}, ${'direct-' + bid}, now(), now(), now(), ${opts.restrictedVersion ?? null})`;
    if (opts.restrictedVersion !== undefined) {
      await pg!`UPDATE sandboxes SET env_var_keys = ${[CDP_ACCESS_ENV]} WHERE id = ${id}`;
    }
  }
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  orgA = await makeOrg(pg as any);
  orgB = await makeOrg(pg as any);
  tpl = await makeTemplate(pg as any);
  h1 = await makeHost(pg as any, { state: 'ready' });
  h2 = await makeHost(pg as any, { state: 'ready' });
  __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { directRouting: true } });
  sA = await sandboxOn(orgA, h1, [8080]);
  sB = await sandboxOn(orgB, h1, [8080]);
  sElsewhere = await sandboxOn(orgA, h2, [8080]);
  sBrowser = await sandboxOn(orgA, h1, [3000], { browser: true });
  sRestricted = await sandboxOn(orgA, h1, [3000], { browser: true, restrictedVersion: RESTRICTED_GENERATION - 1 });
});

afterAll(async () => {
  if (!pg) return;
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  await pg`DELETE FROM region_state WHERE key = ANY(${[h1, h2].map((h) => 'edge.direct.' + h)}) OR key = ANY(${sbxIds.map((s) => 'browser.handoff.' + s)})`;
  await pg`DELETE FROM browsers WHERE id = ANY(${browserIds})`;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg([h1, h2])}`;
  await cleanupOrg(pg as any, orgA);
  await cleanupOrg(pg as any, orgB);
  for (const o of extraOrgs) await cleanupOrg(pg as any, o);
  await pg.end();
});

dbTest('admits a granted org\'s token on its own host and answers the route the edge serves with', async () => {
  const t = await mintHmacToken(sA, 8080, 600);
  const r = await admit(h1, sA, 8080, t);
  expect(r.status).toBe(200);
  expect(r.json).toMatchObject({ ok: true, browser: false, route: { id: sA, internal_ip: '10.42.0.9', ports: [8080], state: 'running' } });
  expect(r.json.cache_ms).toBeGreaterThan(0);
});

dbTest('permission table: every reason the CP path refuses is a refusal here, named', async () => {
  // No grant.
  expect((await admit(h1, sB, 8080, await mintHmacToken(sB, 8080, 600))).json.reason).toBe('direct-not-granted');
  // Another host's sandbox: the edge of h1 may not serve it, whatever the token.
  expect((await admit(h1, sElsewhere, 8080, await mintHmacToken(sElsewhere, 8080, 600))).json.reason).toBe('sandbox-not-on-this-host');
  // A token for another port, or for another sandbox than the host names.
  expect((await admit(h1, sA, 8080, await mintHmacToken(sA, 9090, 600))).json.reason).toBe('bad-token');
  expect((await admit(h1, sA, 8080, await mintHmacToken(sB, 8080, 600))).json.reason).toBe('bad-token');
  // An unexposed port.
  expect((await admit(h1, sA, 9090, await mintHmacToken(sA, 9090, 600))).json.reason).toBe('port-not-exposed');
  // Expired.
  expect((await admit(h1, sA, 8080, await mintHmacToken(sA, 8080, -5))).json.reason).toBe('bad-token');
});

dbTest('a rotate (generation bump) and a revocation cut a token at admission and close its open sockets at the next sync', async () => {
  const id = await sandboxOn(orgA, h1, [8080]);
  const t = await mintHmacToken(id, 8080, 600, 0);
  expect((await admit(h1, id, 8080, t)).status).toBe(200);
  const open = { sockets: [{ sandbox: id, port: 8080, token: t, count: 1 }], served: {}, active: [] };
  expect((await sync(h1, open)).json.close).toEqual([]);
  // Rotate.
  await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ exposures: { '8080': { public: false, generation: 1 } } })} WHERE id = ${id}`;
  expect((await admit(h1, id, 8080, t)).json.reason).toBe('bad-token');
  expect((await sync(h1, open)).json.close).toEqual([{ sandbox: id, port: 8080, token: t, reason: 'bad-token' }]);
  // Revoke a current-generation token.
  const t1 = await mintHmacToken(id, 8080, 600, 1);
  expect((await admit(h1, id, 8080, t1)).status).toBe(200);
  await pg!`INSERT INTO token_revocations (token, revoked_at) VALUES (${t1}, now())`;
  try {
    expect((await admit(h1, id, 8080, t1)).json.reason).toBe('bad-token');
    expect((await sync(h1, { sockets: [{ sandbox: id, port: 8080, token: t1, count: 2 }] })).json.close)
      .toEqual([{ sandbox: id, port: 8080, token: t1, reason: 'revoked' }]);
  } finally { await pg!`DELETE FROM token_revocations WHERE token = ${t1}`; }
});

dbTest('a browser\'s CDP port: refused under a handoff and while restricted CDP is stale; an upgrade marks its host for the handoff\'s close', async () => {
  const t = await mintHmacToken(sBrowser, 3000, 600);
  await pg!`DELETE FROM region_state WHERE key = ${'edge.direct.' + h1}`;
  _forgetDirectMarks();
  // HTTP to the port (e.g. /json/version) does not mark; an upgrade does, before its answer.
  const plain = await admit(h1, sBrowser, 3000, t, false);
  expect(plain.json).toMatchObject({ ok: true, browser: true });
  expect((await pg!`SELECT 1 FROM region_state WHERE key = ${'edge.direct.' + h1}`).length).toBe(0);
  expect((await admit(h1, sBrowser, 3000, t, true)).status).toBe(200);
  expect((await pg!`SELECT 1 FROM region_state WHERE key = ${'edge.direct.' + h1}`).length).toBe(1);
  // A handoff starts: admission refuses, and the sync closes the open socket.
  const expires = new Date(Date.now() + 600_000).toISOString();
  await pg!`INSERT INTO region_state (key, value, updated_by, updated_at)
            VALUES (${'browser.handoff.' + sBrowser}, ${pg!.json({ id: 'hnd_direct', status: 'active', expires_at: expires })}, 'test', now())`;
  // The mark is committed before the handoff is read (directRouting.ts): even the refused
  // upgrade marked the host, so a handoff committing between the two could not miss it.
  await pg!`DELETE FROM region_state WHERE key = ${'edge.direct.' + h1}`;
  _forgetDirectMarks();
  expect((await admit(h1, sBrowser, 3000, t, true)).json.reason).toBe('handoff-active');
  expect((await pg!`SELECT 1 FROM region_state WHERE key = ${'edge.direct.' + h1}`).length).toBe(1);
  expect((await sync(h1, { sockets: [{ sandbox: sBrowser, port: 3000, token: t, count: 1 }] })).json.close)
    .toEqual([{ sandbox: sBrowser, port: 3000, token: t, reason: 'handoff-active' }]);
  // It ends (or times out): direct again.
  await pg!`UPDATE region_state SET value = value || '{"status":"done"}'::jsonb WHERE key = ${'browser.handoff.' + sBrowser}`;
  expect((await admit(h1, sBrowser, 3000, t, true)).status).toBe(200);
  // A restricted browser recorded below this control plane's generation.
  const tr = await mintHmacToken(sRestricted, 3000, 600);
  expect((await admit(h1, sRestricted, 3000, tr, true)).json.reason).toBe('restricted-stale');
});

dbTest('the grant off closes open sockets at the next sync; metering and activity reach only this host\'s sandboxes', async () => {
  const t = await mintHmacToken(sA, 8080, 600);
  metered.length = 0;
  await pg!`UPDATE sandboxes SET last_activity_at = now() - interval '1 hour' WHERE id = ANY(${[sA, sElsewhere]})`;
  const r = await sync(h1, {
    sockets: [{ sandbox: sA, port: 8080, token: t, count: 1 }],
    served: { [sA]: 3, [sElsewhere]: 5 },
    active: [sA, sElsewhere],
  });
  expect(r.json.close).toEqual([]);
  expect(r.json.lease_ms).toBeGreaterThan(0);
  expect(metered.filter((x) => x === sA).length).toBe(3);
  expect(metered.filter((x) => x === sElsewhere).length).toBe(0);
  await Bun.sleep(200); // touchActivity is fire-and-forget
  const rows = await pg!`SELECT id, last_activity_at > now() - interval '1 minute' AS fresh FROM sandboxes WHERE id = ANY(${[sA, sElsewhere]})`;
  expect(Object.fromEntries(rows.map((x: any) => [x.id, x.fresh]))).toEqual({ [sA]: true, [sElsewhere]: false });
  // The grant goes off.
  __setConfigValueForTest(K.ORG_OVERRIDES, {});
  try {
    expect((await sync(h1, { sockets: [{ sandbox: sA, port: 8080, token: t, count: 1 }] })).json.close)
      .toEqual([{ sandbox: sA, port: 8080, token: t, reason: 'direct-not-granted' }]);
    expect((await admit(h1, sA, 8080, t)).json.reason).toBe('direct-not-granted');
  } finally { __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { directRouting: true } }); }
});

dbTest('only a host key, and only as itself', async () => {
  const t = await mintHmacToken(sA, 8080, 600);
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'admin', hostId: null, scopes: ['*'] };
  expect((await call('/self/direct-admit', { short_id: shortOf(sA), port: 8080, token: t, suffix: SUFFIX })).status).toBe(403);
  asHost(h2);
  expect((await call(`/${h1}/direct-admit`, { short_id: shortOf(sA), port: 8080, token: t, suffix: SUFFIX })).status).toBe(403);
  asHost(h1);
  expect((await call('/self/direct-sync', { sockets: [{ sandbox: 'not-an-id', port: 1, token: 'x', count: 1 }] })).status).toBe(400);
});

dbTest('the direct domain: unset, inside the dashboard\'s domain, or not the edge\'s, every admission is refused and open sockets close', async () => {
  const t = await mintHmacToken(sA, 8080, 600);
  asHost(h1);
  const ask = (suffix: string) => call('/self/direct-admit', { short_id: shortOf(sA), port: 8080, token: t, upgrade: false, suffix });
  expect((await ask(SUFFIX)).status).toBe(200);
  // The edge serves another domain than this CP's.
  expect((await ask('h.someone-else.example')).json.reason).toBe('direct-suffix-refused');
  try {
    // A suffix under the dashboard cookie's domain: refused even when the edge agrees.
    process.env.PT_DIRECT_SUFFIX = 'h.sbx.platinum.dev';
    expect((await ask('h.sbx.platinum.dev')).json.reason).toBe('direct-suffix-refused');
    expect((await sync(h1, { sockets: [{ sandbox: sA, port: 8080, token: t, count: 1 }] })).json.close)
      .toEqual([{ sandbox: sA, port: 8080, token: t, reason: 'direct-suffix-refused' }]);
    delete process.env.PT_DIRECT_SUFFIX;
    expect((await ask(SUFFIX)).json.reason).toBe('direct-suffix-refused');
  } finally { process.env.PT_DIRECT_SUFFIX = SUFFIX; }
});

dbTest('one org\'s admissions are held to its own bucket, so it cannot use up a host\'s', async () => {
  process.env.PT_DIRECT_ADMIT_ORG_RATE_PER_S = '0.001';
  process.env.PT_DIRECT_ADMIT_ORG_BURST = '2';
  try {
    const id = await sandboxOn(orgA, h1, [8080]);
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await admit(h1, id, 8080, await mintHmacToken(id, 8080, 600 + i))).status);
    // The bucket is per org and per process: earlier tests may have spent some of orgA's.
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(2);
    expect(codes.at(-1)).toBe(429);
    // Another org is unaffected.
    expect((await admit(h1, sB, 8080, await mintHmacToken(sB, 8080, 600))).json.reason).toBe('direct-not-granted');
  } finally { delete process.env.PT_DIRECT_ADMIT_ORG_RATE_PER_S; delete process.env.PT_DIRECT_ADMIT_ORG_BURST; }
});

dbTest('metering: every request a sync reports is metered; a sync reporting past the per-sync limit is refused, not truncated', async () => {
  // From h2 about its own sandbox: h1's sync budget (2/s) is spent by the tests above.
  metered.length = 0;
  expect((await sync(h2, { served: { [sElsewhere]: 10_000 } })).status).toBe(200);
  expect(metered.filter((x) => x === sElsewhere).length).toBe(10_000);
  metered.length = 0;
  expect((await sync(h2, { served: { [sElsewhere]: 10_001 } })).status).toBe(400);
  expect(metered.length).toBe(0);
});

dbTest('the org bucket is charged only for admissions it would get: a token sent to the wrong host, or revoked, costs nothing', async () => {
  process.env.PT_DIRECT_ADMIT_ORG_RATE_PER_S = '0.001';
  process.env.PT_DIRECT_ADMIT_ORG_BURST = '3';
  try {
    // A fresh org so the bucket is full.
    const org = await makeOrg(pg as any);
    extraOrgs.push(org);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { directRouting: true }, [org]: { directRouting: true } });
    const id = await sandboxOn(org, h1, [8080]);
    const t = await mintHmacToken(id, 8080, 600);
    // The same valid token, sent to another host's listener 10 times: refused there, uncharged.
    for (let i = 0; i < 10; i++) expect((await admit(h2, id, 8080, t)).json.reason).toBe('sandbox-not-on-this-host');
    // On its own host it is still admitted (the bucket has all 3).
    expect((await admit(h1, id, 8080, t)).status).toBe(200);
  } finally {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgA]: { directRouting: true } }); delete process.env.PT_DIRECT_ADMIT_ORG_RATE_PER_S; delete process.env.PT_DIRECT_ADMIT_ORG_BURST; }
});

// Round-4/5 security review: every tenant on a host reaches another host's direct listener from that
// host's one address, so fleet addresses get their own bucket; this is the list a host fills its
// direct_fleet4 set from (infra/scripts/ensure-direct-fleet-set.sh). Only addresses the CP saw an
// authenticated heartbeat come from, for hosts that are ready, draining or quarantined, lately.
dbTest('direct-fleet: the addresses hosts\' authenticated heartbeats came from, never a self-reported one', async () => {
  const { noteHostAddress, publicIPv4, __resetFleetForTest } = await import('./directFleet');
  __resetFleetForTest();
  const mk = async (state: string, selfReported: string) => {
    const id = await makeHost(pg as any, { state: 'ready' });
    await pg!`UPDATE hosts SET state = ${state}, public_ip = ${selfReported} WHERE id = ${id}`;
    return id;
  };
  const ready = await mk('ready', '198.51.100.10'), draining = await mk('draining', '198.51.100.11');
  const installing = await mk('installing', '198.51.100.12'), lost = await mk('lost', '198.51.100.13');
  const silent = await mk('ready', '198.51.100.14'), stale = await mk('ready', '198.51.100.15');
  const doc = { allowDocumentation: true };
  try {
    await noteHostAddress(ready, '198.51.100.110', doc);
    await noteHostAddress(draining, '::ffff:198.51.100.111', doc);
    await noteHostAddress(installing, '198.51.100.112', doc);
    await noteHostAddress(lost, '198.51.100.113', doc);
    await noteHostAddress(stale, '198.51.100.115', doc);
    await pg!`UPDATE region_state SET updated_at = now() - interval '20 minutes' WHERE key = ${'edge.direct.seen.' + stale}`;
    asHost(h2);
    const res = await app.request('/self/direct-fleet');
    expect(res.status).toBe(200);
    const { v4 } = await res.json() as { v4: string[] };
    // Seen, ready or draining: listed, at the address seen.
    expect(v4).toContain('198.51.100.110');
    expect(v4).toContain('198.51.100.111');
    // Never a self-reported address; never an installing (bootstrap-token) or lost host; not one
    // that went silent or was last heard 20 min ago.
    for (const a of ['198.51.100.10', '198.51.100.11', '198.51.100.12', '198.51.100.13', '198.51.100.14', '198.51.100.112', '198.51.100.113', '198.51.100.115']) {
      expect({ a, listed: v4.includes(a) }).toEqual({ a, listed: false });
    }
    // Private, loopback, CGNAT and documentation addresses are never recorded outside tests.
    for (const a of ['10.1.2.3', '127.0.0.1', '100.64.1.1', '192.168.1.1', '203.0.113.9', 'unknown']) expect(publicIPv4(a)).toBeNull();
    expect(publicIPv4('51.158.248.121')).toBe('51.158.248.121');
    currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'admin', hostId: null, scopes: ['*'] };
    expect((await app.request('/self/direct-fleet')).status).toBe(403);
    asHost(h2);
    expect((await app.request(`/${h1}/direct-fleet`)).status).toBe(403);
  } finally {
    const ids = [ready, draining, installing, lost, silent, stale];
    await pg!`DELETE FROM region_state WHERE key = ANY(${ids.map((i) => 'edge.direct.seen.' + i)})`;
    await pg!`DELETE FROM hosts WHERE id = ANY(${ids})`;
  }
});

test('the heartbeat records the address it arrives from, after the host-key guard', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(import.meta.dir, 'api', 'hosts.ts'), 'utf8') as string;
  const hb = src.slice(src.indexOf(".post('/:id/heartbeat'"), src.indexOf(".post('/:id/heartbeat'") + 900);
  expect(hb.indexOf('hostSelfGuard(c, id)')).toBeGreaterThan(0);
  expect(hb.indexOf('noteHostAddress(id, clientIp(c.req.raw.headers))')).toBeGreaterThan(hb.indexOf('hostSelfGuard(c, id)'));
});
