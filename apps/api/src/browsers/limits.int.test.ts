// Browser cost guardrails against real Postgres: usage and its estimated cost on
// GET /v1/browsers/:id, max_duration_minutes and expires_at, the expiry sweep, the org default
// idle timeout, the running count and limit, whose `available` is checked against the hosts
// the scheduler would place on (capacity.ts), and the CDP URLs a pause keeps. The sandbox layer is faked at its one entry
// point (internalRequest) and the in-guest CDP probe at execInvm, as api/browsers.int.test.ts
// does; the browsers and sandboxes rows, billing_events, sandbox_egress_hourly, the stop claim
// and the host command it enqueues are real.
//
// Config is set in this process only (__setConfigValueForTest): int files share one database
// and run in parallel, so a stored default idle timeout would change their creates.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from '../test/factories';
import { BROWSER_SANDBOX, BROWSER_TEMPLATE } from './image';

const pg = intPg();
type Call = { orgId: string; method: string; path: string; body?: any };
const calls: Call[] = [];
let templateId = '';
let hostId = '';
const mySandboxes: string[] = [];

// Each mock keeps the real module's other exports and replaces only what this file controls
// (as browsers.regioncreate.test.ts does), so a new import elsewhere never breaks this file at load.
const real = { dispatch: await import('../compat/core/dispatch'), invm: await import('../invmAgent'), billing: await import('../billing'), capacity: await import('./capacity') };
// Set to make the billing read behind a browser's usage fail. The real reader is kept before the
// mock below replaces the module's export.
let failUsage = false;
const realGetSandboxUsage = real.billing.getSandboxUsage;
// Runs inside the faked sandbox delete before it answers, once: a pass that is still deleting.
let duringDelete: (() => Promise<void>) | null = null;
// The next sandbox delete answers 409 with this code, once (a transient refusal).
let refuseDeleteOnce: string | null = null;
// How long the faked create takes before it answers.
let createDelayMs = 0;
// How long Chromium takes to answer its first CDP probe (a resume that is slow to be ready).
let probeDelayMs = 0;

