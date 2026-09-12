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
import { pruneDelivered, retentionCutoffMs, type RetentionDeps } from './retention';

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
