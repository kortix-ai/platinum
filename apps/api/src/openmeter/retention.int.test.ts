// Retention: what it removes, what it refuses to remove, and what it leaves
// behind so that removing anything is safe.
//
// The dangerous version of this feature is a DELETE on age. It would be
// correct-looking, cheap, and would quietly do two harmful things: strand usage
// that was never delivered, and make every pruned period reconcile as a
// mismatch against its own history. Both are asserted against here.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { dbTest, DB_READY } from '../test/integration';
import { setConfig, resetConfig, K } from '../config';
import { buildUsageEvent } from './contract';
import { pruneDelivered, retentionCutoffMs, retentionLag, effectiveRetentionMs,
  type PruneLimits, type RetentionDeps } from './retention';

const DB = process.env.DATABASE_URL || '';
const RUN = DB_READY && !!DB;
const ID = Math.random().toString(36).slice(2, 8);
const ENV = 'rttest';
const org = (n: string) => `org_ret_${ID}_${n}`;

const NOW = Date.now();
const DAY = 24 * 3600_000;
/** The aggregator's window, as the rig deploys it. The floor derives from it. */
const DEDUP_MS = 768 * 3600_000;

let pg: ReturnType<typeof postgres>;
let ddb: ReturnType<typeof drizzle>;

const deps = (): RetentionDeps => ({
  db: { execute: (q: any) => ddb.execute(q) as any },
  now: () => NOW,
  dedupWindowMs: () => DEDUP_MS,
});

let seq = 0;
async function row(o: {
  orgId: string; state?: string; ageDays: number; quantity?: number; hourOffsetDays?: number;
}) {
  const n = seq++;
  const ref = `ref_${ID}_${n}`;
  const usageTs = new Date(Math.floor((NOW - (o.hourOffsetDays ?? o.ageDays) * DAY) / 3600_000) * 3600_000).toISOString();
  const qty = o.quantity ?? 3;
  const ev = buildUsageEvent({ meter: 'requests', orgId: o.orgId, sandboxId: 'sbx', userId: null,
    usageTs, quantity: qty, settlementRef: ref, settlementFrom: 0, settlementTo: qty, environment: ENV });
  const state = o.state ?? 'delivered';
  // An ISO STRING, not a Date. `drizzle(pg)` on this same client rewires how
  // that connection encodes parameters, and a Date then reaches postgres.js's
  // bind encoder as an object it refuses. Same trap as exporter.int.test.ts.
  const deliveredAt = state === 'delivered' ? new Date(NOW - o.ageDays * DAY).toISOString() : null;
  await pg`INSERT INTO billing_usage_outbox (id, schema_version, meter, org_id, sandbox_id, user_id,
      usage_ts, quantity, unit, settlement_ref, settlement_from, settlement_to, payload, state, delivered_at)
    VALUES (${ev.id}, 1, 'requests', ${o.orgId}, 'sbx', NULL, ${usageTs}::timestamptz, ${qty}, 'request',
      ${ref}, 0, ${qty}, ${JSON.stringify(ev)}::jsonb, ${state}, ${deliveredAt}::timestamptz)`;
  return { id: ev.id, usageTs, quantity: qty };
}

/** Many rows at once, for the tests that are about throughput rather than
 *  about which rows are eligible. One statement: 1,200 inserts one at a time is
 *  the test, not the subject of the test. */
async function bulk(orgId: string, n: number, ageDays: number) {
  const tag = `${ID}_${seq++}`;
  await pg`INSERT INTO billing_usage_outbox (id, schema_version, meter, org_id, sandbox_id, user_id,
      usage_ts, quantity, unit, settlement_ref, settlement_from, settlement_to, payload, state, delivered_at)
    SELECT 'ob_' || ${tag}::text || '_' || g, 1, 'requests', ${orgId}, 'sbx', NULL,
           date_trunc('hour', ${new Date(NOW - ageDays * DAY).toISOString()}::timestamptz), 1, 'request',
           'ref_' || ${tag}::text || '_' || g, 0, 1,
           jsonb_build_object('id', 'ob_' || ${tag}::text || '_' || g,
                              'data', jsonb_build_object('quantity', 1)),
           'delivered', ${new Date(NOW - ageDays * DAY).toISOString()}::timestamptz
      FROM generate_series(1, ${n}) g`;
}

const count = async (orgId: string, state?: string) => Number((await (state
  ? pg`SELECT count(*)::int AS n FROM billing_usage_outbox WHERE org_id = ${orgId} AND state = ${state}`
  : pg`SELECT count(*)::int AS n FROM billing_usage_outbox WHERE org_id = ${orgId}`))[0]!.n);
