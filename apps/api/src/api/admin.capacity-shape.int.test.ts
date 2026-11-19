// The finance panel's binding-constraint model.
//
// cost_per_vcpu_hour_usd divides fleet burn by every vCPU we own, which assumes
// all of them are sellable. Production disproves that: on 2026-07-29 demand was
// ~2048 MB per vCPU (989 sandboxes at 2c/4096m, 131 at 6c/12288m) while a host
// supplies 1610 MB per vCPU, and only 0.8 of that is offered for new placement.
// RAM therefore exhausts while CPU sits at 24-30% — which is what the 71
// `no_capacity` rejections in 24h actually were: refusals on a fleet with most
// of its CPU idle.
//
// So the fleet strands a large slice of the CPU it pays for. That number drives
// "should we buy another machine, and of what shape", so it gets pinned here.
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { _resetAnalyticsCache } from '../analyticsCache';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { adminRoute } from './admin';
import { rebuildUsage, HOUR_MS } from '../adminRollups';
import { db } from '../db/client';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null });
  await next();
});
app.route('/a', adminRoute);

// The demand shape is read from the hourly usage rollup (adminRollups.ts): the
// compute that RAN in the window. Rebuild the day, as the leader's tick would.
const roll = () => rebuildUsage(db, Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 24 * HOUR_MS, Date.now() + 1000);

const shape = async () => {
  _resetAnalyticsCache(); // each case changes the fixtures under one window
  await roll();
  const res = await app.request('/a/profitability.json?hours=24');
  expect(res.status).toBe(200);
  return ((await res.json()) as any).cost.capacity_shape;
};

/** A host with an explicit vCPU:RAM shape. */
async function host(cpu: number, ramMb: number): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts SET cpu_total = ${cpu}, ram_total_mb = ${ramMb},
              price_per_hour_cents = 83 WHERE id = ${id}`;
  return id;
}

/** Isolate each case: this model reads the WHOLE fleet + window, so one test's
 *  hosts and sandboxes would otherwise become the next test's demand sample. */
async function reset() {
  for (const id of sbxIds.splice(0)) {
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg!`DELETE FROM billing_events WHERE org_id = ${ORG}`;
  for (const id of hostIds.splice(0)) await pg!`DELETE FROM hosts WHERE id = ${id}`;
  await pg!`UPDATE hosts SET state = 'lost' WHERE state NOT IN ('lost','gone')`;
}

/** Sandboxes that define the demand ratio: each RAN an hour at `cpu` vCPU and
 *  `ramMb` RAM, metered as the uptime rows the billing sampler writes. */
async function demand(hostId: string, cpu: number, ramMb: number, n: number) {
  for (let i = 0; i < n; i++) {
    const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'running' });
    sbxIds.push(id);
    await pg!`UPDATE sandboxes SET cpu = ${cpu}, ram_mb = ${ramMb}, created_at = now() WHERE id = ${id}`;
    for (const [cls, qty] of [['cpu', cpu * 3600], ['ram_gib', (ramMb / 1024) * 3600]] as const) {
      await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
                VALUES (${`be_shape_${id}_${cls}`}, ${ORG}, ${id}, 'sandbox.uptime', ${cls}, ${qty}, 1, now() - interval '1 minute')`;
    }
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  // Neutralise ambient rows so the model sees only this test's fleet+demand.
  await pg`UPDATE hosts SET state = 'lost' WHERE state NOT IN ('lost','gone')`;
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('THE PROD CASE: RAM-hungry demand strands CPU', async () => {
  await reset();
  // 240 vCPU / 377 GiB = 1610 MB per vCPU; ×0.8 reserve = 1288 sellable.
  // Demand 4096/2 = 2048 MB per vCPU ⇒ only 1288/2048 = 62.9% of CPU is sellable.
  const h = await host(240, 386303);
  await demand(h, 2, 4096, 5);
  const s = await shape();
  expect(s.binding_resource).toBe('ram');
  expect(s.demand_mb_per_vcpu).toBeCloseTo(2048, 0);
  expect(s.sellable_cpu_frac).toBeGreaterThan(0.6);
  expect(s.sellable_cpu_frac).toBeLessThan(0.66);
  // ~37% of purchased CPU cannot be sold at this workload mix.
  expect(s.stranded_cpu_pct).toBeGreaterThan(34);
  expect(s.stranded_cpu_pct).toBeLessThan(40);
});

dbTest('the effective unit cost is HIGHER than the nominal one', async () => {
  await reset();
  const h = await host(240, 386303);
  await demand(h, 2, 4096, 5);
  const res = await app.request('/a/profitability.json?hours=24');
  const j = (await res.json()) as any;
  // The oldest hour the usage rollup holds rides along (null before the first tick).
  expect('usage_covered_from' in j).toBe(true);
  // The whole point: dividing by nominal vCPU understates what a sellable vCPU costs.
  expect(j.cost.capacity_shape.cost_per_sellable_vcpu_hr)
    .toBeGreaterThan(j.cost.cost_per_vcpu_hour_usd);
});

dbTest('a CPU-hungry workload leaves CPU binding and nothing stranded', async () => {
  await reset();
  // 512 MB per vCPU demand against 1288 sellable ⇒ CPU runs out first.
  const h = await host(240, 386303);
  await demand(h, 4, 2048, 5);
  const s = await shape();
  expect(s.binding_resource).toBe('cpu');
  expect(s.sellable_cpu_frac).toBe(1);
  expect(s.stranded_cpu_pct).toBe(0);
});

dbTest('no demand sample ⇒ no claim (never divide by zero and invent a number)', async () => {
  await reset();
  await host(240, 386303);   // fleet exists, zero sandboxes in the window
  const s = await shape();
  expect(s.demand_sample_n).toBe(0);
  expect(s.sellable_cpu_frac).toBe(1);
  expect(s.stranded_cpu_pct).toBe(0);
  expect(Number.isFinite(s.cost_per_sellable_vcpu_hr)).toBe(true);
});

dbTest('the reserve ratio is part of the answer, not a footnote', async () => {
  await reset();
  const h = await host(240, 386303);
  await demand(h, 2, 4096, 3);
  const s = await shape();
  // sellable supply must be the RAW ratio scaled by the placement reserve —
  // offering RAM we refuse to place into would overstate what we can sell.
  expect(s.supply_mb_per_vcpu_sellable)
    .toBeCloseTo(s.supply_mb_per_vcpu_raw * s.ram_alloc_ratio, 2);
});

// 2026-11-09: demand comes from the compute that RAN in the window, not from the
// sandboxes CREATED in it. A long-lived sandbox (created last week, running now)
// is most of what the hosts carry; the old per-create average never saw it, and
// its query timed out for a 7-day window on prod.
dbTest('demand counts what ran in the window, even from a sandbox created before it', async () => {
  await reset();
  const h = await host(240, 386303);
  await demand(h, 2, 4096, 3);
  await pg!`UPDATE sandboxes SET created_at = now() - interval '10 days' WHERE id = ANY(${sbxIds})`;
  const s = await shape();
  expect(s.demand_mb_per_vcpu).toBeCloseTo(2048, 0);
  expect(s.demand_sample_n).toBe(6);   // 3 sandboxes × 2 vCPU × 1 hour
  expect(s.binding_resource).toBe('ram');
});
