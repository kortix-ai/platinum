// Standalone flush final batch owns COMMIT; caller-owned SAVEPOINT never does.
import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { finalizeInterval, type TxLike } from './billingFinalize';
import { K, setConfig, loadConfig } from './config';
import { settlementBatch, recordSettlementRows } from './billingSettlementShip';
import { closeOpenSegmentsQuery } from './billingSegmentWriter';
import { pipelinedTransaction } from './db/pipeline';
import { sql, SQL } from 'drizzle-orm';

let pg: ReturnType<typeof postgres>;
let ORG = '', TPL = '';
const ids: string[] = [];
let saved: any[] = [];
const keys = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.BILLING_ENFORCED, K.BILL_STORAGE];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  saved = await pg`SELECT * FROM app_config WHERE key = ANY(${keys})`;
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'flush-tail-commit-test');
  await setConfig(K.BILLING_ENFORCED, false, 'flush-tail-commit-test');
  await setConfig(K.BILL_STORAGE, true, 'flush-tail-commit-test');
  await loadConfig();
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ANY(${keys})`;
  for (const r of saved) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
      VALUES (${r.key}, ${pg.json(r.value)}, ${r.updated_by}, ${r.updated_at})`;
  }
  await loadConfig();
  await pg`DELETE FROM billing_settlement_outbox WHERE sandbox_id = ANY(${ids})`;
  await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ANY(${ids})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${ids})`;
  await pg`DELETE FROM sandboxes WHERE id = ANY(${ids})`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

async function fixture() {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: TPL }, { state: 'running' });
  ids.push(id);
  const at = new Date(Date.now() - 90_000);
  await pg`UPDATE sandbox_billing_watermark SET billed_through = ${at}, storage_billed_through = ${at}
    WHERE sandbox_id = ${id}`;
  return {
    spec: { sandboxId: id, orgId: ORG, userId: null, cpu: 1, ramMb: 512, diskGb: 2 },
    endAt: new Date(), computeUntil: true, terminal: true, shipLater: true,
  };
}

dbTest('standalone returns only after final close and all outbox keys are committed', async () => {
  const args = await fixture();
  const result = await finalizeInterval(args);
  expect(result.billed).toBe(true);
  expect(result.settlement?.keys.length).toBeGreaterThan(0);
  const [wm] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${args.spec.sandboxId}`;
  expect(wm.finalized_at).not.toBeNull();
  const segs = await pg`SELECT ended_at, close_reason FROM billing_usage_segments WHERE sandbox_id = ${args.spec.sandboxId}`;
  expect(segs.length).toBeGreaterThan(0);
  expect(segs.every((s) => s.ended_at != null && s.close_reason === 'delete')).toBe(true);
  const owed = await pg`SELECT key FROM billing_settlement_outbox WHERE sandbox_id = ${args.spec.sandboxId}`;
  expect(owed.map((r) => r.key).sort()).toEqual(result.settlement!.keys.slice().sort());
  const again = await finalizeInterval(args);
  expect(again.billed).toBe(false);
  expect(again.settlement).toBeNull();
});

