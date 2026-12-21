// Stripe invoices, mirrored locally — the customer's paperwork, not a money record.
//
// THE ONE RULE IN THIS FILE: nothing here may grant, revoke or adjust credit.
// credit_ledger stays the single accounting truth, written only by the paths that
// actually collect money (the checkout grant in stripeWebhook.ts and the top-up
// settlement in autoTopup.ts). An invoice is a DOCUMENT about money those paths
// already moved, so every writer below is an idempotent upsert whose worst-case
// failure is a stale row in a list — never a wrong balance.
//
// Why mirror instead of proxying Stripe on each page load: Stripe's invoice list
// is per-CUSTOMER with cursor pagination and no org concept, so serving the
// billing tab from it would mean an upstream call (and an upstream outage) on a
// read the dashboard makes constantly. The rest of the billing surface is served
// from Postgres for exactly this reason.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { billingAudit } from './billingOrders';

export type InvoiceStatus = 'draft' | 'open' | 'paid' | 'void' | 'uncollectible';
type InvoiceSource = 'purchase' | 'topup' | 'usage' | 'other';

const STATUSES = new Set<InvoiceStatus>(['draft', 'open', 'paid', 'void', 'uncollectible']);
// 'usage': a monthly usage statement (usageInvoices.ts), total $0.
const SOURCES = new Set<InvoiceSource>(['purchase', 'topup', 'usage', 'other']);

interface InvoiceRow {
  id: string;
  org_id: string;
  number: string | null;
  status: InvoiceStatus;
  amount_due_cents: number;
  amount_paid_cents: number;
  currency: string;
  hosted_url: string | null;
  pdf_url: string | null;
  source: InvoiceSource;
  order_id: string | null;
  topup_attempt_id: string | null;
  payment_intent_id: string | null;
  issued_at: Date | null;
  due_at: Date | null;
  paid_at: Date | null;
}

/** Stripe hands back either an id string or an expanded object; take the id. */
function idOf(v: any): string | null {
  if (typeof v === 'string') return v || null;
  return typeof v?.id === 'string' ? v.id : null;
}

/**
 * Stripe timestamps are unix SECONDS → an ISO STRING, never a Date.
 *
 * The string is not cosmetic. db.execute() renders through postgres.js's
 * `unsafe()` path, which does no parameter type inference: a Date binds as a raw
 * value and throws `ERR_INVALID_ARG_TYPE` at Bind time, so every invoice would
 * fail to record. Same reason billing.ts writes `${d.toISOString()}::timestamptz`
 * — the cast at the call site is what makes the string a timestamp again.
 */
function stripeTime(v: any): string | null {
  if (v == null) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n * 1000);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function intOr0(v: any): number {
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : 0;
}

/**
 * The PaymentIntent behind an invoice.
 *
 * `invoice.payment_intent` exists on the API version this control plane pins
 * (2025-02-24.acacia) and was REMOVED in 2025-03-31.basil in favour of
 * `invoice.payments[].payment.payment_intent`. Both shapes are read here so a
 * later apiVersion bump in stripe.ts cannot silently blank the column that links
 * an invoice to its charge — which is the link the refund/dispute path needs.
 */
export function invoicePaymentIntentId(inv: any): string | null {
  const direct = idOf(inv?.payment_intent);
  if (direct) return direct;
  const payments: any[] = Array.isArray(inv?.payments?.data) ? inv.payments.data
    : (Array.isArray(inv?.payments) ? inv.payments : []);
  for (const p of payments) {
    const pi = idOf(p?.payment?.payment_intent) ?? idOf(p?.payment_intent);
    if (pi) return pi;
  }
  return null;
}

function normStatus(v: any): InvoiceStatus {
  const s = String(v ?? '').toLowerCase() as InvoiceStatus;
  return STATUSES.has(s) ? s : 'draft';
}

function normSource(v: any): InvoiceSource {
  const s = String(v ?? '').toLowerCase() as InvoiceSource;
  return SOURCES.has(s) ? s : 'other';
}

/**
 * Which org an invoice belongs to, authoritative sources first.
 *
 * Deliberately mirrors resolveOrgForCharge()'s ordering discipline but stays
 * DB-only and never calls Stripe: this runs inside a webhook handler whose only
 * job is bookkeeping, and an invoice we cannot attribute is dropped (logged +
 * audited) rather than guessed at. A misfiled invoice would show one tenant's
 * document to another, so "unsure" must mean "do not write".
 */
