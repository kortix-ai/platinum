// The warm pool held to its region's room, against a REAL Postgres and, for an eviction, the REAL
// sandboxes route (browsers/poolCapacity.ts, warmPool.ts keepWarmPoolsOnce, service.ts evictPooledFor).
//
// A one-host region like Prod us-east (2026-12-07): one host of 160 vCPU at overcommit.cpu_alloc_ratio
// 1.5, 240 allocatable. Pooled browsers count against no org's pool, and one host is no fleet-share
// ceiling, so before this one org's pool of 4 x 32 (256 vCPU) would have been filled onto that host.
//
// Installs module mocks (the dispatcher's DELETE and the guest are the real route's): run in its own
// process (scripts/test-files.sh does).
import { afterAll, beforeAll, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { ulid } from 'ulid';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } = await import('../test/factories');
const pg = intPg(4);
// The guest: nothing a retire or a create here waits on runs in one.
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({ ...realInvm, execInvm: async () => ({ ok: true, exit_code: 0, stdout: '', stderr: '' }) }));
const { __setConfigValueForTest, loadConfig } = await import('../config');
const { fillBudget, fillPlaceable } = await import('./poolCapacity');
const { __resetRegionRoomForTests, __resetWarmPoolForTests, keepWarmPoolsOnce } = await import('./warmPool');
const { sandboxesRoute } = await import('../api/sandboxes');
const { internalRequest } = await import('../compat/core/dispatch');
const { Hono } = await import('hono');

const KEY = 'headless/regionroom';
let poolOrg = '', otherOrg = '', workloadOrg = '', templateId = '', hostId = '', smallHost = '';
const fills: string[] = [];
let seq = 0;
const deps = {
  keyFor: async () => KEY,
  admits: async () => true,
  // A fill's row is there at once, its sandbox not placed yet; it never finishes here.
  fill: (orgId: string) => {
    fills.push(orgId);
    void pg`INSERT INTO browsers (id, org_id, pool_key, created_at, updated_at, idle_timeout_minutes)
            VALUES (${`brw_ROOMFILL${process.pid}X${seq++}`}, ${orgId}, ${KEY}, now(), now(), 0)`;
    return new Promise<string>(() => {});
  },
  retire: async () => false,
};
const CONFIG = ['flags.browsers_enabled', 'browsers.warm_pool_size', 'browsers.warm_pool_buckets', 'limits.org_overrides',
  'browsers.warm_pool_fills', 'overcommit.cpu_alloc_ratio', 'browsers.warm_pool_max_region_share', 'browsers.warm_pool_min_free_vcpu', 'flags.billing_enforced'];

/** `n` ready pooled browsers of the pool org, each a running 2 vCPU / 2 GiB sandbox on the host. */
async function pooled(n: number, on = hostId): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const sandboxId = await makeSandbox(pg, { orgId: poolOrg, templateId, hostId: on }, { state: 'running' });
    await pg`UPDATE sandboxes SET cpu = 2, ram_mb = 2048, metadata = ${pg.json({ pool: true })} WHERE id = ${sandboxId}`;
    const id = `brw_${ulid()}`;
    await pg`INSERT INTO browsers (id, org_id, sandbox_id, pool_key, ready_at, chromium_answered_at, created_at, updated_at, idle_timeout_minutes)
             VALUES (${id}, ${poolOrg}, ${sandboxId}, ${KEY}, now() - ${`${200 - seq++} seconds`}::interval, now(), now() - interval '5 minutes', now(), 0)`;
    ids.push(id);
  }
  return ids;
}
/** A fill whose sandbox is not placed yet: its row, no sandbox. */
const unplaced = () => pg`INSERT INTO browsers (id, org_id, pool_key, created_at, updated_at, idle_timeout_minutes)
  VALUES (${`brw_ROOMUNPLACED${process.pid}X${seq++}`}, ${poolOrg}, ${KEY}, now(), now(), 0)`;
