import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { K, setConfig, loadConfig } from './config';
import { bumpRequests, flushRequestUsage, pendingRequests, reserveRequest } from './requestMeter';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg, makeSandbox, makeTemplate } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let org = '', template = '', sandbox = '';
let billingConfigSnapshot: any[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  billingConfigSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                                     FROM app_config
                                    WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT})`;
  org = await makeOrg(pg); template = await makeTemplate(pg);
  sandbox = await makeSandbox(pg, { orgId: org, templateId: template }, { state: 'running' });
  await makeCreditAccount(pg, org, 1_000_000);
  await setConfig(K.BILLING_ENFORCED, false, 'requestMeter.mode.int');
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'requestMeter.mode.int');
  await setConfig(K.REQUESTS_PRICE, 17, 'requestMeter.mode.int');
});
afterAll(async () => {
  if (!pg) return;
  await setConfig(K.REQUESTS_PRICE, 0, 'requestMeter.mode.int');
  await pg`DELETE FROM sandboxes WHERE id = ${sandbox}`;
  await pg`DELETE FROM templates WHERE id = ${template}`;
  await cleanupOrg(pg, org);
  await pg`DELETE FROM app_config WHERE key IN (${K.BILLING_WRITE_MODE}, ${K.BILLING_RESUME_AT})`;
  for (const row of billingConfigSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
});

// `accumulators` is REPRESENTABLE but not SELECTABLE — setConfig refuses it
// because nothing reads the accumulators back (see usageReaderConsistency.int).
// The freezing behaviour under a mode change is unrelated to that and still has
// to be proven, so this writes the row and reloads the cache: the same state a
// fleet already on that mode is in.
async function forceMode(mode: string) {
  await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
            VALUES (${K.BILLING_WRITE_MODE}, ${pg!.json(mode as any)}, 'requestMeter.mode.int', now())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await loadConfig();
}

dbTest('capture freezes price and event mode; a later mode/price change affects only later requests', async () => {
  bumpRequests(sandbox, org);
  await setConfig(K.REQUESTS_PRICE, 99, 'requestMeter.mode.int');
  await forceMode('accumulators');
  expect(await flushRequestUsage()).toEqual([{ sandboxId: sandbox, quantity: 1 }]);
  bumpRequests(sandbox, org);
  expect(await flushRequestUsage()).toEqual([{ sandboxId: sandbox, quantity: 1 }]);
  const [r] = await pg!`SELECT
    (SELECT count(*)::int FROM billing_events WHERE sandbox_id = ${sandbox}) AS events,
    (SELECT COALESCE(sum(unit_price_micros * quantity), 0)::bigint FROM billing_events WHERE sandbox_id = ${sandbox}) AS event_micros,
    (SELECT accrued_micros FROM billing_usage_period_org WHERE org_id = ${org}) AS accrued`;
  expect({ events: Number(r.events), eventMicros: Number(r.event_micros), accrued: Number(r.accrued) })
    .toEqual({ events: 1, eventMicros: 17, accrued: 99 });
});

dbTest('disabled mode admits no new work, settles previously served work, and drops reservations crossing into disabled', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'requestMeter.mode.int');
  await setConfig(K.REQUESTS_PRICE, 23, 'requestMeter.mode.int');
  bumpRequests(sandbox, org); // served before disable: frozen and still due
  const crossing = reserveRequest(sandbox, org);
  await setConfig(K.BILLING_WRITE_MODE, 'disabled', 'requestMeter.mode.int');
  crossing.served();
  bumpRequests(sandbox, org); // disabled interval: no reservation/count
  expect(pendingRequests().get(sandbox)).toBe(1);
  expect(await flushRequestUsage()).toEqual([{ sandboxId: sandbox, quantity: 1 }]);
  expect(pendingRequests().get(sandbox)).toBeUndefined();
  const [r] = await pg!`SELECT count(*)::int AS events, COALESCE(sum(quantity), 0)::bigint AS quantity
                           FROM billing_events WHERE sandbox_id = ${sandbox}`;
  // one frozen event from the first test plus exactly the served pre-disable request
  expect({ events: Number(r.events), quantity: Number(r.quantity) }).toEqual({ events: 2, quantity: 2 });

  const disabledReservation = reserveRequest(sandbox, org);
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'requestMeter.mode.int');
  disabledReservation.served();
  expect(pendingRequests().get(sandbox)).toBeUndefined();
});

dbTest('enforcement and allowlist are frozen at capture, while internal traffic remains exempt through retry/flush', async () => {
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'requestMeter.mode.int');
  await setConfig(K.REQUESTS_PRICE, 5, 'requestMeter.mode.int');
  await setConfig(K.BILLING_ENFORCED, true, 'requestMeter.mode.int');
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [org], 'requestMeter.mode.int');
  bumpRequests(sandbox, org); // capture an enforced policy
  await setConfig(K.BILLING_ENFORCED, false, 'requestMeter.mode.int');
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], 'requestMeter.mode.int');
  await flushRequestUsage();
  // Capture an internal request while enforcement is on; it remains exempt even
  // if enforcement changes before settlement.
  await setConfig(K.BILLING_ENFORCED, true, 'requestMeter.mode.int');
  bumpRequests(sandbox, org, null, true);
  await setConfig(K.BILLING_ENFORCED, false, 'requestMeter.mode.int');
  await flushRequestUsage();
  const [r] = await pg!`SELECT
    (SELECT count(*)::int FROM credit_ledger WHERE org_id = ${org} AND metadata->>'sandboxId' = ${sandbox}) AS ledger,
    (SELECT COALESCE(sum(amount_micros),0)::bigint FROM credit_ledger WHERE org_id = ${org} AND metadata->>'sandboxId' = ${sandbox}) AS debit`;
  expect({ ledger: Number(r.ledger), debit: Number(r.debit) }).toEqual({ ledger: 1, debit: -5 });
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], 'requestMeter.mode.int');
});