// The sandbox layer: a create lands a running row of the browser's size on our host, with the
// caller's metadata and the private port-3000 exposure the real create writes; delete tombstones it.
mock.module('../compat/core/dispatch', () => ({
  ...real.dispatch,
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ orgId: auth.orgId, method, path, body });
    if (method === 'POST' && path === '/') {
      if (createDelayMs) await Bun.sleep(createDelayMs);
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId, hostId }, { state: 'running', diskGb: body.disk_gb });
      mySandboxes.push(id);
      await pg`UPDATE sandboxes SET cpu = ${body.cpu}, ram_mb = ${body.ram_mb}, started_at = now(),
                 auto_stop_minutes = ${body.auto_stop_minutes}, exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(body.metadata ?? {}), ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && !path.includes('/expose/')) {
      if (duringDelete) { const f = duringDelete; duringDelete = null; await f(); }
      if (refuseDeleteOnce) { const code = refuseDeleteOnce; refuseDeleteOnce = null; return { status: 409, body: { error: code, code } }; }
      // As the real route: a sandbox with a live child is not deleted.
      const children = await pg`SELECT id FROM sandboxes WHERE parent_id = ${path.slice(1)} AND deleted_at IS NULL`;
      if (children.length) return { status: 409, body: { error: 'sandbox has children', code: 'sandbox_has_children' } };
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    if (method === 'POST' && path.endsWith('/pause')) {
      // The real route's stop claim (api/sandboxes.ts POST /:id/pause), then the host's stop landing.
      const sid = path.slice(1, -'/pause'.length);
      const [row] = await pg`SELECT host_id FROM sandboxes WHERE id = ${sid}`;
      if (!await claimAndEnqueueSandboxStop(db, { sandboxId: sid, hostId: row.host_id })) {
        return { status: 409, body: { error: 'sandbox is not running', code: 'sandbox_not_running' } };
      }
      await pg`UPDATE sandboxes SET state = 'stopped', stopped_at = now() WHERE id = ${sid}`;
      return { status: 200, body: { id: sid, state: 'stopped' } };
    }
    if (method === 'POST' && path.endsWith('/resume')) {
      // The real route's claim carries the clock restart (api/sandboxes.ts, lifetimeKey.ts clockRestartSql).
      await claimStart(path.slice(1, -'/resume'.length));
      await pg`UPDATE sandboxes SET state = 'running', started_at = now() WHERE id = ${path.slice(1, -'/resume'.length)}`;
      return { status: 200, body: { state: 'running' } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
mock.module('../billing', () => ({
  ...real.billing,
  getSandboxUsage: async (...a: Parameters<typeof real.billing.getSandboxUsage>) => {
    if (failUsage) throw new Error('billing read failed');
    return realGetSandboxUsage(...a);
  },
}));
// The region a browser create places in is the browser template's, and int files share one
// database whose other hosts come and go: the limits here count only this file's hosts, in a
// datacenter of their own (TEST_DC), through the real host query and count.
const GIB = 1024 ** 3;
const TEST_DC = `brlim-dc-${process.pid}-${Date.now().toString(36)}`;
const TEST_REGION = `brlim-${process.pid}`;
// The rootfs a browser costs the over-provision guard here: the worst case charged at placement,
// then the 10 GB disk its 2 GiB template grows to (scheduler.ts incomingRootfsCeiling).
const TEST_ROOTFS = { incomingBytes: 40 * GIB, committedBytes: 10 * GIB };
const realRegionRoom = real.capacity.regionBrowserRoom;
const realBrowserScope = real.capacity.browserScope;
// Set to make the region's room fail to read (a database blip); counts every read.
let failRegionRoom = false;
let regionRoomReads = 0;
mock.module('./capacity', () => ({
  ...real.capacity,
  regionBrowserRoom: (ex?: Parameters<typeof realRegionRoom>[0]) => {
    regionRoomReads++;
    if (failRegionRoom) return Promise.reject(new Error('connection terminated unexpectedly'));
    return realRegionRoom(ex, { datacenters: [TEST_DC], guestKernel: null, rootfs: TEST_ROOTFS });
  },
}));
mock.module('../invmAgent', () => ({
  ...real.invm,
  // Every exec is the CDP probe, and Chromium answers (after probeDelayMs).
  execInvm: async () => {
    if (probeDelayMs) await Bun.sleep(probeDelayMs);
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
}));

const { browsersRoute } = await import('../api/browsers');
const { reapExpiredBrowsers, EXPIRED_DELETE, __expiryTest } = await import('./expiry');
const { browserUsage } = await import('./usage');
const { getSandboxUsage } = await import('../billing');
const { chargeMicros, meterPrice } = await import('../meterCharge');
const { K, __setConfigValueForTest, cfgJson } = await import('../config');
const { flushAudit } = await import('../audit');
const { db } = await import('../db/client');
const { sql } = await import('drizzle-orm');
const { clockRestartSql, notDeletingSql, browserDeleting } = await import('./lifetimeKey');
const { claimAndEnqueueSandboxStop } = await import('../sandboxStopAdmission');
const { previewTokenSecret } = await import('../hmac');
const { verifyPreviewToken } = await import('../../../edge/src/previewToken');
const { resetRegionSupplyCache } = await import('../orgPool');
const { resetRegionRoomCache } = await import('./limits');
/** The hosts the real query reads for a browser create in this file's datacenter. */
const realBrowserHostRooms = () => real.capacity.browserHostRooms(db, { datacenters: [TEST_DC], guestKernel: null, rootfs: TEST_ROOTFS });
/** What the /start and /resume claims do to the row (api/sandboxes.ts), minus the state move. */
async function claimStart(sandboxId: string) {
  await db.execute(sql`UPDATE sandboxes SET lifecycle_claimed_at = NOW(), ${clockRestartSql()} WHERE id = ${sandboxId}`);
}
/** The /resume claim as the route runs it on a paused sandbox: true when it won. */
async function resumeClaim(sandboxId: string): Promise<boolean> {
  const rows = await db.execute(sql`
    UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = NOW(), ${clockRestartSql()}
     WHERE id = ${sandboxId} AND state IN ('stopped', 'archived') AND deleted_at IS NULL AND ${notDeletingSql()}
    RETURNING id`) as unknown as unknown[];
  return rows.length > 0;
}

function app(orgId: string) {
  const a = new Hono<any>();
  a.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org' }); await next(); });
  a.route('/v1/browsers', browsersRoute);
  return a;
}
const call = async (orgId: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await app(orgId).request(path, {
    method, headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, headers: res.headers, body: await res.json() as any };
};
const sandboxOf = async (browserId: string) =>
  (await pg`SELECT s.* FROM sandboxes s JOIN browsers b ON b.sandbox_id = s.id WHERE b.id = ${browserId}`)[0];
/** Whether a CDP URL still opens a connection, judged as the preview proxy judges one
 *  (sandboxProxy.ts privatePortVerdict): port 3000 privately exposed, and the URL's token signed
 *  for it at the exposure's current generation. */
async function cdpUrlWorks(browserId: string, url: string): Promise<boolean> {
  const sbx = await sandboxOf(browserId);
  const e = sbx.metadata?.exposures?.['3000'];
  if (!(sbx.exposed_ports ?? []).includes(3000) || e?.public !== false) return false;
  return verifyPreviewToken(new URL(url).searchParams.get('t') ?? '', previewTokenSecret()!, sbx.id, 3000, e.generation);
}

const orgs: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  for (let i = 0; i < 8; i++) orgs.push(await makeOrg(pg));
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL, state = 'ready' WHERE id = ${templateId}`;
  hostId = await makeHost(pg);
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  // A public region of this file's datacenter alone, so the scheduler can be asked to place there.
  __setConfigValueForTest(K.REGIONS, { ...cfgJson<Record<string, unknown>>(K.REGIONS), [TEST_REGION]: { label: 'browser limits test', datacenters: [TEST_DC] } });
});
afterAll(async () => {
  if (!DB_READY) return;
  for (const k of [K.BROWSERS_ENABLED, K.BROWSERS_DEFAULT_IDLE_TIMEOUT, K.ORG_OVERRIDES, K.REGIONS]) __setConfigValueForTest(k, undefined);
  await pg`DELETE FROM hosts WHERE region = ${TEST_DC}`;
  for (const org of orgs) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandbox_egress_hourly WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  // A parallel browser int file may have made its sandboxes from this template: then it is only
  // renamed, so no later create picks it.
  try { await pg`DELETE FROM templates WHERE id = ${templateId}`; }
  catch { await pg`UPDATE templates SET name = ${`retired-${templateId}`} WHERE id = ${templateId}`; }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`.catch(() => {});
  await pg.end();
});

dbTest('usage on a get: billed running time and compute, egress and residential bytes, and their estimated cost', async () => {
  const org = orgs[0];
  const created = await call(org, 'POST', '/v1/browsers', { name: 'usage' });
  expect(created.status).toBe(201);
  const id = created.body.id;
  const sbx = await sandboxOf(id);
  // The browser is two hours old; one hour of it ran (60 uptime samples of 60 s, as the sampler writes them).
  await pg`UPDATE browsers SET created_at = now() - interval '2 hours' WHERE id = ${id}`;
  for (let m = 1; m <= 60; m++) {
    for (const [cls, qty, price] of [['cpu', 60 * BROWSER_SANDBOX.cpu, 9], ['ram_gib', 60 * (BROWSER_SANDBOX.ram_mb / 1024), 3]] as const) {
      await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
               VALUES (${`bill_t_${id}_${cls}_${m}`}, ${org}, ${sbx.id}, 'sandbox.uptime', ${cls}, ${qty}, ${price}, now() - make_interval(mins => ${m}))`;
    }
  }
  // A sample from before the browser existed is not its usage.
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
           VALUES (${`bill_t_${id}_old`}, ${org}, ${sbx.id}, 'sandbox.uptime', 'cpu', 999999, 9, now() - interval '3 hours')`;
  // Egress: 1 GiB + 256 MiB residential last hour, 512 MiB this hour, and an hour before the browser.
  await pg`INSERT INTO sandbox_egress_hourly (sandbox_id, hour, org_id, bytes, residential_bytes) VALUES
           (${sbx.id}, date_trunc('hour', now()) - interval '1 hour', ${org}, ${GIB}, ${GIB / 4}),
           (${sbx.id}, date_trunc('hour', now()), ${org}, ${GIB / 2}, 0),
           (${sbx.id}, date_trunc('hour', now()) - interval '5 hours', ${org}, ${10 * GIB}, ${10 * GIB})`;

  const got = await call(org, 'GET', `/v1/browsers/${id}`);
  expect(got.status).toBe(200);
  const u = got.body.usage;
  expect(u.estimate).toBe(true);
  expect(u.running_seconds).toBe(3600);
  expect(u.egress_bytes).toBe(1.5 * GIB);
  expect(u.residential_bytes).toBe(GIB / 4);
  // 7200 vCPU-s x 9 µ$ + 7200 GiB-s x 3 µ$ = $0.0864 for the hour, at the price each row carries.
  expect(u.breakdown_usd.compute).toBe(0.0864);
  // Bytes at the prices the egress meter settles with now (pricing.egress_gib_micros, pricing.residential_proxy_gib_micros).
  const egress = chargeMicros(1.5 * GIB, meterPrice(K.EGRESS_PRICE), 'egress_bytes');
  const resi = chargeMicros(GIB / 4, meterPrice(K.RESIDENTIAL_PRICE), 'residential_bytes');
  expect(u.breakdown_usd.egress).toBe(egress / 1e6);
  expect(u.breakdown_usd.residential).toBe(resi / 1e6);
  expect(u.estimated_cost_usd).toBe(+((86_400 + egress + resi) / 1e6).toFixed(6));
  // The same reader as GET /v1/sandboxes/:id/usage: its uptime and compute cost are these.
  const sbxUsage = await getSandboxUsage(org, sbx.id, new Date(u.since).getTime());
  expect(Math.round(sbxUsage.cpu_seconds / sbx.cpu)).toBe(u.running_seconds);
  expect(+(sbxUsage.cost_breakdown_usd.cpu + sbxUsage.cost_breakdown_usd.ram).toFixed(6)).toBe(u.breakdown_usd.compute);
  // A list row carries no usage: it would be two reads per row.
  const list = await call(org, 'GET', '/v1/browsers');
  expect(list.body.rows.find((r: any) => r.id === id).usage).toBeUndefined();
  // A failed billing read is `usage: null`, never a failed get.
  failUsage = true;
  try {
    const failed = await call(org, 'GET', `/v1/browsers/${id}`);
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ id, status: 'running', usage: null });
  } finally { failUsage = false; }
  // A request another region forwarded (x-pt-proxied) reads no usage at all.
  failUsage = true;
  try {
    const hop = await call(org, 'GET', `/v1/browsers/${id}`, undefined, { 'x-pt-proxied': '1' });
    expect(hop.status).toBe(200);
    expect(hop.body.usage).toBeNull();
  } finally { failUsage = false; }
  expect((await call(org, 'GET', `/v1/browsers/${id}`, undefined, { 'x-pt-proxied': '1' })).body.usage).toBeNull();
}, 30_000);

dbTest('the usage read stays fast on a week of samples: 20,160 uptime rows and 168 egress hours', async () => {
  const org = orgs[0];
  const sid = await makeSandbox(pg, { orgId: org, templateId, hostId }, { state: 'running' });
  mySandboxes.push(sid);
  await pg`UPDATE sandboxes SET cpu = 2 WHERE id = ${sid}`;
  await pg`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
           SELECT 'bill_wk_' || ${sid} || '_' || cls || '_' || m, ${org}, ${sid}, 'sandbox.uptime', cls, 120, CASE cls WHEN 'cpu' THEN 9 ELSE 3 END,
                  now() - make_interval(mins => m)
             FROM generate_series(1, 10080) AS m, (VALUES ('cpu'), ('ram_gib')) AS c(cls)`;
  await pg`INSERT INTO sandbox_egress_hourly (sandbox_id, hour, org_id, bytes, residential_bytes)
           SELECT ${sid}, date_trunc('hour', now()) - make_interval(hours => h), ${org}, 1000000, 1000 FROM generate_series(0, 167) AS h`;
  await pg`ANALYZE billing_events`;
  const row = { orgId: org, sandboxId: sid, createdAt: new Date(Date.now() - 8 * 86_400_000) };
  await browserUsage(row, 2);
  const ms: number[] = [];
  for (let i = 0; i < 21; i++) {
    const t0 = performance.now();
    const u = await browserUsage(row, 2);
    ms.push(performance.now() - t0);
    expect(u.running_seconds).toBe(10080 * 60);
  }
  ms.sort((a, b) => a - b);
  console.log(`[metric] browser usage read, 7 days of samples: p50=${ms[10].toFixed(1)}ms p95=${ms[19].toFixed(1)}ms max=${ms[20].toFixed(1)}ms n=21`);
  expect(ms[10]).toBeLessThan(250);
}, 60_000);

dbTest('max_duration_minutes rides on the sandbox, and expires_at is its start plus the duration while it runs', async () => {
  const org = orgs[1];
  calls.length = 0;
  const created = await call(org, 'POST', '/v1/browsers', { name: 'capped', max_duration_minutes: 90 });
  expect(created.status).toBe(201);
  expect(calls[0].body.metadata.browser_lifetime).toMatchObject({ max_duration_minutes: 90, on_expire: 'pause' });
  const sbx = await sandboxOf(created.body.id);
  // The create carries a start; the browser becoming ready writes the real one (no earlier).
  const startedMs = sbx.metadata.browser_lifetime.started_ms as number;
  expect(startedMs).toBeGreaterThanOrEqual(calls[0].body.metadata.browser_lifetime.started_ms);
  expect(sbx.metadata.browser_lifetime).toEqual({ max_duration_minutes: 90, on_expire: 'pause', started_ms: startedMs });
  const want = new Date(startedMs + 90 * 60_000).toISOString();
  expect(created.body).toMatchObject({ max_duration_minutes: 90, on_expire: 'pause', expires_at: want });
  expect((await call(org, 'GET', `/v1/browsers/${created.body.id}`)).body.expires_at).toBe(want);
  const row = (await call(org, 'GET', '/v1/browsers')).body.rows.find((r: any) => r.id === created.body.id);
  expect(row.expires_at).toBe(want);
  // Every way to running that is not an explicit start leaves the clock alone.
  const clock = async () => (await sandboxOf(created.body.id)).metadata.browser_lifetime.started_ms as number;
  // A migration: stopped on the source (stopped_at), started on the target (started_at).
  await pg`UPDATE sandboxes SET stopped_at = now(), started_at = now() + interval '1 second' WHERE id = ${sbx.id}`;
  expect((await call(org, 'GET', `/v1/browsers/${created.body.id}`)).body.expires_at).toBe(want);
  // Auto-heal and /restart: a stop, then a start through /start while the restart is active.
  await pg`UPDATE sandboxes SET metadata = metadata || '{"restart": {"reason": "heal", "phase": "starting"}}'::jsonb WHERE id = ${sbx.id}`;
  await claimStart(sbx.id);
  await pg`UPDATE sandboxes SET stopped_at = now(), started_at = now() + interval '2 seconds' WHERE id = ${sbx.id}`;
  expect(await clock()).toBe(startedMs);
  // The record stays once the restart finished (boxRestart.ts finish): it no longer holds the clock.
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{restart,phase}', '"done"') WHERE id = ${sbx.id}`;
  await claimStart(sbx.id);
  const afterRestart = await clock();
  expect(afterRestart).toBeGreaterThan(startedMs);
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata - 'restart', '{browser_lifetime,started_ms}', to_jsonb(${startedMs}::bigint)) WHERE id = ${sbx.id}`;
  // Crash recovery: a synthetic death or a reap stamps stopped_at = now(), then a heal starts it.
  await pg`UPDATE sandboxes SET state = 'failed-start', stopped_at = now() WHERE id = ${sbx.id}`;
  await pg`UPDATE sandboxes SET state = 'running', started_at = now() + interval '3 seconds' WHERE id = ${sbx.id}`;
  // A failed start: COALESCE(stopped_at, now()), then running again.
  await pg`UPDATE sandboxes SET state = 'failed-start', stopped_at = COALESCE(stopped_at, now()) WHERE id = ${sbx.id}`;
  await pg`UPDATE sandboxes SET state = 'running', started_at = now() + interval '4 seconds' WHERE id = ${sbx.id}`;
  // A failed stop: stopping, then back to running with a new started_at.
  await pg`UPDATE sandboxes SET state = 'stopping' WHERE id = ${sbx.id}`;
  await pg`UPDATE sandboxes SET state = 'running', started_at = now() + interval '5 seconds' WHERE id = ${sbx.id}`;
  expect(await clock()).toBe(startedMs);
  expect((await call(org, 'GET', `/v1/browsers/${created.body.id}`)).body.expires_at).toBe(want);
  // The edge's auto-resume (a CDP client connecting to the paused browser) goes through the /resume claim: it restarts.
  const t1 = Date.now();
  await claimStart(sbx.id);
  const woke = await clock();
  expect(woke).toBeGreaterThanOrEqual(t1 - 1000);
  expect((await call(org, 'GET', `/v1/browsers/${created.body.id}`)).body.expires_at).toBe(new Date(woke + 90 * 60_000).toISOString());
  // An explicit resume writes the clock's start itself.
  await pg`UPDATE sandboxes SET state = 'stopped', stopped_at = now() - interval '1 minute', started_at = now() - interval '2 hours',
             metadata = jsonb_set(metadata, '{browser_lifetime,started_ms}', to_jsonb(${startedMs - 7_200_000}::bigint)) WHERE id = ${sbx.id}`;
  const t0 = Date.now();
  const resumed = await call(org, 'POST', `/v1/browsers/${created.body.id}/resume`);
  expect(resumed.status).toBe(200);
  const after = (await sandboxOf(created.body.id)).metadata.browser_lifetime.started_ms as number;
  expect(after).toBeGreaterThanOrEqual(t0 - 1000);
  expect(new Date(resumed.body.expires_at).getTime()).toBe(after + 90 * 60_000);
  // Paused: nothing runs, nothing expires.
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sbx.id}`;
  const paused = await call(org, 'GET', `/v1/browsers/${created.body.id}`);
  expect(paused.body).toMatchObject({ status: 'paused', max_duration_minutes: 90, expires_at: null });
  // Without one: every field null, and the sandbox carries no policy.
  calls.length = 0;
  const plain = await call(org, 'POST', '/v1/browsers', { name: 'plain' });
  expect(plain.body).toMatchObject({ max_duration_minutes: null, on_expire: null, expires_at: null });
  expect(calls[0].body.metadata).toBeUndefined();
  // Bounds, and on_expire alone, are refused before any sandbox is made.
  calls.length = 0;
  for (const body of [{ max_duration_minutes: 0 }, { max_duration_minutes: 10081 }, { max_duration_minutes: 1.5 },
    { max_duration_minutes: 5, on_expire: 'stop' }, { on_expire: 'delete' }]) {
    const r = await call(org, 'POST', '/v1/browsers', body);
    expect(r.status).toBe(400);
  }
  expect(calls).toHaveLength(0);
}, 30_000);

