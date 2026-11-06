// Invoices + charges against a REAL Postgres.
//
// The unit suites assert the shapes and the guards; this file proves the SQL
// actually runs and actually says what the tests claim. That distinction is not
// academic here: the charges list is a hand-written UNION of two CTEs whose
// column lists must line up by position and type, joined to a LATERAL that
// matches an invoice by any of three handles. A typo in any of it is a runtime
// error Postgres only raises when the query executes — every unit test would
// still pass while the Billing tab 500s.
//
// The properties worth a real database:
//   • a failed top-up (no ledger row at all) still appears as a charge;
//   • a successful purchase and a failed top-up sort into ONE ordered page;
//   • the count and the rows agree, so the pager can't point at nothing;
//   • one org can never see another org's invoices or charges;
//   • the ON CONFLICT upsert is genuinely idempotent and refuses to walk a paid
//     invoice back to open.
//
// Run: bun test src/billingInvoices.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from './test/factories';

const RUN = `${process.pid}_${Date.now().toString(36)}`;

let pg: ReturnType<typeof postgres>;
let orgA = '';
let orgB = '';

const { upsertInvoice, listInvoices, getInvoice } = await import('./billingInvoices');
const { listOrgCharges } = await import('./orgCharges');

/** A paid credit purchase: the ledger row the grant writes, filed under its PI. */
async function seedPurchase(orgId: string, id: string, piId: string, cents: number) {
  await pg`
    INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type,
                               description, idempotency_key, cash_delta_cents, external_ref,
                               actor_type, metadata, created_at)
    VALUES (${id}, ${orgId}, ${cents * 10_000}, ${cents * 10_000}, 'purchase',
            'Credit purchase', ${'evt:' + id}, ${cents}, ${piId},
            'stripe', ${pg.json({ payment_intent: piId, checkout_session: 'cs_' + id })}, now())`;
}

/** A DECLINED auto top-up: no ledger row anywhere, which is the whole point. */
async function seedFailedTopup(orgId: string, id: string, cents: number) {
  await pg`
    INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros,
                                target_micros, charge_cents, credit_micros,
                                stripe_idempotency_key, failure_code, failure_message,
                                settled_at, created_at, updated_at)
    VALUES (${id}, ${orgId}, 'failed', 0, ${10_000_000}, ${60_000_000}, ${cents}, ${cents * 10_000},
            ${'topup_' + id}, 'insufficient_funds', 'Your card has insufficient funds.',
            now(), now(), now())`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgA = await makeOrg(pg, { id: `org_inv_a_${RUN}` });
  orgB = await makeOrg(pg, { id: `org_inv_b_${RUN}` });
  await makeCreditAccount(pg, orgA, 0);
  await makeCreditAccount(pg, orgB, 0);
});

afterAll(async () => {
  if (!DB_READY) return;
  await cleanupOrg(pg, orgA);
  await cleanupOrg(pg, orgB);
  await pg.end();
});

// ── the mirror ────────────────────────────────────────────────────────────

dbTest('an invoice round-trips, and a redelivery updates the same row', async () => {
  const id = `in_rt_${RUN}`;
  await upsertInvoice({
    id, status: 'open', number: 'PT-0001', currency: 'usd', amount_due: 5000, amount_paid: 0,
    customer: 'cus_x', hosted_invoice_url: 'https://h', invoice_pdf: 'https://p.pdf',
    created: 1_760_000_000, metadata: {},
  }, { orgId: orgA, source: 'purchase' });

  await upsertInvoice({
    id, status: 'paid', number: 'PT-0001', currency: 'usd', amount_due: 5000, amount_paid: 5000,
    customer: 'cus_x', created: 1_760_000_000, status_transitions: { paid_at: 1_760_000_100 }, metadata: {},
  }, { orgId: orgA, source: 'purchase' });

  const rows = await pg`SELECT * FROM billing_invoices WHERE id = ${id}`;
  expect(rows).toHaveLength(1);                                  // upsert, never a duplicate
  expect(rows[0].status).toBe('paid');
  expect(Number(rows[0].amount_paid_cents)).toBe(5000);
  // The second event carried no URLs; COALESCE keeps the ones finalization gave us.
  expect(rows[0].hosted_url).toBe('https://h');
  expect(rows[0].pdf_url).toBe('https://p.pdf');
});

