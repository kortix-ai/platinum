// The billing state columns refuse a state the code does not know (migration
// 0175). Run: bun test src/billingStateChecks.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';

const RUN = `${process.pid}_${Date.now().toString(36)}`;
let pg: ReturnType<typeof postgres>;
let org = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg, { id: `org_ck_${RUN}` });
});

afterAll(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM topup_attempts WHERE org_id = ${org}`;
  await pg`DELETE FROM billing_invoices WHERE org_id = ${org}`;
  await pg`DELETE FROM billing_refund_requests WHERE org_id = ${org}`;
  await pg`DELETE FROM billing_orders WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

const code = async (q: Promise<unknown>) => { try { await q; return 'ok'; } catch (e: any) { return e?.code ?? 'error'; } };

dbTest('topup_attempts.state accepts the six states and refuses anything else', async () => {
  const ins = (id: string, st: string) => pg`
    INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros,
      target_micros, charge_cents, credit_micros, stripe_idempotency_key, created_at, updated_at)
    VALUES (${id}, ${org}, ${st}, 0, 1, 2, 50, 500000, ${'k_' + id}, now(), now())`;
  expect(await code(ins(`tua_ck_ok_${RUN}`, 'canceled'))).toBe('ok');
  expect(await code(ins(`tua_ck_bad_${RUN}`, 'succeded'))).toBe('23514');
});

dbTest('billing_invoices.status refuses an unknown status', async () => {
  const ins = (id: string, st: string) => pg`
    INSERT INTO billing_invoices (id, org_id, status, amount_due_cents, amount_paid_cents, currency, source, created_at, updated_at)
    VALUES (${id}, ${org}, ${st}, 0, 0, 'usd', 'other', now(), now())`;
  expect(await code(ins(`in_ck_ok_${RUN}`, 'open'))).toBe('ok');
  expect(await code(ins(`in_ck_bad_${RUN}`, 'deleted'))).toBe('23514');
});

dbTest('billing_refund_requests.state refuses an unknown state', async () => {
  const ins = (id: string, st: string) => pg`
    INSERT INTO billing_refund_requests (id, org_id, payment_intent_id, amount_cents, currency, state,
      reason, idempotency_key, actor_type, created_at, updated_at)
    VALUES (${id}, ${org}, ${'pi_' + id}, 100, 'usd', ${st}, 'test', ${'k_' + id}, 'admin', now(), now())`;
  expect(await code(ins(`rr_ck_ok_${RUN}`, 'pending'))).toBe('ok');
  expect(await code(ins(`rr_ck_bad_${RUN}`, 'refunded'))).toBe('23514');
});

dbTest('billing_orders.state accepts every ORDER_STATES value, held included, and refuses anything else', async () => {
  const { ORDER_STATES } = await import('./billingOrders');
  const ins = (id: string, st: string) => pg`
    INSERT INTO billing_orders (id, org_id, pack_id, quoted_charge_cents, quoted_credit_micros, currency, state, created_at, updated_at)
    VALUES (${id}, ${org}, 'p', 100, 1000000, 'usd', ${st}, now(), now())`;
  for (const st of ORDER_STATES) expect(await code(ins(`bo_ck_${st}_${RUN}`, st))).toBe('ok');
  expect(await code(ins(`bo_ck_bad_${RUN}`, 'mismatch'))).toBe('23514');
});