dbTest('the expiry sweep pauses an expired browser, deletes one that asked, and leaves every other alone', async () => {
  const org = orgs[2];
  const make = async (name: string, body: Record<string, unknown>, startedMinutesAgo: number) => {
    const r = await call(org, 'POST', '/v1/browsers', { name, ...body });
    expect(r.status).toBe(201);
    const sbx = await sandboxOf(r.body.id);
    await pg`UPDATE sandboxes SET started_at = now() - make_interval(mins => ${startedMinutesAgo}),
               created_at = now() - make_interval(mins => ${startedMinutesAgo}),
               metadata = CASE WHEN metadata ? 'browser_lifetime'
                 THEN jsonb_set(metadata, '{browser_lifetime,started_ms}', to_jsonb(floor(EXTRACT(EPOCH FROM now() - make_interval(mins => ${startedMinutesAgo})) * 1000)::bigint))
                 ELSE metadata END
             WHERE id = ${sbx.id}`;
    return { id: r.body.id as string, sid: sbx.id as string };
  };
  const expired = await make('expired', { max_duration_minutes: 1 }, 5);
  const doomed = await make('doomed', { max_duration_minutes: 1, on_expire: 'delete' }, 5);
  const young = await make('young', { max_duration_minutes: 60 }, 5);
  const uncapped = await make('uncapped', {}, 600);
  const asleep = await make('asleep', { max_duration_minutes: 1 }, 5);
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${asleep.sid}`;
  // Policies a caller PATCHed into the sandbox's metadata: a string and a huge number never fail
  // the sweep's query; the huge one is clamped to seven days and has not run that long.
  const forgedText = await make('forged-text', { max_duration_minutes: 1 }, 5);
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{browser_lifetime,max_duration_minutes}', '"1"') WHERE id = ${forgedText.sid}`;
  const forgedHuge = await make('forged-huge', { max_duration_minutes: 1 }, 5);
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{browser_lifetime,max_duration_minutes}', '1e30') WHERE id = ${forgedHuge.sid}`;

  calls.length = 0;
  // A delete the sandbox API refuses (a live child) is paused instead, and the browser stays.
  const parent = await make('parent', { max_duration_minutes: 1, on_expire: 'delete' }, 5);
  const child = await makeSandbox(pg, { orgId: org, templateId, hostId }, { state: 'running' });
  mySandboxes.push(child);
  await pg`UPDATE sandboxes SET parent_id = ${parent.sid} WHERE id = ${child}`;

  calls.length = 0;
  const swept = await reapExpiredBrowsers();
  expect(swept.paused).toContain(expired.id);
  expect(swept.deleted).toContain(doomed.id);
  expect(swept.paused).toContain(parent.id);
  expect(swept.deleted).not.toContain(parent.id);
  const kept = await call(org, 'GET', `/v1/browsers/${parent.id}`);
  expect(kept.body).toMatchObject({ status: 'pausing', last_error: null });
  expect((await pg`SELECT deleted_at FROM browsers WHERE id = ${parent.id}`)[0].deleted_at).toBeNull();
  expect((await sandboxOf(parent.id)).state).toBe('stopping');
  for (const b of [young, uncapped, asleep, forgedText, forgedHuge]) {
    expect(swept.paused).not.toContain(b.id);
    expect(swept.deleted).not.toContain(b.id);
  }
  // Paused is a stop: the sandbox is claimed and its host is sent sandbox.stop, memory kept.
  const stopped = await sandboxOf(expired.id);
  expect(stopped.state).toBe('stopping');
  const cmds = await pg`SELECT op, host_id, payload FROM host_commands WHERE sandbox_id = ${expired.sid}`;
  expect(cmds.map((c: any) => c.op)).toEqual(['sandbox.stop']);
  expect(cmds[0].host_id).toBe(hostId);
  expect(cmds[0].payload.discardMemory).toBeUndefined();
  const pausing = await call(org, 'GET', `/v1/browsers/${expired.id}`);
  expect(pausing.body).toMatchObject({ status: 'pausing', expires_at: null });
  // Deleted: its sandbox went through DELETE /v1/sandboxes/:id, and the row says why.
  expect(calls.filter((c) => c.method === 'DELETE' && c.orgId === org).map((c) => c.path).sort()).toEqual([`/${doomed.sid}`, `/${parent.sid}`].sort());
  const gone = await call(org, 'GET', `/v1/browsers/${doomed.id}`);
  expect(gone.body).toMatchObject({ status: 'deleted', last_error: EXPIRED_DELETE });
  for (const b of [young, uncapped, forgedText, forgedHuge]) expect((await sandboxOf(b.id)).state).toBe('running');
  expect((await sandboxOf(asleep.id)).state).toBe('stopped');
  // A second pass finds nothing new of these: the claim already moved the paused one.
  const again = await reapExpiredBrowsers();
  for (const b of [expired, doomed, young, uncapped, asleep, parent]) {
    expect(again.paused).not.toContain(b.id);
    expect(again.deleted).not.toContain(b.id);
  }
  // One audit row per act, however many passes ran.
  await flushAudit();
  const audits = await pg`SELECT resource_id, action FROM audit_events
                           WHERE resource_id IN ${pg([expired.id, doomed.id, parent.id])} AND action LIKE 'browser.expired_%'`;
  expect(audits.map((a: any) => `${a.action} ${a.resource_id}`).sort()).toEqual(
    [`browser.expired_delete ${doomed.id}`, `browser.expired_pause ${expired.id}`, `browser.expired_pause ${parent.id}`].sort());

  // A stop that fails puts the sandbox back to running and re-stamps started_at, but never stamps
  // stopped_at: the clock stays where it was, and the next pass stops it again.
  await pg`UPDATE sandboxes SET state = 'running', started_at = now() WHERE id = ${expired.sid}`;
  await pg`UPDATE host_commands SET status = 'failed' WHERE sandbox_id = ${expired.sid}`;
  const retry = await reapExpiredBrowsers();
  expect(retry.paused).toContain(expired.id);
  expect((await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${expired.sid} AND op = 'sandbox.stop'`)[0].n).toBe(2);
}, 60_000);

dbTest('a transient 409 leaves the delete for the next pass; a delete that waited on a child goes through once the child is gone', async () => {
  const org = orgs[6];
  const expire = async (name: string) => {
    const r = await call(org, 'POST', '/v1/browsers', { name, max_duration_minutes: 1, on_expire: 'delete' });
    expect(r.status).toBe(201);
    const sbx = await sandboxOf(r.body.id);
    await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{browser_lifetime,started_ms}', to_jsonb(${Date.now() - 600_000}::bigint)) WHERE id = ${sbx.id}`;
    return { id: r.body.id as string, sid: sbx.id as string };
  };
  // memory_fork_in_progress (409, Retry-After 2): not a reason to pause; the delete is retried.
  const busy = await expire('busy');
  refuseDeleteOnce = 'memory_fork_in_progress';
  const first = await reapExpiredBrowsers();
  expect(first.paused).not.toContain(busy.id);
  expect(first.deleted).not.toContain(busy.id);
  expect((await sandboxOf(busy.id)).state).toBe('running');
  const second = await reapExpiredBrowsers();
  expect(second.deleted).toContain(busy.id);

  // A live child: paused, the delete left pending, and done by the pass after the child is gone.
  const parent = await expire('parent-later');
  const child = await makeSandbox(pg, { orgId: org, templateId, hostId }, { state: 'running' });
  mySandboxes.push(child);
  await pg`UPDATE sandboxes SET parent_id = ${parent.sid} WHERE id = ${child}`;
  const paused = await reapExpiredBrowsers();
  expect(paused.paused).toContain(parent.id);
  expect(typeof (await sandboxOf(parent.id)).metadata.browser_lifetime.delete_pending).toBe('number');   // the last try, epoch ms
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${parent.sid}`;   // the stop landed
  const still = await reapExpiredBrowsers();                                     // the child is still there
  expect(still.deleted).not.toContain(parent.id);
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${child}`;
  const done = await reapExpiredBrowsers();
  expect(done.deleted).toContain(parent.id);
  expect((await call(org, 'GET', `/v1/browsers/${parent.id}`)).body).toMatchObject({ status: 'deleted', last_error: EXPIRED_DELETE });
  // A start of the sandbox clears a pending delete: the owner woke it, and it gets a fresh run.
  const woken = await expire('woken');
  const kid = await makeSandbox(pg, { orgId: org, templateId, hostId }, { state: 'running' });
  mySandboxes.push(kid);
  await pg`UPDATE sandboxes SET parent_id = ${woken.sid} WHERE id = ${kid}`;
  await reapExpiredBrowsers();
  await claimStart(woken.sid);
  expect((await sandboxOf(woken.id)).metadata.browser_lifetime.delete_pending).toBeUndefined();
}, 60_000);

dbTest('a pending delete never takes a browser its owner resumed, and a resume during the delete loses whole', async () => {
  const org = orgs[6];
  const pendingWithChild = async (name: string) => {
    const r = await call(org, 'POST', '/v1/browsers', { name, max_duration_minutes: 1, on_expire: 'delete' });
    expect(r.status).toBe(201);
    const sbx = await sandboxOf(r.body.id);
    await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{browser_lifetime,started_ms}', to_jsonb(${Date.now() - 600_000}::bigint)) WHERE id = ${sbx.id}`;
    const child = await makeSandbox(pg, { orgId: org, templateId, hostId }, { state: 'running' });
    mySandboxes.push(child);
    await pg`UPDATE sandboxes SET parent_id = ${sbx.id} WHERE id = ${child}`;
    expect((await reapExpiredBrowsers()).paused).toContain(r.body.id);   // paused, delete pending
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sbx.id}`;
    return { id: r.body.id as string, sid: sbx.id as string, child };
  };
  try {
    // Resumed after the sweep read it, before it took the mark: not deleted, and the child still being
    // there re-marks nothing, so a later pause does not bring the delete back.
    const a = await pendingWithChild('resumed-before');
    __expiryTest.beforeTake = async (sid) => { if (sid === a.sid) expect(await resumeClaim(a.sid)).toBe(true); };
    const p1 = await reapExpiredBrowsers();
    expect(p1.deleted).not.toContain(a.id);
    expect((await sandboxOf(a.id)).metadata.browser_lifetime.delete_pending).toBeUndefined();
    __expiryTest.beforeTake = undefined;
    await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${a.sid}`;           // the owner pauses it again
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${a.child}`;
    const p2 = await reapExpiredBrowsers();
    expect(p2.deleted).not.toContain(a.id);
    expect((await pg`SELECT deleted_at FROM browsers WHERE id = ${a.id}`)[0].deleted_at).toBeNull();

    // The same with the child already gone: the resumed browser is not deleted.
    const a2 = await pendingWithChild('resumed-before-childless');
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${a2.child}`;
    __expiryTest.beforeTake = async (sid) => { if (sid === a2.sid) expect(await resumeClaim(a2.sid)).toBe(true); };
    const p1b = await reapExpiredBrowsers();
    __expiryTest.beforeTake = undefined;
    expect(p1b.deleted).not.toContain(a2.id);
    expect((await pg`SELECT deleted_at FROM browsers WHERE id = ${a2.id}`)[0].deleted_at).toBeNull();
    expect((await sandboxOf(a2.id)).state).toBe('starting');

    // A resume that comes while the sweep holds the mark loses its claim; the delete goes through.
    const b = await pendingWithChild('resumed-during');
    await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${b.child}`;
    let won: unknown = null;
    duringDelete = async () => { won = await resumeClaim(b.sid); };
    const p3 = await reapExpiredBrowsers();
    expect(won).toBe(false);
    expect(p3.deleted).toContain(b.id);

    // A start that does not go through a claim (a heal) while the child is still there: the
    // pending path re-marks nothing on a running sandbox, and the mark is released.
    const c = await pendingWithChild('healed-during');
    const markBefore = (await sandboxOf(c.id)).metadata.browser_lifetime.delete_pending as number;
    duringDelete = async () => { await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${c.sid}`; };
    const p4 = await reapExpiredBrowsers();
    expect(p4.deleted).not.toContain(c.id);
    const lt = (await sandboxOf(c.id)).metadata.browser_lifetime;
    expect(lt.deleting).toBeUndefined();
    expect(lt.delete_pending).toBe(markBefore);   // the running box is not re-marked
    // A mark left by a pass that died holds starts off for 5 minutes only.
    await pg`UPDATE sandboxes SET state = 'stopped', metadata = jsonb_set(metadata, '{browser_lifetime,deleting}', to_jsonb(${Date.now() - 600_000}::bigint)) WHERE id = ${c.sid}`;
    expect(await resumeClaim(c.sid)).toBe(true);
  } finally {
    __expiryTest.beforeTake = undefined;
    duringDelete = null;
  }
}, 60_000);

