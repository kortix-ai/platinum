// Durable purchase quotes — the row the webhook grants AGAINST.
//
// The problem this exists to solve: the webhook used to grant whatever
// `session.metadata.credit_micros` said, validated against nothing. Both obvious
// alternatives are wrong:
//
//   - Re-derive from billing.credit_packs at webhook time. The config is MUTABLE:
//     an admin editing a pack's bonus_pct between the redirect and the webhook
//     would grant the NEW amount for the OLD charge (either direction is a loss).
//   - Assert `credit_micros <= amount_total`. That breaks legitimate bonus packs
//     outright — a $50 pack with a 20% bonus is SUPPOSED to grant $60.
//
// Only an immutable quote, written BEFORE the buyer is redirected, can validate
// both sides: grant exactly `quoted_credit_micros`, but only after asserting the
// money Stripe actually collected equals `quoted_charge_cents` in `currency`.
//
// pack_snapshot preserves the exact pack config object that produced the quote so
// a dispute months later is reconstructible after the config has moved on.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { cfgNumber, K } from './config';

// 'held': Stripe collected the money and the grant was REFUSED or could not be
// written (a quote mismatch, a permanent grant error). The customer is owed
// either their credit or their money back, and only an operator can decide
// which: refund it from the panel (held → refunded) or fix and replay the grant
// (held → granted). An operator alert fires when an order enters it, and the
// alert cron pages while any order sits in it.
export const ORDER_STATES = [
  'quoted', 'paid', 'granted', 'refunded', 'disputed', 'canceled', 'expired', 'held',
] as const;
export type OrderState = (typeof ORDER_STATES)[number];

export interface BillingOrder {
  id: string;
  orgId: string;
  stripeSessionId: string | null;
  stripeCustomerId: string | null;
  packId: string;
  quotedChargeCents: number;
  quotedCreditMicros: number;
  currency: string;
  packSnapshot: Record<string, unknown>;
  state: OrderState;
  createdBy: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

// Stripe's own ceiling for a single charge (99,999,999 minor units). A quote past
// it can never be collected, so refuse it here rather than at the API boundary.
export const MAX_CHARGE_CENTS = 99_999_999;
// $1B of credit in µ$. Matches api/billing.ts's MAX_LIMIT_USD and keeps every
// arithmetic step inside Number.MAX_SAFE_INTEGER (9.007e15).
export const MAX_CREDIT_MICROS = 1_000_000_000_000_000;

/**
 * Hard gate on a quote BEFORE any Stripe call. Returns a human message, or null
 * when the quote is sane.
 *
 * This closes a proven money-loss bug: a pack authored as `{usd:10,
 * bonus_pct:"oops"}` made packCreditMicros() return NaN, `String(NaN)` went into
 * session metadata, Stripe charged $10, and the webhook's `!(creditMicros > 0)`
 * branch logged a warn and returned 200 — customer charged, zero credit, no
 * retry, no alert. Every field is re-checked here because the caller computes
 * them from live admin-editable config.
 */
export function validateQuote(q: { usd: number; chargeCents: number; creditMicros: number }): string | null {
  if (typeof q.usd !== 'number' || !Number.isFinite(q.usd) || q.usd <= 0) {
    return 'credit pack is misconfigured (price is not a positive number)';
  }
  if (!Number.isSafeInteger(q.chargeCents) || q.chargeCents <= 0) {
    return 'credit pack is misconfigured (charge amount is not a positive whole number of cents)';
  }
  if (q.chargeCents > MAX_CHARGE_CENTS) {
    return 'credit pack is misconfigured (charge amount exceeds the maximum single payment)';
  }
  if (!Number.isSafeInteger(q.creditMicros) || q.creditMicros <= 0) {
    return 'credit pack is misconfigured (credit amount is not a positive whole number)';
  }
  if (q.creditMicros > MAX_CREDIT_MICROS) {
    return 'credit pack is misconfigured (credit amount is out of range)';
  }
  return null;
}

function toOrder(r: any): BillingOrder {
  return {
    id: r.id,
    orgId: r.org_id,
    stripeSessionId: r.stripe_session_id ?? null,
    stripeCustomerId: r.stripe_customer_id ?? null,
    packId: r.pack_id,
    quotedChargeCents: Number(r.quoted_charge_cents),
    quotedCreditMicros: Number(r.quoted_credit_micros),
    currency: String(r.currency ?? 'usd'),
    packSnapshot: (r.pack_snapshot ?? {}) as Record<string, unknown>,
    state: r.state as OrderState,
    createdBy: r.created_by ?? null,
    createdAt: r.created_at ?? null,
    updatedAt: r.updated_at ?? null,
  };
}

const COLS = sql`id, org_id, stripe_session_id, stripe_customer_id, pack_id,
                 quoted_charge_cents, quoted_credit_micros, currency, pack_snapshot,
                 state, created_by, created_at, updated_at`;

/**
 * Freeze a quote. Called BEFORE checkout.sessions.create so the row exists even
 * if the process dies mid-redirect (that order simply expires unpaid).
 */
export async function createOrder(args: {
  orgId: string;
  packId: string;
  quotedChargeCents: number;
  quotedCreditMicros: number;
  currency?: string;
  packSnapshot?: Record<string, unknown>;
  createdBy?: string | null;
  stripeCustomerId?: string | null;
}): Promise<BillingOrder> {
  const bad = validateQuote({
    usd: args.quotedChargeCents / 100,
    chargeCents: args.quotedChargeCents,
    creditMicros: args.quotedCreditMicros,
  });
  if (bad) throw new Error(`createOrder: refusing to persist an invalid quote — ${bad}`);
  const id = 'bo_' + ulid();
  const rows = await db.execute(sql`
    INSERT INTO billing_orders (
      id, org_id, stripe_customer_id, pack_id, quoted_charge_cents, quoted_credit_micros,
      currency, pack_snapshot, state, created_by, created_at, updated_at
    ) VALUES (
      ${id}, ${args.orgId}, ${args.stripeCustomerId ?? null}, ${args.packId},
      ${args.quotedChargeCents}, ${args.quotedCreditMicros},
      ${(args.currency ?? 'usd').toLowerCase()}, ${JSON.stringify(args.packSnapshot ?? {})}::jsonb,
      'quoted', ${args.createdBy ?? null}, now(), now()
    )
    RETURNING ${COLS}
  `) as any[];
  return toOrder(rows[0]);
}

/**
 * Bind the Stripe session to the quote. Best-effort by design: if this UPDATE
 * loses (process death), the webhook still finds the order via
 * `session.metadata.order_id`, which we put on the session itself.
 */
export async function attachSession(orderId: string, stripeSessionId: string): Promise<void> {
  await db.execute(sql`
    UPDATE billing_orders SET stripe_session_id = ${stripeSessionId}, updated_at = now()
     WHERE id = ${orderId} AND stripe_session_id IS NULL
  `);
}

export async function getOrderBySession(stripeSessionId: string): Promise<BillingOrder | null> {
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_orders WHERE stripe_session_id = ${stripeSessionId} LIMIT 1
  `) as any[];
  return rows.length ? toOrder(rows[0]) : null;
}

export async function getOrderById(id: string): Promise<BillingOrder | null> {
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_orders WHERE id = ${id} LIMIT 1
  `) as any[];
  return rows.length ? toOrder(rows[0]) : null;
}