const rollupRows = (orgId: string) =>
  pg`SELECT * FROM billing_usage_export_rollup WHERE org_id = ${orgId} ORDER BY usage_ts`;

beforeAll(async () => { if (RUN) { pg = postgres(DB, { max: 3, onnotice() {} }); ddb = drizzle(pg); } });
beforeEach(async () => {
  if (!RUN) return;
  const like = `org_ret_${ID}%`;
  await pg`DELETE FROM billing_usage_outbox WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_usage_export_rollup WHERE org_id LIKE ${like}`;
});
afterAll(async () => {
  if (!RUN) return;
  const like = `org_ret_${ID}%`;
  await pg`DELETE FROM billing_usage_outbox WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_usage_export_rollup WHERE org_id LIKE ${like}`;
  await resetConfig(K.USAGE_EXPORT_RETENTION_DAYS, `retention.int:${ID}`).catch(() => {});
  await pg.end();
});

// ── the floor ──────────────────────────────────────────────────────────────

describe('retentionCutoffMs', () => {
  test('0 days disables retention entirely — the shipped default deletes nothing', async () => {
    await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 0, `retention.int:${ID}`);
    expect(retentionCutoffMs(deps(), 6 * 3600_000)).toBeNull();
  });

  test('a retention shorter than the deduplication window is raised to it, not honoured', async () => {
    // Inside that window a resend is still idempotent, so the row can still be
    // sent and still has to exist. An operator turning the knob down must not
    // be able to delete the evidence a double-count investigation needs.
    await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 1, `retention.int:${ID}`);
    const cutoff = retentionCutoffMs(deps(), 6 * 3600_000)!;
    expect(NOW - cutoff).toBeGreaterThanOrEqual(DEDUP_MS);
  });

  test('a retention longer than every floor is honoured as set', async () => {
    await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 400, `retention.int:${ID}`);
    const cutoff = retentionCutoffMs(deps(), 6 * 3600_000)!;
    expect(NOW - cutoff).toBe(400 * DAY);
  });
});

// ── what it removes ────────────────────────────────────────────────────────

dbTest('R1: an old delivered row is folded into the rollup and removed, in one statement', async () => {
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 40, `retention.int:${ID}`);
  const o = org('fold');
  const a = await row({ orgId: o, ageDays: 60, quantity: 4 });
  const b = await row({ orgId: o, ageDays: 60, quantity: 6, hourOffsetDays: 60 });

  const r = await pruneDelivered(deps(), 6 * 3600_000);
  expect(r.pruned).toBe(2);
  expect(await count(o)).toBe(0);

  const roll = await rollupRows(o);
  // Both rows land in the same usage hour, so the rollup is one row carrying
  // the sum -- the grain is the period, not the event.
  const total = roll.reduce((s: number, x: any) => s + Number(x.delivered_quantity), 0);
  const events = roll.reduce((s: number, x: any) => s + Number(x.delivered_events), 0);
  expect(total).toBe(a.quantity + b.quantity);
  expect(events).toBe(2);
});

dbTest('R2: pending, delivering and quarantined rows are never pruned, at any age', async () => {
  // The failure this forbids is silent usage loss: a pending row is usage that
  // has not been exported, and a quarantined row is the only record of what the
  // aggregator refused.
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 1, `retention.int:${ID}`);
  const o = org('keep');
  await row({ orgId: o, ageDays: 900, state: 'pending' });
  await row({ orgId: o, ageDays: 900, state: 'delivering' });
  await row({ orgId: o, ageDays: 900, state: 'quarantined' });
  await row({ orgId: o, ageDays: 900, state: 'delivered' });

  const r = await pruneDelivered(deps(), 6 * 3600_000);
  expect(r.pruned).toBe(1);
  expect(await count(o, 'pending')).toBe(1);
  expect(await count(o, 'delivering')).toBe(1);
  expect(await count(o, 'quarantined')).toBe(1);
  expect(await count(o, 'delivered')).toBe(0);
  // And nothing that was kept leaked into the rollup: the rollup is a record
  // of DELIVERIES, and a pending row has not been delivered.
  const roll = await rollupRows(o);
  expect(roll.reduce((s: number, x: any) => s + Number(x.delivered_events), 0)).toBe(1);
});

dbTest('R3: a row delivered long ago but belonging to a recent period is kept', async () => {
  // Late delivery of an old period is the easy case; this is the other one. A
  // row whose USAGE is recent still answers a question the reconciler is about
  // to ask, however long ago it happened to be delivered.
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 40, `retention.int:${ID}`);
  const o = org('recent-period');
  await row({ orgId: o, ageDays: 100, hourOffsetDays: 0 }); // delivered 100d ago, usage: now
  const r = await pruneDelivered(deps(), 6 * 3600_000);
  expect(r.pruned).toBe(0);
  expect(await count(o)).toBe(1);
});

