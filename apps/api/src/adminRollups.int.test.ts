// The admin rollups against a REAL Postgres: each one must answer what the raw
// read it replaces answered, on the same rows.
//
//   inference  counts and sums exact per org/model/status, failovers exact,
//              percentiles within the histogram's ±10%
//   usage      Σ over hour buckets = the apportioned window read (usageWindow),
//              raw events and a segment spanning several hours alike
//   op days    the stored day = the live percentile_cont read of that day
//   tick       forward to now, backward toward 30 days, idempotent, state saved
//
// Every row this file makes is removed in afterAll.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg, makeHost, makeSandbox, makeTemplate } from './test/factories';
import { db } from './db/client';
import { HOUR_MS, adminRollupTick, histQuantile, rebuildInference, rebuildOpDay, rebuildUsage, rollupCoverage, STATE_KEY, utcDay } from './adminRollups';
import { opLatencySeries } from './adminMetrics';
import { usageMicros, usageWindow } from './usageSource';
import { K, loadConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
const HOSTS: string[] = [];
const SBXS: string[] = [];
const TPLS: string[] = [];
const RUN = ulid().toLowerCase();
const H0 = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 5 * HOUR_MS;   // five whole hours ago
const at = (h: number, min: number) => new Date(H0 + h * HOUR_MS + min * 60_000);

beforeAll(async () => { if (DB_READY) pg = intPg(4); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE id LIKE ${'cmd_roll_' + RUN + '%'}`;
  await pg`DELETE FROM billing_usage_segments WHERE id LIKE ${'seg_roll_' + RUN + '%'}`;
  for (const s of SBXS) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  for (const t of TPLS) await pg`DELETE FROM templates WHERE id = ${t}`;
  for (const o of ORGS) {
    await pg`DELETE FROM admin_usage_hourly WHERE org_id = ${o}`;
    await pg`DELETE FROM admin_inference_hourly WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  for (const h of HOSTS) await pg`DELETE FROM hosts WHERE id = ${h}`;
  await pg.end();
});
async function org(): Promise<string> { const id = await makeOrg(pg!); ORGS.push(id); return id; }

dbTest('inference: the rollup answers what the raw rows answer', async () => {
  const a = await org(), b = await org();
  let k = 0;
  const ins = async (o: string, ts: Date, over: Record<string, unknown>) => {
    const r = { model: 'glm-5.3-flash', status: 'served', http: 200, upstream: 'morph' as string | null, attempts: 1,
      trail: [{ upstream: 'morph', outcome: 'served' }] as unknown[], ttft: 900, total: 2000, err: null as string | null,
      in: 100, cached: 50, out: 20, charge: 3.5, cost: 2.25, ...over };
    await pg!`INSERT INTO inference_requests (id, ts, org_id, model, stream, status, http_status, upstream, attempts, trail,
                ttft_ms, total_ms, input_tokens, cached_input_tokens, output_tokens, charge_micros, upstream_cost_micros, error_class)
              VALUES (${`ir_roll_${RUN}_${k++}`}, ${ts}, ${o}, ${r.model}, false, ${r.status}, ${r.http}, ${r.upstream}, ${r.attempts},
                      ${pg!.json(r.trail as any)}, ${r.ttft}, ${r.total}, ${r.in}, ${r.cached}, ${r.out}, ${r.charge}, ${r.cost}, ${r.err})`;
  };
  // 300 served requests over three hours, a long-tailed latency, two models and orgs.
  for (let i = 0; i < 300; i++) {
    const ttft = Math.round(200 * Math.exp((((i * 7919) % 300) / 300) * 3));
    await ins(i % 3 ? a : b, at(i % 3, (i * 7) % 60), {
      model: i % 2 ? 'glm-5.3-flash' : 'deepseek-v4.1-flash', ttft, total: ttft * 3,
      attempts: i % 25 === 0 ? 2 : 1,
      trail: i % 25 === 0 ? [{ upstream: 'zen', outcome: 'header_timeout' }, { upstream: 'morph', outcome: 'served' }] : [{ upstream: 'morph', outcome: 'served' }],
    });
  }
  // The breaker's skips ride along a served FIRST attempt (attempts = 1); they are
  // failovers the panel must count (v1 of the rollup dropped them).
  for (let i = 0; i < 5; i++) {
    await ins(b, at(2, 30 + i), { attempts: 1, trail: [{ upstream: 'zen', outcome: 'skipped_open' }, { upstream: 'morph', outcome: 'served' }] });
  }
  for (let i = 0; i < 7; i++) {
    await ins(a, at(1, i), { status: 'failed', http: 429, upstream: null, attempts: 2, ttft: null, total: 9, err: 'rate_limited',
      charge: 0, cost: 0, trail: [{ upstream: 'morph', outcome: 'status', status: 429 }, { upstream: 'zen', outcome: 'status', status: 429 }] });
  }
  const from = H0, to = H0 + 3 * HOUR_MS;
  await rebuildInference(db, from, to);
  // Idempotent: a second rebuild of the same hours changes nothing.
  await rebuildInference(db, from, to);

  const raw = await pg!`
    SELECT org_id, model, status, count(*)::int AS n, sum(input_tokens)::float8 AS inp, sum(charge_micros)::float8 AS ch,
           sum(upstream_cost_micros)::float8 AS co, count(*) FILTER (WHERE status = 'served' AND attempts > 1)::int AS fo
      FROM inference_requests WHERE org_id IN (${a}, ${b}) AND ts >= ${new Date(from)} AND ts < ${new Date(to)}
     GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
  const roll = await pg!`
    SELECT org_id, model, status, sum(requests)::int AS n, sum(input_tokens)::float8 AS inp, sum(charge_micros)::float8 AS ch,
           sum(upstream_cost_micros)::float8 AS co, sum(failed_over)::int AS fo
      FROM admin_inference_hourly WHERE org_id IN (${a}, ${b}) AND bucket >= ${new Date(from)} AND bucket < ${new Date(to)}
     GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
  expect(roll.map((r) => ({ ...r }))).toEqual(raw.map((r) => ({ ...r })));

  // Percentiles: within the histogram's resolution of percentile_cont.
  for (const model of ['glm-5.3-flash', 'deepseek-v4.1-flash']) {
    const [exact] = await pg!`
      SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms) AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY ttft_ms) AS p95
        FROM inference_requests WHERE org_id IN (${a}, ${b}) AND model = ${model} AND status = 'served'`;
    const hrows = await pg!`
      SELECT u.i::int AS i, sum(u.v)::int AS n FROM admin_inference_hourly, unnest(ttft_hist) WITH ORDINALITY AS u(v, i)
       WHERE org_id IN (${a}, ${b}) AND model = ${model} AND status = 'served' GROUP BY 1`;
    const h = new Array(112).fill(0);
    for (const r of hrows) h[r.i - 1] += r.n;
    for (const [p, e] of [[0.5, Number(exact.p50)], [0.95, Number(exact.p95)]] as const) {
      expect(Math.abs(histQuantile(h, p)! - e) / e).toBeLessThan(0.1);
    }
  }

  // Failovers: every attempt that did not serve, on its own upstream, exact.
  const fRaw = await pg!`
    SELECT a->>'upstream' AS upstream, a->>'outcome' AS outcome, COALESCE(a->>'status', '') AS status, count(*)::int AS n
      FROM inference_requests, jsonb_array_elements(trail) a
     WHERE org_id IN (${a}, ${b}) AND a->>'outcome' <> 'served' GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
  expect(fRaw.length).toBeGreaterThan(0);
  const fRoll = await pg!`
    SELECT upstream, split_part(f.key, '|', 1) AS outcome, split_part(f.key, '|', 2) AS status, sum(f.value::int)::int AS n
      FROM admin_inference_upstream_hourly, jsonb_each_text(failovers) f
     WHERE bucket >= ${new Date(from)} AND bucket < ${new Date(to)} GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`;
  expect(fRaw.find((r) => r.upstream === 'zen' && r.outcome === 'skipped_open')?.n).toBe(5);
  // Other suites may write inference rows in these hours too: ours must be fully in the rollup.
  for (const r of fRaw) {
    const hit = fRoll.find((x) => x.upstream === r.upstream && x.outcome === r.outcome && x.status === r.status);
    expect(hit?.n ?? 0).toBeGreaterThanOrEqual(r.n);
  }
});

dbTest('usage: Σ of the hour buckets equals the apportioned window read, segments included', async () => {
  const o = await org();
  // The compact boundary moves only through the cutover action; a test writes the
  // row the way billingCutoverBoundary.int.test.ts does, then reloads config.
  const prev = await pg!`SELECT value FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.COMPACT_READ_FROM}, to_jsonb(${new Date(H0 - 48 * HOUR_MS).toISOString()}::text), 'cutover:rollup-test', now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await loadConfig();
  try {
    const ev = async (type: string, cls: string, qty: number, price: number, ts: Date) =>
      pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
          VALUES (${`be_roll_${RUN}_${ulid()}`}, ${o}, NULL, ${type}, ${cls}, ${qty}, ${price}, ${ts})`;
    await ev('inference.tokens', 'input_mtok', 2_000_000, 150000, at(0, 10));
    await ev('inference.tokens', 'output_mtok', 500_000, 500000, at(1, 20));
    await ev('sandbox.egress', 'egress_bytes', 3 * 1024 ** 3, 40000, at(2, 30));
    // A compute segment from 00:30 to 02:15 of the window: apportioned across three hours.
    const start = at(0, 30), end = at(2, 15), secs = (end.getTime() - start.getTime()) / 1000;
    await pg!`INSERT INTO billing_usage_segments
        (id, sandbox_id, org_id, started_at, ended_at, bill_state, cpu_price_micros, ram_price_micros,
         storage_price_micros, cpu_secs, ram_gib_secs, storage_gib_secs, accrued_micros, billed_secs,
         close_reason, segment_version, period_start, settled_through, settle_count)
      VALUES (${`seg_roll_${RUN}`}, ${`sbx_roll_${RUN}`}, ${o}, ${start}, ${end}, 'compute', 9, 3, 72,
              ${secs * 2}, ${secs * 4}, ${secs * 10}, ${Math.round(secs * (2 * 9 + 4 * 3) + (secs * 10 * 72) / 3600)}, ${secs},
              'stop', 1, ${new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1))}, ${end}, 1)`;
    const from = H0, to = H0 + 3 * HOUR_MS;
    await rebuildUsage(db, from, to);
    await rebuildUsage(db, from, to);
    const [roll] = await pg!`SELECT sum(micros)::float8 AS m, sum(quantity) FILTER (WHERE size_class = 'cpu')::float8 AS cpu,
                                    count(DISTINCT bucket)::int AS buckets
                               FROM admin_usage_hourly WHERE org_id = ${o}`;
    const [win] = (await db.execute(sql`
      SELECT sum(${usageMicros()})::float8 AS m, sum(quantity) FILTER (WHERE size_class = 'cpu')::float8 AS cpu
        FROM ${usageWindow(from, to)} usage_events WHERE org_id = ${o}`)) as any[];
    expect(roll.buckets).toBe(3);
    expect(Number(roll.cpu)).toBeCloseTo(secs * 2, 3);
    expect(Number(roll.m)).toBeCloseTo(Number(win.m), 3);
    expect(Number(roll.cpu)).toBeCloseTo(Number(win.cpu), 3);
  } finally {
    if (prev[0]) await pg!`UPDATE app_config SET value = ${pg!.json(prev[0].value)} WHERE key = ${K.COMPACT_READ_FROM}`;
    else await pg!`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
    await loadConfig();
  }
});

