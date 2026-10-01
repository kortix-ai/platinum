import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { requestSettlementDb, settleRequestBucket, type RequestBatch } from './requestMeter';
import { RequestBuffer, type RequestPolicy } from './requestBuffer';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from './test/factories';

// These tests deliberately drive the production settlement function against
// Postgres. The failure cases use tiny per-fixture database triggers: a thrown
// write at each stage must roll back the real transaction, including the receipt.
let pg: ReturnType<typeof postgres> | null = null;
let org = '';
let seq = 0;
const next = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const batch = (overrides: Partial<RequestBatch> = {}): RequestBatch => ({
  id: next('req'), sandbox_id: next('sbx'), org_id: org, user_id: 'user_request_test',
  ts: '2026-08-31T23:00:00.000Z', from: 0, quantity: 3, unit: 7,
  rows_enabled: true, accumulators: true, enforced: true, ...overrides,
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg);
  await makeCreditAccount(pg, org, 1_000_000);
});
afterAll(async () => {
  if (!pg) return;
  await cleanupOrg(pg, org);
  await pg.end();
});

async function totals(b: RequestBatch) {
  const [r] = await pg!`SELECT
    (SELECT count(*)::int FROM billing_events WHERE org_id = ${b.org_id} AND sandbox_id = ${b.sandbox_id}) AS events,
    (SELECT COALESCE(sum(quantity), 0)::bigint FROM billing_events WHERE org_id = ${b.org_id} AND sandbox_id = ${b.sandbox_id}) AS quantity,
    (SELECT COALESCE(sum(accrued_micros), 0)::numeric FROM billing_usage_period_org WHERE org_id = ${b.org_id}) AS org_accrued,
    (SELECT COALESCE(sum(debited_micros), 0)::bigint FROM billing_usage_period_org WHERE org_id = ${b.org_id}) AS org_debited,
    (SELECT COALESCE(sum(accrued_micros), 0)::numeric FROM billing_usage_period_user WHERE org_id = ${b.org_id}) AS user_accrued,
    (SELECT count(*)::int FROM credit_ledger WHERE org_id = ${b.org_id} AND type = 'usage') AS ledger,
    (SELECT count(*)::int FROM billing_request_watermarks WHERE id = ${b.id}) AS receipts,
    (SELECT balance_micros FROM credit_accounts WHERE org_id = ${b.org_id}) AS balance`;
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : Number(v)]));
}

dbTest('settles usage, both accumulators, wallet and immutable receipt once; an identical replay is a no-op', async () => {
  const b = batch();
  expect(await settleRequestBucket(b)).toBe(3);
  expect(await settleRequestBucket(b)).toBe(0);
  expect(await totals(b)).toEqual({ events: 1, quantity: 3, org_accrued: 21, org_debited: 21,
    user_accrued: 21, ledger: 1, receipts: 1, balance: 999_979 });
  const [receipt] = await pg!`SELECT quantity, unit_price_micros, rows_enabled, accumulators_enabled, enforced, ts
                               FROM billing_request_watermarks WHERE id = ${b.id}`;
  expect({ quantity: Number(receipt.quantity), unit: Number(receipt.unit_price_micros), rows: receipt.rows_enabled,
    accumulators: receipt.accumulators_enabled, enforced: receipt.enforced, ts: new Date(receipt.ts).toISOString() })
    .toEqual({ quantity: 3, unit: 7, rows: true, accumulators: true, enforced: true, ts: b.ts });
  const [period] = await pg!`SELECT period_start FROM billing_usage_period_org WHERE org_id = ${org}`;
  expect(new Date(period.period_start).toISOString()).toBe('2026-08-01T00:00:00.000Z');
});

dbTest('frozen accumulator-only, zero-price and unenforced batches retain their own billing policy', async () => {
  const accumulatorOnly = batch({ rows_enabled: false, accumulators: true, enforced: false, quantity: 2, unit: 11 });
  const zero = batch({ rows_enabled: true, accumulators: true, enforced: true, quantity: 4, unit: 0 });
  expect(await settleRequestBucket(accumulatorOnly)).toBe(2);
  expect(await settleRequestBucket(zero)).toBe(4);
  const a = await totals(accumulatorOnly);
  const z = await totals(zero);
  // Account totals are shared by the fixture, so assert the per-sandbox immutable row separately.
  expect(a.events).toBe(0);
  expect(z.quantity).toBe(4);
  expect(a.ledger).toBe(1); // only the earlier enforced batch, neither batch charged
  expect(a.org_accrued).toBe(43); // 21 prior + 22 accumulator-only + 0 zero-price
  expect(a.org_debited).toBe(21);
});