dbTest('the delete mark holds only from 5 minutes back to 60 s ahead of the database clock, and the routes can tell it from a start in flight', async () => {
  const org = orgs[6];
  const r = await call(org, 'POST', '/v1/browsers', { name: 'marked', max_duration_minutes: 30 });
  const sid = (await sandboxOf(r.body.id)).id as string;
  const mark = async (offsetMs: number) => {
    await pg`UPDATE sandboxes SET state = 'stopped', metadata = jsonb_set(metadata, '{browser_lifetime,deleting}', to_jsonb(${Date.now() + offsetMs}::bigint)) WHERE id = ${sid}`;
  };
  await mark(0);
  expect(await browserDeleting(db, sid)).toBe(true);      // the routes answer 409 sandbox_deleting
  expect(await resumeClaim(sid)).toBe(false);
  await mark(30_000);                                      // a little ahead (clock skew): still a mark
  expect(await browserDeleting(db, sid)).toBe(true);
  await mark(-600_000);                                    // left by a pass that died
  expect(await browserDeleting(db, sid)).toBe(false);
  await mark(86_400_000);                                  // a day ahead: no mark, nothing is blocked for good
  expect(await browserDeleting(db, sid)).toBe(false);
  expect(await resumeClaim(sid)).toBe(true);
  expect(await browserDeleting(db, 'sbx_no_such_sandbox')).toBe(false);
}, 30_000);