dbTest('a late finalized event cannot walk a PAID invoice back to open', async () => {
  const id = `in_ooo_${RUN}`;
  await upsertInvoice({ id, status: 'paid', amount_due: 2000, amount_paid: 2000, customer: 'cus_x', created: 1_760_000_000, metadata: {} },
    { orgId: orgA, source: 'purchase' });
  // Stripe redelivering an OLDER event after a newer one.
  await upsertInvoice({ id, status: 'open', amount_due: 2000, amount_paid: 0, customer: 'cus_x', created: 1_760_000_000, metadata: {} },
    { orgId: orgA, source: 'purchase' });
  // …nor to uncollectible, nor rewrite what was paid.
  await upsertInvoice({ id, status: 'uncollectible', amount_due: 9999, amount_paid: 0, customer: 'cus_x', created: 1_760_000_000, metadata: {} },
    { orgId: orgA, source: 'purchase' });
  const rows = await pg`SELECT status, amount_paid_cents, amount_due_cents FROM billing_invoices WHERE id = ${id}`;
  expect(rows[0].status).toBe('paid');
  expect(Number(rows[0].amount_paid_cents)).toBe(2000);
  expect(Number(rows[0].amount_due_cents)).toBe(2000);
});

dbTest('a late created event cannot walk an OPEN invoice back to draft', async () => {
  const id = `in_draft_${RUN}`;
  await upsertInvoice({ id, status: 'open', amount_due: 2000, amount_paid: 0, customer: 'cus_x', created: 1_760_000_000, metadata: {} },
    { orgId: orgA, source: 'purchase' });
  // invoice.created delivered after invoice.finalized.
  await upsertInvoice({ id, status: 'draft', amount_due: 2000, amount_paid: 0, customer: 'cus_x', created: 1_760_000_000, metadata: {} },
    { orgId: orgA, source: 'purchase' });
  const rows = await pg`SELECT status FROM billing_invoices WHERE id = ${id}`;
  expect(rows[0].status).toBe('open');
  // ...and it still moves forward.
  await upsertInvoice({ id, status: 'paid', amount_due: 2000, amount_paid: 2000, customer: 'cus_x', created: 1_760_000_000, metadata: {} },
    { orgId: orgA, source: 'purchase' });
  expect((await pg`SELECT status FROM billing_invoices WHERE id = ${id}`)[0].status).toBe('paid');
});

dbTest('getInvoice refuses to hand an invoice to another org', async () => {
  const id = `in_scope_${RUN}`;
  await upsertInvoice({ id, status: 'paid', amount_due: 100, amount_paid: 100, customer: 'cus_x', created: 1_760_000_000, metadata: {} },
    { orgId: orgA, source: 'purchase' });
  expect(await getInvoice(orgA, id)).not.toBeNull();
  expect(await getInvoice(orgB, id)).toBeNull();
});

dbTest('listInvoices pages and searches within ONE org', async () => {
  for (let i = 0; i < 3; i++) {
    await upsertInvoice({
      id: `in_list_${RUN}_${i}`, status: 'paid', number: `PT-90${i}`, amount_due: 1000, amount_paid: 1000,
      customer: 'cus_x', created: 1_760_000_000 + i, metadata: {},
    }, { orgId: orgB, source: 'purchase' });
  }
  const page = await listInvoices(orgB, { limit: 2, offset: 0 });
  expect(page.rows).toHaveLength(2);
  expect(page.total).toBe(3);
  expect(new Date(page.rows[0].issued_at!).getTime())
    .toBeGreaterThan(new Date(page.rows[1].issued_at!).getTime());   // newest first

  const found = await listInvoices(orgB, { limit: 10, offset: 0, q: 'PT-901' });
  expect(found.total).toBe(1);
  expect(found.rows[0].number).toBe('PT-901');

  // orgA's invoices are not in orgB's list, whatever the search says.
  const cross = await listInvoices(orgB, { limit: 10, offset: 0, q: 'in_rt' });
  expect(cross.total).toBe(0);
});