/** A day the test's rows all sit inside of and in the past of: today, unless it is under 15
 *  minutes old, then yesterday. In the first minutes after UTC midnight "now - 60 s" is
 *  yesterday and "today 00:01" is the future, so the rows missed the day the test read (the
 *  Dev deploy of c26d60b8e failed on this at 00:0x UTC, 2026-11-28). Read back with
 *  opLatencySeries(2), which also holds when midnight passes during the test. */
function rollDay(): { day: string; start: number; end: number } {
  const now = Date.now();
  const todayStart = Date.parse(`${utcDay(now)}T00:00:00Z`);
  const start = now - todayStart < 15 * 60_000 ? todayStart - 86_400_000 : todayStart;
  return { day: utcDay(start), start, end: Math.min(start + 86_400_000, now) };
}

dbTest('op days: the stored day equals the live percentile_cont read of that day', async () => {
  const host = await makeHost(pg!, { state: 'ready', region: 'eu-west' }); HOSTS.push(host);
  const { day: today, start, end } = rollDay();
  const t0 = start + 60_000;
  for (let i = 0; i < 40; i++) {
    const created = new Date(Math.min(t0 + i * 61_000, end - 60_000));
    const picked = new Date(created.getTime() + 20 + i);
    const finished = new Date(picked.getTime() + 100 + i * i);
    await pg!`INSERT INTO host_commands (id, host_id, op, payload, status, created_at, picked_at, finished_at)
              VALUES (${`cmd_roll_${RUN}_${i}`}, ${host}, ${'test.roll_' + RUN}, '{}'::jsonb, ${i % 10 === 9 ? 'failed' : 'done'},
                      ${created}, ${picked}, ${finished})`;
  }
  await rebuildOpDay(db, today, 'general');
  const live = (await opLatencySeries(2)).find((s) => s.op === 'test.roll_' + RUN)!;
  const [stored] = await pg!`SELECT * FROM admin_op_latency_daily WHERE day = ${today} AND op = ${'test.roll_' + RUN}`;
  const p = live.points.find((x) => x.day === today)!;
  expect(Number(stored.n)).toBe(p.n);
  expect(Number(stored.failed)).toBe(p.failed);
  // The live read rounds to whole ms; the stored day keeps the exact value.
  expect(Math.round(Number(stored.p99_ms))).toBe(p.p99Ms!);
  expect(Math.round(Number(stored.run_avg_ms))).toBe(p.runAvgMs!);
  expect(Math.round(Number(stored.queue_avg_ms))).toBe(p.queueAvgMs!);
  await pg!`DELETE FROM admin_op_latency_daily WHERE op = ${'test.roll_' + RUN}`;
});