/** A third org's running workload of `cpu` vCPU on a host. */
async function workload(cpu: number, on = hostId): Promise<void> {
  const sandboxId = await makeSandbox(pg, { orgId: workloadOrg, templateId, hostId: on }, { state: 'running' });
  await pg`UPDATE sandboxes SET cpu = ${cpu}, ram_mb = 4096 WHERE id = ${sandboxId}`;
}
/** The hosts' allocation as the scheduler keeps it: what their live sandboxes hold. */
const allocate = async () => pg`UPDATE hosts h SET cpu_allocated = (SELECT COALESCE(SUM(cpu), 0) FROM sandboxes WHERE host_id = h.id AND deleted_at IS NULL),
  ram_allocated_mb = (SELECT COALESCE(SUM(ram_mb), 0) FROM sandboxes WHERE host_id = h.id AND deleted_at IS NULL) WHERE h.id IN (${hostId}, ${smallHost})`;

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  poolOrg = await makeOrg(pg);
  otherOrg = await makeOrg(pg);
  workloadOrg = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready', hostId: null });
  // A platform template (as the browser templates are), so both orgs' creates take it.
  await pg`UPDATE templates SET org_id = NULL, manifest_s3_key = ${`templates/${templateId}/manifest.json`} WHERE id = ${templateId}`;
  hostId = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 160, ram_total_mb = 515072, disk_total_gb = 7000,
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${hostId}`;
  // A second, small host (12 allocatable vCPU), ready only in the eviction tests.
  smallHost = await makeHost(pg, { state: 'draining', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 8, ram_total_mb = 65536, disk_total_gb = 1000,
             metadata = ${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${smallHost}`;
});
beforeEach(async () => {
  __resetWarmPoolForTests();
  __resetRegionRoomForTests();
  fills.length = 0;
  __setConfigValueForTest('flags.browsers_enabled', true);
  __setConfigValueForTest('browsers.warm_pool_size', 2);
  __setConfigValueForTest('browsers.warm_pool_buckets', 'headless');
  __setConfigValueForTest('limits.org_overrides', {
    [poolOrg]: { browserWarmPool: true, browserWarmPoolSize: 40, maxCpu: 4 },
    // Room in its own resource pool for every create below: what refuses one here is the region.
    [otherOrg]: { maxCpu: 16, maxTotalCpu: 1000, maxTotalRamMb: 10_000_000, maxTotalDiskGb: 100_000 },
  });
  __setConfigValueForTest('browsers.warm_pool_fills', 8);
  __setConfigValueForTest('overcommit.cpu_alloc_ratio', 1.5);
  __setConfigValueForTest('browsers.warm_pool_max_region_share', 0.25);
  __setConfigValueForTest('browsers.warm_pool_min_free_vcpu', 32);
  __setConfigValueForTest('flags.billing_enforced', false);
  // Idle buckets (browsers.warm_pool_idle_minutes, from #4257) would hold this never-claimed pool at 1:
  // off here, where the subject is the region's room. A release without them has no such key.
  try { __setConfigValueForTest('browsers.warm_pool_idle_minutes', 0); } catch { /* no idle buckets in this release */ }
  if (!DB_READY) return;
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id IN (${poolOrg}, ${otherOrg}, ${workloadOrg}) AND deleted_at IS NULL`;
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE host_id IN (${hostId}, ${smallHost}) AND deleted_at IS NULL`;
  // Heartbeating now (placement takes a host heard from within 30 s); the small host out of the region's room.
  await pg`UPDATE hosts SET last_heartbeat = now(), state = 'ready' WHERE id = ${hostId}`;
  await pg`UPDATE hosts SET last_heartbeat = now(), state = 'draining' WHERE id = ${smallHost}`;
  await allocate();
});
afterAll(async () => {
  for (const k of CONFIG) __setConfigValueForTest(k, undefined);
  try { __setConfigValueForTest('browsers.warm_pool_idle_minutes', undefined); } catch { /* no idle buckets in this release */ }
  if (DB_READY && poolOrg) {
    for (const org of [poolOrg, otherOrg, workloadOrg]) {
      await pg`DELETE FROM browser_events WHERE org_id = ${org}`;
      await pg`DELETE FROM browsers WHERE org_id = ${org}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    }
    await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
    await pg`DELETE FROM sandboxes WHERE org_id IN (${poolOrg}, ${otherOrg}, ${workloadOrg})`;
    await pg`DELETE FROM host_commands WHERE host_id = ${smallHost}`;
    await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${smallHost})`;
    await pg`DELETE FROM templates WHERE id = ${templateId}`;
    for (const org of [poolOrg, otherOrg, workloadOrg]) await cleanupOrg(pg, org);
  }
  await pg.end();
});

test('the budget: the share less what is pooled, the free room less the floor and what is not placed', () => {
  const room = { allocatable: 240, free: 154 };
  expect(fillBudget(room, 58, 0, 0.25, 32)).toEqual({ cpu: 2, by: 'share' });
  expect(fillBudget(room, 60, 0, 0.25, 32)).toEqual({ cpu: 0, by: 'share' });
  expect(fillBudget({ allocatable: 240, free: 33 }, 0, 0, 1, 32)).toEqual({ cpu: 1, by: 'free' });
  expect(fillBudget({ allocatable: 240, free: 40 }, 0, 6, 1, 32)).toEqual({ cpu: 2, by: 'free' });
  // No host taking placements: nothing to hold the pool to, and no fill could be placed anyway.
  expect(fillBudget({ allocatable: 0, free: 0 }, 0, 0, 0.25, 32).cpu).toBe(Number.POSITIVE_INFINITY);
  // The same with a GPU host in the region: no fill can be placed there, so none is started.
  expect(fillBudget({ allocatable: 0, free: 0, fleet: [] }, 0, 0, 0.25, 32)).toEqual({ cpu: 0, by: 'gpu' });
});

test('a fill is placeable unless the hosts it can reach are GPU hosts with none without one taking placements', () => {
  const h = (id: string, over = {}) => ({ id, region: 'fr-par', pool: 'general', gpu: false, takesFill: true, ...over });
  const gpu = h('gpu', { gpu: true, takesFill: false });
  const to = (fleet: any[] | undefined, over = {}) => fillPlaceable({ allocatable: 0, free: 0, fleet }, { pools: ['general'], region: null, hostId: null, ...over });
  expect(to(undefined)).toBe(true);                                   // no GPU host in the region: as before
  expect(to([gpu])).toBe(false);
  expect(to([gpu, h('cpu')])).toBe(true);
  expect(to([gpu, h('cpu', { takesFill: false })])).toBe(false);      // the one CPU host cordoned or silent
  expect(to([gpu, h('fast', { pool: 'fast' })])).toBe(false);         // a pool this org's creates do not go to
  expect(to([gpu, h('fast', { pool: 'fast' })], { pools: ['fast', 'general'] })).toBe(true);
  expect(to([gpu, h('cpu')], { hostId: 'gpu' })).toBe(false);         // its template lives on the GPU host only
  expect(to([gpu, h('cpu')], { hostId: 'cpu' })).toBe(true);
  expect(to([gpu, h('cpu', { region: 'us-east' })], { region: 'fr-par' })).toBe(false);
});

dbTest('pooled browsers never take more than the region\'s share of its vCPU: fills stop there, said once', async () => {
  // 29 pooled (58 vCPU) of a share of 60 (0.25 of 240), another org's 28 vCPU beside them.
  await pooled(29);
  await workload(28);
  await allocate();
  const warn = spyOn(console, 'warn');
  try {
    // An org sized 40 with 8 fills at once: 1 fill (2 vCPU) fits the share. Before: 8.
    expect((await keepWarmPoolsOnce(deps)).started).toBe(1);
    // That fill's row counts (unplaced): the share is held, nothing more.
    expect((await keepWarmPoolsOnce(deps)).started).toBe(0);
    expect((await keepWarmPoolsOnce(deps)).started).toBe(0);
    const stops = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('fills stopped'));
    expect(stops.length).toBe(1);
    expect(stops[0]).toContain('warm_pool_max_region_share 0.25 of 240 allocatable vCPU');
  } finally { warn.mockRestore(); }
});

