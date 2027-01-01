// Browser profile accounts, the parts that need a browser, against real Postgres through the real
// routes: one browser per profile (exclusive: true, browsers/profileLease.ts), a deleted
// browser's usage.final (browsers/usage.ts), a profile's usage (GET /v1/browsers/profiles/:id/usage)
// and GET /v1/billing/events?include=browser. All are off unless the org has
// limits.org_overrides[org].browserAccounts.
//
// The sandbox layer is faked at its one entry point (internalRequest) and the guest at execInvm,
// as in browsers.tenancy.int.test.ts; the tables, routes and lease are real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from '../browsers/image';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
let templateId = '';
// A sandbox create that fails (the next N creates answer 503), to prove a failed create releases its hold.
let failCreates = 0;

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    if (method === 'POST' && path === '/') {
      if (failCreates > 0) { failCreates--; return { status: 503, body: { error: 'no capacity', code: 'capacity' } }; }
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { id: `sbx_${ulid()}`, state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (_sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[3] === 'load') return { ok: true, exit_code: 0, stdout: '{"ok":true,"cookies":0,"origins":0}\n' };
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  writeFile: async () => {},
  deletePath: async () => ({ ok: true }),
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  const none = (c: any) => c.json({ error: 'no builds here' }, 500);
  return { templatesRoute: new H().post('/from-image', none).post('/from-spec', none) };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { billingRoute } = await import('./billing');
const { K, loadConfig, setConfig, __setConfigValueForTest, cfgJson } = await import('../config');
const { FINAL_AFTER_DELETE_MS, METER_QUIET_MS } = await import('../browsers/usage');

const call = async (org: string, method: string, path: string, body?: unknown) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org', orgRole: 'owner', userId: null }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  app.route('/v1/billing', billingRoute);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const grant = (org: string, on: boolean | undefined) => {
  const map = { ...(cfgJson<Record<string, any>>(K.ORG_OVERRIDES) || {}) };
  map[org] = { ...(map[org] ?? {}) };
  if (on === undefined) delete map[org].browserAccounts; else map[org].browserAccounts = on;
  __setConfigValueForTest(K.ORG_OVERRIDES, map);
};
const tag = ulid().toLowerCase().slice(-8);
let orgA = '', orgB = '';

beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setConfig(K.BROWSERS_ENABLED, true, 'browsers.profileAccounts.int.test');
  await loadConfig();
});
afterAll(async () => {
  if (!DB_READY) return;
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  await setConfig(K.BROWSERS_ENABLED, false, 'browsers.profileAccounts.int.test');
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM billing_events WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_egress_cursor WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandbox_egress_hourly WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

const profile = async (org: string, name: string) => {
  const p = await call(org, 'POST', '/v1/browsers/profiles', { name });
  expect(p.status).toBe(201);
  return p.body.id as string;
};
const liveBrowsers = async (org: string) => (await pg`SELECT id FROM browsers WHERE org_id = ${org} AND deleted_at IS NULL AND failed_at IS NULL`).length;

dbTest('off by default: exclusive is refused before anything is made; a profile without a hold starts any number of browsers', async () => {
  grant(orgB, undefined);
  const pid = await profile(orgB, `off-${tag}`);
  const before = await liveBrowsers(orgB);
  const r = await call(orgB, 'POST', '/v1/browsers', { profile_id: pid, exclusive: true });
  expect([r.status, r.body.code]).toEqual([403, 'browser_accounts_not_enabled']);
  expect(await liveBrowsers(orgB)).toBe(before);
  const a = await call(orgB, 'POST', '/v1/browsers', { profile_id: pid });
  const b = await call(orgB, 'POST', '/v1/browsers', { profile_id: pid });
  expect([a.status, b.status]).toEqual([201, 201]);
  // Without the grant usage carries no `final`, and the feed takes no include=browser.
  expect((await call(orgB, 'GET', `/v1/browsers/${a.body.id}`)).body.usage.final).toBeUndefined();
  const feed = await call(orgB, 'GET', '/v1/billing/events?include=browser');
  expect([feed.status, feed.body.code]).toEqual([403, 'browser_accounts_not_enabled']);
  const use = await call(orgB, 'GET', `/v1/browsers/profiles/${pid}/usage`);
  expect([use.status, use.body.code]).toEqual([403, 'browser_accounts_not_enabled']);
});

dbTest('exclusive: one browser holds the profile; every other create from it is 409 naming the holder until it is deleted', async () => {
  grant(orgA, true);
  const pid = await profile(orgA, `held-${tag}`);
  expect((await call(orgA, 'POST', '/v1/browsers', { exclusive: true })).status).toBe(400);

  const first = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, exclusive: true });
  expect(first.status).toBe(201);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`)).body.exclusive_browser_id).toBe(first.body.id);

  const before = await liveBrowsers(orgA);
  for (const body of [{ profile_id: pid, exclusive: true }, { profile_id: pid }]) {
    const r = await call(orgA, 'POST', '/v1/browsers', body);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'profile_in_use', browser_id: first.body.id });
  }
  expect(await liveBrowsers(orgA)).toBe(before);
  // Other profiles, and browsers without one, are not touched by the hold.
  expect((await call(orgA, 'POST', '/v1/browsers', {})).status).toBe(201);

  // A paused holder still holds; the delete frees it.
  expect((await call(orgA, 'DELETE', `/v1/browsers/${first.body.id}`)).status).toBe(200);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`)).body.exclusive_browser_id).toBe(null);
  const next = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, exclusive: true });
  expect(next.status).toBe(201);
  await call(orgA, 'DELETE', `/v1/browsers/${next.body.id}`);
});