dbTest('pending deletes are retried least recently tried first', async () => {
  const org = orgs[6];
  const make = async (name: string, triedMsAgo: number) => {
    const r = await call(org, 'POST', '/v1/browsers', { name, max_duration_minutes: 1, on_expire: 'delete' });
    const sbx = await sandboxOf(r.body.id);
    const child = await makeSandbox(pg, { orgId: org, templateId, hostId }, { state: 'running' });
    mySandboxes.push(child);
    await pg`UPDATE sandboxes SET parent_id = ${sbx.id} WHERE id = ${child}`;
    await pg`UPDATE sandboxes SET state = 'stopped',
               metadata = jsonb_set(metadata, '{browser_lifetime,delete_pending}', to_jsonb(${Date.now() - triedMsAgo}::bigint)) WHERE id = ${sbx.id}`;
    return sbx.id as string;
  };
  const first = await make('lru-a', 60_000);      // made first (smaller id), tried a minute ago
  const second = await make('lru-b', 3_600_000);  // made second, tried an hour ago
  const pendingOf = async (sid: string) => Number((await pg`SELECT metadata -> 'browser_lifetime' -> 'delete_pending' AS v FROM sandboxes WHERE id = ${sid}`)[0].v);
  const [a0, b0] = [await pendingOf(first), await pendingOf(second)];
  const prev = __expiryTest.pendingBatch;
  __expiryTest.pendingBatch = 1;
  try {
    await reapExpiredBrowsers();
    expect(await pendingOf(second)).toBeGreaterThan(b0);   // the least recently tried went first
    expect(await pendingOf(first)).toBe(a0);
    await reapExpiredBrowsers();
    expect(await pendingOf(first)).toBeGreaterThan(a0);    // then the other
  } finally { __expiryTest.pendingBatch = prev; }
}, 30_000);

