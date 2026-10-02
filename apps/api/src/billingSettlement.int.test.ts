// Real-Postgres proof that METERED and CHARGED are the same event.
//
// The regression this file exists to keep dead: every stop/delete/reap path was
// metered but never charged. finalizeInterval claimed the watermark, wrote the
// billing_events rows, computed the µ$ — and returned them to two callers that
// threw the result away. The seconds were recorded as billed, the watermark
// advanced past them, and no money ever moved. A stop/start loop timed just
// under the 60s tick was free compute, because the next start re-stamps
// started_at and no later sampler can pick the residual back up.
//
// The sampler had the weaker half of the same shape: claim + rows in one
// transaction, debits in a separate one afterwards, errors swallowed. A crash in
// between left usage recorded with no debit and no way to reclaim it.
//
// So the assertions here are all of the form "the balance moved by exactly what
// was metered, exactly once" — never "a row exists".
//
// Every assertion is scoped to fixture ids owned by this file. Enforcement is
// dependency-injected (GateFlags, the same seam reapNegativeBalances uses) so
// these tests drive the REAL gate — allowlist scoping and the internal-org
// lookup both run against real rows. The suite establishes an isolated events
// generation with integer prices, then restores the exact shared app_config
// rows, so the µ$ arithmetic below is exact and every total can be asserted
// with ===.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { sql as sqlExpr } from 'drizzle-orm';
import { db } from './db/client';
import { finalizeInterval } from './billingFinalize';
import { shipKeys } from './billingSettlementShip';
import { applyCreditAdjustment } from './credits';
import { sampleUptime } from './billing';
import { K, loadConfig, setConfig, __setPolicyForTest, __resetPolicyForTest } from './config';
import { closeDeletedWatermarks } from './reconciler';
import type { GateFlags } from './billingGate';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', ORG2 = '', TPL = '';
const SBX: string[] = [];
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];

const START_BALANCE = 50_000_000;   // $50 in µ$

// Enforcement ON, scoped by allowlist to the org under test — so these tests can
// never charge anything else that happens to live in this database, and the
// allowlist half of the gate is exercised rather than bypassed.
const ON = (org: string): GateFlags => ({ enforced: true, allowlist: [org] });
const OFF: GateFlags = { enforced: false, allowlist: null };

async function seed(orgId: string, opts: { state?: string; watermarkSecsAgo?: number } = {}) {
  const id = await makeSandbox(pg!, { orgId, templateId: TPL }, { state: opts.state ?? 'running' });
  SBX.push(id);
  if (opts.watermarkSecsAgo != null) {
    await pg!`UPDATE sandbox_billing_watermark
                 SET billed_through = now() - (${opts.watermarkSecsAgo} || ' seconds')::interval,
                     storage_billed_through = now() - (${opts.watermarkSecsAgo} || ' seconds')::interval
               WHERE sandbox_id = ${id}`;
  }
  // started_at old enough that the sampler's compute clamp never truncates.
  await pg!`UPDATE sandboxes SET started_at = now() - interval '1 day' WHERE id = ${id}`;
  return id;
}

const spec = (id: string, orgId: string) =>
  ({ sandboxId: id, orgId, userId: null, cpu: 1, ramMb: 512, diskGb: 2 });

const balance = async (org: string): Promise<number> => {
  const r = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}`;
  return r.length ? Number(r[0].balance_micros) : 0;
};

// µ$ actually taken from the org, as a positive magnitude.
const usageDebits = async (org: string): Promise<number> => {
  const r = await pg!`SELECT COALESCE(SUM(-amount_micros), 0)::bigint AS m
                        FROM credit_ledger WHERE org_id = ${org} AND type = 'usage'`;
  return Number(r[0].m);
};

const usageRows = async (org: string): Promise<number> => {
  const r = await pg!`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${org} AND type = 'usage'`;
  return Number(r[0].n);
};

// Same cost formula every usage reader applies (storage rows are GiB-seconds
// against a per-GiB-HOUR price, hence /3600).
const eventMicros = async (where: { org?: string; sandbox?: string }): Promise<number> => {
  const r = where.sandbox
    ? await pg!`SELECT COALESCE(SUM(CASE WHEN size_class = 'storage' THEN quantity * unit_price_micros / 3600.0
                                         ELSE quantity * unit_price_micros END), 0) AS m
                  FROM billing_events WHERE sandbox_id = ${where.sandbox}`
    : await pg!`SELECT COALESCE(SUM(CASE WHEN size_class = 'storage' THEN quantity * unit_price_micros / 3600.0
                                         ELSE quantity * unit_price_micros END), 0) AS m
                  FROM billing_events WHERE org_id = ${where.org!}`;
  return Number(r[0].m);
};

const watermark = async (id: string) => {
  const r = await pg!`SELECT billed_through, finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  return r[0] ?? null;
};