dbTest('two exclusive creates at once: one browser, the other refused naming it', async () => {
  grant(orgA, true);
  const pid = await profile(orgA, `race-${tag}`);
  const both = await Promise.all([1, 2].map(() => call(orgA, 'POST', '/v1/browsers', { profile_id: pid, exclusive: true })));
  const won = both.filter((r) => r.status === 201);
  const lost = both.filter((r) => r.status === 409);
  expect([won.length, lost.length]).toEqual([1, 1]);
  expect(lost[0].body).toMatchObject({ code: 'profile_in_use', browser_id: won[0].body.id });
  await call(orgA, 'DELETE', `/v1/browsers/${won[0].body.id}`);
});

dbTest('a holder deleted outside the route (an expiry) or a create that failed leaves the profile free', async () => {
  grant(orgA, true);
  const pid = await profile(orgA, `gone-${tag}`);
  const first = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, exclusive: true });
  expect(first.status).toBe(201);
  // As the expiry sweep deletes it: the row says deleted, the hold is not released.
  await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${first.body.id}`;
  const second = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid });
  expect(second.status).toBe(201);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`)).body.exclusive_browser_id).toBe(null);

  failCreates = 1;
  const failed = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, exclusive: true });
  expect(failed.status).toBeGreaterThanOrEqual(500);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`)).body.exclusive_browser_id).toBe(null);
  expect((await call(orgA, 'POST', '/v1/browsers', { profile_id: pid, exclusive: true })).status).toBe(201);
});

dbTest('usage.final: false while running and right after the delete; true once the delete is old, compute closed out and the meter quiet', async () => {
  grant(orgA, true);
  const b = await call(orgA, 'POST', '/v1/browsers', {});
  expect(b.status).toBe(201);
  const sid = b.body.sandbox_id as string;
  expect((await call(orgA, 'GET', `/v1/browsers/${b.body.id}`)).body.usage.final).toBe(false);
  await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`);
  const usageNow = async () => (await call(orgA, 'GET', `/v1/browsers/${b.body.id}`)).body.usage;
  expect(await usageNow()).toMatchObject({ final: false });

  const old = new Date(Date.now() - FINAL_AFTER_DELETE_MS - 5_000);
  await pg`UPDATE browsers SET deleted_at = ${old} WHERE id = ${b.body.id}`;
  // The meter moved a moment ago: not final.
  await pg`INSERT INTO sandbox_egress_cursor (sandbox_id, epoch, host_id, last_bytes, residential_last_bytes, updated_at)
           VALUES (${sid}, 'e1', 'host-x', 10, 20, now())`;
  await pg`INSERT INTO sandbox_billing_watermark (sandbox_id, billed_through, finalized_at) VALUES (${sid}, now(), NULL)
           ON CONFLICT (sandbox_id) DO UPDATE SET finalized_at = NULL`;
  expect((await usageNow()).final).toBe(false);
  // Quiet meter, but compute not closed out: not final.
  await pg`UPDATE sandbox_egress_cursor SET updated_at = now() - (${METER_QUIET_MS / 1000 + 5} || ' seconds')::interval WHERE sandbox_id = ${sid}`;
  expect((await usageNow()).final).toBe(false);
  await pg`UPDATE sandbox_billing_watermark SET finalized_at = now() WHERE sandbox_id = ${sid}`;
  expect((await usageNow()).final).toBe(true);
});