dbTest('R4: a row inside retention is untouched, and a second run is a no-op', async () => {
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 40, `retention.int:${ID}`);
  const o = org('young');
  await row({ orgId: o, ageDays: 10 });
  expect((await pruneDelivered(deps(), 6 * 3600_000)).pruned).toBe(0);
  expect(await count(o)).toBe(1);
  expect((await pruneDelivered(deps(), 6 * 3600_000)).pruned).toBe(0);
});

dbTest('R5: the reconciler lookback is a floor on what may be pruned', async () => {
  // Even with retention set aggressively, an hour the sweep still re-checks
  // keeps its rows: a rollup answers "how much", but an id-level investigation
  // cannot be done against a sum.
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 40, `retention.int:${ID}`);
  const o = org('lookback');
  await row({ orgId: o, ageDays: 60, hourOffsetDays: 50 });
  // A lookback of 100 days pushes the cutoff back past this row's period.
  const r = await pruneDelivered(deps(), 100 * DAY);
  expect(r.pruned).toBe(0);
  expect(await count(o)).toBe(1);
});

dbTest('R6: pruning twice accumulates into the same rollup row rather than replacing it', async () => {
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 40, `retention.int:${ID}`);
  const o = org('accum');
  await row({ orgId: o, ageDays: 60, quantity: 5, hourOffsetDays: 60 });
  await pruneDelivered(deps(), 6 * 3600_000);
  await row({ orgId: o, ageDays: 61, quantity: 7, hourOffsetDays: 60 });
  await pruneDelivered(deps(), 6 * 3600_000);

  const roll = await rollupRows(o);
  expect(roll.length).toBe(1);
  expect(Number(roll[0]!.delivered_quantity)).toBe(12);
  expect(Number(roll[0]!.delivered_events)).toBe(2);
});


// ── how fast it removes what it is allowed to remove ───────────────────────
//
// Everything above asks what may be deleted. These ask how much of it actually
// is, per unit of wall clock, because that is a separate question with its own
// failure: a pruner whose ceiling is below the ingest rate reports a successful
// run every time and still loses ground for ever. The shipped version could
// remove at most 50,000 rows an hour -- 13.9/s against a measured settlement
// rate of 157.5/s -- and nothing in its output said so.

const limits = (o: Partial<PruneLimits> = {}): PruneLimits =>
  ({ batch: 50, budgetMs: 10_000, paceMs: 0, ...o });

dbTest('T1: a run that cannot finish reports drained=false instead of looking successful', async () => {
  // The distinction the old result type could not express. `pruned` is large
  // and non-zero in BOTH cases; only `drained` separates "removed everything
  // eligible" from "ran out of budget with history still behind the cutoff".
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 40, `retention.int:${ID}`);
  const o = org('budget');
  for (let i = 0; i < 12; i++) await row({ orgId: o, ageDays: 60 + i, hourOffsetDays: 60 + i });

  // One statement's worth of budget: the loop checks the clock BEFORE each
  // statement, so it issues one and then stops on the next check.
  let ticks = 0;
  const d: RetentionDeps = { ...deps(), elapsedMs: () => (ticks++ < 4 ? 0 : 1e9) };
  const r = await pruneDelivered(d, 6 * 3600_000, limits({ batch: 5, budgetMs: 1 }));
  expect(r.drained).toBe(false);
  expect(r.pruned).toBe(5);
  expect(await count(o)).toBe(7);

  // And the next run picks up exactly where it stopped: a budget is a pause,
  // never a skip.
  const rest = await pruneDelivered(deps(), 6 * 3600_000, limits({ batch: 5 }));
  expect(rest.drained).toBe(true);
  expect(rest.pruned).toBe(7);
  expect(await count(o)).toBe(0);
});

dbTest('T2: a run that finishes its eligible history reports drained=true', async () => {
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 40, `retention.int:${ID}`);
  const o = org('drain');
  for (let i = 0; i < 7; i++) await row({ orgId: o, ageDays: 60 + i, hourOffsetDays: 60 + i });
  const r = await pruneDelivered(deps(), 6 * 3600_000, limits({ batch: 3 }));
  expect(r.drained).toBe(true);
  expect(r.pruned).toBe(7);
  // 3 + 3 + 1: the short third statement is what ends the run.
  expect(r.batches).toBe(3);
});