async function resolveOrg(inv: any, hint?: { orgId?: string | null; orderId?: string | null; topupAttemptId?: string | null }): Promise<{ orgId: string | null; via: string }> {
  if (hint?.orgId) return { orgId: hint.orgId, via: 'caller' };

  const orderId = hint?.orderId ?? (typeof inv?.metadata?.order_id === 'string' ? inv.metadata.order_id : null);
  if (orderId) {
    const rows = await db.execute(sql`SELECT org_id FROM billing_orders WHERE id = ${orderId} LIMIT 1`) as any[];
    if (rows.length) return { orgId: rows[0].org_id, via: 'billing_orders' };
  }

  const attemptId = hint?.topupAttemptId
    ?? (typeof inv?.metadata?.topup_attempt_id === 'string' ? inv.metadata.topup_attempt_id : null);
  if (attemptId) {
    const rows = await db.execute(sql`SELECT org_id FROM topup_attempts WHERE id = ${attemptId} LIMIT 1`) as any[];
    if (rows.length) return { orgId: rows[0].org_id, via: 'topup_attempts' };
  }

  // billing_customers is 1:1 with orgs, so the customer IS the org. This is what
  // attributes an invoice raised by hand in the Stripe dashboard.
  const customerId = idOf(inv?.customer);
  if (customerId) {
    const rows = await db.execute(sql`
      SELECT org_id FROM billing_customers WHERE stripe_customer_id = ${customerId} LIMIT 1
    `) as any[];
    if (rows.length) return { orgId: rows[0].org_id, via: 'billing_customers' };
  }

  // metadata.org_id LAST, and only when it names an org that exists. It is the one
  // field a human can type by hand, and the FK would reject a typo anyway — but a
  // rejected INSERT inside the webhook is a 23503, which that handler treats as
  // permanent and acks, so check here and skip cleanly instead.
  const metaOrg = typeof inv?.metadata?.org_id === 'string' ? inv.metadata.org_id : null;
  if (metaOrg) {
    const rows = await db.execute(sql`SELECT id FROM bauth_organization WHERE id = ${metaOrg} LIMIT 1`) as any[];
    if (rows.length) return { orgId: metaOrg, via: 'metadata.org_id' };
  }

  return { orgId: null, via: 'unresolved' };
}

/**
 * Record (or refresh) one Stripe Invoice.
 *
 * Idempotent by construction: the primary key is Stripe's own `in_…`, so a
 * redelivered invoice.finalized after invoice.paid updates the same row. The
 * status guard is the interesting half — Stripe can deliver events OUT OF ORDER,
 * and a late `finalized` (status 'open') must not drag a row that already reads
 * 'paid' backwards. Terminal statuses only move to other terminal statuses.
 *
 * Returns the org the invoice was filed under, or null when it could not be
 * attributed (already logged + audited — the caller should carry on).
 */