dbTest('op days: dedicated-pool sandboxes and hosts are left out exactly as the live read leaves them out', async () => {
  const o = await org();
  const general = await makeHost(pg!, { state: 'ready', region: 'eu-west' }); HOSTS.push(general);
  const dedHost = await makeHost(pg!, { state: 'ready', region: 'eu-west' }); HOSTS.push(dedHost);
  await pg!`UPDATE hosts SET pool = 'fast' WHERE id = ${dedHost}`;
  const tpl = await makeTemplate(pg!); TPLS.push(tpl);
  const genSbx = await makeSandbox(pg!, { orgId: o, templateId: tpl, hostId: general }); SBXS.push(genSbx);
  // Asked for a dedicated pool and spilled onto a general host: still left out.
  const dedSbx = await makeSandbox(pg!, { orgId: o, templateId: tpl, hostId: general }); SBXS.push(dedSbx);
  await pg!`UPDATE sandboxes SET pool = 'fast' WHERE id = ${dedSbx}`;

  const op = 'test.ded_' + RUN;
  const { day: today, start, end } = rollDay();
  const base = Math.max(start + 60_000, end - 30 * 60_000);
  // 6 on a general sandbox, 3 on the dedicated sandbox, 2 on the dedicated host, 1 with no sandbox.
  const rows: [string | null, string][] = [
    ...Array.from({ length: 6 }, (): [string, string] => [genSbx, general]),
    ...Array.from({ length: 3 }, (): [string, string] => [dedSbx, general]),
    ...Array.from({ length: 2 }, (): [null, string] => [null, dedHost]),
    [null, general],
  ];
  for (const [i, [sbx, host]] of rows.entries()) {
    const created = new Date(Math.min(base + i * 1000, end - 5_000));
    await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at, finished_at)
              VALUES (${`cmd_roll_${RUN}_ded_${i}`}, ${host}, ${sbx}, ${op}, '{}'::jsonb, 'done',
                      ${created}, ${new Date(created.getTime() + 10)}, ${new Date(created.getTime() + 50 + i)})`;
  }
  await rebuildOpDay(db, today, 'general');
  const live = (await opLatencySeries(2)).find((s) => s.op === op)!.points.find((x) => x.day === today)!;
  const [stored] = await pg!`SELECT * FROM admin_op_latency_daily WHERE day = ${today} AND op = ${op}`;
  expect(Number(stored.excluded)).toBe(5);
  expect(Number(stored.n)).toBe(7);
  expect(Number(stored.excluded)).toBe(live.excluded);
  expect(Number(stored.n)).toBe(live.n);
  expect(Math.round(Number(stored.avg_ms))).toBe(live.avgMs!);
  await pg!`DELETE FROM admin_op_latency_daily WHERE op = ${op}`;
});

dbTest('the tick covers now, walks back toward 30 days, and saves where it is', async () => {
  const prev = await pg!`SELECT value FROM region_state WHERE key = ${STATE_KEY}`;
  try {
    await pg!`DELETE FROM region_state WHERE key = ${STATE_KEY}`;
    const now = Date.now();
    const st = await adminRollupTick(db, now, { generalPool: 'general' });
    expect(st).not.toBeNull();
    expect(Date.parse(st!.inference!.to)).toBe(now);
    expect(Date.parse(st!.usage!.to)).toBe(now);
    // The backward fill has started (an empty test database fills fast).
    expect(Date.parse(st!.inference!.from)).toBeLessThan(Math.floor(now / HOUR_MS) * HOUR_MS - 2 * HOUR_MS);
    const [saved] = await pg!`SELECT value FROM region_state WHERE key = ${STATE_KEY}`;
    expect(saved.value.inference.to).toBe(st!.inference!.to);
    // A second tick moves the forward edge and never loses covered history.
    const st2 = await adminRollupTick(db, now + 60_000, { generalPool: 'general' });
    expect(Date.parse(st2!.inference!.to)).toBe(now + 60_000);
    expect(Date.parse(st2!.inference!.from)).toBeLessThanOrEqual(Date.parse(st!.inference!.from));
    expect(st2!.op_days!.length).toBeGreaterThan(0);
  } finally {
    await pg!`DELETE FROM region_state WHERE key = ${STATE_KEY}`;
    if (prev[0]) await pg!`INSERT INTO region_state (key, value) VALUES (${STATE_KEY}, ${pg!.json(prev[0].value)})`;
  }
}, 120_000);

dbTest('coverage honours a hand-set floor until the tick folds it into from', async () => {
  const prev = await pg!`SELECT value FROM region_state WHERE key = ${STATE_KEY}`;
  try {
    const st = (floor?: string) => ({ usage: { from: '2026-10-10T00:00:00.000Z', to: '2026-11-09T12:59:40.161Z' }, ...(floor ? { usage_floor: floor } : {}) });
    await pg!`INSERT INTO region_state (key, value) VALUES (${STATE_KEY}, ${pg!.json(st('2026-10-28T18:00:00.000Z') as any)})
              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    expect(new Date((await rollupCoverage(db, 'usage'))!.from).toISOString()).toBe('2026-10-28T18:00:00.000Z');
    await pg!`UPDATE region_state SET value = ${pg!.json(st() as any)} WHERE key = ${STATE_KEY}`;
    expect(new Date((await rollupCoverage(db, 'usage'))!.from).toISOString()).toBe('2026-10-10T00:00:00.000Z');
    expect(await rollupCoverage(db, 'inference')).toBeNull();
  } finally {
    await pg!`DELETE FROM region_state WHERE key = ${STATE_KEY}`;
    if (prev[0]) await pg!`INSERT INTO region_state (key, value) VALUES (${STATE_KEY}, ${pg!.json(prev[0].value)})`;
  }
});
