// The invoice mirror + the customer's charges list.
//
// Two properties carry this file:
//
//   AN INVOICE IS FILED AGAINST EXACTLY ONE ORG, OR NOT AT ALL. A misfiled
//   invoice shows one tenant a document naming another tenant's money. The
//   resolution chain is authoritative-first (order → attempt → customer) and a
//   hand-typed metadata org is accepted only when it names an org that exists;
//   anything else writes NOTHING and audits.
//
//   THE MIRROR NEVER MOVES MONEY. Nothing in billingInvoices.ts touches
//   credit_ledger or credit_accounts — asserted here on the rendered SQL, because
//   the tempting bug (grant on invoice.paid) would double every purchase.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/billingInvoices.test.ts

import { test, expect, beforeEach, mock } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const rendered = (q: any) => {
  try { return dialect.sqlToQuery(q); } catch { return { sql: String(q), params: [] as any[] }; }
};

const state: any = {
  queries: [] as { sql: string; params: any[] }[],
  handlers: [] as { match: string; rows: any[] }[],
  audits: [] as any[],
};

mock.module('./db/client', () => ({
  db: {
    execute: async (q: any) => {
      const r = rendered(q);
      state.queries.push(r);
      for (const h of state.handlers) if (r.sql.includes(h.match)) return h.rows;
      return [];
    },
  },
}));

mock.module('./billingOrders', () => ({
  billingAudit: async (row: any) => { state.audits.push(row); },
}));

const { upsertInvoice, invoicePaymentIntentId, listInvoices } = await import('./billingInvoices');
const { listOrgCharges } = await import('./orgCharges');

const INVOICE = (over: any = {}) => ({
  id: 'in_1', status: 'paid', number: 'PT-0001', currency: 'usd',
  amount_due: 5000, amount_paid: 5000, customer: 'cus_1',
  hosted_invoice_url: 'https://invoice.stripe.com/x', invoice_pdf: 'https://pay.stripe.com/x.pdf',
  created: 1_760_000_000, due_date: null, status_transitions: { paid_at: 1_760_000_100 },
  metadata: {}, ...over,
});

const inserts = () => state.queries.filter((q: any) => q.sql.includes('INSERT INTO billing_invoices'));

beforeEach(() => {
  state.queries = [];
  state.handlers = [];
  state.audits = [];
});

// ── attribution ───────────────────────────────────────────────────────────

test('an order id in metadata files the invoice against that order\'s org', async () => {
  state.handlers = [{ match: 'FROM billing_orders WHERE id', rows: [{ org_id: 'org_from_order' }] }];
  const org = await upsertInvoice(INVOICE({ metadata: { order_id: 'bo_1' } }));
  expect(org).toBe('org_from_order');
  expect(inserts()[0].params).toContain('org_from_order');
  expect(inserts()[0].params).toContain('purchase');            // source inferred from order_id
});

test('a top-up attempt id files it against that attempt\'s org, as a topup', async () => {
  state.handlers = [{ match: 'FROM topup_attempts WHERE id', rows: [{ org_id: 'org_from_attempt' }] }];
  const org = await upsertInvoice(INVOICE({ metadata: { topup_attempt_id: 'tua_1' } }));
  expect(org).toBe('org_from_attempt');
  expect(inserts()[0].params).toContain('topup');
});

test('an invoice raised by hand in Stripe is attributed through the customer', async () => {
  // No metadata at all — the dashboard-issued case. billing_customers is 1:1 with
  // orgs, so the customer IS the answer.
  state.handlers = [{ match: 'FROM billing_customers WHERE stripe_customer_id', rows: [{ org_id: 'org_from_customer' }] }];
  const org = await upsertInvoice(INVOICE());
  expect(org).toBe('org_from_customer');
  expect(inserts()[0].params).toContain('other');
});

test('a metadata org is accepted ONLY when that org exists', async () => {
  state.handlers = [{ match: 'FROM bauth_organization WHERE id', rows: [{ id: 'org_real' }] }];
  const org = await upsertInvoice(INVOICE({ customer: null, metadata: { org_id: 'org_real' } }));
  expect(org).toBe('org_real');
});

test('an invoice nothing can attribute is NOT written, and is audited', async () => {
  // The alternative — writing it under a guessed org — shows one tenant another
  // tenant's paperwork. And letting the FK reject it inside the webhook would be
  // acked as a permanent error and lost silently.
  const org = await upsertInvoice(INVOICE({ customer: null, metadata: { org_id: 'org_ghost' } }));
  expect(org).toBeNull();
  expect(inserts()).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.invoice_unattributed');
});