dbTest('the clock starts when the browser is ready, not when its create was called', async () => {
  const org = orgs[6];
  createDelayMs = 1500;
  const t0 = Date.now();
  try {
    const r = await call(org, 'POST', '/v1/browsers', { name: 'slow-create', max_duration_minutes: 30 });
    expect(r.status).toBe(201);
    const started = (await sandboxOf(r.body.id)).metadata.browser_lifetime.started_ms as number;
    console.log(`[metric] clock start after a create that took 1.5 s: ${started - t0} ms after the create call`);
    expect(started).toBeGreaterThanOrEqual(t0 + 1400);
    expect(r.body.expires_at).toBe(new Date(started + 30 * 60_000).toISOString());
  } finally { createDelayMs = 0; }
}, 30_000);

dbTest('a resume starts the clock again when the browser is ready, not when the resume was called', async () => {
  const org = orgs[7];
  const r = await call(org, 'POST', '/v1/browsers', { name: 'slow-resume', max_duration_minutes: 1 });
  expect(r.status).toBe(201);
  expect((await call(org, 'POST', `/v1/browsers/${r.body.id}/pause`)).body.status).toBe('paused');
  // Chromium answers 1.5 s after the box runs again: that wait is not time the caller can use.
  probeDelayMs = 1500;
  const t0 = Date.now();
  try {
    const resumed = await call(org, 'POST', `/v1/browsers/${r.body.id}/resume`);
    expect(resumed.status).toBe(200);
    const started = (await sandboxOf(r.body.id)).metadata.browser_lifetime.started_ms as number;
    console.log(`[metric] clock start after a resume that took 1.5 s to be ready: ${started - t0} ms after the resume call`);
    expect(started).toBeGreaterThanOrEqual(t0 + 1400);
    expect(resumed.body.expires_at).toBe(new Date(started + 60_000).toISOString());
  } finally { probeDelayMs = 0; }
}, 30_000);

dbTest('a CDP URL minted before a pause, from the API or at max_duration, is still accepted while paused and after the resume', async () => {
  const org = orgs[7];
  const r = await call(org, 'POST', '/v1/browsers', { name: 'kept', max_duration_minutes: 30 });
  expect(r.status).toBe(201);
  const id = r.body.id as string;
  const created = r.body.cdp_url as string;
  const minted = (await call(org, 'POST', `/v1/browsers/${id}/cdp-url`, { ttl_seconds: 600 })).body.cdp_url as string;
  const exposure = async () => {
    const m = (await sandboxOf(id)).metadata;
    return { exposures: m.exposures, revoked_generations: m.revoked_generations ?? null };
  };
  const before = await exposure();
  for (const u of [created, minted]) expect(await cdpUrlWorks(id, u)).toBe(true);

  // An API pause closes the open CDP sockets (sandboxProxy.unexposeevict.int.test.ts) and leaves
  // the grant alone: connecting with either URL while paused wakes the browser.
  const paused = await call(org, 'POST', `/v1/browsers/${id}/pause`);
  expect(paused.body.status).toBe('paused');
  expect(await exposure()).toEqual(before);
  for (const u of [created, minted]) expect(await cdpUrlWorks(id, u)).toBe(true);
  const resumed = await call(org, 'POST', `/v1/browsers/${id}/resume`);
  expect(resumed.status).toBe(200);
  for (const u of [created, minted, resumed.body.cdp_url]) expect(await cdpUrlWorks(id, u)).toBe(true);

  // The expiry sweep's pause too.
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{browser_lifetime,started_ms}', to_jsonb(${Date.now() - 31 * 60_000}::bigint))
            WHERE id = ${(await sandboxOf(id)).id}`;
  expect((await reapExpiredBrowsers()).paused).toContain(id);
  expect(await exposure()).toEqual(before);
  for (const u of [created, minted, resumed.body.cdp_url]) expect(await cdpUrlWorks(id, u)).toBe(true);
}, 60_000);

dbTest('a browser someone else deleted during the pass is neither counted nor audited as expired', async () => {
  const org = orgs[6];
  const r = await call(org, 'POST', '/v1/browsers', { name: 'raced', max_duration_minutes: 1, on_expire: 'delete' });
  expect(r.status).toBe(201);
  const sbx = await sandboxOf(r.body.id);
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{browser_lifetime,started_ms}', to_jsonb(${Date.now() - 600_000}::bigint)) WHERE id = ${sbx.id}`;
  // The owner's DELETE /v1/browsers/:id lands first, while the sweep's sandbox delete is in flight.
  duringDelete = async () => { await pg`UPDATE browsers SET deleted_at = now() - interval '1 second' WHERE id = ${r.body.id}`; };
  const pass = await reapExpiredBrowsers();
  expect(pass.deleted).not.toContain(r.body.id);
  expect((await pg`SELECT last_error FROM browsers WHERE id = ${r.body.id}`)[0].last_error).toBeNull();
  await flushAudit();
  expect(await pg`SELECT 1 FROM audit_events WHERE resource_id = ${r.body.id} AND action = 'browser.expired_delete'`).toHaveLength(0);
}, 30_000);

dbTest('one expiry pass at a time: a pass that starts while one is deleting does nothing', async () => {
  const org = orgs[6];
  const r = await call(org, 'POST', '/v1/browsers', { name: 'slow-delete', max_duration_minutes: 1, on_expire: 'delete' });
  expect(r.status).toBe(201);
  const sbx = await sandboxOf(r.body.id);
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{browser_lifetime,started_ms}', to_jsonb(${Date.now() - 600_000}::bigint)) WHERE id = ${sbx.id}`;
  let second: unknown = null;
  duringDelete = async () => { second = await reapExpiredBrowsers(); };
  const first = await reapExpiredBrowsers();
  expect(first.deleted).toContain(r.body.id);
  expect(second).toEqual({ paused: [], deleted: [], skipped: true });
}, 30_000);