// ── charges ───────────────────────────────────────────────────────────────

dbTest('a DECLINED top-up appears in charges even though it has no ledger row', async () => {
  await seedFailedTopup(orgA, `tua_int_${RUN}`, 2500);
  const { rows } = await listOrgCharges(orgA, { limit: 50, offset: 0 });
  const failed = rows.find(r => r.id === `tua_int_${RUN}`);
  expect(failed).toBeTruthy();
  expect(failed!.status).toBe('failed');
  expect(failed!.amount_cents).toBe(2500);
  expect(failed!.failure_message).toContain('insufficient funds');
  // And it really is absent from the ledger — the reason this row had nowhere to live.
  const led = await pg`SELECT 1 FROM credit_ledger WHERE org_id = ${orgA} AND type = 'topup'`;
  expect(led).toHaveLength(0);
});

dbTest('successes and failures land in one ordered page, and the count agrees', async () => {
  await seedPurchase(orgA, `cl_int_${RUN}`, `pi_int_${RUN}`, 5000);
  const { rows, total } = await listOrgCharges(orgA, { limit: 50, offset: 0 });
  const ids = rows.map(r => r.id);
  expect(ids).toContain(`cl_int_${RUN}`);
  expect(ids).toContain(`tua_int_${RUN}`);
  expect(total).toBe(rows.length);                               // count and rows agree
  const purchase = rows.find(r => r.id === `cl_int_${RUN}`)!;
  expect(purchase.status).toBe('succeeded');
  expect(purchase.kind).toBe('purchase');
  expect(purchase.amount_cents).toBe(5000);
});

dbTest('a refund against a purchase is reflected in its charge row', async () => {
  // The clawback is matched by PaymentIntent — the same predicate the operator
  // panel and the refund clamp use, imported from paymentsSql.ts.
  await pg`
    INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type,
                               description, idempotency_key, cash_delta_cents, external_ref,
                               actor_type, metadata, created_at)
    VALUES (${'cl_ref_' + RUN}, ${orgA}, ${-25_000_000}, 0, 'refund', 'Refund',
            ${'refund:re_' + RUN}, ${-2500}, ${'re_' + RUN}, 'stripe',
            ${pg.json({ payment_intent: `pi_int_${RUN}` })}, now())`;
  const { rows } = await listOrgCharges(orgA, { limit: 50, offset: 0 });
  const purchase = rows.find(r => r.id === `cl_int_${RUN}`)!;
  expect(purchase.status).toBe('partially_refunded');
  expect(purchase.refunded_cents).toBe(2500);
});

dbTest('a charge links to the invoice raised for it', async () => {
  await upsertInvoice({
    id: `in_link_${RUN}`, status: 'paid', number: 'PT-7777', amount_due: 5000, amount_paid: 5000,
    customer: 'cus_x', payment_intent: `pi_int_${RUN}`, created: 1_760_000_000, metadata: {},
  }, { orgId: orgA, source: 'purchase' });
  const { rows } = await listOrgCharges(orgA, { limit: 50, offset: 0 });
  const purchase = rows.find(r => r.id === `cl_int_${RUN}`)!;
  expect(purchase.invoice_id).toBe(`in_link_${RUN}`);
  expect(purchase.invoice_number).toBe('PT-7777');
});

dbTest('charges are org-scoped in every arm of the union', async () => {
  const { rows, total } = await listOrgCharges(orgB, { limit: 50, offset: 0 });
  expect(total).toBe(0);
  expect(rows).toHaveLength(0);
});