// Legal predecessors for each state. Guards against a late/out-of-order webhook
// dragging an order BACKWARDS (a redelivered checkout.session.completed must not
// turn a 'refunded' order back into 'granted'). Refund/dispute states accept each
// other because a refund after a dispute — and a second refund — are both real.
const ALLOWED_FROM: Record<OrderState, OrderState[]> = {
  quoted:   [],
  // 'expired' is a legal predecessor of paid/granted: the TTL sweep is a
  // housekeeping guess, and a slow rail that settles after it ran still owes the
  // customer their credit. The grant never consults the state, so this only keeps
  // the recorded history honest.
  paid:     ['quoted', 'expired'],
  granted:  ['quoted', 'paid', 'expired', 'held'],
  refunded: ['paid', 'granted', 'disputed', 'refunded', 'held'],
  disputed: ['paid', 'granted', 'refunded', 'disputed', 'held'],
  canceled: ['quoted'],
  expired:  ['quoted'],
  held:     ['quoted', 'expired', 'paid'],
};

/**
 * Advance an order's state. Returns true when the row moved. A false return is
 * NOT an error — it means the order was already past this state (redelivery).
 */
export async function markOrderState(orderId: string, next: OrderState): Promise<boolean> {
  const from = ALLOWED_FROM[next];
  if (!from || from.length === 0) return false;
  const rows = await db.execute(sql`
    UPDATE billing_orders SET state = ${next}, updated_at = now()
     WHERE id = ${orderId}
       AND state IN (${sql.join(from.map((s) => sql`${s}`), sql`, `)})
     RETURNING id
  `) as any[];
  return rows.length > 0;
}

/**
 * Expire abandoned quotes. Stripe Checkout sessions die at 24h; the extra margin
 * (billing.order_ttl_hours, default 72) covers the async-settlement rails, where
 * a session can complete unpaid and settle days later.
 *
 * NOT WIRED to any loop yet — call it from a maintenance sweep. Nothing depends
 * on it for correctness: 'quoted' is never a grantable state's predecessor by
 * accident (the webhook grants from 'quoted' too, deliberately, so an expiry that
 * fires early can only be a cosmetic wrong — see the note in the webhook).
 */