// ONE STRIPE ACCOUNT, TWO PRODUCTS.
//
// The live Stripe account is shared, so its webhook delivers the other
// product's invoices here as well. Platinum cannot attribute them and should
// not try: they are not its invoices. Reporting each as an error says the
// billing pipeline is failing while it is working exactly as designed.
//
// Measured on prod, ALL TIME: every unattributed invoice belonged to one of two
// customers, both carrying another product's account id in their Stripe
// metadata, neither ever known to Platinum. Not one Platinum invoice has ever
// failed to attribute.
test('a foreign invoice is reclassified, not reported as a failure', async () => {
  const org = await upsertInvoice(INVOICE({ customer: 'cus_someoneelse', metadata: {} }));
  expect(org).toBeNull();
  expect(inserts()).toHaveLength(0);           // still not written — it is not ours
  const a = state.audits.at(-1);
  expect(a.action).toBe('billing.invoice_foreign');
  expect(a.status).toBe('ok');
  // Reclassified, NOT silenced: the row still carries what it was, so these stay
  // countable and a mistake here is still visible.
  expect(a.metadata.customer).toBe('cus_someoneelse');
});

test('POSITIVE LINKAGE still errors — that is the case where money moved for US', async () => {
  // Anything that ties an invoice to Platinum and then fails to resolve is a
  // real failure: an order, a topup attempt, an org named in metadata, or a
  // caller hint. Absence of a customer row is not evidence of foreignness; the
  // presence of our own thread is evidence of ownership.
  for (const inv of [
    INVOICE({ customer: 'cus_x', metadata: { org_id: 'org_ghost' } }),
    INVOICE({ customer: 'cus_x', metadata: { order_id: 'ord_missing' } }),
    INVOICE({ customer: 'cus_x', metadata: { topup_attempt_id: 'tua_missing' } }),
  ]) {
    state.audits.length = 0;
    expect(await upsertInvoice(inv)).toBeNull();
    const a = state.audits.at(-1);
    expect(a.action).toBe('billing.invoice_unattributed');
    expect(a.status).toBe('error');
  }
});

test('the caller\'s org hint wins without a lookup', async () => {
  const org = await upsertInvoice(INVOICE(), { orgId: 'org_direct', source: 'topup', topupAttemptId: 'tua_9' });
  expect(org).toBe('org_direct');
  expect(state.queries.filter((q: any) => q.sql.includes('SELECT org_id'))).toHaveLength(0);
});

// ── the mirror moves no money ─────────────────────────────────────────────

test('recording an invoice touches NEITHER credit_ledger NOR credit_accounts', async () => {
  await upsertInvoice(INVOICE(), { orgId: 'org_a', source: 'purchase' });
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).not.toContain('credit_ledger');
  expect(all).not.toContain('credit_accounts');
});

// ── redelivery / out-of-order events ──────────────────────────────────────

test('the upsert refuses to drag a settled invoice back to draft/open', async () => {
  // Stripe redelivers, and not always in order: a late invoice.finalized (status
  // 'open') must not un-pay a row that invoice.paid already settled.
  await upsertInvoice(INVOICE(), { orgId: 'org_a' });
  const sqlText = inserts()[0].sql;
  expect(sqlText).toContain('ON CONFLICT (id) DO UPDATE');
  // Forward-only: paid and void are final; uncollectible can only become paid.
  expect(sqlText).toMatch(/WHEN billing_invoices\.status IN \('paid', 'void'\) THEN billing_invoices\.status/);
  expect(sqlText).toMatch(/WHEN billing_invoices\.status = 'uncollectible' AND EXCLUDED\.status <> 'paid'/);
  // and the paid figure only ever grows
  expect(sqlText).toContain('GREATEST(billing_invoices.amount_paid_cents, EXCLUDED.amount_paid_cents)');
});

test('the org is never rewritten by a later event', async () => {
  await upsertInvoice(INVOICE(), { orgId: 'org_a' });
  const set = inserts()[0].sql.split('DO UPDATE SET')[1];
  expect(set).not.toContain('org_id');
});

// ── PaymentIntent extraction across API versions ──────────────────────────

test('the PaymentIntent is read from either the acacia or the basil invoice shape', async () => {
  // invoice.payment_intent was removed in 2025-03-31.basil in favour of
  // invoice.payments[].payment.payment_intent. Reading only one shape means a
  // future apiVersion bump silently blanks the link between an invoice and its
  // charge — which is the link the refund path needs.
  expect(invoicePaymentIntentId({ payment_intent: 'pi_a' })).toBe('pi_a');
  expect(invoicePaymentIntentId({ payment_intent: { id: 'pi_b' } })).toBe('pi_b');
  expect(invoicePaymentIntentId({ payments: { data: [{ payment: { payment_intent: 'pi_c' } }] } })).toBe('pi_c');
  expect(invoicePaymentIntentId({})).toBeNull();
});