dbTest('the org default idle timeout applies when a create names none, and never over one it names', async () => {
  const [withDefault, plain] = [orgs[3], orgs[4]];
  __setConfigValueForTest(K.ORG_OVERRIDES, { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}), [withDefault]: { browserIdleTimeoutMinutes: 20 } });
  try {
    calls.length = 0;
    const defaulted = await call(withDefault, 'POST', '/v1/browsers', { name: 'defaulted' });
    expect(defaulted.body.idle_timeout_minutes).toBe(20);
    expect(calls[0].body.auto_stop_minutes).toBe(20);
    expect((await sandboxOf(defaulted.body.id)).auto_stop_minutes).toBe(20);
    for (const asked of [0, 5]) {
      calls.length = 0;
      const own = await call(withDefault, 'POST', '/v1/browsers', { name: `own-${asked}`, idle_timeout_minutes: asked });
      expect(own.body.idle_timeout_minutes).toBe(asked);
      expect(calls[0].body.auto_stop_minutes).toBe(asked);
    }
    // An org without one gets the global default: 0 (never) unless config says otherwise.
    expect((await call(plain, 'POST', '/v1/browsers', { name: 'never' })).body.idle_timeout_minutes).toBe(0);
    __setConfigValueForTest(K.BROWSERS_DEFAULT_IDLE_TIMEOUT, 7);
    expect((await call(plain, 'POST', '/v1/browsers', { name: 'seven' })).body.idle_timeout_minutes).toBe(7);
    expect((await call(withDefault, 'POST', '/v1/browsers', { name: 'still-20' })).body.idle_timeout_minutes).toBe(20);
  } finally {
    __setConfigValueForTest(K.BROWSERS_DEFAULT_IDLE_TIMEOUT, undefined);
  }
}, 60_000);

// ── available: what the hosts take, one by one, under the org's pool ───────────

// The allocation ratios the hosts below are sized for, set in this process only.
const CPU_RATIO = 1;
const RAM_RATIO = 0.8;
type HostSpec = {
  cpu?: number; ramMb?: number; diskGb?: number; state?: string; pool?: string; staleS?: number; dc?: string;
  proxyReachable?: boolean; metadata?: Record<string, unknown>; fsTotalBytes?: number; volL1Bytes?: number;
};
/**
 * A host in TEST_DC with exactly this much ROOM (vCPU and RAM after the ratios, disk), healthy unless
 * told otherwise. The room is in the totals, with nothing allocated: another file's capacity
 * reconcile zeroes the allocations of a host without sandboxes, which would undo room written there.
 */
async function roomHost(spec: HostSpec = {}): Promise<string> {
  const id = await makeHost(pg, { region: spec.dc ?? TEST_DC, state: spec.state ?? 'ready', lastHeartbeat: new Date(Date.now() - (spec.staleS ?? 0) * 1000) });
  const md = { cpu_used_pct: 5, mem_used_pct: 5, ...(spec.fsTotalBytes ? { diskUsage: { fsTotalBytes: spec.fsTotalBytes, fsAvailBytes: spec.fsTotalBytes * 0.9 } } : {}), ...spec.metadata };
  await pg`UPDATE hosts SET cpu_total = ${(spec.cpu ?? 32) / CPU_RATIO}, ram_total_mb = ${Math.round((spec.ramMb ?? 32768) / RAM_RATIO)},
             disk_total_gb = ${spec.diskGb ?? 500}, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0,
             pool = ${spec.pool ?? 'general'}, proxy_reachable = ${spec.proxyReachable ?? true},
             vol_l1_max_bytes = ${spec.volL1Bytes ?? null}, metadata = ${pg.json(md)}
           WHERE id = ${id}`;
  return id;
}
/** Hosts with plenty of room that a browser create must not count: each fails one gate. */
async function excludedHosts(): Promise<void> {
  await roomHost({ staleS: 60 });                                  // heartbeat older than 30 s
  await roomHost({ metadata: { cpu_used_pct: 99 } });              // over the cpu-refuse gate
  await roomHost({ metadata: { cpu_used_pct: null } });            // no cpu_used_pct: refused, as placement does
  await roomHost({ metadata: { cordoned: 'true' } });              // cordoned
  await roomHost({ proxyReachable: false });                       // the control plane cannot reach it
  await roomHost({ pool: 'brlim-dedicated' });                     // a dedicated pool: a browser names none
  await roomHost({ state: 'draining' });                           // not ready
  await roomHost({ dc: `${TEST_DC}-elsewhere` });                  // outside the browser's region
}
const dropHosts = () => pg`DELETE FROM hosts WHERE region LIKE ${`${TEST_DC}%`}`;
async function withHosts<T>(seed: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  __setConfigValueForTest(K.CPU_ALLOC_RATIO, CPU_RATIO);
  __setConfigValueForTest(K.RAM_ALLOC_RATIO, RAM_RATIO);
  try {
    await seed();
    resetRegionSupplyCache();
    resetRegionRoomCache();
    return await run();
  } finally {
    await dropHosts();
    resetRegionSupplyCache();
    resetRegionRoomCache();
    __setConfigValueForTest(K.CPU_ALLOC_RATIO, undefined);
    __setConfigValueForTest(K.RAM_ALLOC_RATIO, undefined);
  }
}
/** An org of its own whose pool fits 32 browsers, so the hosts are what binds. */
async function roomyOrg(): Promise<string> {
  const org = await makeOrg(pg);
  orgs.push(org);
  __setConfigValueForTest(K.ORG_OVERRIDES, { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}), [org]: { maxTotalCpu: 64, maxTotalRamMb: 65536, maxTotalDiskGb: 640 } });
  return org;
}
/** Browsers the limits' own pool numbers fit beside what the org holds. */
const poolRoom = (pool: Record<'cpu' | 'ram_mb' | 'disk_gb', { used: number; cap: number }>) => Math.min(
  Math.floor((pool.cpu.cap - pool.cpu.used) / BROWSER_SANDBOX.cpu),
  Math.floor((pool.ram_mb.cap - pool.ram_mb.used) / BROWSER_SANDBOX.ram_mb),
  Math.floor((pool.disk_gb.cap - pool.disk_gb.used) / BROWSER_SANDBOX.disk_gb));

dbTest('X-Total-Running and GET /v1/browsers/limits count the running browsers, against what the org pool fits', async () => {
  const org = orgs[1];
  // Small enough that no region share ceiling is below it.
  __setConfigValueForTest(K.ORG_OVERRIDES, { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}), [org]: { maxTotalCpu: 8, maxTotalRamMb: 16384, maxTotalDiskGb: 100 } });
  // This org already has two browsers from the expires_at test: one running, one paused.
  const a = await call(org, 'POST', '/v1/browsers', { name: 'run-a' });
  const b = await call(org, 'POST', '/v1/browsers', { name: 'run-b' });
  await call(org, 'DELETE', `/v1/browsers/${b.body.id}`);
  const running = Number((await pg`
    SELECT count(*) AS n FROM browsers br JOIN sandboxes s ON s.id = br.sandbox_id
     WHERE br.org_id = ${org} AND br.deleted_at IS NULL AND s.state = 'running'`)[0].n);
  expect(running).toBe(2);
  const list = await call(org, 'GET', '/v1/browsers');
  expect(list.headers.get('x-total-running')).toBe('2');
  expect(list.body.rows.filter((r: any) => r.status === 'running')).toHaveLength(2);
  // The region has room for 16 more (one host), so the org's own pool is what binds.
  const limits = await withHosts(() => roomHost(), () => call(org, 'GET', '/v1/browsers/limits'));
  expect(limits.status).toBe(200);
  // 8 vCPU / 2 = 4 browsers; two running hold 4 vCPU, 4096 MB and 20 GB, so two more fit.
  expect(limits.body).toMatchObject({
    running: 2, max_running: 4, available: 2,
    browser_size: { cpu: 2, ram_mb: 2048, disk_gb: 10 },
    pool: { cpu: { used: 4, cap: 8 }, ram_mb: { used: 4096, cap: 16384 }, disk_gb: { used: 20, cap: 100 } },
    default_idle_timeout_minutes: 0, default_platform: 'linux', max_duration_minutes_max: 10080,
    prices: { residential_gib_usd: meterPrice(K.RESIDENTIAL_PRICE) / 1e6, egress_gib_usd: meterPrice(K.EGRESS_PRICE) / 1e6 },
  });
  // Another org sees its own: none.
  expect((await call(orgs[5], 'GET', '/v1/browsers/limits')).body.running).toBe(0);
  // An org over its pool (a tier lowered under it) has none available, whatever the hosts hold.
  __setConfigValueForTest(K.ORG_OVERRIDES, { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}), [org]: { maxTotalCpu: 2, maxTotalRamMb: 16384, maxTotalDiskGb: 100 } });
  const over = await withHosts(() => roomHost(), () => call(org, 'GET', '/v1/browsers/limits'));
  expect(over.body).toMatchObject({ max_running: 1, available: 0, pool: { cpu: { used: 4, cap: 2 } } });
  void a;
}, 30_000);

