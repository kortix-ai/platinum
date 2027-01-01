// The customer's own view of the money that moved — what the dashboard's Charges
// table renders.
//
// Deliberately separate from payments.ts, which is the OPERATOR's view and can
// issue refunds. Two things fall out of the split: the /v1/billing router does
// not import the refund engine to render a read-only table, and the shapes stay
// honest about their audience — nothing in here exposes an internal ledger id, a
// refundable-amount estimate, or another org's existence.
//
// The definitions of "which clawbacks belong to this payment" and "is this
// payment refunded" are NOT re-expressed here: both views import them from
// paymentsSql.ts, so a customer and an operator can never be told different
// things about the same payment.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { clawbackLateral, orderLateral, paymentIdentitySql, paymentStateSql } from './paymentsSql';

const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

type ChargeStatus =
  | 'succeeded' | 'partially_refunded' | 'refunded' | 'disputed'
  | 'failed' | 'requires_action' | 'canceled';

interface ChargeRow {
  id: string;
  created_at: string | Date;
  /** 'purchase' (bought credits) | 'topup' (automatic recharge). */
  kind: 'purchase' | 'topup';
  description: string;
  /** What the card was asked for, USD cents. On a failure this is what we TRIED to charge. */
  amount_cents: number;
  status: ChargeStatus;
  refunded_cents: number;
  /** Why it failed, in the issuer's words, for the rows that failed. */
  failure_code: string | null;
  failure_message: string | null;
  payment_intent: string | null;
  /** The invoice raised for this charge, when there is one to link to. */
  invoice_id: string | null;
  invoice_number: string | null;
  invoice_hosted_url: string | null;
  invoice_pdf_url: string | null;
}

/**
 * Every payment attempt on one org, successful or not — what the dashboard's
 * Charges table renders.
 *
 * Distinct from listPayments() above in one way that matters: that list is built
 * from credit_ledger, so it can only ever contain money that ARRIVED. A customer
 * whose auto top-up was declined has no ledger row at all, and until this existed
 * their dashboard showed them nothing but a "top-up suspended" banner with no
 * decline reason anywhere. The union's second arm is those attempts.
 *
 * Failed INTERACTIVE purchases are deliberately absent: a card declined inside
 * Stripe Checkout never reaches a webhook that could record it (the customer
 * simply retries in the same session), so there is nothing to show and inventing
 * a row for it would be fiction.
 */
export async function listOrgCharges(orgId: string, args: { limit: number; offset: number }): Promise<{ rows: ChargeRow[]; total: number }> {
  // Successful payments carry their refund/dispute history, so the SAME state
  // derivation the operator panel uses is reused here rather than re-expressed —
  // two definitions of "is this refunded" would drift, and the customer would be
  // told something different from the operator looking at the same payment.
  const base = sql`
    WITH pay AS (
      SELECT l.id, l.org_id, l.created_at, l.type,
             l.amount_micros AS credit_micros, l.cash_delta_cents, l.description,
             ${paymentIdentitySql}
        FROM credit_ledger l
       WHERE l.type IN ('purchase', 'topup')
         AND l.org_id = ${orgId}
    ),
    ok AS (
      SELECT p.id,
             p.created_at,
             p.type::text                                   AS kind,
             COALESCE(p.cash_delta_cents, 0)::int            AS amount_cents,
             ${paymentStateSql},
             GREATEST(cb.refunded_cents, 0)::int             AS refunded_cents,
             NULL::text                                      AS failure_code,
             NULL::text                                      AS failure_message,
             p.payment_intent,
             p.order_id
        FROM pay p
        ${orderLateral}
        ${clawbackLateral}
    ),
    failed AS (
      SELECT t.id,
             t.created_at,
             'topup'::text                                   AS kind,
             t.charge_cents::int                             AS amount_cents,
             t.state                                         AS payment_state,
             0::int                                          AS refunded_cents,
             t.failure_code,
             t.failure_message,
             t.stripe_payment_intent_id                      AS payment_intent,
             NULL::text                                      AS order_id
        FROM topup_attempts t
       WHERE t.org_id = ${orgId}
         AND t.state IN ('failed', 'requires_action', 'canceled')
    ),
    all_charges AS (SELECT * FROM ok UNION ALL SELECT * FROM failed)
  `;

  const [rows, cnt] = await Promise.all([
    db.execute(sql`
      ${base}
      SELECT u.*, inv.invoice_id, inv.invoice_number, inv.invoice_hosted_url, inv.invoice_pdf_url
        FROM all_charges u
        -- The document for this charge, matched by any of the three handles an
        -- invoice can carry. LIMIT 1 inside the lateral so a stray second match
        -- can never duplicate the charge row.
        LEFT JOIN LATERAL (
          SELECT i.id AS invoice_id, i.number AS invoice_number,
                 i.hosted_url AS invoice_hosted_url, i.pdf_url AS invoice_pdf_url
            FROM billing_invoices i
           WHERE i.org_id = ${orgId}
             AND (   (u.payment_intent IS NOT NULL AND i.payment_intent_id = u.payment_intent)
                  OR (u.order_id       IS NOT NULL AND i.order_id          = u.order_id)
                  OR (u.kind = 'topup' AND i.topup_attempt_id = u.id))
           ORDER BY i.issued_at DESC NULLS LAST
           LIMIT 1
        ) inv ON TRUE
       ORDER BY u.created_at DESC, u.id DESC
       LIMIT ${args.limit} OFFSET ${args.offset}
    `) as Promise<any>,
    db.execute(sql`${base} SELECT count(*)::int AS count FROM all_charges`) as Promise<any>,
  ]);

  const total = num((cnt as any[])[0]?.count);
  return { rows: (rows as any[]).map(shapeCharge), total };
}

/** DB row → the shape the dashboard renders. The status vocabulary is unified
 *  here: 'settled' is operator-speak, and a customer reading their own card
 *  statement expects "succeeded". */
function shapeCharge(r: any): ChargeRow {
  const raw = String(r.payment_state ?? '');
  const status: ChargeStatus =
    raw === 'settled' ? 'succeeded'
    : raw === 'partially_refunded' || raw === 'refunded' || raw === 'disputed'
      || raw === 'failed' || raw === 'requires_action' || raw === 'canceled'
      ? (raw as ChargeStatus)
      : 'failed';
  const kind: 'purchase' | 'topup' = r.kind === 'purchase' ? 'purchase' : 'topup';
  return {
    id: r.id,
    created_at: r.created_at,
    kind,
    description: kind === 'purchase' ? 'Compute credits · purchase' : 'Compute credits · auto top-up',
    amount_cents: num(r.amount_cents),
    status,
    refunded_cents: num(r.refunded_cents),
    failure_code: str(r.failure_code),
    failure_message: str(r.failure_message),
    payment_intent: str(r.payment_intent),
    invoice_id: str(r.invoice_id),
    invoice_number: str(r.invoice_number),
    invoice_hosted_url: str(r.invoice_hosted_url),
    invoice_pdf_url: str(r.invoice_pdf_url),
  };
}