// ── listing ───────────────────────────────────────────────────────────────

test('listInvoices scopes to the org and counts with the SAME predicate as it lists', async () => {
  // The pager bug this avoids: counting a different predicate from the one the
  // rows come from makes "page 3 of 5" point at nothing.
  state.handlers = [{ match: 'count(*)', rows: [{ count: 2 }] }];
  const { total } = await listInvoices('org_a', { limit: 10, offset: 0, q: 'PT-00' });
  expect(total).toBe(2);
  const [list, count] = state.queries;
  expect(list.params).toContain('org_a');
  expect(count.params).toContain('org_a');
  expect(count.params).toContain('%pt-00%');                    // the search applies to the count too
});

// ── charges ───────────────────────────────────────────────────────────────

test('a failed top-up appears as a charge with the issuer\'s own words', async () => {
  // The gap this closes: a declined auto top-up has NO ledger row, so it was
  // invisible everywhere except a banner that named neither the amount nor the reason.
  state.handlers = [
    { match: 'count(*)', rows: [{ count: 1 }] },
    { match: 'FROM all_charges u', rows: [{
      id: 'tua_1', created_at: new Date(), kind: 'topup', amount_cents: 2500,
      payment_state: 'failed', refunded_cents: 0,
      failure_code: 'insufficient_funds', failure_message: 'Your card has insufficient funds.',
      payment_intent: 'pi_1', invoice_id: null, invoice_number: null,
      invoice_hosted_url: null, invoice_pdf_url: null,
    }] },
  ];
  const { rows, total } = await listOrgCharges('org_a', { limit: 10, offset: 0 });
  expect(total).toBe(1);
  expect(rows[0]).toMatchObject({
    kind: 'topup', description: 'Compute credits · auto top-up', amount_cents: 2500,
    status: 'failed', failure_code: 'insufficient_funds',
  });
});

test('a settled payment is reported to the customer as succeeded, not "settled"', async () => {
  state.handlers = [
    { match: 'count(*)', rows: [{ count: 1 }] },
    { match: 'FROM all_charges u', rows: [{
      id: 'cl_1', created_at: new Date(), kind: 'purchase', amount_cents: 5000,
      payment_state: 'settled', refunded_cents: 0, failure_code: null, failure_message: null,
      payment_intent: 'pi_1', invoice_id: 'in_1', invoice_number: 'PT-0001',
      invoice_hosted_url: 'https://x', invoice_pdf_url: 'https://x.pdf',
    }] },
  ];
  const { rows } = await listOrgCharges('org_a', { limit: 10, offset: 0 });
  expect(rows[0].status).toBe('succeeded');
  expect(rows[0].description).toBe('Compute credits · purchase');
  expect(rows[0].invoice_number).toBe('PT-0001');
});

test('refund and dispute states reach the customer verbatim', async () => {
  for (const st of ['partially_refunded', 'refunded', 'disputed'] as const) {
    state.queries = [];
    state.handlers = [
      { match: 'count(*)', rows: [{ count: 1 }] },
      { match: 'FROM all_charges u', rows: [{
        id: 'cl_1', created_at: new Date(), kind: 'purchase', amount_cents: 5000,
        payment_state: st, refunded_cents: 2500, failure_code: null, failure_message: null,
        payment_intent: 'pi_1', invoice_id: null, invoice_number: null,
        invoice_hosted_url: null, invoice_pdf_url: null,
      }] },
    ];
    const { rows } = await listOrgCharges('org_a', { limit: 10, offset: 0 });
    expect(rows[0].status).toBe(st);
    expect(rows[0].refunded_cents).toBe(2500);
  }
});

test('the charges query is org-scoped in every arm of the union', async () => {
  // Three arms read org-scoped tables (credit_ledger, topup_attempts) plus the
  // invoice lateral. A missing scope in ANY of them is cross-tenant disclosure.
  state.handlers = [{ match: 'count(*)', rows: [{ count: 0 }] }];
  await listOrgCharges('org_a', { limit: 10, offset: 0 });
  const list = state.queries[0];
  const orgParams = list.params.filter((p: any) => p === 'org_a');
  expect(orgParams.length).toBeGreaterThanOrEqual(3);
  expect(list.sql).toContain('WHERE l.type IN');
  expect(list.sql).toContain('FROM topup_attempts t');
});