/** Exactly what DELETE /v1/sandboxes/:id does to the row before it flushes. */
const softDelete = async (id: string, secsAgo = 0) => {
  await pg!`UPDATE sandboxes
               SET state = 'stopping',
                   deleted_at = now() - (${secsAgo} || ' seconds')::interval
             WHERE id = ${id}`;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // api-int runs every suite against one database. Establish the exact billing
  // generation and prices this suite asserts instead of inheriting the prior
  // suite's mode/cache (for example billingSentinel deliberately leaves dual).
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config
                             WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM},
                                           ${K.CPU_PRICE}, ${K.RAM_PRICE}, ${K.STORAGE_PRICE}, ${K.BILL_STORAGE})` as any;
  // Clear these before setting events: an inherited compact boundary can
  // correctly refuse a mode write until this process has observed it.
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM})`;
  __resetPolicyForTest();
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'billingSettlement.int');
  __setPolicyForTest(K.CPU_PRICE, 10);
  __setPolicyForTest(K.RAM_PRICE, 4);
  __setPolicyForTest(K.STORAGE_PRICE, 90);
  await setConfig(K.BILL_STORAGE, false, 'billingSettlement.int');
  // A disabled predecessor stamps an epoch when setConfig resumes events. This
  // suite asserts ordinary events-mode settlement, so remove that test-only
  // floor after the transition too.
  await pg`DELETE FROM app_config WHERE key = ${K.BILLING_RESUME_AT}`;
  await loadConfig();
  ORG = await makeOrg(pg);
  ORG2 = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, START_BALANCE);
  await makeCreditAccount(pg, ORG2, START_BALANCE);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of SBX) {
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await cleanupOrg(pg, ORG2);
  await pg`DELETE FROM app_config
            WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT}, ${K.COMPACT_READ_FROM},
                          ${K.CPU_PRICE}, ${K.RAM_PRICE}, ${K.STORAGE_PRICE}, ${K.BILL_STORAGE})`;
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

// ── 1. the stop flush actually takes the money ────────────────────────────

dbTest('a stop flush charges the org exactly the micros it metered', async () => {
  const id = await seed(ORG, { watermarkSecsAgo: 120 });
  const before = await balance(ORG);

  const res = await finalizeInterval({
    spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: false, flags: ON(ORG),
  });

  expect(res.billed).toBe(true);
  expect(res.micros).toBeGreaterThan(0);
  expect(res.debited).toBe(true);
  expect(res.debitedMicros).toBe(Math.round(res.micros));
  // The balance moved by the metered amount — not "a ledger row exists".
  expect(await balance(ORG)).toBe(before - res.debitedMicros);
  // And what we charged is what the usage readers will show for this sandbox.
  expect(await eventMicros({ sandbox: id })).toBe(res.debitedMicros);

  const led = await pg!`SELECT amount_micros, type, metadata FROM credit_ledger
                         WHERE idempotency_key = ${res.idempotencyKey!}`;
  expect(led.length).toBe(1);
  expect(Number(led[0].amount_micros)).toBe(-res.debitedMicros);
  expect(led[0].type).toBe('usage');
  expect((led[0].metadata as any).sandboxId).toBe(id);
});

// ── 2. idempotency ────────────────────────────────────────────────────────

dbTest('running the same flush twice debits exactly once', async () => {
  const id = await seed(ORG, { watermarkSecsAgo: 90 });
  const endAt = new Date();
  const first = await finalizeInterval({
    spec: spec(id, ORG), endAt, computeUntil: true, terminal: false, flags: ON(ORG),
  });
  const afterFirst = await balance(ORG);
  expect(first.debitedMicros).toBeGreaterThan(0);

  // The identical call again. The watermark advanced to endAt, so there is no
  // interval left to claim and nothing to charge.
  const second = await finalizeInterval({
    spec: spec(id, ORG), endAt, computeUntil: true, terminal: false, flags: ON(ORG),
  });
  expect(second.billed).toBe(false);
  expect(second.debitedMicros).toBe(0);
  expect(await balance(ORG)).toBe(afterFirst);

  // And the business key itself holds: replaying the debit under the interval's
  // key (what an ops re-run out of the log would do) collapses to the one row.
  const replay = await applyCreditAdjustment({
    orgId: ORG, amountMicros: -first.debitedMicros, type: 'usage',
    idempotencyKey: first.idempotencyKey!, description: 'replay',
  });
  expect(replay.applied).toBe(false);
  expect(await balance(ORG)).toBe(afterFirst);
});

dbTest('two concurrent flushes of one interval charge it once, not twice', async () => {
  const id = await seed(ORG, { watermarkSecsAgo: 300 });
  const before = await balance(ORG);
  const [a, b] = await Promise.all([
    finalizeInterval({ spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: true, flags: ON(ORG) }),
    finalizeInterval({ spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: true, flags: ON(ORG) }),
  ]);
  const winners = [a, b].filter((r) => r.billed);
  expect(winners.length).toBe(1);
  expect(before - (await balance(ORG))).toBe(winners[0].debitedMicros);
  expect(await eventMicros({ sandbox: id })).toBe(winners[0].debitedMicros);
});

// ── 2b. settling inside the caller's transaction (the stop path) ──────────

dbTest("a rolled-back stop takes its debit with it — no charge for a stop that didn't happen", async () => {
  const id = await seed(ORG, { watermarkSecsAgo: 100 });
  const before = await balance(ORG);
  const beforeWm = (await watermark(id)).billed_through;

  await db.transaction(async (tx) => {
    const res = await finalizeInterval({
      spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: false,
      tx: tx as any, flags: ON(ORG),
    });
    expect(res.debitedMicros).toBeGreaterThan(0);
    // The host's completion turns out to be un-committable.
    throw new Error('caller rolled back');
  }).catch(() => {});

  // Metering, watermark and money all rolled back together. The interval is
  // still owed, and still claimable.
  expect(await balance(ORG)).toBe(before);
  expect(await eventMicros({ sandbox: id })).toBe(0);
  expect(new Date((await watermark(id)).billed_through).getTime())
    .toBe(new Date(beforeWm).getTime());
});

dbTest('a debit that cannot be written rolls back the claim without wedging the caller', async () => {
  const id = await seed(ORG, { watermarkSecsAgo: 100 });
  const before = await balance(ORG);
  const beforeWm = (await watermark(id)).billed_through;

  await db.transaction(async (tx) => {
    // Caller work that MUST survive: this is the state transition a stop
    // completion is really about.
    await tx.execute(sqlExpr`UPDATE sandboxes SET error_message = 'settlement-probe' WHERE id = ${id}`);

    // A spec whose µ$ total overflows the int8 balance: the metering rows are
    // themselves valid bigints, so it is the DEBIT that fails.
    let failed = false;
    try {
      await finalizeInterval({
        spec: { ...spec(id, ORG), cpu: 2e16 }, endAt: new Date(),
        computeUntil: true, terminal: false, tx: tx as any, flags: ON(ORG),
      });
    } catch { failed = true; }
    expect(failed).toBe(true);

    // The caller's transaction is still usable. Without the SAVEPOINT this
    // statement would fail with 25P02 (current transaction is aborted) and the
    // stop would be wedged — a box stuck in 'stopping' bills compute forever,
    // which is far worse than one unbilled interval.
    const ok = await tx.execute(sqlExpr`SELECT 1 AS ok`) as any[];
    expect(ok.length).toBe(1);
  });

  // The transition committed; the claim did not.
  const row = await pg!`SELECT error_message FROM sandboxes WHERE id = ${id}`;
  expect(row[0].error_message).toBe('settlement-probe');
  expect(await balance(ORG)).toBe(before);
  expect(await eventMicros({ sandbox: id })).toBe(0);
  expect(new Date((await watermark(id)).billed_through).getTime())
    .toBe(new Date(beforeWm).getTime());
});

dbTest('a committed stop transaction settles the residual through the outbox', async () => {
  // CONTRACT CHANGE (settlement outbox): a flush that runs inside the CALLER'S
  // transaction can no longer debit inside it — the ledger is a GLOBAL table and
  // the metering is regional, so the two halves cannot share a transaction
  // (db/ownership.ts). The flush records what it owes in
  // billing_settlement_outbox with the state change, and the money moves when
  // those rows ship. Production leans on the region-leader shipper for this
  // path; the test ships explicitly so it can assert the result synchronously.
  const id = await seed(ORG, { watermarkSecsAgo: 70 });
  const before = await balance(ORG);
  let res!: Awaited<ReturnType<typeof finalizeInterval>>;

  // Exactly the shape of the host-completion handler: state transition and
  // residual flush in ONE transaction.
  await db.transaction(async (tx) => {
    res = await finalizeInterval({
      spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: false,
      tx: tx as any, flags: ON(ORG),
    });
    await tx.execute(sqlExpr`UPDATE sandboxes SET state = 'stopped', stopped_at = now() WHERE id = ${id}`);
  });

  // Owed, recorded, and not yet crossed.
  expect(res.debitedMicros).toBe(0);
  expect(res.settlement?.shipped).toBe(false);
  expect((res.settlement?.keys ?? []).length).toBeGreaterThan(0);
  expect(before - (await balance(ORG))).toBe(0);

  const shipped = await shipKeys(res.settlement!.keys);
  expect(shipped.debitedMicros).toBeGreaterThan(0);
  expect(before - (await balance(ORG))).toBe(shipped.debitedMicros);
  expect(await eventMicros({ sandbox: id })).toBe(shipped.debitedMicros);
});

// ── 3. delete ─────────────────────────────────────────────────────────────

dbTest('deleting a box with a residual interval debits exactly once', async () => {
  const id = await seed(ORG, { watermarkSecsAgo: 75 });
  const before = await balance(ORG);
  // The handler stamps deleted_at + 'stopping' first, then flushes with the
  // PRE-transition facts it captured.
  await softDelete(id);

  const res = await finalizeInterval({
    spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: true, flags: ON(ORG),
  });
  expect(res.debitedMicros).toBeGreaterThan(0);
  expect(before - (await balance(ORG))).toBe(res.debitedMicros);
  expect((await watermark(id)).finalized_at).not.toBeNull();

  // The reconciler's close-out sweep must not charge for it a second time.
  const afterDelete = await balance(ORG);
  await closeDeletedWatermarks(ON(ORG));
  expect(await balance(ORG)).toBe(afterDelete);
  expect(await eventMicros({ sandbox: id })).toBe(res.debitedMicros);
});

// ── 4. enforcement scope ──────────────────────────────────────────────────

dbTest('with enforcement off the usage is still metered and NOTHING is charged', async () => {
  const id = await seed(ORG, { watermarkSecsAgo: 120 });
  const before = await balance(ORG);
  const rowsBefore = await usageRows(ORG);

  const res = await finalizeInterval({
    spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: false, flags: OFF,
  });

  // Metering is universal — the usage record is the accounting truth whether or
  // not this org is being charged yet.
  expect(res.billed).toBe(true);
  expect(res.micros).toBeGreaterThan(0);
  expect(await eventMicros({ sandbox: id })).toBe(Math.round(res.micros));
  // Charging is not.
  expect(res.debited).toBe(false);
  expect(res.debitedMicros).toBe(0);
  expect(await balance(ORG)).toBe(before);
  expect(await usageRows(ORG)).toBe(rowsBefore);
});

dbTest('an org outside the enforcement allowlist is metered but never charged', async () => {
  const id = await seed(ORG, { watermarkSecsAgo: 60 });
  const before = await balance(ORG);
  // Enforcement is ON — for somebody else.
  const res = await finalizeInterval({
    spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: false,
    flags: { enforced: true, allowlist: ['org_someone_else'] },
  });
  expect(res.billed).toBe(true);
  expect(res.debited).toBe(false);
  expect(await balance(ORG)).toBe(before);
});

// ── 5. the reconciler close-out ───────────────────────────────────────────

dbTest('the reconciler bills a soft-deleted residual instead of dropping it', async () => {
  // A delete whose own flush never landed (the fire-and-forget promise lost to a
  // process exit). The watermark is still open, so the interval is still owed.
  const id = await seed(ORG, { watermarkSecsAgo: 120 });
  await softDelete(id, 5);
  const before = await balance(ORG);

  await closeDeletedWatermarks(ON(ORG));

  const charged = before - (await balance(ORG));
  expect(charged).toBeGreaterThan(0);
  // Billed to deleted_at, NOT to now(): ~115s of the 120s interval.
  expect(await eventMicros({ sandbox: id })).toBe(charged);
  expect((await watermark(id)).finalized_at).not.toBeNull();

  // A late delete flush arriving afterwards must find nothing left to bill.
  const after = await balance(ORG);
  const late = await finalizeInterval({
    spec: spec(id, ORG), endAt: new Date(), computeUntil: true, terminal: true, flags: ON(ORG),
  });
  expect(late.billed).toBe(false);
  expect(await balance(ORG)).toBe(after);
});

dbTest('the close-out never bills a pool VM — it closes it', async () => {
  // Pool VMs are platform inventory. The sampler skips them, so their watermark
  // never advances; billing the residual on delete would charge the pool's org
  // for the box's whole life.
  const id = await seed(ORG, { watermarkSecsAgo: 200 });
  await pg!`UPDATE sandboxes SET metadata = ${pg!.json({ pool: 'true' })} WHERE id = ${id}`;
  await softDelete(id, 5);
  const before = await balance(ORG);

  await closeDeletedWatermarks(ON(ORG));

  expect(await balance(ORG)).toBe(before);
  expect(await eventMicros({ sandbox: id })).toBe(0);
  expect((await watermark(id)).finalized_at).not.toBeNull();
});

dbTest('the close-out stamps a long-deleted sandbox closed WITHOUT back-charging it', async () => {
  // Deleted two days ago with an open watermark: the flush never ran at all.
  // Charging today for an interval that ended then is worse than forfeiting it,
  // so this one is closed silently — but it IS closed, so no cycle can bill it.
  const id = await seed(ORG, { watermarkSecsAgo: 300 });
  await softDelete(id, 48 * 3600);
  const before = await balance(ORG);

  await closeDeletedWatermarks(ON(ORG));

  expect(await balance(ORG)).toBe(before);
  expect(await eventMicros({ sandbox: id })).toBe(0);
  expect((await watermark(id)).finalized_at).not.toBeNull();
});

// ── 6. the reconciliation the whole design exists to make true ────────────

dbTest('over a full lifecycle, metered micros == charged micros for the org', async () => {
  // ORG2 is untouched by the tests above, so this is a clean ledger to reconcile.
  // Prices are whole µ$ and storage billing is off, so this is exact — no epsilon.
  expect(await eventMicros({ org: ORG2 })).toBe(0);
  expect(await usageDebits(ORG2)).toBe(0);

  // 1. a box runs, and the 60s sampler takes a sample.
  const a = await seed(ORG2, { watermarkSecsAgo: 200 });
  await sampleUptime(ON(ORG2), { orgId: ORG2 });

  // 2. it runs a while longer and is stopped — the residual since the last
  //    sample is the money the old code dropped on the floor.
  await pg!`UPDATE sandbox_billing_watermark
               SET billed_through = now() - interval '45 seconds'
             WHERE sandbox_id = ${a}`;
  await finalizeInterval({
    spec: spec(a, ORG2), endAt: new Date(), computeUntil: true, terminal: false, flags: ON(ORG2),
  });
  await pg!`UPDATE sandboxes SET state = 'stopped', stopped_at = now() WHERE id = ${a}`;

  // 3. and is deleted.
  await softDelete(a);
  await finalizeInterval({
    spec: spec(a, ORG2), endAt: new Date(), computeUntil: true, terminal: true, flags: ON(ORG2),
  });

  // 4. a second box is deleted by a path that never flushes (sweep-failed,
  //    auto-delete, a host-loss reap) and the reconciler closes it out.
  const b = await seed(ORG2, { watermarkSecsAgo: 80 });
  await softDelete(b, 3);
  await closeDeletedWatermarks(ON(ORG2));

  const metered = await eventMicros({ org: ORG2 });
  const charged = await usageDebits(ORG2);
  expect(metered).toBeGreaterThan(0);
  expect(charged).toBe(metered);
  // …and the balance agrees with the ledger.
  expect(await balance(ORG2)).toBe(START_BALANCE - charged);
});

dbTest('the sampler settles inside its own claim transaction', async () => {
  const id = await seed(ORG, { watermarkSecsAgo: 150 });
  const before = await balance(ORG);
  // Org-wide deltas: a cycle bills every sandbox this org owns, and the earlier
  // fixtures are still 'running', so comparing one sandbox's rows against the
  // balance move would be a slow-CI flake waiting to happen.
  const beforeMetered = await eventMicros({ org: ORG });
  const beforeThis = await eventMicros({ sandbox: id });

  await sampleUptime(ON(ORG), { orgId: ORG });

  expect((await eventMicros({ sandbox: id })) - beforeThis).toBeGreaterThan(0);
  const metered = (await eventMicros({ org: ORG })) - beforeMetered;
  expect(before - (await balance(ORG))).toBe(metered);

  // The invariant holds cycle after cycle, not just on the first one: whatever
  // the next cycle meters is exactly what it charges (and it charges nothing at
  // all if it meters nothing).
  const midBalance = await balance(ORG);
  const midMetered = await eventMicros({ org: ORG });
  await sampleUptime(ON(ORG), { orgId: ORG });
  expect(midBalance - (await balance(ORG))).toBe((await eventMicros({ org: ORG })) - midMetered);
});