for (const at of ['close', 'outbox'] as const) {
  dbTest(`standalone ${at} failure rolls back even with COMMIT in its batch and pool is reusable`, async () => {
    const args = await fixture();
    const id = args.spec.sandboxId;
    const [original] = await pg`SELECT billed_through::text AS at, open_ver FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    // Fault the real final SQL on just this fixture. Never replace the commit
    // owner with a mock: an aborted COMMIT must not be mistaken for success.
    await pg.unsafe(`CREATE OR REPLACE FUNCTION flush_tail_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.sandbox_id = '${id}' THEN RAISE EXCEPTION 'flush tail ${at} fault' USING ERRCODE = '22012'; END IF; RETURN NEW; END $$`);
    const table = at === 'close' ? 'billing_usage_segments' : 'billing_settlement_outbox';
    const operation = at === 'close' ? 'UPDATE' : 'INSERT';
    const condition = at === 'close' ? 'WHEN (NEW.ended_at IS NOT NULL)' : '';
    await pg.unsafe(`CREATE TRIGGER flush_tail_fault BEFORE ${operation} ON ${table} FOR EACH ROW ${condition} EXECUTE FUNCTION flush_tail_fault()`);
    let caught: any;
    try { await finalizeInterval(args); } catch (e) { caught = e; }
    finally {
      await pg.unsafe(`DROP TRIGGER flush_tail_fault ON ${table}`);
      await pg`DROP FUNCTION flush_tail_fault()`;
    }
    expect(caught).toBeDefined();
    expect(caught.cause?.code ?? caught.code).toBe('22012');
    const [wm] = await pg`SELECT finalized_at, billed_through::text AS at, open_ver FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    expect(wm.at).toBe(original.at);
    expect(wm.open_ver).toBe(original.open_ver);
    expect(wm.finalized_at).toBeNull();
    for (const name of ['billing_usage_segments', 'billing_events', 'billing_settlement_outbox']) {
      const [r] = await pg.unsafe(`SELECT count(*)::int AS n FROM ${name} WHERE sandbox_id = $1`, [id]);
      expect(r.n).toBe(0);
    }
    expect((await db.execute(sql`SELECT 1 AS ok`))[0].ok).toBe(1);
    expect((await finalizeInterval(args)).billed).toBe(true);
  });
}

dbTest('zero-outbox terminal still commits its required segment close', async () => {
  const args = await fixture();
  await finalizeInterval({ ...args, terminal: false });
  const [prior] = await pg`SELECT count(*)::int AS n FROM billing_usage_segments WHERE sandbox_id = ${args.spec.sandboxId} AND ended_at IS NULL`;
  expect(prior.n).toBeGreaterThan(0);
  const result = await finalizeInterval({ ...args, endAt: new Date(0), computeUntil: false });
  expect(result.settlement).toBeNull();
  const [after] = await pg`SELECT count(*)::int AS n FROM billing_usage_segments WHERE sandbox_id = ${args.spec.sandboxId} AND ended_at IS NULL`;
  expect(after.n).toBe(0);
  const [wm] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${args.spec.sandboxId}`;
  expect(wm.finalized_at).not.toBeNull();
});

dbTest('caller-owned pipelined transaction retains SAVEPOINT and outer rollback authority', async () => {
  const args = await fixture();
  await expect(pipelinedTransaction(db, async (parent) => {
    const result = await finalizeInterval({ ...args, tx: parent as unknown as TxLike });
    expect(result.billed).toBe(true);
    expect((await parent.execute(sql`SELECT 1 AS ok`))[0].ok).toBe(1);
    // Separate observer cannot see the uncommitted flush.
    const [wm] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${args.spec.sandboxId}`;
    expect(wm.finalized_at).toBeNull();
    throw new Error('outer rollback');
  })).rejects.toThrow('outer rollback');
  const [wm] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${args.spec.sandboxId}`;
  expect(wm.finalized_at).toBeNull();
});

dbTest('pure outbox batch preserves keys on conflict, rounding, filters and defaults', async () => {
  const args = await fixture();
  const row = { key: `tail_${args.spec.sandboxId}`, kind: 'flush' as const, target: 'org' as const,
    orgId: ORG, sandboxId: args.spec.sandboxId, periodStart: new Date().toISOString(), micros: 1.6 };
  const batch = settlementBatch([row, { ...row, key: 'skip', micros: 0.4 }]);
  expect(batch.keys).toEqual([row.key]);
  expect(batch.queries.length).toBe(1);
  await db.transaction((tx) => recordSettlementRows(tx, [row]));
  const repeated = settlementBatch([row]);
  await pipelinedTransaction(db, (tx) => tx.send(repeated.queries, { commit: true }));
  expect(repeated.keys).toEqual([row.key]);
  const [saved] = await pg`SELECT micros, settles, bump_debited, user_id, metadata FROM billing_settlement_outbox WHERE key = ${row.key}`;
  expect(Number(saved.micros)).toBe(2);
  expect(saved.settles).toBe(1);
  expect(saved.bump_debited).toBe(false);
  expect(saved.user_id).toBeNull();
  expect(saved.metadata).toBeNull();
  expect(closeOpenSegmentsQuery('delete', {})).toBeNull();
  expect(closeOpenSegmentsQuery('delete', { sandboxIds: [] })).toBeNull();
});
