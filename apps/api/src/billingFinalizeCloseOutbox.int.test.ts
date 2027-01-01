// The final segment close and outbox may share a flight, never a commit boundary.
// Hold the close's ANSWER, not its SQL: the outbox must already have been sent,
// and the flush must not return until both answers have been joined. Real SQL
// and a caller-owned SAVEPOINT pin rollback and connection reuse too.
import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { finalizeInterval, type TxLike } from './billingFinalize';
import { K, setConfig, loadConfig } from './config';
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
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'flush-close-outbox-test');
  await setConfig(K.BILLING_ENFORCED, false, 'flush-close-outbox-test');
  await setConfig(K.BILL_STORAGE, true, 'flush-close-outbox-test');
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
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const isClose = (s: string) => /UPDATE billing_usage_segments\s+SET ended_at = settled_through, close_reason/.test(s);
const isOutbox = (s: string) => /INSERT INTO billing_settlement_outbox/.test(s);

// Delegate every transaction to the real SAVEPOINT implementation, substituting
// only execute's answer. The real connection, statements and rollback stay real.
function observed(parent: any, hook: (text: string, run: () => Promise<any>, fail: () => Promise<any>) => Promise<any>): TxLike {
  return {
    execute: (q: any) => parent.execute(q),
    transaction: (fn: any) => parent.transaction((tx: any) => fn(new Proxy(tx, {
      get(target, prop) {
        if (prop === 'execute') return (q: SQL) => hook(tx.dialect.sqlToQuery(q).sql, () => tx.execute(q), () => tx.execute(sql`SELECT 1 / 0`));
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }))),
  };
}

dbTest('outbox is sent behind the close before its answer; the flush still joins the close', async () => {
  const args = await fixture();
  const closeSent = deferred<void>(), outboxSent = deferred<void>(), release = deferred<void>();
  let returned = false;
  await db.transaction(async (parent) => {
    const tx = observed(parent, async (text, run) => {
      const result = run();
      if (isClose(text)) {
        closeSent.resolve();
        const rows = await result;
        await release.promise;
        return rows;
      }
      if (isOutbox(text)) outboxSent.resolve();
      return result;
    });
    const pending = finalizeInterval({ ...args, tx }).then((v) => { returned = true; return v; });
    try {
      await closeSent.promise;
      const sent = await Promise.race([outboxSent.promise.then(() => true), Bun.sleep(1000).then(() => false)]);
      expect(sent, 'outbox waits for the close answer instead of sharing its flight').toBe(true);
      expect(returned).toBe(false);
    } finally { release.resolve(); }
    const result = await pending;
    expect(result.billed).toBe(true);
    expect(result.settlement?.keys.length).toBeGreaterThan(0);
  });
  const [wm] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = ${args.spec.sandboxId}`;
  expect(wm.finalized_at).not.toBeNull();
  const segs = await pg`SELECT ended_at FROM billing_usage_segments WHERE sandbox_id = ${args.spec.sandboxId}`;
  expect(segs.length).toBeGreaterThan(0);
  expect(segs.every((r) => r.ended_at !== null)).toBe(true);
});

for (const failure of ['close', 'outbox'] as const) {
  dbTest(`${failure} failure rolls back the whole flush SAVEPOINT and leaves its parent usable`, async () => {
    const args = await fixture();
    const original = await pg`SELECT billed_through::text AS at FROM sandbox_billing_watermark WHERE sandbox_id = ${args.spec.sandboxId}`;
    let sawClose = false, sawOutbox = false;
    await db.transaction(async (parent) => {
      const tx = observed(parent, async (text, run, fail) => {
        sawClose ||= isClose(text);
        sawOutbox ||= isOutbox(text);
        // A real SQL error poisons the SAVEPOINT; the statement sent behind it
        // must be joined too, before the rollback makes this connection usable.
        if ((failure === 'close' && isClose(text)) || (failure === 'outbox' && isOutbox(text))) {
          return fail();
        }
        return run();
      });
      let caught: any;
      try { await finalizeInterval({ ...args, tx }); } catch (e) { caught = e; }
      expect(caught).toBeDefined();
      expect(caught.cause?.code ?? caught.code).toBe('22012');
      expect(sawClose).toBe(true);
      expect(sawOutbox).toBe(true);
      const rows = await parent.execute(sql`SELECT 1 AS ok`);
      expect(rows[0].ok).toBe(1);
    });
    const [wm] = await pg`SELECT finalized_at, billed_through::text AS at FROM sandbox_billing_watermark WHERE sandbox_id = ${args.spec.sandboxId}`;
    expect(wm.finalized_at).toBeNull();
    expect(wm.at).toBe(original[0].at);
    for (const table of ['billing_usage_segments', 'billing_events', 'billing_settlement_outbox']) {
      const rows = await pg.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE sandbox_id = $1`, [args.spec.sandboxId]);
      expect(rows[0].n, table).toBe(0);
    }
  });
}