export async function upsertInvoice(
  inv: any,
  hint?: { orgId?: string | null; source?: InvoiceSource; orderId?: string | null; topupAttemptId?: string | null },
): Promise<string | null> {
  const id = idOf(inv);
  if (!id) return null;

  const { orgId, via } = await resolveOrg(inv, hint);
  if (!orgId) {
    // NOT OURS vs OURS-AND-BROKEN. These need different answers and used to get
    // the same one.
    //
    // This Stripe account is shared with another product, so its webhook
    // delivers that product's invoices here too. Platinum cannot attribute them
    // and should not: they are not its invoices. Reporting each one as an error
    // says the billing pipeline is failing when it is working exactly as
    // designed. Measured on prod, ALL TIME: every unattributed invoice belonged
    // to one of two customers, both carrying another product's account id in
    // their Stripe metadata and neither ever known to Platinum. Not one
    // Platinum invoice has ever failed to attribute — and the error rows still
    // cost real retention in the audit log.
    //
    // THE DISCRIMINATOR IS POSITIVE LINKAGE, not absence of a customer row. An
    // invoice is Platinum's if something ties it here: a caller hint, an order,
    // a topup attempt, or an org named in its own metadata. Any of those
    // present and still unresolved is a genuine failure and keeps its error —
    // that is the case where money moved for US and we lost the thread.
    //
    // A foreign invoice is RECLASSIFIED, not silenced: same row, same metadata,
    // distinct action at status 'ok'. It stays countable, it stops paging, and
    // a Platinum invoice that somehow lost its customer mapping still shows up
    // here rather than vanishing.
    const linked = !!(hint?.orgId
      || hint?.orderId || (typeof inv?.metadata?.order_id === 'string' && inv.metadata.order_id)
      || hint?.topupAttemptId || (typeof inv?.metadata?.topup_attempt_id === 'string' && inv.metadata.topup_attempt_id)
      || (typeof inv?.metadata?.org_id === 'string' && inv.metadata.org_id));
    const metadata = { customer: idOf(inv?.customer), number: inv?.number ?? null, status: inv?.status ?? null };
    if (!linked) {
      await billingAudit({
        orgId: null,
        action: 'billing.invoice_foreign',
        resourceType: 'invoice',
        resourceId: id,
        metadata,
        status: 'ok',
      });
      return null;
    }
    console.warn(`[invoices] cannot attribute invoice ${id} to an org — not recorded`);
    await billingAudit({
      orgId: null,
      action: 'billing.invoice_unattributed',
      resourceType: 'invoice',
      resourceId: id,
      metadata,
      status: 'error',
    });
    return null;
  }

  const source = hint?.source
    ?? normSource(inv?.metadata?.source
      ?? (inv?.metadata?.topup_attempt_id ? 'topup' : (inv?.metadata?.order_id ? 'purchase' : 'other')));
  const status = normStatus(inv?.status);
  const piId = invoicePaymentIntentId(inv);
  const orderId = hint?.orderId ?? (typeof inv?.metadata?.order_id === 'string' ? inv.metadata.order_id : null);
  const attemptId = hint?.topupAttemptId
    ?? (typeof inv?.metadata?.topup_attempt_id === 'string' ? inv.metadata.topup_attempt_id : null);

  await db.execute(sql`
    INSERT INTO billing_invoices (
      id, org_id, number, status, amount_due_cents, amount_paid_cents, currency,
      hosted_url, pdf_url, source, order_id, topup_attempt_id, payment_intent_id,
      stripe_customer_id, issued_at, due_at, paid_at, created_at, updated_at
    ) VALUES (
      ${id}, ${orgId}, ${inv?.number ?? null}, ${status},
      ${intOr0(inv?.amount_due)}, ${intOr0(inv?.amount_paid)},
      ${String(inv?.currency ?? 'usd').toLowerCase()},
      ${inv?.hosted_invoice_url ?? null}, ${inv?.invoice_pdf ?? null},
      ${source}, ${orderId}, ${attemptId}, ${piId},
      ${idOf(inv?.customer)},
      ${stripeTime(inv?.created)}::timestamptz,
      ${stripeTime(inv?.due_date)}::timestamptz,
      ${stripeTime(inv?.status_transitions?.paid_at)}::timestamptz,
      now(), now()
    )
    ON CONFLICT (id) DO UPDATE SET
      -- Never re-file an invoice under a different org. The first attribution is
      -- the one a human can audit; a later event whose metadata says otherwise is
      -- a red flag, not an instruction.
      number            = COALESCE(EXCLUDED.number, billing_invoices.number),
      -- Stripe's lifecycle only moves forward. paid and void are final; an
      -- uncollectible invoice can still be paid later. A stale or reordered event
      -- used to turn a PAID invoice into uncollectible (reproduced).
      status            = CASE
                            WHEN billing_invoices.status IN ('paid', 'void') THEN billing_invoices.status
                            WHEN billing_invoices.status = 'uncollectible' AND EXCLUDED.status <> 'paid'
                              THEN billing_invoices.status
                            -- A finalized invoice never goes back to draft: a late
                            -- invoice.created landing after invoice.finalized
                            -- used to turn an open invoice into a draft.
                            WHEN billing_invoices.status = 'open' AND EXCLUDED.status = 'draft'
                              THEN billing_invoices.status
                            ELSE EXCLUDED.status
                          END,
      -- A settled invoice's amount is what was paid; a stale event must not
      -- rewrite it.
      amount_due_cents  = CASE WHEN billing_invoices.status IN ('paid', 'void')
                            THEN billing_invoices.amount_due_cents ELSE EXCLUDED.amount_due_cents END,
      -- Monotonic: a redelivered pre-payment event reports 0 paid, and that must
      -- not erase the settled figure a later event already recorded.
      amount_paid_cents = GREATEST(billing_invoices.amount_paid_cents, EXCLUDED.amount_paid_cents),
      currency          = EXCLUDED.currency,
      hosted_url        = COALESCE(EXCLUDED.hosted_url, billing_invoices.hosted_url),
      pdf_url           = COALESCE(EXCLUDED.pdf_url, billing_invoices.pdf_url),
      source            = CASE WHEN billing_invoices.source = 'other' THEN EXCLUDED.source ELSE billing_invoices.source END,
      order_id          = COALESCE(billing_invoices.order_id, EXCLUDED.order_id),
      topup_attempt_id  = COALESCE(billing_invoices.topup_attempt_id, EXCLUDED.topup_attempt_id),
      payment_intent_id = COALESCE(EXCLUDED.payment_intent_id, billing_invoices.payment_intent_id),
      issued_at         = COALESCE(billing_invoices.issued_at, EXCLUDED.issued_at),
      due_at            = COALESCE(EXCLUDED.due_at, billing_invoices.due_at),
      paid_at           = COALESCE(billing_invoices.paid_at, EXCLUDED.paid_at),
      updated_at        = now()
  `);
  console.log(`[invoices] recorded ${id} org=${orgId} status=${status} source=${source} (via ${via})`);
  return orgId;
}

