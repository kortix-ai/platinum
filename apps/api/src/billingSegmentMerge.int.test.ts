// The cap-segment merge rewrites financial rows, so this suite is about what it
// must NOT change: every period total the enforcement and usage readers see,
// the all-time windowed total, and the segment invariants -- across a fixture
// built from the shapes prod holds (runs of uniform caps, genuinely
// non-uniform caps, gaps, month rollovers, price changes, the compact-read
// boundary, open segments) plus a randomized fleet.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { mergeCapSegmentsChunk } from './billingSegmentMerge';
import { getOrgPeriodUsage } from './billing';
import { usageWindow, usageMicros } from './usageSource';
import { db } from './db/client';
import { K, loadConfig } from './config';

const ACTOR = 'billingSegmentMerge.int';
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
const PREFIX = `sbx_merge_${process.pid}_${Date.now().toString(36)}_`;
let snapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];

// The compact-read boundary. Fixtures sit above it except the boundary case.
const C = Date.UTC(2026, 2, 10);
const T = Date.UTC(2026, 2, 20);           // most fixtures start here
const APR = Date.UTC(2026, 3, 1);
const MAR = Date.UTC(2026, 2, 1);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                        FROM app_config WHERE key = ${K.COMPACT_READ_FROM}` as any;
  // Written the way the cutover action writes it; setConfig refuses this key.
  await pg`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.COMPACT_READ_FROM}, to_jsonb(${new Date(C).toISOString()}::text), ${'cutover:' + ACTOR}, now())`;
  await loadConfig();
  ORG = await makeOrg(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM billing_usage_segments WHERE sandbox_id LIKE ${PREFIX + '%'}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key = ${K.COMPACT_READ_FROM}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

let version = 0;
type Seg = {
  sbx: string; kind?: 'compute' | 'storage'; fromMs: number; toMs: number; open?: boolean;
  billed?: number; settle?: number; reason?: string | null; price?: number; disk?: number;
};

/** One segment row, shaped like the writer's: ended_at = settled_through when closed. */
async function seg(s: Seg): Promise<void> {
  const kind = s.kind ?? 'storage';
  const billed = s.billed ?? Math.floor((s.toMs - s.fromMs) / 1000);
  const disk = s.disk ?? 10;
  const price = s.price ?? 110;
  const qty = billed * (kind === 'storage' ? disk : 2);
  // Fractional micros on purpose: totals are compared as numeric text, exactly.
  const micros = (qty * price / 3600).toFixed(6);
  const period = new Date(Date.UTC(new Date(s.toMs).getUTCFullYear(), new Date(s.toMs).getUTCMonth(), 1)).toISOString();
  const to = new Date(s.toMs).toISOString();
  await pg!`
    INSERT INTO billing_usage_segments
      (id, sandbox_id, org_id, user_id, started_at, ended_at, period_start, bill_state,
       cpu, ram_mb, disk_gb, cpu_price_micros, ram_price_micros, storage_price_micros,
       cpu_secs, ram_gib_secs, storage_gib_secs, accrued_micros, billed_secs,
       settle_count, settled_through, close_reason, segment_version)
    VALUES (${`seg_${PREFIX}${++version}`}, ${PREFIX + s.sbx}, ${ORG}, NULL,
            ${new Date(s.fromMs).toISOString()}::timestamptz,
            ${s.open ? null : to}::timestamptz, ${period}::timestamptz, ${kind},
            ${kind === 'compute' ? 2 : null}, ${kind === 'compute' ? 2048 : null}, ${kind === 'storage' ? disk : null},
            ${kind === 'compute' ? price : null}, ${kind === 'compute' ? 4 : null}, ${kind === 'storage' ? price : null},
            ${kind === 'compute' ? qty : 0}, ${kind === 'compute' ? qty : 0}, ${kind === 'storage' ? qty : 0},
            ${micros}::numeric, ${billed}, ${s.settle ?? 1}, ${to}::timestamptz,
            ${s.open ? null : (s.reason === undefined ? 'cap' : s.reason)}, ${version})`;
}

const MIN = 60_000;

/** A run of `n` back-to-back uniform cap rows of `len` ms starting at `from`; returns where it ends. */
async function caps(sbx: string, from: number, n: number, len: number, over: Partial<Seg> = {}): Promise<number> {
  let t = from;
  for (let i = 0; i < n; i++) { await seg({ sbx, fromMs: t, toMs: t + len, ...over }); t += len; }
  return t;
}

async function rows(sbx: string) {
  return await pg!`SELECT started_at::text AS s, ended_at::text AS e, close_reason AS r,
                          settle_count::int AS n, billed_secs::int AS b
                     FROM billing_usage_segments WHERE sandbox_id = ${PREFIX + sbx}
                    ORDER BY bill_state, started_at` as any[];
}

/** What every reader that must not move reads. */
async function readers() {
  const periods: Record<string, unknown> = {};
  for (const p of [MAR, APR]) {
    const u = await getOrgPeriodUsage(ORG, p);
    // `rows` is the one field that is meant to change: it counts segments.
    const by = Object.fromEntries(Object.entries(u.by_event as Record<string, any>)
      .map(([k, v]) => [k, { units: v.units, micros: v.micros }]));
    periods[String(p)] = { total: u.total_micros, by };
  }
  // Rounded to accrued_micros' own scale: apportioning a uniform row divides
  // overlap by span in numeric, which moves the 20th significant digit.
  const [w] = await db.execute(sql`
    SELECT ROUND(SUM(${usageMicros()}), 6)::text AS micros, ROUND(SUM(quantity), 6)::text AS qty
      FROM ${usageWindow(Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 1))} usage_events
     WHERE org_id = ${ORG}`) as any[];
  const [t] = await pg!`
    SELECT SUM(accrued_micros)::text AS m, SUM(billed_secs)::text AS b, SUM(storage_gib_secs)::text AS g,
           SUM(cpu_secs)::text AS c, SUM(ram_gib_secs)::text AS r
      FROM billing_usage_segments WHERE sandbox_id LIKE ${PREFIX + '%'}`;
  const [inv] = await pg!`
    SELECT count(*) FILTER (WHERE ended_at IS NOT NULL AND ended_at <> settled_through)::int AS misaligned_close,
           count(*) FILTER (WHERE billed_secs > EXTRACT(EPOCH FROM (settled_through - started_at)))::int AS billed_over_span,
           count(*) FILTER (WHERE close_reason IS DISTINCT FROM 'cap'
               AND EXTRACT(EPOCH FROM (COALESCE(ended_at, settled_through) - started_at)) - billed_secs
                   > settle_count)::int AS nonuniform,
           count(*) FILTER (WHERE started_at < ${new Date(C).toISOString()}::timestamptz
               AND settled_through >= ${new Date(C).toISOString()}::timestamptz AND settle_count > 1)::int AS straddling
      FROM billing_usage_segments WHERE sandbox_id LIKE ${PREFIX + '%'}`;
  return { periods, window: { ...w }, totals: { ...t }, invariants: { ...inv } };
}

async function mergeAll(apply: boolean) {
  let after = PREFIX;
  const sum = { runs: 0, members: 0, deleted: 0 };
  for (;;) {
    const r = await mergeCapSegmentsChunk(pg!, { after, sandboxes: 3, apply });
    if (r.through == null || !r.through.startsWith(PREFIX)) break;
    sum.runs += r.runs; sum.members += r.members; sum.deleted += r.deleted;
    after = r.through;
  }
  return sum;
}

dbTest('merges contiguous uniform cap runs and leaves every total exactly where it was', async () => {
  // a: an ordinary segment closed cap_next, then a run of uniform caps, then the
  //    open segment that followed. The closed ones fold into one row.
  let t = T;
  await seg({ sbx: 'a', fromMs: t, toMs: t + 60 * MIN, settle: 60, reason: 'cap_next' }); t += 60 * MIN;
  t = await caps('a', t, 5, 16 * MIN);
  await seg({ sbx: 'a', fromMs: t, toMs: t + 5 * MIN, open: true, settle: 5 });
  // ...and its compute twin, folded separately.
  await caps('a', T, 4, 16 * MIN, { kind: 'compute' });

  // b: a genuinely non-uniform cap (900 s billed over 927 s) splits the run
  //    and is left alone.
  t = await caps('b', T, 3, 16 * MIN);
  await seg({ sbx: 'b', fromMs: t, toMs: t + 927_000, billed: 900 }); t += 927_000;
  t = await caps('b', t, 3, 16 * MIN);

  // c: a 3 s gap between caps is a real discontinuity.
  t = await caps('c', T, 2, 16 * MIN);
  await caps('c', t + 3000, 2, 16 * MIN);

  // d: a month rollover; e: a price change. Neither is merged across.
  t = await caps('d', APR - 48 * MIN, 3, 16 * MIN);
  await caps('d', t, 3, 16 * MIN);
  t = await caps('e', T, 2, 16 * MIN, { price: 110 });
  await caps('e', t, 2, 16 * MIN, { price: 90 });

  // f: across the compact-read boundary: below it, a straddler, above it.
  t = await caps('f', C - 48 * MIN, 2, 16 * MIN);
  await seg({ sbx: 'f', fromMs: t, toMs: t + 32 * MIN }); t += 32 * MIN;
  await caps('f', t, 2, 16 * MIN);

  // g: a 'gap'-closed row next to caps is a real boundary and stays.
  t = await caps('g', T, 2, 16 * MIN);
  await seg({ sbx: 'g', fromMs: t, toMs: t + 16 * MIN, reason: 'gap' }); t += 16 * MIN;
  await caps('g', t, 2, 16 * MIN);

  const before = await readers();
  expect(before.invariants).toEqual({ misaligned_close: 0, billed_over_span: 0, nonuniform: 0, straddling: 0 });

  // A dry run reports the work and writes nothing.
  const dry = await mergeAll(false);
  expect(dry.runs).toBeGreaterThan(0);
  expect(await readers()).toEqual(before);
  const aBefore = await rows('a');

  const done = await mergeAll(true);
  expect(done).toEqual(dry);
  expect(await readers()).toEqual(before);

  const a = await rows('a');
  expect(a).toHaveLength(3);                       // compute 1, storage closed 1 + open 1
  const aStorage = a.filter((r: any) => r.e !== null && r.n === 65);
  expect(aStorage).toHaveLength(1);
  expect(aStorage[0].r).toBe('cap_next');
  expect(a.filter((r: any) => r.e === null)).toEqual(aBefore.filter((r: any) => r.e === null));

  const b = await rows('b');
  expect(b.map((r: any) => r.r)).toEqual(['cap_next', 'cap', 'cap_next']);
  expect((await rows('c')).map((r: any) => r.r)).toEqual(['cap_next', 'cap_next']);
  expect((await rows('d'))).toHaveLength(2);
  expect((await rows('e'))).toHaveLength(2);
  // f: the two below fold, the straddler stays a single settlement, the two above fold.
  expect((await rows('f')).map((r: any) => r.n)).toEqual([2, 1, 2]);
  expect((await rows('g')).map((r: any) => r.r)).toEqual(['cap_next', 'gap', 'cap_next']);

  // Idempotent: nothing left to do.
  expect((await mergeAll(true)).runs).toBe(0);
});

dbTest('property: a randomized fleet merges with identical totals and no new invariant breaches', async () => {
  let seed = 0x5E6;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < 25; i++) {
    const sbx = `p${String(i).padStart(3, '0')}`;
    let t = T + Math.floor(rnd() * 5 * 86_400_000);
    for (let k = 0; k < 40; k++) {
      const r = rnd();
      const len = (900 + Math.floor(rnd() * 600)) * 1000 + Math.floor(rnd() * 900);
      if (r < 0.05) t += 1000 + Math.floor(rnd() * 5000);                      // gap
      const billed = Math.floor(len / 1000) - (r > 0.95 ? 30 : 0);            // a few non-uniform
      const reason = r < 0.75 ? 'cap' : r < 0.88 ? 'cap_next' : r < 0.94 ? 'period' : 'gap';
      await seg({ sbx, fromMs: t, toMs: t + len, billed, settle: reason === 'cap' ? 1 : 1 + Math.floor(rnd() * 5),
                  reason, price: r < 0.03 ? 90 : 110 });
      t += len;
    }
  }
  const before = await readers();
  const done = await mergeAll(true);
  expect(done.runs).toBeGreaterThan(0);
  expect(done.deleted).toBe(done.members - done.runs);
  const after = await readers();
  expect(after.periods).toEqual(before.periods);
  expect(after.window).toEqual(before.window);
  expect(after.totals).toEqual(before.totals);
  for (const k of Object.keys(before.invariants)) {
    expect((after.invariants as any)[k]).toBeLessThanOrEqual((before.invariants as any)[k]);
  }
});