dbTest("free RAM spread across hosts that each hold less than one browser is no browser: available 0, though the org's pool has room", async () => {
  const org = await roomyOrg();
  const limits = await withHosts(async () => {
    // 16 hosts with 1944.8 MB of room each: 31 GB free in all, and not one 2048 MB browser fits
    // on any of them. Then the same in vCPU: 1 free on each of 8 hosts.
    for (let i = 0; i < 16; i++) await roomHost({ ramMb: 1945 });
    for (let i = 0; i < 8; i++) await roomHost({ cpu: 1 });
    await excludedHosts();
  }, async () => {
    const rooms = await realBrowserHostRooms();
    expect(rooms.length).toBe(24);
    const short = rooms.filter((r) => r.ramMb < BROWSER_SANDBOX.ram_mb);
    expect(short.length).toBe(16);
    expect(short.reduce((sum, r) => sum + r.ramMb, 0)).toBeGreaterThan(30_000);
    return call(org, 'GET', '/v1/browsers/limits');
  });
  expect(limits.status).toBe(200);
  // Before, `available` was the pool's room alone (on Dev 2026-12-03: 14, while creates were refused).
  expect(poolRoom(limits.body.pool)).toBeGreaterThanOrEqual(16);
  expect(limits.body.available).toBe(0);
  expect(limits.body.max_running).toBeGreaterThanOrEqual(16);
}, 30_000);

dbTest('mixed hosts report the browsers each takes on its own, and the scheduler places exactly that many', async () => {
  const org = await roomyOrg();
  const tpl = await makeTemplate(pg);
  await pg`UPDATE templates SET total_size_bytes = ${2 * GIB} WHERE id = ${tpl}`;
  try {
    await withHosts(async () => {
      await roomHost({ ramMb: 10240 });                                    // RAM: 5
      await roomHost({ cpu: 7 });                                          // vCPU: 3
      await roomHost({ ramMb: 1945 });                                     // none
      await roomHost({ diskGb: 25 });                                      // disk: 2
      // The over-provision guard: 85 GiB of a 100 GiB disk, 30 GiB of it the volume cache's.
      // 55 GiB left takes a browser charged 40 GiB, then one more after its 10 GiB (45 GiB left).
      await roomHost({ fsTotalBytes: 100 * GIB, volL1Bytes: 30 * GIB });  // rootfs: 2
      await excludedHosts();
    }, async () => {
      const limits = await call(org, 'GET', '/v1/browsers/limits');
      expect(limits.status).toBe(200);
      expect(poolRoom(limits.body.pool)).toBeGreaterThanOrEqual(16);
      expect(limits.body.available).toBe(5 + 3 + 0 + 2 + 2);
      // The scheduler, asked for browsers in the same region until it refuses, places as many.
      // Each placement lands a browser row on its host, as a create does, so the over-provision
      // guard counts it; all of it is rolled back.
      const { reserveHost, newCapacityReconcileDeferral } = await import('../scheduler');
      let placed = 0;
      const ROLLBACK = new Error('rollback');
      await db.transaction(async (tx) => {
        for (; placed <= 40;) {
          const r = await reserveHost({ cpu: BROWSER_SANDBOX.cpu, ramMb: BROWSER_SANDBOX.ram_mb, diskGb: BROWSER_SANDBOX.disk_gb,
            region: TEST_REGION, deferCapacityReconcile: newCapacityReconcileDeferral() }, tx);
          if (!r) break;
          placed++;
          await tx.execute(sql`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
                               VALUES (${`sbx_brlim_${process.pid}_${placed}`}, ${org}, ${tpl}, ${r.id}, 'running',
                                       ${BROWSER_SANDBOX.cpu}, ${BROWSER_SANDBOX.ram_mb}, ${BROWSER_SANDBOX.disk_gb}, now(), 'microvm')`);
        }
        throw ROLLBACK;
      }).catch((e) => { if (e !== ROLLBACK) throw e; });
      expect(placed).toBe(limits.body.available);
    });
  } finally {
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
  }
}, 60_000);

dbTest("the scope is the browser template's: its region's datacenters, its guest kernel, what its rootfs commits", async () => {
  // In a transaction that is rolled back: parallel browser files read the same global template name.
  const ROLLBACK = new Error('rollback');
  const seen: { scope?: Awaited<ReturnType<typeof realBrowserScope>>; zero?: Awaited<ReturnType<typeof realBrowserScope>> } = {};
  await db.transaction(async (tx) => {
    await tx.execute(sql`UPDATE templates SET region = ${TEST_DC}, guest_kernel = 'brlim-kernel', total_size_bytes = ${12 * GIB},
                                created_at = now() + interval '1 day' WHERE id = ${templateId}`);
    seen.scope = await realBrowserScope(tx);
    await tx.execute(sql`UPDATE templates SET total_size_bytes = 0 WHERE id = ${templateId}`);
    seen.zero = await realBrowserScope(tx);
    throw ROLLBACK;
  }).catch((e) => { if (e !== ROLLBACK) throw e; });
  // A 12 GiB template commits 12 GiB once placed (more than the 10 GB disk); the create is charged 40.
  expect(seen.scope).toEqual({ datacenters: [TEST_DC], guestKernel: 'brlim-kernel', rootfs: { incomingBytes: 40 * GIB, committedBytes: 12 * GIB } });
  // A recorded 0 commits the 10 GB disk, as the guard's GREATEST(COALESCE(size, 40 GiB), disk) reads it.
  expect(seen.zero?.rootfs).toEqual({ incomingBytes: 40 * GIB, committedBytes: 10 * GIB });
}, 30_000);

dbTest("a region room that cannot be read leaves the limits answering with the pool's room, and the room is read at most every 30 s", async () => {
  const org = await roomyOrg();
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(' ')); };
  try {
    await withHosts(() => roomHost({ ramMb: 4096 }), async () => {   // the hosts take 2
      failRegionRoom = true;
      regionRoomReads = 0;
      const blip = await call(org, 'GET', '/v1/browsers/limits');
      expect(blip.status).toBe(200);
      expect(regionRoomReads).toBe(1);
      // The pool's room alone, as before the hosts bounded it, never a 500.
      expect(blip.body.available).toBe(poolRoom(blip.body.pool));
      expect(blip.body.available).toBeGreaterThanOrEqual(16);
      expect(warned.some((w) => w.includes('[browsers] region room unavailable') && w.includes('connection terminated unexpectedly'))).toBe(true);
      // The failure is remembered like a read: the next 30 s ask again for nothing.
      failRegionRoom = false;
      expect((await call(org, 'GET', '/v1/browsers/limits')).body.available).toBe(blip.body.available);
      expect(regionRoomReads).toBe(1);
      // Past it, the room is read again and binds; then it is cached in its turn.
      resetRegionRoomCache();
      expect((await call(org, 'GET', '/v1/browsers/limits')).body.available).toBe(2);
      await roomHost({ ramMb: 32768 });
      expect((await call(org, 'GET', '/v1/browsers/limits')).body.available).toBe(2);
      expect(regionRoomReads).toBe(2);
    });
  } finally {
    console.warn = warn;
    failRegionRoom = false;
  }
}, 30_000);
