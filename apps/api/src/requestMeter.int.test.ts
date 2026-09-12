import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { bumpRequests, flushRequestUsage, pendingRequests } from './requestMeter';
import { setConfig, loadConfig, K } from './config';
import { getSandboxUsage, getOrgUsageSeries } from './billing';

// A REQUEST IS BILLED ONCE. Counted at the proxy, flushed by the sampler as a
// `sandbox.requests` event priced by pricing.requests_micros, and visible in
// the sandbox's usage — and a second flush must not bill the same requests.
let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', templateId = '', sbxId = '';
let billingConfigSnapshot: any[] = [];
const rows = async () => pg!`SELECT quantity, unit_price_micros, size_class, event_type FROM billing_events WHERE sandbox_id = ${sbxId} ORDER BY ts`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  billingConfigSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                                     FROM app_config
                                    WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT})`;
  orgId = await makeOrg(pg); templateId = await makeTemplate(pg);
  sbxId = await makeSandbox(pg, { orgId, templateId }, { runtime: 'cell', state: 'running' });
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'requestMeter.int');
  await setConfig(K.REQUESTS_PRICE, 7, 'requestMeter.int');
});
afterAll(async () => {
  if (!pg) return;
  await setConfig(K.REQUESTS_PRICE, 0, 'requestMeter.int');
  await pg`DELETE FROM billing_events WHERE sandbox_id = ${sbxId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbxId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT})`;
  for (const row of billingConfigSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

dbTest('three requests become one sandbox.requests event of quantity 3 at the configured unit price', async () => {
  bumpRequests(sbxId, orgId); bumpRequests(sbxId, orgId); bumpRequests(sbxId, orgId);
  expect(pendingRequests().get(sbxId)).toBe(3);
  const written = await flushRequestUsage();
  expect(written).toEqual([{ sandboxId: sbxId, quantity: 3 }]);
  const r = await rows();
  expect(r.length).toBe(1);
  expect({ ...r[0], quantity: Number(r[0].quantity), unit_price_micros: Number(r[0].unit_price_micros) })
    .toMatchObject({ quantity: 3, unit_price_micros: 7, size_class: 'requests', event_type: 'sandbox.requests' });
});

dbTest('a second flush with nothing new writes nothing — the counter was moved, not copied', async () => {
  expect(await flushRequestUsage()).toEqual([]);
  expect((await rows()).length).toBe(1);
});

dbTest('the sandbox usage view shows the requests and their cost', async () => {
  const u = await getSandboxUsage(orgId, sbxId);
  expect(u.requests).toBe(3);
  expect(u.cost_breakdown_usd.requests).toBeCloseTo(21 / 1_000_000, 9);
  expect(u.cost_usd).toBeCloseTo(21 / 1_000_000, 9);
});

dbTest('and the usage time series carries them per bucket — the dashboard chart has a Requests metric to draw', async () => {
  const series = await getOrgUsageSeries(orgId, Date.now() - 60 * 60 * 1000, 'hour');
  const total = series.points.reduce((n: number, p: any) => n + Number(p.requests ?? 0), 0);
  expect(total).toBe(3);
});

dbTest('with billing disabled nothing accumulates — not even in memory, so re-enabling cannot bill the gap', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'disabled', 'requestMeter.int');
  try {
    bumpRequests(sbxId, orgId); bumpRequests(sbxId, orgId);
    expect(pendingRequests().get(sbxId)).toBeUndefined();
    expect(await flushRequestUsage()).toEqual([]);
  } finally { await setConfig(K.BILLING_WRITE_MODE, 'events', 'requestMeter.int'); }
  expect((await rows()).length).toBe(1);                      // still only the earlier event
});

dbTest('attribution survives sandbox deletion before settlement', async () => {
  const deletedId = 'sbx_DELETED' + Date.now();
  bumpRequests(deletedId, orgId);
  expect(await flushRequestUsage()).toEqual([{ sandboxId: deletedId, quantity: 1 }]);
});
