// DELETE's speculative billing checkout owns its locks until proceed/cancel.
import { beforeAll, afterAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { prepareDeleteInterval } from './billingFinalize';
import { K, loadConfig } from './config';

let pg: ReturnType<typeof intPg>, org = '', other = '', tpl = '';
const ids: string[] = [], keys = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.BILL_STORAGE, K.COMPACT_READ_FROM, K.BILLING_RESUME_AT];
let saved: any[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); org = await makeOrg(pg); other = await makeOrg(pg); tpl = await makeTemplate(pg);
  saved = await pg`SELECT * FROM app_config WHERE key = ANY(${keys})`;
  await pg`INSERT INTO app_config(key,value,updated_by) VALUES (${K.COMPACT_READ_FROM}, ${pg.json(new Date(0).toISOString())}, 'delete-preparation')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  await loadConfig();
  for (const [key, value] of [[K.BILLING_WRITE_MODE, 'accumulators'], [K.BILLING_ENFORCED, false], [K.BILL_STORAGE, true]] as const) {
    await pg`INSERT INTO app_config(key,value,updated_by) VALUES (${key},${pg.json(value)},'delete-preparation')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  }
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
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other); await pg.end();
});
async function seed(watermark = true) {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl }, { state: 'running' }); ids.push(id);
  const at = new Date(Date.now() - 90_000);
  if (watermark) await pg`UPDATE sandbox_billing_watermark SET billed_through=${at}, storage_billed_through=${at} WHERE sandbox_id=${id}`;
  else await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  return { spec: { sandboxId: id, orgId: org, userId: null, cpu: 1, ramMb: 512, diskGb: 2 },
    endAt: new Date(), computeUntil: true, terminal: true as const, shipLater: true as const };
}
const alive = (since: Date | null = null, root = false) => [{ ok: 1, billable_since: since, root_volume: root }];
async function unchanged(id: string) {
  const [r] = await pg`SELECT finalized_at, billed_through::text AS at FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  return r;
}
for (const watermark of [false, true]) dbTest(`cancel drains preparation without inserting or finalizing (watermark=${watermark})`, async () => {
  const args = await seed(watermark), before = await unchanged(args.spec.sandboxId);
  const prep = prepareDeleteInterval(args.spec.sandboxId, org);
  await prep.ready;
  expect(await unchanged(args.spec.sandboxId)).toEqual(before);
  await prep.cancel(); await prep.cancel();
  expect(await unchanged(args.spec.sandboxId)).toEqual(before);
  const [n] = await pg`SELECT count(*)::int AS n FROM billing_settlement_outbox WHERE sandbox_id=${args.spec.sandboxId}`;
  expect(n.n).toBe(0);
});
dbTest('locked reads precede proceed; authoritative post-tombstone floor/root facts replace speculation', async () => {
  const args = await seed(), id = args.spec.sandboxId, prep = prepareDeleteInterval(id, org);
  await prep.ready;
  const before = await unchanged(id);
  // These facts intentionally differ from the sandbox row visible at prepare.
  const floor = new Date(args.endAt.getTime() - 10_000);
  const result = await prep.finish(args, alive(floor, true));
  expect(result.computeSecs).toBe(10);
  const segments = await pg`SELECT bill_state FROM billing_usage_segments WHERE sandbox_id=${id}`;
  expect(segments.some(s => s.bill_state === 'storage')).toBe(false);
  expect((await unchanged(id)).finalized_at).not.toBeNull();
  expect((await unchanged(id)).at).not.toBe(before.at);
  await prep.cancel();
});
dbTest('wrong tenant cannot prepare another org watermark or settle it', async () => {
  const args = await seed(), id = args.spec.sandboxId, before = await unchanged(id);
  const prep = prepareDeleteInterval(id, other); await prep.ready;
  await expect(prep.finish(args, alive())).rejects.toThrow('identity');
  await prep.cancel(); expect(await unchanged(id)).toEqual(before);
});
dbTest('missing authoritative post-tombstone row cannot settle a ghost', async () => {
  const args = await seed(), id = args.spec.sandboxId, before = await unchanged(id);
  const prep = prepareDeleteInterval(id, org); await prep.ready;
  expect((await prep.finish(args, [])).billed).toBe(false);
  expect(await unchanged(id)).toEqual(before);
});
dbTest('owned watermark lock survives readiness and cancellation releases it', async () => {
  const args = await seed(), id = args.spec.sandboxId, prep = prepareDeleteInterval(id, org);
  await prep.ready;
  const probe = await pg.begin(async tx => tx`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id} FOR UPDATE SKIP LOCKED`);
  expect(probe).toHaveLength(0);
  await prep.cancel();
  const rows = await pg.begin(async tx => tx`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id} FOR UPDATE SKIP LOCKED`);
  expect(rows).toHaveLength(1);
});
