// Reconciliation is the only thing that turns "we sent it" into "they agree".
// These tests exist mostly to prove it REFUSES to say match when it does not
// actually know, which is the failure mode that would make the whole
// integration lie.

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { dbTest, DB_READY } from '../test/integration';
import { buildUsageEvent } from './contract';
import { reconcilePeriod, reconcileAll, sumWindows, periodIsSettled,
  type ReconcileDeps, type RemoteReader } from './reconcile';

const DB = process.env.DATABASE_URL || '';
const RUN = DB_READY && !!DB;
const ID = Math.random().toString(36).slice(2, 8);
const ENV = 'rtest';
const P0 = '2026-05-01T00:00:00.000Z';
const P1 = '2026-06-01T00:00:00.000Z';
const HOUR = '2026-05-10T09:00:00.000Z';
const org = (n: string) => `org_rec_${ID}_${n}`;

let pg: ReturnType<typeof postgres>;
let ddb: ReturnType<typeof drizzle>;
let remoteRows: Array<{ windowStart: string; value: number }> = [];
let deps: ReconcileDeps;

const remote: RemoteReader = async () => remoteRows;

function mkDeps(now = Date.parse('2026-07-01T00:00:00.000Z')): ReconcileDeps {
  return {
    db: { execute: (q: any) => ddb.execute(q) as any },
    remote, meterSlug: () => 'platinum_requests_v1', environment: ENV, now: () => now,
  };
}
async function outbox(orgId: string, ref: string, from: number, to: number, state = 'delivered', hour = HOUR) {
  const ev = buildUsageEvent({ meter: 'requests', orgId, sandboxId: 'sbx', userId: null, usageTs: hour,
    quantity: to - from, settlementRef: ref, settlementFrom: from, settlementTo: to, environment: ENV });
  await pg`INSERT INTO billing_usage_outbox (id, schema_version, meter, org_id, sandbox_id, user_id,
      usage_ts, quantity, unit, settlement_ref, settlement_from, settlement_to, payload, state)
    VALUES (${ev.id}, 1, 'requests', ${orgId}, 'sbx', NULL, ${hour}::timestamptz, ${to - from}, 'request',
      ${ref}, ${from}, ${to}, ${JSON.stringify(ev)}::jsonb, ${state})`;
}
async function native(orgId: string, qty: number, hour = HOUR, rowsEnabled = false) {
  // Written as a receipt with rows_enabled=false so the canonical union counts
  // it exactly once, which is the representation the union was built to fix.
  await pg`INSERT INTO billing_request_watermarks (id, org_id, sandbox_id, user_id, ts,
      unit_price_micros, rows_enabled, quantity, accumulators_enabled, enforced)
    VALUES (${'req_' + ID + '_' + Math.random().toString(36).slice(2, 9)}, ${orgId}, 'sbx', NULL,
      ${hour}::timestamptz, 0, ${rowsEnabled}, ${qty}, false, false)`;
}
async function gap(orgId: string, qty: number, hour = HOUR) {
  await pg`INSERT INTO billing_usage_export_gaps (org_id, meter, usage_ts, shed_quantity, shed_settlements, reason)
    VALUES (${orgId}, 'requests', ${hour}::timestamptz, ${qty}, 1, 'backlog_ceiling')`;
}

beforeAll(async () => { if (RUN) { pg = postgres(DB, { max: 3, onnotice() {} }); ddb = drizzle(pg); } });
beforeEach(() => { remoteRows = []; deps = mkDeps(); });
afterAll(async () => {
  if (!RUN) return;
  const like = `org_rec_${ID}%`;
  await pg`DELETE FROM billing_usage_outbox WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_usage_export_gaps WHERE org_id LIKE ${like}`;
  await pg`DELETE FROM billing_request_watermarks WHERE org_id LIKE ${like}`;
  await pg.end();
});

describe('sumWindows (half-open, boundary safety)', () => {
  test('excludes a window that starts exactly at the period end', () => {
    const rows = [{ windowStart: '2026-05-31T00:00:00Z', value: 7 }, { windowStart: P1, value: 9 }];
    // The API documents both bounds as inclusive. Summing the response blindly
    // would put the boundary window in both months.
    expect(sumWindows(rows, P0, P1)).toBe(7);
    expect(sumWindows(rows, P1, '2026-07-01T00:00:00.000Z')).toBe(9);
  });
  test('two adjacent periods partition the data exactly once', () => {
    const rows = [{ windowStart: '2026-05-15T00:00:00Z', value: 3 }, { windowStart: '2026-06-15T00:00:00Z', value: 4 }];
    expect(sumWindows(rows, P0, P1) + sumWindows(rows, P1, '2026-07-01T00:00:00.000Z')).toBe(7);
  });
  test('ignores windows entirely outside the period', () => {
    expect(sumWindows([{ windowStart: '2026-01-01T00:00:00Z', value: 99 }], P0, P1)).toBe(0);
  });
});

describe('visibility watermark', () => {
  test('a period is not settled until the watermark has passed', () => {
    const end = Date.parse(P1);
    expect(periodIsSettled(P1, end + 1000)).toBe(false);
    expect(periodIsSettled(P1, end + 200_000)).toBe(true);
  });
});