export async function expireStaleOrders(limit = 500): Promise<number> {
  const hours = cfgNumber(K.ORDER_TTL_HOURS);
  const ttl = Number.isFinite(hours) && hours > 0 ? hours : 72;
  const rows = await db.execute(sql`
    UPDATE billing_orders SET state = 'expired', updated_at = now()
     WHERE id IN (
       SELECT id FROM billing_orders
        WHERE state = 'quoted'
          AND created_at < now() - make_interval(hours => ${Math.round(ttl)}::int)
        ORDER BY created_at
        LIMIT ${Math.max(1, Math.min(5000, limit))}
     )
     RETURNING id
  `) as any[];
  if (rows.length) console.log(`[billing-orders] expired ${rows.length} stale quote(s) older than ${ttl}h`);
  return rows.length;
}

/** Recent orders for an org (newest first) — powers the purchase history UI. */
export async function listOrders(orgId: string, limit = 25): Promise<BillingOrder[]> {
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_orders
     WHERE org_id = ${orgId}
     ORDER BY created_at DESC
     LIMIT ${Math.max(1, Math.min(200, limit))}
  `) as any[];
  return rows.map(toOrder);
}

// ── shared audit writer for the Stripe/billing surface ────────────────────
// Deliberately a direct INSERT rather than audit.ts's buffered auditRaw(): every
// caller here is recording a MONEY anomaly (grant refused, clawback applied,
// card charged), and a 2s in-process buffer loses exactly those rows when the
// process dies — which is the moment they matter most. Never throws: an audit
// hiccup must not turn a successful grant into a Stripe retry.
export async function billingAudit(row: {
  orgId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadata?: Record<string, unknown>;
  status?: 'ok' | 'error' | 'denied';
}): Promise<void> {
  try {
    await db.execute(sql`
      INSERT INTO audit_events (id, org_id, action, resource_type, resource_id, metadata, actor_type, status, created_at)
      VALUES (${'ae_' + ulid()}, ${row.orgId}, ${row.action}, ${row.resourceType}, ${row.resourceId},
              ${JSON.stringify(row.metadata ?? {})}::jsonb, 'system', ${row.status ?? 'ok'}, now())
    `);
  } catch (e: any) {
    console.warn(`[billing-audit] write failed for ${row.action}: ${e?.message ?? e}`);
  }
}

/**
 * Advance an operator-issued refund request to what Stripe now says about it.
 *
 * WHY THIS LIVES HERE AND NOT IN payments.ts: the caller that most needs it is
 * the WEBHOOK path in refunds.ts, and payments.ts already imports refunds.ts —
 * putting it there would close an import cycle. This module is already the
 * shared writer both sides depend on.
 *
 * The gap it closes: billing_refund_requests used to be written once at claim
 * time and updated only by the same in-process call that wrote it. So a refund
 * on a slow rail (created 'pending', settled by Stripe hours later) left its row
 * reading 'pending' FOREVER, and a clawback that only landed via webhook was
 * invisible in the panel. Anything that learns a refund's terminal status now
 * reports it back here, whichever path got there first.
 *
 * Keyed on stripe_refund_id, OR on the request id the panel stamps on the
 * refund's metadata (`platinum_request_id`). The second key closes the race
 * where Stripe's webhook beats the panel's own write of stripe_refund_id: the
 * row is found by its request id, adopts the refund id, and settles. Without it
 * the webhook matched nothing and a slow-rail refund read 'pending' forever.
 * A no-op for refunds issued outside this panel (dashboard refunds have no
 * request row). Never throws: a bookkeeping update must not turn a settled
 * refund into a Stripe retry.
 */
export async function markRefundRequestState(
  stripeRefundId: string,
  state: 'succeeded' | 'failed' | 'pending',
  failure?: { code?: string | null; message?: string | null },
  requestId?: string | null,
): Promise<void> {
  if (!stripeRefundId) return;
  const byRequest = typeof requestId === 'string' && requestId.startsWith('rr_') ? requestId : null;
  try {
    await db.execute(sql`
      UPDATE billing_refund_requests
         SET state = ${state},
             stripe_refund_id = COALESCE(stripe_refund_id, ${stripeRefundId}),
             failure_code    = ${failure?.code ?? null},
             failure_message = ${failure?.message ? String(failure.message).slice(0, 1000) : null},
             updated_at = now()
       WHERE (stripe_refund_id = ${stripeRefundId}
              -- A row found by its request id adopts this refund only while it
              -- has none of its own: never re-point a row at a different refund.
              OR (${byRequest}::text IS NOT NULL AND id = ${byRequest} AND stripe_refund_id IS NULL))
         -- Never drag a row BACKWARDS out of a terminal state. Stripe can
         -- redeliver an older event after a newer one, and a redelivered
         -- 'pending' must not un-settle a refund we already recorded as done.
         AND state <> ${state}
         AND NOT (state IN ('succeeded', 'failed') AND ${state} = 'pending')
    `);
  } catch (e: any) {
    console.warn(`[billing] refund-request state sync failed for ${stripeRefundId}: ${e?.message ?? e}`);
  }
}