async function installFailure(table: 'billing_events' | 'billing_usage_period_org' | 'billing_usage_period_user' | 'credit_ledger' | 'credit_accounts' | 'billing_request_watermarks', b: RequestBatch) {
  const token = next('request_fail').replace(/[^a-z0-9_]/gi, '_');
  const target = table === 'billing_events' ? `NEW.sandbox_id = '${b.sandbox_id}'` : `NEW.org_id = '${b.org_id}'`;
  await pg!.unsafe(`CREATE FUNCTION ${token}_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF ${target} THEN RAISE EXCEPTION 'injected request settlement failure'; END IF; RETURN NEW; END $$`);
  await pg!.unsafe(`CREATE TRIGGER ${token}_trigger BEFORE ${table === 'billing_request_watermarks' || table === 'credit_accounts' ? 'UPDATE' : 'INSERT'} ON ${table}
                    FOR EACH ROW EXECUTE FUNCTION ${token}_fn()`);
  return async () => {
    await pg!.unsafe(`DROP TRIGGER IF EXISTS ${token}_trigger ON ${table}`);
    await pg!.unsafe(`DROP FUNCTION IF EXISTS ${token}_fn()`);
  };
}

// Two contracts, one per side of the database split (db/ownership.ts).
//
// REGIONAL stages (the usage row, the receipt): the settlement transaction is
// one unit, and a failure in it rolls back everything, exactly as before.
for (const stage of ['billing_events', 'billing_request_watermarks'] as const) {
  dbTest(`a ${stage} failure rolls back usage and receipt together`, async () => {
    const b = batch();
    const before = await totals(b);
    const remove = await installFailure(stage, b);
    try {
      await expect(settleRequestBucket(b)).rejects.toThrow('injected request settlement failure');
    } finally {
      await remove();
    }
    expect(await totals(b)).toEqual(before);
    expect(await settleRequestBucket(b)).toBe(3);
    const after = await totals(b);
    expect(after.receipts - before.receipts).toBe(1);
    expect(after.ledger - before.ledger).toBe(1);
  });
}
// GLOBAL stages (period accrual, the ledger, the balance): those writes live
// in the home region's database and are applied through the settlement
// outbox AFTER the receipt commits. A failure there leaves the receipt
// committed and the money owed in the outbox with the error recorded; it is
// applied exactly once as soon as it can be, and a replay of the receipt is a
// no-op that ships it. Money is never lost and never applied twice; it is
// late, by design, when the home database is unreachable.
for (const stage of ['billing_usage_period_org', 'billing_usage_period_user', 'credit_ledger', 'credit_accounts'] as const) {
  dbTest(`a ${stage} failure keeps the receipt, holds the money in the outbox, and applies it once when it can`, async () => {
    const b = batch();
    const before = await totals(b);
    const remove = await installFailure(stage, b);
    try {
      expect(await settleRequestBucket(b)).toBe(3);            // the receipt committed
    } finally {
      await remove();
    }
    const held = await totals(b);
    expect(held.receipts - before.receipts).toBe(1);           // regional side is done
    expect(held.quantity - before.quantity).toBe(3);
    expect(held.ledger).toBe(before.ledger);                   // global side is NOT applied yet
    expect(held.balance).toBe(before.balance);
    const pending = await pg!`SELECT count(*)::int AS n, bool_or(last_error IS NOT NULL) AS errored
                               FROM billing_settlement_outbox WHERE key LIKE ${'requests:' + b.id + ':%'} AND shipped_at IS NULL`;
    expect(pending[0].n).toBeGreaterThan(0);
    expect(pending[0].errored).toBe(true);
    // The replay ships what the interrupted attempt owed, once.
    expect(await settleRequestBucket(b)).toBe(0);
    const after = await totals(b);
    expect(after.ledger - before.ledger).toBe(1);
    expect(after.balance).toBe(before.balance - 21);
    expect(after.org_accrued - before.org_accrued).toBe(21);
    expect(await settleRequestBucket(b)).toBe(0);              // and never again
    expect(await totals(b)).toEqual(after);
  });
}
dbTest('a successful COMMIT with a lost client acknowledgement replays through the receipt without a second charge', async () => {
  const b = batch();
  const control = requestSettlementDb as any;
  const original = control.transaction;
  let loseAck = true;
  control.transaction = async (...args: any[]) => {
    const result = await original.apply(control, args);
    if (loseAck) { loseAck = false; throw new Error('simulated lost COMMIT acknowledgement'); }
    return result;
  };
  try {
    await expect(settleRequestBucket(b)).rejects.toThrow('lost COMMIT acknowledgement');
  } finally {
    control.transaction = original;
  }
  const committed = await totals(b);
  expect(committed.receipts).toBeGreaterThan(0);
  // The interrupted attempt committed the receipt but never shipped the money
  // it owed (the throw landed between COMMIT and the ship). The replay is a
  // no-op for usage — and ships that money, once.
  expect(await settleRequestBucket(b)).toBe(0);
  const settled = await totals(b);
  expect(settled.quantity).toBe(committed.quantity);
  expect(settled.receipts).toBe(committed.receipts);
  expect(settled.ledger).toBe(committed.ledger + 1);
  expect(settled.balance).toBe(committed.balance - 21);
  expect(await settleRequestBucket(b)).toBe(0);
  expect(await totals(b)).toEqual(settled);
});

