// The capacity planner against a real database: the sampler records what each
// org holds per host pool, the backfill rebuilds a week from billing segments,
// the plan joins that use to each org's cap, the leader tick stores it for
// alert-cron, and /internal/admin/capacity-plan.json serves it.
//
// Real Postgres; owns its fixtures; cleaned after. Assertions read only this
// file's orgs: the sampler covers the whole database by design.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { db } from './db/client';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { adminRoute } from './api/admin';
import { cfgJson, K, patchOrgOverride, resetConfig, setConfig } from './config';
import { sampleCapacity, backfillCapacitySamples, loadCapacityPlans, capacityPlannerTick, PLAN_STATE_KEY } from './capacitySampler';

let pg: ReturnType<typeof postgres> | null = null;
let ORG_A = '', ORG_B = '', TPL = '', HOST = '';
const sbx: string[] = [];
let prevOverrides: unknown;
let prevBackfill: unknown[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: ORG_A, apiKeyId: null }); await next(); });
app.route('/a', adminRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG_A = await makeOrg(pg);
  ORG_B = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 240, ram_total_mb = 386303, disk_total_gb = 3500, last_heartbeat = now() WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
  for (let i = 0; i < 3; i++) sbx.push(await makeSandbox(pg, { orgId: ORG_A, templateId: TPL, hostId: HOST }, { state: 'running' }));
  sbx.push(await makeSandbox(pg, { orgId: ORG_A, templateId: TPL, hostId: HOST }, { state: 'stopped' }));
  sbx.push(await makeSandbox(pg, { orgId: ORG_B, templateId: TPL, hostId: HOST }, { state: 'running' }));
  await pg`UPDATE sandboxes SET region = 'fr-par', placed_pool = 'general' WHERE id IN ${pg(sbx)}`;
  prevOverrides = cfgJson<unknown>(K.ORG_OVERRIDES);
  await setConfig(K.ORG_OVERRIDES, { ...((prevOverrides as object) ?? {}), [ORG_A]: { tier: 'pro', maxTotalCpu: 2 } }, 'test');
  prevBackfill = [...await pg`SELECT key, value FROM region_state WHERE key = 'capacity.backfilled_at'`];
});

afterAll(async () => {
  if (!pg) return;
  if (prevOverrides !== undefined) await setConfig(K.ORG_OVERRIDES, prevOverrides ?? {}, 'test').catch(() => {});
  await pg`DELETE FROM capacity_samples WHERE org_id IN (${ORG_A}, ${ORG_B})`.catch(() => {});
  await pg`DELETE FROM billing_usage_segments WHERE org_id IN (${ORG_A}, ${ORG_B})`.catch(() => {});
  await pg`DELETE FROM region_state WHERE key IN (${PLAN_STATE_KEY}, 'capacity.backfilled_at')`.catch(() => {});
  for (const r of prevBackfill as any[]) await pg`INSERT INTO region_state (key, value) VALUES (${r.key}, ${r.value}) ON CONFLICT DO NOTHING`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbx)}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbx)}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  for (const o of [ORG_A, ORG_B]) await cleanupOrg(pg, o).catch(() => {});
  await pg.end();
}, 60_000);

dbTest('the sampler records allocated use per org and pool; stopped boxes do not count; a bucket is written once', async () => {
  await sampleCapacity();
  const rows = await pg!`SELECT org_id, region, pool, sandboxes, cpu, ram_mb::int AS ram_mb FROM capacity_samples
    WHERE org_id IN (${ORG_A}, ${ORG_B}) ORDER BY org_id = ${ORG_A} DESC`;
  expect(rows.map((r) => ({ ...r }))).toEqual([
    { org_id: ORG_A, region: 'fr-par', pool: 'general', sandboxes: 3, cpu: 3, ram_mb: 1536 },
    { org_id: ORG_B, region: 'fr-par', pool: 'general', sandboxes: 1, cpu: 1, ram_mb: 512 },
  ]);
  await sampleCapacity();
  expect(Number((await pg!`SELECT count(*)::int AS n FROM capacity_samples WHERE org_id = ${ORG_A}`)[0].n)).toBe(1);
});

