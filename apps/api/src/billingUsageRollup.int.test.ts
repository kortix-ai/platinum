// GET /v1/billing/usage reads the whole settled hours from the hourly usage
// rollup and only the edges raw (billing.ts getOrgUsageFromRollup). It must
// answer what the raw read (getOrgUsage) answers on the same rows.
//
// Prod 2026-11-19: org …KSF's 46,795 raw inference rows in 30 days made every
// dashboard load 10-18 s; the rollup already holds them per hour.
//
// Real Postgres. Every row this file makes is removed in afterAll.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg, makeTemplate, makeSandbox } from './test/factories';
import { db } from './db/client';
import { HOUR_MS, rebuildUsage, STATE_KEY } from './adminRollups';
import { getOrgUsage, getOrgUsageFromRollup, getOrgUsageSeries, countSandboxesCreated, USAGE_ROLLUP_SETTLE_MS } from './billing';
import { K, loadConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
const RUN = ulid().toLowerCase();
const NOW = Date.now();
const H0 = Math.floor(NOW / HOUR_MS) * HOUR_MS - 12 * HOUR_MS;   // twelve whole hours ago
const at = (h: number, min: number) => new Date(H0 + h * HOUR_MS + min * 60_000);
let savedState: unknown = undefined;
let savedCompact: unknown = undefined;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  savedState = (await pg`SELECT value FROM region_state WHERE key = ${STATE_KEY}`)[0]?.value;
  savedCompact = (await pg`SELECT value FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`)[0]?.value;
  // Segments are read only from the compact boundary on; set it before the window, as
  // adminRollups.int.test.ts does.
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.COMPACT_READ_FROM}, to_jsonb(${new Date(H0 - 48 * HOUR_MS).toISOString()}::text), 'cutover:usage-rollup-test', now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await loadConfig();
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM billing_usage_segments WHERE id LIKE ${'seg_ur_' + RUN + '%'}`;
  for (const o of ORGS) {
    await pg`DELETE FROM admin_usage_hourly WHERE org_id = ${o}`;
    await pg`DELETE FROM billing_events WHERE org_id = ${o}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  if (savedState === undefined) await pg`DELETE FROM region_state WHERE key = ${STATE_KEY}`;
  else await pg`UPDATE region_state SET value = ${pg.json(savedState as any)} WHERE key = ${STATE_KEY}`;
  if (savedCompact === undefined) await pg`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
  else await pg`UPDATE app_config SET value = ${pg.json(savedCompact as any)} WHERE key = ${K.COMPACT_READ_FROM}`;
  await loadConfig();
  await pg.end();
});

/** The rollup's coverage as adminRollupTick records it. */
async function coverage(fromMs: number, toMs: number) {
  const value = { usage: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() } };
  await pg!`INSERT INTO region_state (key, value, updated_by) VALUES (${STATE_KEY}, ${pg!.json(value)}, 'usage-rollup-test')
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