dbTest('no fill leaves the region less free vCPU than the floor real creates keep', async () => {
  __setConfigValueForTest('browsers.warm_pool_max_region_share', 1);
  // 240 allocatable, 207 held by another org: 33 free, the floor 32. A 2 vCPU fill would leave 31.
  await workload(207);
  await allocate();
  expect((await keepWarmPoolsOnce(deps)).started).toBe(0);
  // 34 free: one fill, to exactly the floor.
  await pg`UPDATE sandboxes SET cpu = 206 WHERE org_id = ${workloadOrg} AND host_id = ${hostId} AND deleted_at IS NULL`;
  await allocate();
  __resetWarmPoolForTests();
  expect((await keepWarmPoolsOnce(deps)).started).toBe(1);
  // 38 free, and a fill not placed yet (its 2 vCPU in no host's allocation): 4 vCPU of room, so two
  // fills, not the three the free room alone would allow.
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${poolOrg} AND deleted_at IS NULL`;
  await pg`UPDATE sandboxes SET cpu = 202 WHERE org_id = ${workloadOrg} AND host_id = ${hostId} AND deleted_at IS NULL`;
  await allocate();
  await unplaced();
  __resetWarmPoolForTests();
  expect((await keepWarmPoolsOnce(deps)).started).toBe(2);
});

const createAs = (orgId: string) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId, apiKeyId: null, userId: 'u_room', scopes: undefined }); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  return (body: Record<string, unknown>) => app.request('/v1/sandboxes', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ template: templateId, ...body }),
  });
};

dbTest('a create that finds no room evicts the fewest pooled browsers, on the host needing fewest, and is placed; a fill never evicts', async () => {
  await pg`UPDATE hosts SET state = 'ready' WHERE id = ${smallHost}`;
  // The big host full: 30 pooled (60 vCPU) and another org's 180, 240 of 240. The small one: 6 vCPU of
  // work and 2 pooled, 10 of 12, 2 free.
  const big = await pooled(30);
  await workload(180);
  const small = await pooled(2, smallHost);
  await workload(6, smallHost);
  await allocate();
  // A pool fill (of 4 vCPU here: no host has 4 free) finds no room and makes none: nothing pooled goes
  // for another pooled browser.
  const fill = await internalRequest<any>({ orgId: poolOrg, apiKeyId: null, role: 'org', orgRole: 'owner' } as any, 'POST', '/',
    { template: templateId, cpu: 4, ram_mb: 2048, disk_gb: 2 }, undefined, { browser_id: `brw_${ulid()}`, pool: true });
  expect(fill.status, JSON.stringify(fill.body)).toBe(503);
  const evicted = async () => (await pg`SELECT id FROM browsers WHERE org_id = ${poolOrg} AND last_error = 'warm pool: a create needed its room' ORDER BY ready_at`).map((r) => r.id as string);
  expect(await evicted()).toEqual([]);
  // A create of 4 vCPU: one pooled browser on the small host makes the room there (two would on the big
  // one). Before: 503 capacity.
  const r4 = await createAs(otherOrg)({ cpu: 4, ram_mb: 2048, disk_gb: 2 });
  expect(r4.status, await r4.clone().text()).toBe(201);
  expect(await evicted()).toEqual([small[0]]);
  const [sbx] = await pg`SELECT s.deleted_at FROM sandboxes s JOIN browsers b ON b.sandbox_id = s.id WHERE b.id = ${small[0]}`;
  expect(sbx.deleted_at).not.toBeNull();
  // A create of 16 vCPU fits only the big host: exactly its 8 oldest go.
  const r16 = await createAs(otherOrg)({ cpu: 16, ram_mb: 2048, disk_gb: 2 });
  expect(r16.status, await r16.clone().text()).toBe(201);
  expect((await evicted()).filter((id) => big.includes(id))).toEqual(big.slice(0, 8));
}, 30_000);

dbTest('a create no host could take even with its pooled browsers gone evicts none', async () => {
  await pg`UPDATE hosts SET state = 'ready' WHERE id = ${smallHost}`;
  // The big host: 3 pooled (6 vCPU) and 234 of work; the small one: 1 pooled and 10 of work. Both full.
  const ids = [...await pooled(3), ...await pooled(1, smallHost)];
  await workload(234);
  await workload(10, smallHost);
  await allocate();
  const r = await createAs(otherOrg)({ cpu: 16, ram_mb: 2048, disk_gb: 2 });
  expect(r.status).toBe(503);
  expect((await pg`SELECT count(*)::int AS n FROM browsers WHERE id IN ${pg(ids)} AND deleted_at IS NOT NULL`)[0].n).toBe(0);
}, 30_000);