// It runs every 5 minutes outside any request: on a request connection it held
// up the user queries pipelined behind it (prod: 15 stalls >= 1 s a day, up to
// 5.7 s). Lock the table its first statement writes, and ask Postgres which
// client the waiting INSERT came from.
dbTest('the planner tick waits on the control pool, not on a request connection', async () => {
  let run: Promise<unknown> | null = null;
  try {
    await pg!.begin(async (tx) => {
      await tx.unsafe('LOCK TABLE capacity_samples IN ACCESS EXCLUSIVE MODE');
      run = capacityPlannerTick().catch(() => null);
      let hit: { application_name: string } | undefined;
      for (const until = Date.now() + 10_000; !hit && Date.now() < until; await Bun.sleep(25)) {
        [hit] = await pg!`SELECT application_name FROM pg_stat_activity
                           WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                             AND query ILIKE '%capacity_samples%'
                             AND application_name LIKE ${`%-${process.pid}`}` as any[];
      }
      expect(hit, 'the planner tick never reached the lock').toBeDefined();
      expect(hit!.application_name).toBe(`platinum-cp-ctl-vms-crons-${process.pid}`);
    });
  } finally {
    // The tick finishes once the lock is gone; never let it run on into the next test.
    await run;
  }
}, 30_000);

dbTest('a backfill that fails is recorded and not tried again on the next tick', async () => {
  await pg!`DELETE FROM region_state WHERE key = 'capacity.backfilled_at'`;
  const real = db.execute.bind(db);
  let tries = 0;
  const failing = { execute: (q: any) => {
    const text = JSON.stringify(q?.queryChunks ?? q);
    if (text.includes('billing_usage_segments')) { tries++; throw new Error('canceling statement due to statement timeout'); }
    return real(q);
  } } as any;
  const err = console.error; console.error = () => {};
  try {
    await capacityPlannerTick(failing);
    await capacityPlannerTick(failing);
  } finally { console.error = err; }
  expect(tries).toBe(1);
  const [marker] = await pg!`SELECT value FROM region_state WHERE key = 'capacity.backfilled_at'`;
  expect(marker!.value.failed).toBe(true);
  expect(marker!.value.error).toContain('statement timeout');
});

dbTest('the backfill rebuilds past use from compute segments, once, counting an overlapped box once', async () => {
  await pg!`DELETE FROM region_state WHERE key = 'capacity.backfilled_at'`;
  const seg = (id: string, from: string, to: string, version: number) => pg!`
    INSERT INTO billing_usage_segments (id, sandbox_id, org_id, started_at, ended_at, bill_state, cpu, ram_mb, disk_gb,
                                        segment_version, period_start, settled_through)
    VALUES (${id}, ${sbx[0]}, ${ORG_A}, now() - ${from}::interval, now() - ${to}::interval, 'compute', 4, 8192, 20,
            ${version}, date_trunc('month', now()), now() - ${to}::interval)`;
  // Two overlapping segments of the same box, 2 days ago, for 3 hours.
  await seg(`seg_${ORG_A}_1`, '50 hours', '47 hours', 1);
  await seg(`seg_${ORG_A}_2`, '49 hours', '48 hours', 2);
  const n = await backfillCapacitySamples(undefined, 3);
  expect(n).toBeGreaterThan(0);
  const pts = await pg!`SELECT DISTINCT cpu, ram_mb::int AS ram_mb FROM capacity_samples
    WHERE org_id = ${ORG_A} AND ts < now() - interval '40 hours'`;
  expect(pts.map((r) => ({ ...r }))).toEqual([{ cpu: 4, ram_mb: 8192 }]);
  // Twelve 15-minute points in three hours, give or take the hour boundary.
  const count = Number((await pg!`SELECT count(*)::int AS n FROM capacity_samples
    WHERE org_id = ${ORG_A} AND ts < now() - interval '40 hours'`)[0].n);
  expect(count).toBeGreaterThanOrEqual(11);
  expect(count).toBeLessThanOrEqual(13);
  // A second call is a no-op: the marker is set.
  expect(await backfillCapacitySamples(undefined, 3)).toBe(0);
});