/** An org with usage on every part of the window: before `since`, the partial first hour, whole hours, and the unsettled tail. */
async function orgWithUsage(): Promise<string> {
  const o = await makeOrg(pg!);
  ORGS.push(o);
  const ev = (type: string, cls: string, qty: number, price: number, ts: Date) =>
    pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
        VALUES (${`be_ur_${RUN}_${ulid()}`}, ${o}, NULL, ${type}, ${cls}, ${qty}, ${price}, ${ts})`;
  await ev('inference.tokens', 'input_mtok', 7_000_000, 150000, at(0, 5));      // before since (00:20): not counted
  await ev('inference.tokens', 'input_mtok', 2_000_000, 150000, at(0, 40));     // the partial first hour
  for (let h = 1; h <= 11; h++) {
    await ev('inference.tokens', 'input_mtok', 1_000_000 + h * 1000, 150000, at(h, 10));
    await ev('inference.tokens', 'output_mtok', 250_000 + h, 500000, at(h, 35));
  }
  await ev('sandbox.egress', 'egress_bytes', 3 * 1024 ** 3, 40000, at(4, 30));
  await ev('sandbox.create', 'small', 1, 0, at(6, 1));
  await ev('inference.tokens', 'output_mtok', 900_000, 500000, new Date(NOW - 30 * 60_000));   // the unsettled tail
  // A compute segment from 02:30 to 09:15, apportioned across eight hours.
  const start = at(2, 30), end = at(9, 15), secs = (end.getTime() - start.getTime()) / 1000;
  await pg!`INSERT INTO billing_usage_segments
      (id, sandbox_id, org_id, started_at, ended_at, bill_state, cpu_price_micros, ram_price_micros,
       storage_price_micros, cpu_secs, ram_gib_secs, storage_gib_secs, accrued_micros, billed_secs,
       close_reason, segment_version, period_start, settled_through, settle_count)
    VALUES (${`seg_ur_${RUN}_${o.slice(-6)}`}, ${`sbx_ur_${RUN}_${o.slice(-6)}`}, ${o}, ${start}, ${end}, 'compute', 9, 3, 72,
            ${secs * 2}, ${secs * 4}, ${secs * 10}, ${Math.round(secs * (2 * 9 + 4 * 3) + (secs * 10 * 72) / 3600)}, ${secs},
            'stop', 1, ${new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1))}, ${end}, 1)`;
  return o;
}

/** Same keys, same units and micros (the rollup stores float8 sums), same total. */
function expectSameUsage(got: any, want: any) {
  expect(Object.keys(got.by_event).sort()).toEqual(Object.keys(want.by_event).sort());
  for (const [k, w] of Object.entries<any>(want.by_event)) {
    expect(got.by_event[k].units).toBeCloseTo(w.units, 3);
    expect(got.by_event[k].micros).toBeCloseTo(w.micros, 3);
  }
  expect(got.total_micros).toBeCloseTo(want.total_micros, 3);
  expect(got.since).toBe(want.since);
}

dbTest('the rollup-backed read answers what the raw read answers: edges raw, settled hours rolled up', async () => {
  const o = await orgWithUsage();
  await rebuildUsage(db, H0, Math.floor(NOW / HOUR_MS) * HOUR_MS);
  await coverage(H0, NOW);
  const since = at(0, 20).getTime();
  const raw = await getOrgUsage(o, since, db);
  const fast = await getOrgUsageFromRollup(o, since, db, NOW);
  // It took the rollup path: hours 01:00 up to three hours before now.
  expect(fast.rollup).toEqual({ from: at(1, 0).toISOString(),
                                to: new Date(Math.floor(NOW / HOUR_MS) * HOUR_MS - USAGE_ROLLUP_SETTLE_MS).toISOString() });
  expectSameUsage(fast, raw);
  // The usage before `since` is not in either.
  expect(raw.by_event['inference.tokens/input_mtok'].units).toBeLessThan(7_000_000 + 2_000_000 + 11 * 1_011_000);
  // Records read raw: only the two edges' rows (the partial hour and the tail), never more than the raw read.
  const rawRows = Object.values<any>(raw.by_event).reduce((a, e) => a + e.rows, 0);
  const fastRows = Object.values<any>(fast.by_event).reduce((a, e) => a + e.rows, 0);
  expect(fastRows).toBeLessThan(rawRows);
}, 60_000);

dbTest('rollup coverage that starts after `since` reads the uncovered head raw, same answer', async () => {
  const o = await orgWithUsage();
  await rebuildUsage(db, H0, Math.floor(NOW / HOUR_MS) * HOUR_MS);
  await coverage(at(3, 0).getTime(), NOW);   // the first three hours were never rolled up (pruned, or not backfilled)
  const since = at(0, 20).getTime();
  const fast = await getOrgUsageFromRollup(o, since, db, NOW);
  expect(fast.rollup.from).toBe(at(3, 0).toISOString());
  expectSameUsage(fast, await getOrgUsage(o, since, db));
}, 60_000);

dbTest('without rollup coverage, or with too few settled hours, it is the raw read itself', async () => {
  const o = await orgWithUsage();
  await pg!`DELETE FROM region_state WHERE key = ${STATE_KEY}`;
  const since = at(0, 20).getTime();
  const none = await getOrgUsageFromRollup(o, since, db, NOW);
  expect(none.rollup).toBeUndefined();
  expectSameUsage(none, await getOrgUsage(o, since, db));
  // Coverage of only the last few hours: under six settled hours, so raw.
  await coverage(NOW - 5 * HOUR_MS, NOW);
  const short = await getOrgUsageFromRollup(o, NOW - 8 * HOUR_MS, db, NOW);
  expect(short.rollup).toBeUndefined();
}, 60_000);

dbTest('the usage chart series reads settled hours from the rollup and answers what the raw series answers', async () => {
  const o = await orgWithUsage();
  await rebuildUsage(db, H0, Math.floor(NOW / HOUR_MS) * HOUR_MS);
  const since = at(0, 20).getTime();
  for (const step of ['hour', 'day'] as const) {
    await pg!`DELETE FROM region_state WHERE key = ${STATE_KEY}`;
    const raw = await getOrgUsageSeries(o, since, step, db);
    await coverage(H0, NOW);
    const fast = await getOrgUsageSeries(o, since, step, db);
    expect(fast.points.map((p: any) => p.bucket)).toEqual(raw.points.map((p: any) => p.bucket));
    raw.points.forEach((w: any, i: number) => {
      const g = fast.points[i];
      expect(g.cpu_seconds).toBeCloseTo(w.cpu_seconds, 3);
      expect(g.ram_gib_seconds).toBeCloseTo(w.ram_gib_seconds, 1);
      expect(g.requests).toBeCloseTo(w.requests, 3);
      expect(g.cost_usd).toBeCloseTo(w.cost_usd, 4);
    });
    expect(raw.points.reduce((a: number, p: any) => a + p.cost_usd, 0)).toBeGreaterThan(0);
  }
}, 60_000);

dbTest('the usage chart has the GPU-seconds, priced or not, from raw edges and rollup hours; an hour built before the column has none', async () => {
  const o = await makeOrg(pg!);
  ORGS.push(o);
  let n = 0;
  const minute = (from: Date, gpus: number, price: number | null) => pg!`
    INSERT INTO billing_usage_segments (id, sandbox_id, org_id, started_at, ended_at, bill_state, cpu_price_micros, ram_price_micros, cpu_secs, ram_gib_secs,
      accrued_micros, billed_secs, close_reason, segment_version, period_start, settled_through, settle_count, gpus, gpu_price_micros)
    VALUES (${`seg_ur_${RUN}_g${n}`}, ${`sbx_ur_${RUN}_g${n++}`}, ${o}, ${from}, ${new Date(from.getTime() + 60_000)}, 'compute', 9, 3, 60, 0,
      ${60 * 9 + gpus * (price ?? 0) / 60}, 60, 'stop', 1, ${new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1))}, ${new Date(from.getTime() + 60_000)}, 1, ${gpus}, ${price})`;
  await minute(at(0, 40), 2, null);                 // a raw edge
  await minute(at(2, 10), 1, null);                 // rollup hours
  await minute(at(2, 20), 8, 3_600_000);
  await minute(at(3, 10), 0, null);
  await minute(new Date(NOW - 120_000), 1, 3_600_000);
  await rebuildUsage(db, H0, Math.floor(NOW / HOUR_MS) * HOUR_MS);
  await coverage(H0, NOW);
  const since = at(0, 20).getTime();
  const of = async (step: 'hour' | 'day') => (await getOrgUsageSeries(o, since, step, db)).points as any[];
  const hour = (points: any[], h: number) => points.find((p) => p.bucket === at(h, 0).toISOString());

  const hours = await of('hour');
  expect([0, 2, 3].map((h) => [hour(hours, h).gpu_seconds, hour(hours, h).gpu_hours])).toEqual([[120, 0.0333], [540, 0.15], [0, 0]]);
  expect(hours.reduce((sum, p) => sum + p.gpu_seconds, 0)).toBeCloseTo(720, 6);
  const days = await of('day');
  expect(days.reduce((sum, p) => sum + p.gpu_seconds, 0)).toBeCloseTo(720, 6);
  for (const p of days) expect(p.gpu_hours).toBeCloseTo(p.gpu_seconds / 3600, 4);

  // An hour the rollup built before the column: not known, neither 0 nor read raw, and so is the day it is in.
  await pg!`UPDATE admin_usage_hourly SET gpu_seconds = NULL WHERE org_id = ${o} AND bucket = ${at(3, 0)}`;
  const old = hour(await of('hour'), 3);
  expect([old.gpu_seconds, old.gpu_hours, old.cpu_seconds]).toEqual([null, null, 60]);
  const day = (await of('day')).find((p) => p.bucket.slice(0, 10) === at(3, 0).toISOString().slice(0, 10));
  expect([day.gpu_seconds, day.gpu_hours]).toEqual([null, null]);
}, 60_000);

dbTest('sandboxes created counts sandbox rows made in the window, deleted ones included', async () => {
  const o = await makeOrg(pg!);
  ORGS.push(o);
  const before = await countSandboxesCreated(o, NOW - HOUR_MS, db);
  expect(before).toBe(0);
  const tpl = await makeTemplate(pg!);
  const mk = async (created: Date, deleted: Date | null) => {
    const id = await makeSandbox(pg!, { orgId: o, templateId: tpl });
    await pg!`UPDATE sandboxes SET created_at = ${created}, deleted_at = ${deleted} WHERE id = ${id}`;
  };
  await mk(new Date(NOW - 10 * 60_000), null);
  await mk(new Date(NOW - 20 * 60_000), new Date(NOW - 5 * 60_000));
  await mk(new Date(NOW - 3 * HOUR_MS), null);   // before the window
  expect(await countSandboxesCreated(o, NOW - HOUR_MS, db)).toBe(2);
}, 60_000);
