// The locked claim must be guarded BEFORE the plan/outbox terminal COMMIT.
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { finalizeInterval } from './billingFinalize';
import { K, setConfig, loadConfig } from './config';
import { SQL } from 'drizzle-orm';

let pg: ReturnType<typeof postgres>, org = '', tpl = '';
const ids: string[] = [], keys = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.BILL_STORAGE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM];
let saved: any[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); saved = await pg`SELECT * FROM app_config WHERE key = ANY(${keys})`;
  org = await makeOrg(pg); tpl = await makeTemplate(pg);
  await pg`INSERT INTO app_config(key,value,updated_by) VALUES (${K.COMPACT_READ_FROM}, ${pg.json(new Date(0).toISOString())}, 'claim-tail-test')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  await loadConfig();
  await setConfig(K.BILLING_WRITE_MODE, 'accumulators', 'claim-tail-test');
  await setConfig(K.BILLING_ENFORCED, false, 'claim-tail-test');
  await setConfig(K.BILL_STORAGE, true, 'claim-tail-test');
  await loadConfig();
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ANY(${keys})`;
  for (const r of saved) await pg`INSERT INTO app_config(key,value,updated_by,updated_at)
    VALUES (${r.key},${pg.json(r.value)},${r.updated_by},${r.updated_at})`;
  await loadConfig();
  for (const table of ['billing_settlement_outbox', 'billing_usage_segments', 'billing_events', 'sandbox_billing_watermark', 'sandboxes']) {
    await pg.unsafe(`DELETE FROM ${table} WHERE ${table === 'sandboxes' ? 'id' : 'sandbox_id'} = ANY($1)`, [ids]);
  }
  await pg`DELETE FROM templates WHERE id = ${tpl}`; await cleanupOrg(pg, org); await pg.end();
});
async function fixture() {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl }, { state: 'running' }); ids.push(id);
  const at = new Date(Date.now() - 90_000);
  await pg`UPDATE sandbox_billing_watermark SET billed_through=${at}, storage_billed_through=${at} WHERE sandbox_id=${id}`;
  return { spec: { sandboxId: id, orgId: org, userId: null, cpu: 1, ramMb: 512, diskGb: 2 },
    endAt: new Date(), computeUntil: true, terminal: true, shipLater: true };
}
dbTest('owned accumulator sends its guarded claim first in the terminal COMMIT batch', async () => {
  const args = await fixture(), transaction = db.transaction.bind(db);
  let texts: string[] = [];
  const spy = spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => transaction((tx: any) => fn(new Proxy(tx, {
    get(target, prop) {
      if (prop === 'send') return async (queries: SQL[], opts: any) => {
        if (opts?.commit) texts = queries.map(q => tx.dialect.sqlToQuery(q).sql);
        return target.send(queries, opts);
      };
      const v = Reflect.get(target, prop); return typeof v === 'function' ? v.bind(target) : v;
    },
  })), ...rest)) as any);
  try {
    expect((await finalizeInterval(args)).billed).toBe(true);
    expect(texts[0], 'claim still awaited ahead of COMMIT batch: extra DELETE flight').toContain('UPDATE sandbox_billing_watermark');
    expect(texts[0]).toContain('AS checked');
    expect(texts.slice(1).some(t => t.includes('billing_usage_segments'))).toBe(true);
    expect(texts.some(t => t.includes('INSERT INTO billing_settlement_outbox'))).toBe(true);
  } finally { spy.mockRestore(); }
});

for (const fault of ['missing', 'version'] as const) dbTest(`terminal claim ${fault} mismatch aborts before speculative plan or settlement commits`, async () => {
  const args = await fixture(), id = args.spec.sandboxId;
  const [before] = await pg`SELECT billed_through::text AS at, open_ver FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  const fn = `claim_tail_${fault}_${process.pid}`;
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.sandbox_id = '${id}' AND NEW.finalized_at IS NOT NULL THEN
      ${fault === 'missing' ? 'RETURN NULL;' : 'NEW.open_ver := NEW.open_ver + 1;'}
    END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE ON sandbox_billing_watermark FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  let error: any;
  try { await finalizeInterval(args); } catch (e) { error = e; }
  finally { await pg.unsafe(`DROP TRIGGER ${fn} ON sandbox_billing_watermark`); await pg.unsafe(`DROP FUNCTION ${fn}()`); }
  expect(error, 'zero-row or wrong-version claim must abort rather than commit speculative settlement').toBeDefined();
  expect(error.cause?.code ?? error.code).toBe('22012');
  const [after] = await pg`SELECT finalized_at, billed_through::text AS at, open_ver FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  expect(after.at).toBe(before.at); expect(after.open_ver).toBe(before.open_ver); expect(after.finalized_at).toBeNull();
  for (const table of ['billing_usage_segments', 'billing_events', 'billing_settlement_outbox']) {
    const [r] = await pg.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE sandbox_id=$1`, [id]); expect(r.n).toBe(0);
  }
  expect((await finalizeInterval(args)).billed).toBe(true);
});