dbTest('the plan joins each org\'s use to its finite cap; a cap below the peak is flagged', async () => {
  const plans = await loadCapacityPlans();
  const eu = plans.find((p) => p.region === 'eu-west')!;
  expect(eu).toBeDefined();
  const a = eu.orgs.find((o) => o.org_id === ORG_A)!;
  expect(a.tier).toBe('pro');
  expect(a.cap).toEqual({ cpu: 2, ramMb: 262144, diskGb: 2000 });
  expect(a.peak.cpu).toBe(4);
  expect(a.near_cap).toBe(true);
  expect(a.peak_cap_pct).toBe(200);
  const b = eu.orgs.find((o) => o.org_id === ORG_B)!;
  // ORG_B has no override: the default pool, finite.
  expect(b.cap.cpu).toBeGreaterThan(0);
  expect(eu.committed.cpu).toBeGreaterThanOrEqual(2 + b.cap.cpu);
  expect(eu.pools.find((p) => p.pool === 'general')!.supply.ramMb).toBeGreaterThanOrEqual(Math.floor(386303 * 0.5));
});

dbTest('the leader tick stores the plan in region_state for alert-cron', async () => {
  const plans = await capacityPlannerTick();
  expect(plans).not.toBeNull();
  const [row] = await pg!`SELECT value, updated_by FROM region_state WHERE key = ${PLAN_STATE_KEY}`;
  expect(row.updated_by).toBe('capacity-sampler');
  expect(Array.isArray(row.value)).toBe(true);
  expect((row.value as any[]).some((p) => p.region === 'eu-west' && Array.isArray(p.pools))).toBe(true);
});

dbTest('GET /internal/admin/capacity-plan.json serves the plan with every org\'s tier and cap', async () => {
  const res = await app.request('/a/capacity-plan.json');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  const eu = body.plans.find((p: any) => p.region === 'eu-west');
  const a = eu.orgs.find((o: any) => o.org_id === ORG_A);
  expect(a).toMatchObject({ tier: 'pro', cap: { cpu: 2 } });
  expect(body.unavailableRegions).toEqual([]);
});

dbTest('the admin override PATCH refuses an unlimited pool', async () => {
  await expect(patchOrgOverride(ORG_B, { set: { maxTotalCpu: 0 } }, 'test')).rejects.toThrow(/positive integer/);
  await expect(setConfig(K.TIERS, { custom: { maxTotalRamMb: 0 } }, 'test')).rejects.toThrow(/positive integer/);
});

dbTest('the stored plan and the admin capacity view hold a GPU host to its raw RAM', async () => {
  await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'test');
  const seen = async () => {
    const plan = (await loadCapacityPlans()).find((p) => p.pools.some((x) => x.pool === 'general'))!;
    const res = await app.request('/a/capacity.json');
    const view = ((await res.json()) as any).hosts.find((h: any) => h.id === HOST);
    return { supply: plan.pools.find((x) => x.pool === 'general')!.supply.ramMb, limit: Math.floor(view.ramLimitMb) };
  };
  try {
    await pg!`UPDATE hosts SET gpu_total = 0, last_heartbeat = now() WHERE id = ${HOST}`;
    expect(await seen()).toEqual({ supply: Math.floor(386303 * 1.3), limit: Math.floor(386303 * 1.3) });
    await pg!`UPDATE hosts SET gpu_total = 8 WHERE id = ${HOST}`;
    expect(await seen()).toEqual({ supply: 386303, limit: 386303 });
  } finally {
    await pg!`UPDATE hosts SET gpu_total = 0 WHERE id = ${HOST}`;
    await resetConfig(K.RAM_ALLOC_RATIO, 'test');
  }
});
