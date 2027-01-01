// The per-sandbox spend views carry the residential proxy.
//
// A browser's managed proxy is billed per GiB on its sandbox (egressMetering.ts →
// sandbox.residential_proxy), and at $8/GiB it is most of what a proxied browser costs: on Dev
// 2026-12-05 a headful browser that pulled 30 MB billed $0.0116 of compute and $0.224 of proxy.
// GET /v1/billing/usage?group=sandbox (the dashboard's per-sandbox costs and CSV) and
// GET /v1/sandboxes/:id/usage summed only sandbox.uptime and sandbox.requests, so that browser
// read $0.0117. The charge itself was right; the per-sandbox views left it out.
import { afterAll, expect } from 'bun:test';
import { getOrgUsage, getOrgUsageBySandbox, getSandboxUsage } from './billing';
import { db } from './db/client';
import { recordCharge } from './meterCharge';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

const pg = DB_READY ? intPg() : null;
const made: string[] = [];
afterAll(async () => { for (const org of made) await cleanupOrg(pg!, org); await pg?.end(); });

const RESI_PRICE = 8_000_000; // µ$ per GiB, pricing.residential_proxy_gib_micros' default
const BYTES = 30_114_701;     // what browser B moved on Dev
const RESI_MICROS = 224_372;  // round(BYTES * RESI_PRICE / 2^30), the event's amount_micros

/** One residential settlement, through the meter's own writer (egressMetering.ts settleEgressRowTx). */
async function residentialCharge(org: string, sandboxId: string, bytes: number) {
  await db.transaction((tx) => recordCharge(tx, {
    key: `residential:${sandboxId}:test:0:${bytes}`, meter: 'residential_proxy', kind: 'residential_proxy',
    orgId: org, userId: null, sandboxId, eventType: 'sandbox.residential_proxy', sizeClass: 'residential_bytes',
    quantity: bytes, unitPriceMicros: RESI_PRICE, ts: new Date(),
  }, { enforced: false, accumulators: false }));
}

/** 483 s of a 2 vCPU / 2 GiB box as raw sampler rows: 11,592 µ$. */
async function computeRows(org: string, sandboxId: string) {
  const ts = new Date().toISOString();
  await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts) VALUES
    (${`bill_t_cpu_${sandboxId}`}, ${org}, ${sandboxId}, 'sandbox.uptime', 'cpu', 966, 9, ${ts}::timestamptz),
    (${`bill_t_ram_${sandboxId}`}, ${org}, ${sandboxId}, 'sandbox.uptime', 'ram_gib', 966, 3, ${ts}::timestamptz)`;
}

dbTest('a browser sandbox\'s residential proxy is in its per-sandbox spend, at the price it was billed', async () => {
  const org = await makeOrg(pg!); made.push(org);
  const proxied = `sbx_resi_view_a_${process.pid}`;
  const computeOnly = `sbx_resi_view_b_${process.pid}`;
  await computeRows(org, proxied);
  await residentialCharge(org, proxied, BYTES);
  // A busier box with no proxy: more compute, far less spend.
  await computeRows(org, computeOnly);
  await pg!`UPDATE billing_events SET quantity = quantity * 2 WHERE sandbox_id = ${computeOnly}`;
  const since = Date.now() - 3_600_000;

  // The org total already counted it; the per-sandbox views must add up to the same money.
  const total = await getOrgUsage(org, since);
  expect(total.by_event['sandbox.residential_proxy/residential_bytes']).toMatchObject({ units: BYTES });

  const one = await getSandboxUsage(org, proxied, since);
  expect(one.residential_bytes).toBe(BYTES);
  expect(Math.round(one.cost_breakdown_usd.residential * 1e6)).toBe(RESI_MICROS);
  expect(Math.round(one.cost_usd * 1e6)).toBe(11_592 + RESI_MICROS);

  const by = await getOrgUsageBySandbox(org, since);
  expect(by.by_sandbox.map((r: any) => r.sandbox_id)).toEqual([proxied, computeOnly]);
  expect(by.by_sandbox[0]).toMatchObject({ sandbox_id: proxied, residential_bytes: BYTES, cpu_seconds: 966 });
  expect(Math.round(by.by_sandbox[0].cost_usd * 1e6)).toBe(11_592 + RESI_MICROS);
  expect(by.by_sandbox[1]).toMatchObject({ sandbox_id: computeOnly, residential_bytes: 0, cpu_seconds: 1932 });
  expect(Math.round(by.by_sandbox[1].cost_usd * 1e6)).toBe(2 * 11_592);
  // Per-sandbox spend adds up to the org's total for these meters.
  const perSandbox = by.by_sandbox.reduce((n: number, r: any) => n + Math.round(r.cost_usd * 1e6), 0);
  expect(perSandbox).toBe(Math.round(total.total_micros));
});

dbTest('a sandbox whose only spend is the residential proxy is listed', async () => {
  const org = await makeOrg(pg!); made.push(org);
  const sbx = `sbx_resi_view_only_${process.pid}`;
  await residentialCharge(org, sbx, 1_066_569);
  const since = Date.now() - 3_600_000;
  const by = await getOrgUsageBySandbox(org, since);
  expect(by.by_sandbox).toHaveLength(1);
  expect(by.by_sandbox[0]).toMatchObject({ sandbox_id: sbx, residential_bytes: 1_066_569, cpu_seconds: 0 });
  expect(Math.round(by.by_sandbox[0].cost_usd * 1e6)).toBe(7_947);
  const one = await getSandboxUsage(org, sbx, since);
  expect(Math.round(one.cost_usd * 1e6)).toBe(7_947);
});