dbTest('T3: the pause between statements is real, and it is BETWEEN them', async () => {
  // This is the only thing keeping a long catch-up from holding one slot of a
  // PT_DB_POOL_MAX=8 pool continuously. Inside a statement it would do nothing;
  // between statements the connection is back in the pool for the duration.
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 40, `retention.int:${ID}`);
  const o = org('pace');
  for (let i = 0; i < 6; i++) await row({ orgId: o, ageDays: 60 + i, hourOffsetDays: 60 + i });
  const naps: number[] = [];
  const d: RetentionDeps = { ...deps(), sleep: async (ms) => { naps.push(ms); } };
  const r = await pruneDelivered(d, 6 * 3600_000, limits({ batch: 2, paceMs: 25 }));
  expect(r.pruned).toBe(6);
  // Three full statements of two rows and a fourth that comes back empty, which
  // is how the loop learns it is done. A pause is paid between statements and
  // never after the one that ends the run.
  expect(r.batches).toBe(4);
  expect(naps).toEqual([25, 25, 25]);
});

dbTest('T4: statements that get slow shrink the batch instead of holding locks longer', async () => {
  // Under contention the answer is a shorter transaction, not a longer one. The
  // measured drain rate is flat from 1,000 to 10,000 rows a statement, so
  // halving the batch costs almost no throughput and halves the lock hold.
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 40, `retention.int:${ID}`);
  const o = org('slow');
  await bulk(o, 1_200, 60);
  // Every statement reads as having taken a second, which is over SLOW_BATCH_MS.
  let t = 0;
  const d: RetentionDeps = { ...deps(), elapsedMs: () => (t += 1000) };
  const r = await pruneDelivered(d, 6 * 3600_000, limits({ batch: 500, budgetMs: 600_000 }));
  expect(r.slowBatches).toBeGreaterThan(0);
  // 500 -> 250 -> 125 -> 100, the floor. Never below it: a batch small enough
  // to make no progress is worse than a slow one.
  expect(r.batchAtEnd).toBe(100);
  // Shrinking is not giving up: everything eligible still goes.
  expect(await count(o)).toBe(0);
  expect(r.drained).toBe(true);
});

dbTest('T5: the lag probe reports history behind the cutoff, and 0 when there is none', async () => {
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 40, `retention.int:${ID}`);
  const o = org('lag');
  await row({ orgId: o, ageDays: 100, hourOffsetDays: 100 });
  const behind = await retentionLag(deps(), 6 * 3600_000);
  expect(behind.enabled).toBe(true);
  // The row is 100 days old and the window in force is the 34-day floor
  // (the deduplication window plus its margin), so ~66 days sit behind it.
  expect(behind.lagSec).toBeGreaterThan(50 * 24 * 3600);
  expect(behind.oldestDeliveredAgeSec).toBeGreaterThan(99 * 24 * 3600);

  await pruneDelivered(deps(), 6 * 3600_000, limits());
  const after = await retentionLag(deps(), 6 * 3600_000);
  expect(after.lagSec).toBe(0);
});

dbTest('T6: with retention DISABLED the probe still reports the age of what nothing prunes', async () => {
  // The shipped default is 0 days, i.e. keep everything for ever. There is no
  // pruner to fail and no counter to climb, so the age of the oldest row is the
  // only evidence that an append-only table is growing. A gauge that appears
  // only once the feature is switched on cannot warn that it never was.
  await setConfig(K.USAGE_EXPORT_RETENTION_DAYS, 0, `retention.int:${ID}`);
  const o = org('off');
  await row({ orgId: o, ageDays: 200, hourOffsetDays: 200 });
  const lag = await retentionLag(deps(), 6 * 3600_000);
  expect(lag.enabled).toBe(false);
  expect(lag.lagSec).toBe(0);
  expect(lag.oldestDeliveredAgeSec).toBeGreaterThan(199 * 24 * 3600);
  // And it is still there afterwards.
  expect((await pruneDelivered(deps(), 6 * 3600_000, limits())).pruned).toBe(0);
  expect(await count(o)).toBe(1);
});

describe('effectiveRetentionMs', () => {
  test('is the one place the window is computed, floors included', () => {
    // The alert that pages when retention falls behind measures against this
    // same window. Two copies of it would let the page describe a cutoff that
    // nothing enforces.
    expect(effectiveRetentionMs({ days: 0, dedupWindowMs: DEDUP_MS, reconcileLookbackMs: 0 })).toBeNull();
    expect(effectiveRetentionMs({ days: 1, dedupWindowMs: DEDUP_MS, reconcileLookbackMs: 0 }))
      .toBe(DEDUP_MS + 2 * DAY);
    expect(effectiveRetentionMs({ days: 1, dedupWindowMs: 0, reconcileLookbackMs: 90 * DAY }))
      .toBe(90 * DAY);
    expect(effectiveRetentionMs({ days: 400, dedupWindowMs: DEDUP_MS, reconcileLookbackMs: 0 }))
      .toBe(400 * DAY);
  });
});