const LIST_COLS = sql`id, org_id, number, status, amount_due_cents, amount_paid_cents, currency,
                      hosted_url, pdf_url, source, order_id, topup_attempt_id, payment_intent_id,
                      issued_at, due_at, paid_at`;

function toRow(r: any): InvoiceRow {
  return {
    id: r.id,
    org_id: r.org_id,
    number: r.number ?? null,
    status: normStatus(r.status),
    amount_due_cents: intOr0(r.amount_due_cents),
    amount_paid_cents: intOr0(r.amount_paid_cents),
    currency: String(r.currency ?? 'usd'),
    hosted_url: r.hosted_url ?? null,
    pdf_url: r.pdf_url ?? null,
    source: normSource(r.source),
    order_id: r.order_id ?? null,
    topup_attempt_id: r.topup_attempt_id ?? null,
    payment_intent_id: r.payment_intent_id ?? null,
    issued_at: r.issued_at ?? null,
    due_at: r.due_at ?? null,
    paid_at: r.paid_at ?? null,
  };
}

/**
 * One org's invoices, newest first. Rows and total run the SAME predicate so the
 * pager can never disagree with the table under it (the bug paymentsAdmin's list
 * had to fix: counting inside an over-fetched window hides matches).
 *
 * `q` matches the document number and the Stripe ids — what a customer copies out
 * of an email or a bank statement when they come asking about one charge.
 */
export async function listInvoices(orgId: string, args: {
  limit: number; offset: number; q?: string | null; status?: InvoiceStatus | null;
}): Promise<{ rows: InvoiceRow[]; total: number }> {
  const q = (args.q ?? '').trim().toLowerCase();
  const like = `%${q}%`;
  const statusFilter = args.status ? sql`AND status = ${args.status}` : sql``;
  const qFilter = q
    ? sql`AND (lower(COALESCE(number, '')) LIKE ${like}
              OR lower(id) LIKE ${like}
              OR lower(COALESCE(payment_intent_id, '')) LIKE ${like})`
    : sql``;
  const where = sql`WHERE org_id = ${orgId} ${statusFilter} ${qFilter}`;

  const [rows, cnt] = await Promise.all([
    db.execute(sql`
      SELECT ${LIST_COLS} FROM billing_invoices ${where}
       ORDER BY COALESCE(issued_at, created_at) DESC, id DESC
       LIMIT ${args.limit} OFFSET ${args.offset}
    `) as Promise<any>,
    db.execute(sql`SELECT count(*)::int AS count FROM billing_invoices ${where}`) as Promise<any>,
  ]);
  const total = Number((cnt as any[])[0]?.count ?? 0);
  return { rows: (rows as any[]).map(toRow), total: Number.isFinite(total) ? total : 0 };
}

/** One invoice, scoped to the org that owns it (never a bare id lookup — the id
 *  comes from a URL and an org must not be able to read another org's paperwork). */
export async function getInvoice(orgId: string, id: string): Promise<InvoiceRow | null> {
  const rows = await db.execute(sql`
    SELECT ${LIST_COLS} FROM billing_invoices WHERE id = ${id} AND org_id = ${orgId} LIMIT 1
  `) as any[];
  return rows.length ? toRow(rows[0]) : null;
}

/** Link an invoice to the top-up attempt it charged. Called by the sweep the moment
 *  the invoice exists, so a crash before the webhook lands still leaves the trail. */
export async function attachInvoiceToAttempt(attemptId: string, invoiceId: string): Promise<void> {
  await db.execute(sql`
    UPDATE topup_attempts SET stripe_invoice_id = ${invoiceId}, updated_at = now()
     WHERE id = ${attemptId} AND stripe_invoice_id IS NULL
  `);
}
