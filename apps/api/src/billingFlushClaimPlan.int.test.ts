// Claim fencing remains safe with main's server-guarded terminal plan batch.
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
  // Owned disposable DB fixtures only: no historical rows need a cutover.
  await pg`INSERT INTO app_config(key,value,updated_by) VALUES (${K.COMPACT_READ_FROM}, ${pg.json(new Date(0).toISOString())}, 'claim-plan-test')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  await loadConfig();
  await setConfig(K.BILLING_WRITE_MODE, 'accumulators', 'claim-plan-test');
  await setConfig(K.BILLING_ENFORCED, false, 'claim-plan-test');
  await setConfig(K.BILL_STORAGE, true, 'claim-plan-test');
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
function deferred() {
  let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve };
}
const isPlan = (text: string) => /(?:INSERT INTO|UPDATE) billing_usage_segments/.test(text);

dbTest('owned accumulator sends claim guard before its plan in one terminal batch', async () => {
  const args = await fixture(), release = deferred(), claimed = deferred(), planned = deferred();
  const transaction = db.transaction.bind(db);
  let returned = false;
  const spy = spyOn(db, 'transaction').mockImplementation(((fn: any, ...rest: any[]) => transaction((tx: any) => fn(new Proxy(tx, {
    get(target, prop) {
      if (prop === 'send') return async (queries: SQL[], opts: any) => {
        const texts = queries.map(q => tx.dialect.sqlToQuery(q).sql);
        if (opts?.commit && texts.some(isPlan)) {
          // The claim reply is no longer a separate client flight. The first
          // server statement must reject a zero-row/wrong-version claim before
          // any plan statement can execute or COMMIT can become durable.
          expect(texts[0]).toContain('UPDATE sandbox_billing_watermark');
          expect(texts[0]).toContain('AS checked');
          expect(texts.slice(1).some(isPlan)).toBe(true);
          claimed.resolve();
          await release.promise;
          planned.resolve();
        }
        return target.send(queries, opts);
      };
      const v = Reflect.get(target, prop); return typeof v === 'function' ? v.bind(target) : v;
    },
  })), ...rest)) as any);
  let pending: Promise<any> | undefined;
  try {
    pending = finalizeInterval(args).then(r => { returned = true; return r; });
    await claimed.promise;
    const sent = await Promise.race([planned.promise.then(() => true), Bun.sleep(300).then(() => false)]);
    expect(sent, 'the plan must stay behind the guarded claim in its terminal batch').toBe(false);
    expect(returned).toBe(false);
    const [wm] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id=${args.spec.sandboxId}`;
    expect(wm.finalized_at).toBeNull();
  } finally { release.resolve(); await pending; spy.mockRestore(); }
  expect(await Promise.race([planned.promise.then(() => true), Bun.sleep(300).then(() => false)]),
    'the successful claim must send its guarded plan with the terminal batch').toBe(true);
  const [wm] = await pg`SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id=${args.spec.sandboxId}`;
  expect(wm.finalized_at).not.toBeNull();
});

for (const fault of ['claim', 'plan', 'sql'] as const) dbTest(`owned accumulator ${fault} failure leaves no settlement and permits retry`, async () => {
  const args = await fixture(), id = args.spec.sandboxId;
  const [before] = await pg`SELECT billed_through::text AS at, open_ver FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  const table = fault === 'plan' ? 'billing_usage_segments' : 'sandbox_billing_watermark';
  const op = fault === 'plan' ? 'INSERT' : 'UPDATE';
  const fn = `claim_plan_${process.pid}`;
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.sandbox_id = '${id}' THEN ${fault === 'sql' ? "RAISE EXCEPTION 'claim SQL fault' USING ERRCODE = '22012';" : 'RETURN NULL;'} END IF;
    RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE ${op} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  let error: any, result: any;
  try { result = await finalizeInterval(args); } catch (e) { error = e; }
  finally { await pg.unsafe(`DROP TRIGGER ${fn} ON ${table}`); await pg.unsafe(`DROP FUNCTION ${fn}()`); }
  // The owned terminal batch guards the claim's row count server-side. A
  // zero-row claim must abort the whole flight, just like a plan/SQL fault;
  // no speculative settlement may survive. The retry below must still win.
  expect(error).toBeDefined(); expect(error.cause?.code ?? error.code).toBe('22012');
  const [after] = await pg`SELECT finalized_at, billed_through::text AS at, open_ver FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  expect(after.at).toBe(before.at); expect(after.open_ver).toBe(before.open_ver); expect(after.finalized_at).toBeNull();
  for (const table of ['billing_usage_segments', 'billing_events', 'billing_settlement_outbox']) {
    const [r] = await pg.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE sandbox_id=$1`, [id]); expect(r.n).toBe(0);
  }
  expect((await finalizeInterval(args)).billed).toBe(true);
});

for (const fault of ['accumulate', 'close'] as const) dbTest(`${fault} row-count mismatch rolls back watermark and existing segments`, async () => {
  const args = await fixture(), id = args.spec.sandboxId;
  await finalizeInterval({ ...args, terminal: false });
  // The first settlement leaves storage open. Advance time to accumulate, or
  // alter its shape to force closing the old segment before opening another.
  const next = { ...args, endAt: new Date(args.endAt.getTime() + 60_000),
    spec: { ...args.spec, diskGb: fault === 'close' ? 3 : 2 } };
  const before = await pg`SELECT * FROM billing_usage_segments WHERE sandbox_id=${id} ORDER BY id`;
  const [wmBefore] = await pg`SELECT billed_through::text AS at, open_ver FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  const fn = `claim_plan_mismatch_${process.pid}`;
  const condition = fault === 'close' ? 'NEW.ended_at IS NOT NULL' : 'NEW.ended_at IS NULL';
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.sandbox_id = '${id}' AND ${condition} THEN RETURN NULL; END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${fn} BEFORE UPDATE ON billing_usage_segments FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  try {
    let error: any; try { await finalizeInterval(next); } catch (e) { error = e; }
    expect(error).toBeDefined(); expect(error.cause?.code ?? error.code).toBe('22012');
  }
  finally { await pg.unsafe(`DROP TRIGGER ${fn} ON billing_usage_segments`); await pg.unsafe(`DROP FUNCTION ${fn}()`); }
  const after = await pg`SELECT * FROM billing_usage_segments WHERE sandbox_id=${id} ORDER BY id`;
  expect([...after]).toEqual([...before]);
  const [wm] = await pg`SELECT billed_through::text AS at, open_ver FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  expect(wm).toEqual(wmBefore);
  expect((await finalizeInterval(next)).billed).toBe(true);
});

dbTest('20 concurrent terminal flushes commit one complete settlement without pool hang', async () => {
  const args = await fixture();
  const runs = await Promise.all(Array.from({ length: 20 }, () => finalizeInterval(args)));
  expect(runs.filter(r => r.billed).length).toBe(1);
  expect(runs.filter(r => r.settlement).length).toBe(1);
  const segs = await pg`SELECT ended_at, close_reason FROM billing_usage_segments WHERE sandbox_id=${args.spec.sandboxId}`;
  expect(segs.length).toBeGreaterThan(0); expect(segs.every(s => s.ended_at != null && s.close_reason === 'delete')).toBe(true);
}, 15_000);