describe('parity status', () => {
  dbTest('match when native, captured and remote all agree', async () => {
    const o = org('m');
    await native(o, 12); await outbox(o, 'r1', 0, 12);
    remoteRows = [{ windowStart: HOUR, value: 12 }];
    const p = await reconcilePeriod(deps, o, 'requests', P0, P1);
    expect(p.nativeQuantity).toBe(12);
    expect(p.capturedQuantity).toBe(12);
    expect(p.remoteQuantity).toBe(12);
    expect(p.status).toBe('match');
  });

  dbTest('a shed interval is a gap even when every number agrees', async () => {
    const o = org('g');
    await native(o, 20); await outbox(o, 'r1', 0, 20);
    await gap(o, 5);
    remoteRows = [{ windowStart: HOUR, value: 20 }];
    const p = await reconcilePeriod(deps, o, 'requests', P0, P1);
    // Numbers line up. It is still not parity: five requests were never
    // observed, and agreement about unobserved usage is a coincidence.
    expect(p.shedQuantity).toBe(5);
    expect(p.status).toBe('gap');
    expect(p.status).not.toBe('match');
  });

  dbTest('undelivered rows are pending, not a mismatch', async () => {
    const o = org('p');
    await native(o, 9); await outbox(o, 'r1', 0, 9, 'pending');
    remoteRows = [];
    const p = await reconcilePeriod(deps, o, 'requests', P0, P1);
    expect(p.undelivered).toBe(9);
    expect(p.remoteQuantity).toBe(0);
    // Lag is not loss.
    expect(p.status).toBe('pending');
  });

  dbTest('an unsettled period is pending regardless of numbers', async () => {
    const o = org('u');
    await native(o, 4); await outbox(o, 'r1', 0, 4);
    remoteRows = [{ windowStart: HOUR, value: 4 }];
    const justAfter = mkDeps(Date.parse(P1) + 1000);
    expect((await reconcilePeriod(justAfter, o, 'requests', P0, P1)).status).toBe('pending');
  });

  dbTest('remote short of captured is a mismatch, and names the ids', async () => {
    const o = org('x');
    await native(o, 10); await outbox(o, 'r1', 0, 6); await outbox(o, 'r2', 6, 10);
    remoteRows = [{ windowStart: HOUR, value: 6 }];
    const p = await reconcilePeriod(deps, o, 'requests', P0, P1);
    expect(p.capturedQuantity).toBe(10);
    expect(p.remoteQuantity).toBe(6);
    expect(p.status).toBe('mismatch');
    expect(p.missingIds?.length).toBe(2);
  });

  dbTest('capture short of native is a mismatch, not a match on the remote total', async () => {
    const o = org('c');
    await native(o, 30); await outbox(o, 'r1', 0, 25);
    remoteRows = [{ windowStart: HOUR, value: 25 }];
    const p = await reconcilePeriod(deps, o, 'requests', P0, P1);
    // Captured and remote agree with each other and are both wrong.
    expect(p.nativeQuantity).toBe(30);
    expect(p.status).toBe('mismatch');
  });

  dbTest('tenants are isolated: one org total never absorbs another', async () => {
    const a = org('ia'), b = org('ib');
    await native(a, 11); await outbox(a, 'ra', 0, 11);
    await native(b, 23); await outbox(b, 'rb', 0, 23);
    remoteRows = [{ windowStart: HOUR, value: 11 }];
    const pa = await reconcilePeriod(deps, a, 'requests', P0, P1);
    expect(pa.nativeQuantity).toBe(11);
    expect(pa.capturedQuantity).toBe(11);
    expect(pa.status).toBe('match');
  });

  dbTest('a sweep reports gap and pending counts alongside match', async () => {
    const a = org('sa'), b = org('sb'), c = org('sc');
    await native(a, 5); await outbox(a, 'sa1', 0, 5);
    await native(b, 5); await outbox(b, 'sb1', 0, 5); await gap(b, 2);
    await native(c, 5); await outbox(c, 'sc1', 0, 5, 'pending');
    remoteRows = [{ windowStart: HOUR, value: 5 }];
    const rep = await reconcileAll(deps, 'requests', P0, P1);
    const mine = rep.periods.filter(p => p.orgId.startsWith(`org_rec_${ID}_s`));
    expect(mine.length).toBe(3);
    expect(mine.find(p => p.orgId === a)!.status).toBe('match');
    expect(mine.find(p => p.orgId === b)!.status).toBe('gap');
    expect(mine.find(p => p.orgId === c)!.status).toBe('pending');
  });

  dbTest('a late settlement lands in the hour it was consumed', async () => {
    const o = org('l');
    const lateHour = '2026-05-02T03:00:00.000Z';
    await native(o, 8, lateHour); await outbox(o, 'rl', 0, 8, 'delivered', lateHour);
    remoteRows = [{ windowStart: lateHour, value: 8 }];
    const inMay = await reconcilePeriod(deps, o, 'requests', P0, P1);
    expect(inMay.status).toBe('match');
    // And not in the following month, however late it settled.
    const inJune = await reconcilePeriod(deps, o, 'requests', P1, '2026-07-01T00:00:00.000Z');
    expect(inJune.nativeQuantity).toBe(0);
    expect(inJune.capturedQuantity).toBe(0);
  });
});