dbTest('billing events include=browser: a browser\'s sandbox charges name the browser and its tags; others null', async () => {
  grant(orgA, true);
  const b = await call(orgA, 'POST', '/v1/browsers', { metadata: { account: `acct-${tag}` } });
  expect(b.status).toBe(201);
  const plain = await makeSandbox(pg, { orgId: orgA, templateId }, { id: `sbx_${ulid()}`, state: 'running' });
  for (const [sid, n] of [[b.body.sandbox_id, 1], [plain, 2]] as const) {
    await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
             VALUES (${`be_pa_${tag}_${n}`}, ${orgA}, ${sid}, 'sandbox.residential_proxy', 'residential_bytes', 1048576, 8, now() - interval '10 minutes')`;
  }
  const feed = await call(orgA, 'GET', '/v1/billing/events?event_type=sandbox.residential_proxy&include=browser');
  expect(feed.status).toBe(200);
  const mine = feed.body.events.filter((e: any) => String(e.id).startsWith(`be_pa_${tag}_`));
  expect(mine.map((e: any) => [e.sandbox_id, e.browser])).toEqual([
    [b.body.sandbox_id, { id: b.body.id, metadata: { account: `acct-${tag}` }, profile_id: null }],
    [plain, null],
  ]);
  // A browser started from a saved profile names it: a profile's charges add up to its account's.
  const pid = await profile(orgA, `feed-${tag}`);
  const fromProfile = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid });
  expect(fromProfile.status).toBe(201);
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
           VALUES (${`be_pa_${tag}_3`}, ${orgA}, ${fromProfile.body.sandbox_id}, 'sandbox.residential_proxy', 'residential_bytes', 1048576, 8, now() - interval '10 minutes')`;
  const again = await call(orgA, 'GET', '/v1/billing/events?event_type=sandbox.residential_proxy&include=browser');
  expect(again.body.events.find((e: any) => e.id === `be_pa_${tag}_3`).browser).toEqual({ id: fromProfile.body.id, metadata: {}, profile_id: pid });
  // Without include the events are as before.
  const bare = await call(orgA, 'GET', '/v1/billing/events?event_type=sandbox.residential_proxy');
  expect(bare.body.events.every((e: any) => !('browser' in e))).toBe(true);
  expect((await call(orgA, 'GET', '/v1/billing/events?include=volume')).status).toBe(400);
});

dbTest('profile usage: the bytes of every browser started from the profile, deleted ones included; nothing of another profile, a plain browser or another org', async () => {
  grant(orgA, true);
  const pid = await profile(orgA, `use-${tag}`);
  const other = await profile(orgA, `use-other-${tag}`);
  // Nothing started from it yet: zeros, not a 404.
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/usage`)).body).toEqual({
    profile_id: pid, estimate: true, browsers: 0, egress_bytes: 0, residential_bytes: 0, estimated_cost_usd: 0, breakdown_usd: { egress: 0, residential: 0 },
  });
  const made = [];
  for (const body of [{ profile_id: pid }, { profile_id: pid }, { profile_id: other }, {}]) {
    const r = await call(orgA, 'POST', '/v1/browsers', body);
    expect(r.status).toBe(201);
    made.push(r.body);
  }
  // Two hours of the first browser, one of each other: bytes, residential bytes.
  const rows: Array<[string, number, number, number]> = [
    [made[0].sandbox_id, 2, 1_000_000, 400_000], [made[0].sandbox_id, 1, 2_000_000, 600_000],
    [made[1].sandbox_id, 1, 500_000, 250_000], [made[2].sandbox_id, 1, 7_000_000, 7_000_000], [made[3].sandbox_id, 1, 9_000_000, 9_000_000],
  ];
  for (const [sid, hoursAgo, bytes, resi] of rows) {
    await pg`INSERT INTO sandbox_egress_hourly (sandbox_id, hour, org_id, bytes, residential_bytes)
             VALUES (${sid}, date_trunc('hour', now()) - (${hoursAgo} || ' hours')::interval, ${orgA}, ${bytes}, ${resi})`;
  }
  // A deleted browser's bytes stay the profile's.
  expect((await call(orgA, 'DELETE', `/v1/browsers/${made[1].id}`)).status).toBe(200);
  const u = await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/usage`);
  expect(u.status).toBe(200);
  expect(u.body).toMatchObject({ profile_id: pid, estimate: true, browsers: 2, egress_bytes: 3_500_000, residential_bytes: 1_250_000 });
  expect(u.body.breakdown_usd.residential).toBeGreaterThan(0);
  expect(u.body.estimated_cost_usd).toBeCloseTo(u.body.breakdown_usd.egress + u.body.breakdown_usd.residential, 6);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${other}/usage`)).body).toMatchObject({ browsers: 1, residential_bytes: 7_000_000 });
  // Another org cannot read it, and an unknown profile is a 404.
  grant(orgB, true);
  expect((await call(orgB, 'GET', `/v1/browsers/profiles/${pid}/usage`)).status).toBe(404);
  expect((await call(orgA, 'GET', '/v1/browsers/profiles/bpf_00000000000000000000000000/usage')).status).toBe(404);
  grant(orgB, undefined);
});