dbTest('a lost acknowledgement leaves the RequestBuffer batch pending; retry plus traffic arriving during it records five requests once', async () => {
  let now = Date.parse('2026-09-08T12:00:00.000Z');
  const sandboxId = next('sbx_queue');
  const p: RequestPolicy = { sandbox_id: sandboxId, org_id: org, user_id: 'user_queue',
    ts: '2026-09-08T12:00:00.000Z', unit: 13, rows_enabled: true, accumulators: true, enforced: true };
  const queue = new RequestBuffer(settleRequestBucket, () => now);
  queue.reserve(p).served(); queue.reserve(p).served();
  const control = requestSettlementDb as any;
  const original = control.transaction;
  let loseAck = true;
  control.transaction = async (...args: any[]) => {
    const result = await original.apply(control, args);
    if (loseAck) { loseAck = false; throw new Error('simulated lost COMMIT acknowledgement'); }
    return result;
  };
  try {
    await expect(queue.flush()).rejects.toThrow('request settlement failed');
  } finally {
    control.transaction = original;
  }
  expect(queue.diagnostics()).toMatchObject({ active: 0, pending: 2, batches: 1 });
  // These arrivals cannot mutate the retrying snapshot.
  queue.reserve(p).served(); queue.reserve(p).served(); queue.reserve(p).served();
  now += 1_000;
  await queue.flush(); // replayed first batch returns zero through its receipt
  expect(queue.counts().get(sandboxId)).toBe(3);
  await queue.flush();
  const [result] = await pg!`SELECT
    (SELECT COALESCE(sum(quantity), 0)::bigint FROM billing_events WHERE org_id = ${org} AND sandbox_id = ${sandboxId}) AS quantity,
    (SELECT count(*)::int FROM credit_ledger WHERE org_id = ${org} AND metadata->>'sandboxId' = ${sandboxId}) AS ledger`;
  expect({ quantity: Number(result.quantity), ledger: Number(result.ledger) }).toEqual({ quantity: 5, ledger: 2 });
  expect(queue.diagnostics()).toMatchObject({ active: 0, pending: 0 });
});

dbTest('a missing organization leaves no receipt or financial rows and a healthy tenant still settles', async () => {
  const missing = batch({ org_id: next('missing_org') });
  await expect(settleRequestBucket(missing)).rejects.toThrow('organization missing');
  expect(await totals(missing)).toMatchObject({ events: 0, quantity: 0, receipts: 0 });
  const healthy = batch();
  expect(await settleRequestBucket(healthy)).toBe(3);
});

