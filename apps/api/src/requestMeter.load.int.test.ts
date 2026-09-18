import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { RequestBuffer, type RequestPolicy } from './requestBuffer';
import { settleRequestBucket } from './requestMeter';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from './test/factories';

// This is deliberately a real Postgres load/recovery exercise, not a claim of
// production scale. A scoped trigger creates a sustained write outage for only
// this fixture org; all retries and recovery call the production transaction.
let pg: ReturnType<typeof postgres> | null = null;
let org = '';
let trigger = '';
const ts = '2026-09-08T12:00:00.000Z';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg);
  await makeCreditAccount(pg, org, 10_000_000);
});
afterAll(async () => {
  if (!pg) return;
  if (trigger) {
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${trigger}_trigger ON billing_events`).catch(() => {});
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${trigger}_fn()`).catch(() => {});
  }
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('real Postgres outage retains more than one page and recovers every batch through the transaction path', async () => {
  let now = Date.parse(ts);
  const buffer = new RequestBuffer(settleRequestBucket, () => now,
    { streams: 2_000, perOrg: 2_000, page: 256, flushMs: 60_000, maxQuantity: 1_000_000_000 });
  for (let i = 0; i < 513; i++) {
    const p: RequestPolicy = { sandbox_id: `sbx_real_outage_${process.pid}_${i}`, org_id: org, user_id: null,
      ts, unit: 1, rows_enabled: true, accumulators: true, enforced: false };
    buffer.reserve(p).served();
  }
  trigger = `request_meter_outage_${process.pid}_${Date.now().toString(36)}`.replace(/[^a-z0-9_]/gi, '_');
  await pg!.unsafe(`CREATE FUNCTION ${trigger}_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.org_id = '${org}' THEN RAISE EXCEPTION 'request meter test outage'; END IF; RETURN NEW; END $$`);
  await pg!.unsafe(`CREATE TRIGGER ${trigger}_trigger BEFORE INSERT ON billing_events
                    FOR EACH ROW EXECUTE FUNCTION ${trigger}_fn()`);
  const outageStarted = performance.now();
  await expect(buffer.flush()).rejects.toThrow('request settlement failed');
  await expect(buffer.flush()).rejects.toThrow('request settlement failed');
  await expect(buffer.flush()).rejects.toThrow('request settlement failed');
  const outage = buffer.diagnostics();
  expect(outage).toMatchObject({ active: 0, pending: 513, batches: 513, failingStreams: 513, attempts: 513 });
  const outageMs = performance.now() - outageStarted;

  await pg!.unsafe(`DROP TRIGGER ${trigger}_trigger ON billing_events`);
  await pg!.unsafe(`DROP FUNCTION ${trigger}_fn()`);
  trigger = '';
  now += 1_000;
  const recoveryStarted = performance.now();
  while (buffer.diagnostics().active || buffer.diagnostics().pending) await buffer.flush();
  const recoveryMs = performance.now() - recoveryStarted;
  const [rows] = await pg!`SELECT count(*)::int AS events, COALESCE(sum(quantity), 0)::bigint AS quantity,
                                   (SELECT count(*)::int FROM billing_request_watermarks WHERE org_id = ${org}) AS receipts
                              FROM billing_events WHERE org_id = ${org} AND event_type = 'sandbox.requests'`;
  console.info(`[request-meter real-pg] outage=${outageMs.toFixed(1)}ms recovery=${recoveryMs.toFixed(1)}ms attempts=${buffer.diagnostics().attempts}`);
  expect({ events: Number(rows.events), quantity: Number(rows.quantity), receipts: Number(rows.receipts) })
    .toEqual({ events: 513, quantity: 513, receipts: 513 });
  expect(buffer.diagnostics()).toMatchObject({ active: 0, pending: 0, failingStreams: 0 });
}, 60_000);   // a load test: 513 settlements through a real outage and back.
              // Measured ~1.0 s down and ~3.1-3.8 s to recover on an idle
              // machine, which is inside bun's 5 s default by too little to
              // survive a shared runner. The assertion is the outcome — every
              // batch recovered, every receipt written — not the clock.
