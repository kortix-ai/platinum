// The settlement outbox: a flush owes once, the shipper applies once.
//
// A flush that owns its transaction ships synchronously; one inside a caller's
// transaction leaves the row for the shipper. Either way the global side —
// period accrual and the credit debit — is applied exactly once per key, and a
// second ship of the same key is a no-op that still stamps the outbox.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { sql } from 'drizzle-orm';
import { DB_READY, intPg } from './test/integration';
import type postgres from 'postgres';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { finalizeInterval } from './billingFinalize';
import { shipSettlement, shipPendingSettlements, stopSettlementShipperForTests } from './billingSettlementShip';
import { setConfig, resetConfig, K } from './config';

const q = (s: TemplateStringsArray, ...v: unknown[]) => db.execute(sql(s, ...v)) as Promise<any[]>;

let orgId = ''; let tplId = '';
let pg: ReturnType<typeof postgres>;
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg, { state: 'ready' });
  // Period accrual is only owed while the accumulators sink is on (dual);
  // the outbox is what carries it, so that is the mode under test.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
});
afterAll(async () => {
  stopSettlementShipperForTests();
  if (!DB_READY) return;
  await resetConfig(K.BILLING_WRITE_MODE, 'test').catch(() => {});
  await q`DELETE FROM billing_settlement_claims WHERE org_id = ${orgId}`;
  await q`DELETE FROM billing_settlement_outbox WHERE org_id = ${orgId}`;
  // cleanupOrg removes the money rows; the sandboxes and their watermarks are
  // this suite's own (same order as billingAccumulator.int.test.ts).
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function runningSandbox(secondsAgo: number): Promise<string> {
  // Same shape as billingFinalize.int.test.ts: the factory creates the
  // watermark; move it back so there is an interval to bill.
  const id = await makeSandbox(pg, { orgId, templateId: tplId }, { state: 'running', diskGb: 2 });
  const at = new Date(Date.now() - secondsAgo * 1000);
  await pg`UPDATE sandbox_billing_watermark SET billed_through = ${at}, storage_billed_through = ${at} WHERE sandbox_id = ${id}`;
  await pg`UPDATE sandboxes SET started_at = now() - interval '1 day' WHERE id = ${id}`;
  return id;
}

test.skipIf(!DB_READY)('own transaction: the flush commits an outbox row and ships it before returning', async () => {
  const id = await runningSandbox(600);
  const r = await finalizeInterval({
    spec: { sandboxId: id, orgId, userId: null, cpu: 1, ramMb: 512, diskGb: 2 } as any,
    endAt: new Date(), computeUntil: true, terminal: false,
  });
  expect(r.billed).toBe(true);
  expect(r.settlement).not.toBeNull();
  expect(r.settlement!.shipped).toBe(true);
  for (const key of r.settlement!.keys) {
    const [ob] = await q`SELECT shipped_at, target FROM billing_settlement_outbox WHERE key = ${key}`;
    expect(ob.shipped_at).not.toBeNull();
    const claims = await q`SELECT key FROM billing_settlement_claims WHERE key = ${key}`;
    expect(claims.length).toBe(1);
  }
  expect(r.settlement!.keys.some((k) => k.endsWith('#org'))).toBe(true);
});

test.skipIf(!DB_READY)('shipping the same key again applies nothing and keeps the outbox stamped', async () => {
  const id = await runningSandbox(600);
  const r = await finalizeInterval({
    spec: { sandboxId: id, orgId, userId: null, cpu: 1, ramMb: 512, diskGb: 2 } as any,
    endAt: new Date(), computeUntil: true, terminal: false,
  });
  const key = r.settlement!.keys.find((k) => k.endsWith('#org'))!;
  const [before] = await q`SELECT accrued_micros, settle_count FROM billing_usage_period_org WHERE org_id = ${orgId} ORDER BY period_start DESC LIMIT 1`;
  // Pretend the acknowledgement was lost: un-stamp the outbox and ship again.
  await q`UPDATE billing_settlement_outbox SET shipped_at = NULL WHERE key = ${key}`;
  const again = await shipSettlement(key);
  expect(again.status).toBe('shipped');
  if (again.status === 'shipped') { expect(again.applied).toBe(false); expect(again.debitedMicros).toBe(0); }
  const [after] = await q`SELECT accrued_micros, settle_count FROM billing_usage_period_org WHERE org_id = ${orgId} ORDER BY period_start DESC LIMIT 1`;
  if (before) { expect(Number(after.accrued_micros)).toBe(Number(before.accrued_micros)); expect(after.settle_count).toBe(before.settle_count); }
  const [ob] = await q`SELECT shipped_at FROM billing_settlement_outbox WHERE key = ${key}`;
  expect(ob.shipped_at).not.toBeNull();
});

test.skipIf(!DB_READY)("inside a caller's transaction: the row waits for the shipper, which ships it once", async () => {
  const id = await runningSandbox(600);
  let key = '';
  await db.transaction(async (tx) => {
    const r = await finalizeInterval({
      spec: { sandboxId: id, orgId, userId: null, cpu: 1, ramMb: 512, diskGb: 2 } as any,
      endAt: new Date(), computeUntil: true, terminal: false, tx: tx as any,
    });
    expect(r.settlement).not.toBeNull();
    expect(r.settlement!.shipped).toBe(false);
    expect(r.debitedMicros).toBe(0);
    key = r.settlement!.keys.find((k) => k.endsWith('#org'))!;
  });
  const [pending] = await q`SELECT shipped_at FROM billing_settlement_outbox WHERE key = ${key}`;
  expect(pending.shipped_at).toBeNull();
  const pass1 = await shipPendingSettlements();
  expect(pass1.shipped).toBeGreaterThanOrEqual(1);
  const [done] = await q`SELECT shipped_at FROM billing_settlement_outbox WHERE key = ${key}`;
  expect(done.shipped_at).not.toBeNull();
  const claims = await q`SELECT count(*)::int AS n FROM billing_settlement_claims WHERE key = ${key}`;
  expect(claims[0].n).toBe(1);
  // A second pass has nothing left for this key (other suites' rows on the shared database are not this test's concern).
  await shipPendingSettlements();
  const claimsAgain = await q`SELECT count(*)::int AS n FROM billing_settlement_claims WHERE key = ${key}`;
  expect(claimsAgain[0].n).toBe(1);
});

// A debit must not land before the accrual it pays for. When the #org row's
// first ship fails it backs off, while the debit beside it is still at
// attempts 0 — so the loop's next pass took the debit alone. With no period
// row yet, its debited_micros bump matched nothing and was lost for good.
test.skipIf(!DB_READY)('a debit waits for its accrual when the accrual is backing off', async () => {
  const { recordSettlementRows } = await import('./billingSettlementShip');
  const period = '2020-01-01T00:00:00.000Z';
  const key = `ship-order:${orgId}:${Date.now()}`;
  try {
    await db.transaction((tx) => recordSettlementRows(tx as any, [
      { key: `${key}#org`, kind: 'flush', target: 'org', orgId, periodStart: period, micros: 700 },
      { key, kind: 'flush', target: 'debit', orgId, periodStart: period, micros: 700, bumpDebited: true, metadata: { period } },
    ]));
    // The accrual's first attempt failed (a lock timeout, a home-database blip).
    await q`UPDATE billing_settlement_outbox SET attempts = 1 WHERE key = ${`${key}#org`}`;
    await shipPendingSettlements();
    await shipPendingSettlements(500, { ignoreBackoff: true });

    const [ob] = await q`SELECT count(*)::int AS n FROM billing_settlement_outbox WHERE key IN (${key}, ${`${key}#org`}) AND shipped_at IS NULL`;
    expect(ob.n).toBe(0);
    const [p] = await q`SELECT accrued_micros, debited_micros FROM billing_usage_period_org WHERE org_id = ${orgId} AND period_start = ${period}::timestamptz`;
    expect(Number(p.accrued_micros)).toBe(700);
    expect(Number(p.debited_micros)).toBe(700);
  } finally {
    await q`DELETE FROM billing_usage_period_org WHERE org_id = ${orgId} AND period_start = ${period}::timestamptz`;
  }
});

// Rows that can never ship must not hold the queue. The shipper takes the
// first 200 due rows; when "due" was measured from creation, 200 old failing
// rows were due on every pass forever and a healthy newer settlement behind
// them never shipped.
test.skipIf(!DB_READY)('failing rows back off by attempt and stop starving a newer healthy row', async () => {
  const { recordSettlementRows } = await import('./billingSettlementShip');
  const period = '2020-02-01T00:00:00.000Z';
  const tag = `starve:${Date.now()}`;
  try {
    // An org that does not exist: the accrual's foreign key rejects every attempt.
    await q`INSERT INTO billing_settlement_outbox (key, kind, target, org_id, period_start, micros, created_at)
            SELECT ${tag} || ':poison:' || i, 'sampler', 'org', ${tag} || ':no-such-org', ${period}::timestamptz, 10, now() - interval '1 hour'
              FROM generate_series(1, 200) i`;
    await db.transaction((tx) => recordSettlementRows(tx as any, [
      { key: `${tag}:healthy`, kind: 'sampler', target: 'org', orgId, periodStart: period, micros: 100 },
    ]));
    await shipPendingSettlements();
    await shipPendingSettlements();
    const [healthy] = await q`SELECT shipped_at FROM billing_settlement_outbox WHERE key = ${`${tag}:healthy`}`;
    expect(healthy.shipped_at).not.toBeNull();
    // The failures are rescheduled, not dropped.
    const [poison] = await q`SELECT count(*)::int AS n, min(attempts)::int AS a, bool_and(next_attempt_at > now()) AS later
                               FROM billing_settlement_outbox WHERE key LIKE ${`${tag}:poison:%`} AND shipped_at IS NULL`;
    expect(poison.n).toBe(200);
    expect(poison.a).toBe(1);
    expect(poison.later).toBe(true);
  } finally {
    await q`DELETE FROM billing_settlement_outbox WHERE key LIKE ${`${tag}:%`}`;
    await q`DELETE FROM billing_usage_period_org WHERE org_id = ${orgId} AND period_start = ${period}::timestamptz`;
  }
});

// Retention: only rows shipped past the horizon go, each with its claim. An
// unshipped row is money owed and is never pruned however old it is, and
// neither is the claim of one whose acknowledgement was lost (applied in the
// global database, outbox not yet stamped): that claim is what stops the
// retry applying it twice.
//
// The horizon is the module's default (a week), not one passed in: shipped
// 8 days ago goes, shipped 6 days ago stays.
test.skipIf(!DB_READY)('retention prunes shipped rows past a week and their claims, never a pending row or its claim', async () => {
  const { pruneShippedSettlements, SHIPPED_RETENTION_DAYS } = await import('./billingSettlementShip');
  expect(SHIPPED_RETENTION_DAYS).toBe(7);
  const tag = `prune:${Date.now()}`;
  const period = '2020-03-01T00:00:00.000Z';
  try {
    await q`INSERT INTO billing_settlement_outbox (key, kind, target, org_id, period_start, micros, created_at, shipped_at)
            VALUES (${`${tag}:old`},     'sampler', 'org', ${orgId}, ${period}::timestamptz, 10, now() - interval '40 days', now() - interval '40 days'),
                   (${`${tag}:week`},    'flush',   'org', ${orgId}, ${period}::timestamptz, 10, now() - interval '9 days',  now() - interval '8 days'),
                   (${`${tag}:days`},    'flush',   'org', ${orgId}, ${period}::timestamptz, 10, now() - interval '6 days',  now() - interval '6 days'),
                   (${`${tag}:recent`},  'sampler', 'org', ${orgId}, ${period}::timestamptz, 10, now() - interval '40 days', now() - interval '1 day'),
                   (${`${tag}:owed`},    'sampler', 'org', ${orgId}, ${period}::timestamptz, 10, now() - interval '90 days', NULL),
                   (${`${tag}:lostack`}, 'flush',   'org', ${orgId}, ${period}::timestamptz, 10, now() - interval '30 days', NULL)`;
    await q`INSERT INTO billing_settlement_claims (key, org_id)
            VALUES (${`${tag}:old`}, ${orgId}), (${`${tag}:week`}, ${orgId}), (${`${tag}:days`}, ${orgId}),
                   (${`${tag}:recent`}, ${orgId}), (${`${tag}:lostack`}, ${orgId})`;
    // The fixed number of batches is the bound; the shared database may hold other suites' old rows.
    await pruneShippedSettlements({ batch: 1000, maxBatches: 50, pauseMs: 0 });
    const left = (await q`SELECT key FROM billing_settlement_outbox WHERE key LIKE ${`${tag}:%`} ORDER BY key`).map((r) => r.key);
    expect(left).toEqual([`${tag}:days`, `${tag}:lostack`, `${tag}:owed`, `${tag}:recent`]);
    const claims = (await q`SELECT key FROM billing_settlement_claims WHERE key LIKE ${`${tag}:%`} ORDER BY key`).map((r) => r.key);
    expect(claims).toEqual([`${tag}:days`, `${tag}:lostack`, `${tag}:recent`]);
    // The lost acknowledgement still resolves exactly once: the retry finds
    // its claim, applies nothing, and only stamps the row.
    const before = (await q`SELECT accrued_micros FROM billing_usage_period_org WHERE org_id = ${orgId} AND period_start = ${period}::timestamptz`)[0];
    const out = await shipSettlement(`${tag}:lostack`);
    expect(out).toEqual({ status: 'shipped', applied: false, debitedMicros: 0 });
    const after = (await q`SELECT accrued_micros FROM billing_usage_period_org WHERE org_id = ${orgId} AND period_start = ${period}::timestamptz`)[0];
    expect(after?.accrued_micros ?? null).toEqual(before?.accrued_micros ?? null);
  } finally {
    await q`DELETE FROM billing_settlement_outbox WHERE key LIKE ${`${tag}:%`}`;
    await q`DELETE FROM billing_settlement_claims WHERE key LIKE ${`${tag}:%`}`;
  }
});