dbTest('an already-settled accumulator-only receipt replays harmlessly after explicit recovery removed a deleted organization', async () => {
  const deletedOrg = await makeOrg(pg!);
  const b = batch({ org_id: deletedOrg, sandbox_id: next('deleted_sbx'), rows_enabled: false,
    accumulators: true, enforced: false, quantity: 2, unit: 5 });
  expect(await settleRequestBucket(b)).toBe(2);
  // Production deletion is deliberately blocked by accounting FKs. This models
  // an explicit recovery that retained the no-FK receipt while removing the org.
  await pg!`DELETE FROM billing_usage_period_user WHERE org_id = ${deletedOrg}`;
  await pg!`DELETE FROM billing_usage_period_org WHERE org_id = ${deletedOrg}`;
  await pg!`DELETE FROM bauth_organization WHERE id = ${deletedOrg}`;
  expect(await settleRequestBucket(b)).toBe(0);
  const [receipt] = await pg!`SELECT quantity FROM billing_request_watermarks WHERE id = ${b.id}`;
  expect(Number(receipt.quantity)).toBe(2);
});

dbTest('a stream reclaimed under admission pressure charges every request exactly once, under a second receipt', async () => {
  // Reclamation drops a stream that holds nothing and lets the same policy open
  // a fresh receipt later. That is only safe if the money agrees: each request
  // billed once, no receipt rewritten, and two distinct ledger idempotency keys
  // so a redelivery of either cannot apply twice.
  let now = Date.parse('2026-09-08T12:00:00.000Z');
  const sandboxId = next('sbx_reclaim');
  const p: RequestPolicy = { sandbox_id: sandboxId, org_id: org, user_id: 'user_reclaim',
    ts: '2026-09-08T12:00:00.000Z', unit: 11, rows_enabled: true, accumulators: true, enforced: true };
  // A one-stream buffer, so the second policy key can only be admitted by
  // reclaiming the first — inside the same hour the stamp belongs to.
  const queue = new RequestBuffer(settleRequestBucket, () => now,
    { streams: 1, perOrg: 1, page: 256, flushMs: 5_000, maxQuantity: 1_000_000_000 });
  queue.reserve(p).served(); queue.reserve(p).served();
  await queue.flush();
  const [first] = await pg!`SELECT id, quantity FROM billing_request_watermarks
    WHERE org_id = ${org} AND sandbox_id = ${sandboxId}`;

  // Another sandbox needs the only slot; the settled stream is reclaimed.
  now += 60_000;
  const other = next('sbx_other');
  queue.reserve({ ...p, sandbox_id: other }).served();
  await queue.flush();
  expect(queue.diagnostics().reclaimed).toBeGreaterThan(0);

  // The original sandbox comes back inside the same hour and settles again.
  now += 60_000;
  queue.reserve(p).served(); queue.reserve(p).served(); queue.reserve(p).served();
  await queue.flush();

  const receipts = await pg!`SELECT id, quantity FROM billing_request_watermarks
    WHERE org_id = ${org} AND sandbox_id = ${sandboxId} ORDER BY quantity`;
  const keys = await pg!`SELECT idempotency_key, amount_micros FROM credit_ledger
    WHERE org_id = ${org} AND metadata->>'sandboxId' = ${sandboxId} ORDER BY created_at`;
  const [rolled] = await pg!`SELECT COALESCE(sum(quantity), 0)::bigint AS quantity
    FROM billing_events WHERE org_id = ${org} AND sandbox_id = ${sandboxId}`;

  // Two receipts, not one rewritten: the first is final at the quantity it had.
  expect(receipts.map(r => Number(r.quantity))).toEqual([2, 3]);
  expect(receipts.map(r => r.id)).toContain(first.id);
  expect(Number(first.quantity)).toBe(2);
  expect(new Set(keys.map(k => k.idempotency_key)).size).toBe(keys.length);
  // Five requests captured, five billed, once each.
  expect(Number(rolled.quantity)).toBe(5);
  expect(keys.reduce((n, k) => n + Math.abs(Number(k.amount_micros)), 0)).toBe(5 * 11);
});
