// The SQL that defines what a payment IS — shared by the operator's payments
// panel (payments.ts) and the customer's charges table (orgCharges.ts).
//
// It lives in its own module for two reasons. The first is correctness: these
// fragments are the single expression of "which clawbacks belong to this
// payment" and "is this payment refunded", and the same predicate that
// refunds.ts clamps against. Two copies would drift, and the drift would show up
// as a customer being told their payment is settled while an operator looking at
// the same row sees it refunded.
//
// The second is the import graph. payments.ts pulls in the whole refund ENGINE
// (it can issue refunds); the customer-facing read has no business dragging that
// behind it into the /v1/billing router. This module imports nothing but drizzle.

import { sql } from 'drizzle-orm';

/**
 * The three names a payment goes by, projected off a credit_ledger row.
 *
 * external_ref carries the PI for top-ups and for purchases granted by the
 * current deploy, and the SESSION id for purchases granted by an earlier one —
 * which is why the CASE arms test the prefix rather than assuming. `left(x,3)`
 * over LIKE on purpose: LIKE 'pi\_%' depends on the backslash-escape default
 * staying on, and a standard_conforming_strings change would quietly turn the
 * underscore into a wildcard.
 */
export const paymentIdentitySql = sql`
  COALESCE(NULLIF(l.metadata->>'payment_intent', ''),
           CASE WHEN left(l.external_ref, 3) = 'pi_' THEN l.external_ref END)   AS payment_intent,
  COALESCE(NULLIF(l.metadata->>'checkout_session', ''),
           CASE WHEN left(l.external_ref, 3) = 'cs_' THEN l.external_ref END)   AS checkout_session,
  NULLIF(l.metadata->>'order_id', '')                                           AS order_id,
  NULLIF(l.metadata->>'pack_id', '')                                            AS pack_id
`;

/**
 * Does clawback row `c` belong to payment `p`? Mirrors grantedMicrosFor()'s
 * predicate exactly. A clawback's OWN external_ref is the refund/dispute id, so
 * it is attributed through its metadata — the external_ref arms are kept for
 * parity with the clamp, which also tests them.
 */
export const clawbackMatchSql = sql`
  (
       (p.payment_intent   IS NOT NULL AND (c.external_ref = p.payment_intent   OR c.metadata->>'payment_intent'   = p.payment_intent))
    OR (p.checkout_session IS NOT NULL AND (c.external_ref = p.checkout_session OR c.metadata->>'checkout_session' = p.checkout_session))
    OR (p.order_id         IS NOT NULL AND  c.metadata->>'order_id'             = p.order_id)
  )
`;

/**
 * Signed clawback totals for a payment.
 *
 * SIGNED IS THE WHOLE POINT. A dispute we won writes a POSITIVE reinstatement
 * against the same payment, so `SUM(-amount_micros)` nets the pair to zero and
 * the payment reads settled again. `SUM(ABS(...))` would leave every won
 * chargeback looking permanently refunded and would fire the Stripe drift check
 * on all of them.
 */
export const clawbackLateral = sql`
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(-c.amount_micros), 0)::bigint       AS clawed_micros,
           COALESCE(SUM(-c.cash_delta_cents), 0)::bigint    AS refunded_cents,
           COUNT(*) FILTER (WHERE c.type = 'refund')::int   AS refund_rows,
           COUNT(*) FILTER (WHERE c.type = 'dispute')::int  AS dispute_rows,
           MAX(c.created_at)                                AS last_clawback_at
      FROM credit_ledger c
     WHERE c.org_id = p.org_id
       AND c.type IN ('refund', 'dispute')
       AND ${clawbackMatchSql}
  ) cb ON TRUE
`;

/**
 * The order behind a purchase. Two ways in, because metadata.order_id is only on
 * rows written since orders existed, and LIMIT 1 inside the LATERAL rather than a
 * two-armed LEFT JOIN so a session that somehow matches a second order cannot
 * duplicate the payment row.
 */
export const orderLateral = sql`
  LEFT JOIN LATERAL (
    -- EVERY column aliased away from a name the pay CTE also has. The projection
    -- below is "p.*, bo.*, ..." flattened into ONE row object, so an unaliased
    -- o.id would overwrite the ledger id with the order id and key every row wrong.
    SELECT o.id AS billing_order_id, o.pack_id AS order_pack_id, o.state AS order_state,
           o.quoted_charge_cents, o.quoted_credit_micros, o.pack_snapshot,
           o.currency AS order_currency
      FROM billing_orders o
     WHERE (p.order_id IS NOT NULL AND o.id = p.order_id)
        OR (p.order_id IS NULL AND p.checkout_session IS NOT NULL AND o.stripe_session_id = p.checkout_session)
     LIMIT 1
  ) bo ON TRUE
`;

/**
 * The payment's state, derived IN SQL so it can be filtered and counted there.
 *
 * It used to be computed in JS after the fact, which meant a state filter had to
 * over-fetch a bounded window (2000 rows) and count the matches inside it — so on
 * a busy cluster a filtered view silently hid older matches AND reported a wrong
 * total. Deriving it here makes the filter exact at any depth. This is the ONE
 * definition; shapeRow() reads the column rather than recomputing it, so the two
 * cannot drift.
 *
 * 'disputed' outranks the refund states deliberately: a chargeback is the fact an
 * operator must see first, and the order row is the only place its history
 * survives once a won dispute has netted the ledger back to zero.
 */
export const paymentStateSql = sql`
  CASE
    WHEN cb.dispute_rows > 0 OR bo.order_state = 'disputed' THEN 'disputed'
    WHEN p.cash_delta_cents IS NOT NULL AND p.cash_delta_cents > 0
         AND GREATEST(cb.refunded_cents, 0) >= p.cash_delta_cents THEN 'refunded'
    WHEN GREATEST(cb.refunded_cents, 0) > 0 THEN 'partially_refunded'
    ELSE 'settled'
  END AS payment_state
`;
