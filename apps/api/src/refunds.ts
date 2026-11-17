// Refunds and disputes — the clawback side of the prepaid ledger.
//
// This has to land BEFORE enforcement is flipped on. Without it, a customer who
// buys $500, spends nothing, and refunds the purchase keeps $500 of spendable
// credit; with enforcement on, that credit converts directly into compute.
//
// Deliberate design choices, each one a bug avoided:
//
//   `refund.created` / `refund.updated`, NOT `charge.refunded`. A refund can be
//   PARTIAL (claw back only that portion) and it can be pending → succeeded →
//   failed. `charge.refunded` fires on the charge and encourages clawing back the
//   whole thing; and clawing back a refund that later FAILS would take money the
//   customer still has. We move money only on status === 'succeeded'.
//
//   funds_withdrawn and funds_reinstated are SEPARATE, oppositely-signed
//   adjustments with DISTINCT idempotency keys. Both can fire for one dispute (a
//   dispute we win reinstates the funds), so the pair must net to zero — and the
//   distinct keys are also what stop a redelivered withdrawal from clawing twice.
//   The withdrawal is credit-denominated and CLAMPED (see below), so the pair can
//   only still net to zero if the reinstatement REPLAYS the recorded withdrawal
//   instead of recomputing anything: it reads its own `dispute:<id>:withdrawn`
//   ledger row and credits exactly that magnitude, to exactly that org. Recompute
//   it and any input that moved in between (a later refund, an edited pack, a
//   re-resolved org) makes a won dispute over- or under-credit the customer.
//
//   WEBHOOK ORDER IS NOT GUARANTEED. A refund can arrive before the purchase it
//   reverses. Acking an unresolvable refund would silently drop the clawback
//   forever, so we THROW: Stripe's ~72h retry ladder is the recovery mechanism,
//   and by then the grant has landed. This is the single most important behaviour
//   in this file.
//
//   A dispute does NOT stop the org's sandboxes. That is a product decision, not
//   an accounting one. We claw back exactly once, write an audit row, and let the
//   existing negative-balance policy (grace window → reconciler stop) decide.
//
//   ONE PAYMENT HAS TWO NAMES. A purchase is a Checkout Session (`cs_…`) wrapped
//   around a PaymentIntent (`pi_…`); a top-up is a bare PaymentIntent. A refund
//   only ever names the PI. The grant used to be filed under the SESSION id while
//   the clawback looked it up by the PI id, so `granted` came back 0, the clamp
//   read that as "nothing to claw back", and a refunded customer kept every
//   purchased credit. The webhook now files purchases under the PI, and every
//   lookup here resolves through BOTH ids plus the order, so rows written by the
//   older deploy still reconcile.
//
//   A CLAWBACK IS DENOMINATED IN CREDIT, NOT IN CASH. A $500 pack with a 20%
//   bonus grants $600. Reversing "the cash" takes $500 and leaves $100 of free
//   credit behind. The frozen quote (quoted_charge_cents ↔ quoted_credit_micros)
//   is the exchange rate, so a full refund revokes the whole grant and a partial
//   one revokes its proportional share. A CHARGEBACK IS A CLAWBACK: it runs the
//   same basis and the same clamp as a refund, because a disputed bonus pack left
//   the same $100 behind, and because a dispute landing after a partial refund
//   must not remove credit the refund already removed.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { getStripe } from './stripe';
import { applyCreditAdjustment, suspendAutoTopup } from './credits';
import { maybeEvaluateOrg } from './tierUpgrade';
import { afterCashMoved } from './referralHook';
import { billingAudit, getOrderBySession, markOrderState, markRefundRequestState, type BillingOrder } from './billingOrders';
import { requestPoolMax } from './db/poolSize';
import { captureMessage } from './observability';

/** Stripe's ~72h redelivery ladder plus a day: past this a grant cannot arrive by itself. */
const GRANT_PENDING_MAX_MS = 96 * 3600_000;

/**
 * Thrown when a refund/dispute cannot be attributed to an org. The webhook lets
 * this escape so Hono renders a 500 and Stripe retries — never ack-and-forget.
 */
/**
 * The refund resolved to an org, but the purchase it reverses has not been
 * granted YET. Distinct from UnresolvedChargeError (which means we cannot tell
 * WHOSE money this is) and, like it, deliberately NOT permanent: the webhook
 * rethrows, Stripe redelivers, and by then the grant has landed.
 *
 * WHY THIS EXISTS. Webhook order is not guaranteed, and a refund really does
 * overtake its own purchase. The `clawback <= 0` branch below used to ack that
 * case 200 with an audit row, which drops the clawback for ever because Stripe
 * never redelivers a 200. MEASURED end to end on a live control plane against
 * real test-mode events: pay $5, refund it, deliver refund.created BEFORE
 * checkout.session.completed — the refund acked "nothing to claw back", the
 * grant then landed unopposed, and the org finished +$5.00 in credit for money
 * that had already gone back to the card. The audit row said status=error and
 * nothing acted on it.
 */
export class GrantNotYetAppliedError extends Error {
  readonly refundId: string;
  constructor(refundId: string, paymentIntentId: string | null, orderState: string) {
    super(`refund ${refundId} arrived before its grant (pi=${paymentIntentId ?? '-'}, order state=${orderState}) `
      + '— returning 5xx so Stripe redelivers once the purchase has been applied');
    this.name = 'GrantNotYetAppliedError';
    this.refundId = refundId;
  }
}

/** A reinstatement arrived before the withdrawal it reverses. Retryable: Stripe
 *  redelivers, and by then the withdrawal has landed and can be replayed. */
export class WithdrawalNotYetAppliedError extends Error {
  constructor(disputeId: string) {
    super(`dispute ${disputeId} reinstated before its withdrawal was applied — returning 5xx so Stripe redelivers`);
    this.name = 'GrantNotYetAppliedError';   // same retry class as a refund that overtook its grant
  }
}

export class UnresolvedChargeError extends Error {
  readonly chargeId: string | null;
  readonly paymentIntentId: string | null;
  constructor(what: string, chargeId: string | null, paymentIntentId: string | null) {
    super(`unresolved ${what}: no org for charge=${chargeId ?? '-'} pi=${paymentIntentId ?? '-'} — returning 5xx so Stripe retries`);
    this.name = 'UnresolvedChargeError';
    this.chargeId = chargeId;
    this.paymentIntentId = paymentIntentId;
  }
}

export interface Resolution {
  orgId: string;
  orderId: string | null;
  /** The frozen quote, when one was found. Carries the charge↔credit exchange rate. */
  order: BillingOrder | null;
  paymentIntentId: string | null;
  /**
   * Checkout Session id, when discoverable. A purchase granted by an older deploy
   * carries THIS as its ledger external_ref, so it is a first-class part of the
   * payment's identity, not a nicety.
   */
  sessionId: string | null;
  /** Cash this charge actually captured, in USD cents. Null when not knowable. */
  chargeAmountCents: number | null;
  /** Which lookup won — logged so an operator can see how attribution happened. */
  via: string;
}

const isPi = (v: unknown): v is string => typeof v === 'string' && v.startsWith('pi_');
const idOf = (v: any): string | null => (typeof v === 'string' ? v : (v?.id ?? null));
const num = (v: unknown): number => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/**
 * charge → PaymentIntent → org. Cheapest lookups first; every Stripe call is
 * optional and failure-tolerant, because a resolution that needs the network must
 * still be retryable rather than fatal.
 *
 * Order of attempts — the AUTHORITATIVE chain first, hand-written metadata last:
 *   1. Retrieve the charge → its PaymentIntent / metadata / customer.
 *   2. credit_ledger.external_ref == the PaymentIntent (topup grants store it).
 *   3. Retrieve the PaymentIntent → metadata.org_id (checkout sets this via
 *      payment_intent_data, and the sweep sets it on its own PIs).
 *   4. billing_customers by Stripe customer id (1:1 with orgs).
 *   5. checkout.sessions.list({payment_intent}) → billing_orders by session id,
 *      else credit_ledger.external_ref == the SESSION id (how the older deploy
 *      filed a purchase grant). Also the only way to find the ORDER row.
 *   6. metadata.org_id on the refund/dispute object itself — LAST, deliberately,
 *      and NOT AT ALL when the caller is about to remove money. It is free to read
 *      but it is also the only field a human can set by hand when issuing a refund
 *      in the Stripe dashboard, and a typo there would debit an unrelated tenant.
 *      `allowMetadataFallback: false` turns that typo into a retry + an operator
 *      alert instead of a wrong debit.
 */
export async function resolveOrgForCharge(args: {
  chargeId: string | null;
  paymentIntentId: string | null;
  metadata?: Record<string, unknown> | null;
  what: string;
  /**
   * Whether a hand-typed org_id may attribute this event. Defaults to true for
   * record-only events. Pass FALSE for anything that debits an org: a mistyped
   * dashboard refund must never take credit from an innocent tenant, and a 5xx
   * (Stripe retries) plus a `billing.unresolved_clawback` audit row is strictly
   * better than a confident wrong answer.
   */
  allowMetadataFallback?: boolean;
}): Promise<Resolution> {
  const allowMetadata = args.allowMetadataFallback !== false;
  let { chargeId, paymentIntentId } = args;
  let customerId: string | null = null;
  let orgId: string | null = null;
  let metaOrgId: string | null = null;   // hand-typed, last resort only
  let chargeAmountCents: number | null = null;
  let via = '';

  // 1) The charge carries the PI + customer, and is the only handle a
  // dispute-adjacent event is guaranteed to include.
  if (chargeId) {
    try {
      const ch: any = await getStripe().charges.retrieve(chargeId);
      paymentIntentId = paymentIntentId ?? (isPi(ch?.payment_intent) ? ch.payment_intent : idOf(ch?.payment_intent));
      customerId = customerId ?? idOf(ch?.customer);
      // NOTE: charge.metadata.org_id is deliberately NOT consulted here. It is
      // hand-typed by whoever issues a dashboard refund, so a typo would debit an
      // innocent tenant. It is read only to be RECORDED, and applied far below
      // only for a record-only event that nothing authoritative could attribute.
      if (typeof ch?.metadata?.org_id === 'string' && ch.metadata.org_id) {
        metaOrgId = ch.metadata.org_id;
      }
      // The cash this payment actually captured. It is the denominator that turns
      // a partial refund into a proportional share of the GRANT when no frozen
      // quote exists. amount_captured over amount: a partial capture collected less
      // than it authorised, and the ratio has to be against money that really moved.
      // USD-only, because a presentment-currency charge would make the ratio wrong
      // by the FX rate, and a wrong ratio is a wrong clawback.
      const captured = Number.isSafeInteger(ch?.amount_captured) ? ch.amount_captured : ch?.amount;
      if (Number.isSafeInteger(captured) && captured > 0
          && String(ch?.currency ?? 'usd').toLowerCase() === 'usd') {
        chargeAmountCents = captured as number;
      }
    } catch (e: any) {
      console.warn(`[refunds] charge retrieve ${chargeId} failed: ${e?.message ?? e}`);
    }
  }

  // 2) DB-only: any ledger row that already answers for this PaymentIntent.
  if (!orgId && paymentIntentId) {
    const rows = await db.execute(sql`
      SELECT org_id FROM credit_ledger WHERE external_ref = ${paymentIntentId} ORDER BY created_at LIMIT 1
    `) as any[];
    if (rows.length) { orgId = rows[0].org_id; via = 'ledger.external_ref(pi)'; }
  }

  // 3) The PaymentIntent's own metadata — the strongest signal we author.
  if ((!orgId || !customerId) && paymentIntentId) {
    try {
      const pi: any = await getStripe().paymentIntents.retrieve(paymentIntentId);
      customerId = customerId ?? idOf(pi?.customer);
      if (!orgId && typeof pi?.metadata?.org_id === 'string' && pi.metadata.org_id) {
        orgId = pi.metadata.org_id; via = 'payment_intent.metadata.org_id';
      }
    } catch (e: any) {
      console.warn(`[refunds] pi retrieve ${paymentIntentId} failed: ${e?.message ?? e}`);
    }
  }

  // 4) Customer → org. billing_customers is 1:1, so this is authoritative.
  if (!orgId && customerId) {
    const rows = await db.execute(sql`
      SELECT org_id FROM billing_customers WHERE stripe_customer_id = ${customerId} LIMIT 1
    `) as any[];
    if (rows.length) { orgId = rows[0].org_id; via = 'billing_customers.stripe_customer_id'; }
  }

  // 5) Session → order → ledger. Needed for the order state transition and for the
  // charge↔credit ratio even when the org is already known, so this runs regardless.
  // The session id is ALSO half of the payment's identity: a purchase granted by an
  // earlier deploy is filed in credit_ledger under `cs_…`, not `pi_…`.
  let orderId: string | null = null;
  let order: BillingOrder | null = null;
  let sessionId: string | null = null;
  if (paymentIntentId) {
    try {
      const list: any = await getStripe().checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 });
      sessionId = list?.data?.[0]?.id ?? null;
      if (sessionId) {
        order = await getOrderBySession(sessionId);
        if (order) {
          orderId = order.id;
          if (!orgId) { orgId = order.orgId; via = 'billing_orders.stripe_session_id'; }
        } else if (!orgId) {
          const rows = await db.execute(sql`
            SELECT org_id FROM credit_ledger WHERE external_ref = ${sessionId} ORDER BY created_at LIMIT 1
          `) as any[];
          if (rows.length) { orgId = rows[0].org_id; via = 'ledger.external_ref(session)'; }
        }
      }
    } catch (e: any) {
      console.warn(`[refunds] session lookup for ${paymentIntentId} failed: ${e?.message ?? e}`);
    }
  }

  // 6) LAST resort: the refund/dispute object's own metadata, then the charge's.
  // Both are hand-typed by whoever issued the refund in the Stripe dashboard, so
  // both are skipped entirely when this event is about to REMOVE money — see
  // allowMetadataFallback. For a record-only event a best-effort attribution beats
  // no attribution, so they still apply there.
  if (!orgId && allowMetadata) {
    const direct = args.metadata?.org_id;
    if (typeof direct === 'string' && direct) { orgId = direct; via = 'metadata.org_id (fallback)'; }
  }
  if (!orgId && allowMetadata && metaOrgId) {
    orgId = metaOrgId; via = 'charge.metadata.org_id (last resort)';
    await billingAudit({
      orgId, action: 'billing.attribution_by_charge_metadata', resourceType: 'charge',
      resourceId: chargeId ?? paymentIntentId,
      metadata: { what: args.what, charge: chargeId, payment_intent: paymentIntentId },
      status: 'error',
    });
  }

  if (!orgId) {
    // The rejected hand-typed values are recorded — not acted on. An operator
    // triaging this row needs to see what the dashboard refund CLAIMED so they can
    // confirm or correct it by hand.
    const rejectedMeta = typeof args.metadata?.org_id === 'string' ? args.metadata.org_id : null;
    await billingAudit({
      orgId: null,
      action: 'billing.unresolved_clawback',
      resourceType: 'charge',
      resourceId: chargeId ?? paymentIntentId,
      metadata: {
        what: args.what, charge: chargeId, payment_intent: paymentIntentId,
        session: sessionId, customer: customerId,
        metadata_fallback_allowed: allowMetadata,
        rejected_metadata_org_id: allowMetadata ? null : rejectedMeta,
        rejected_charge_metadata_org_id: allowMetadata ? null : metaOrgId,
      },
      status: 'error',
    });
    throw new UnresolvedChargeError(args.what, chargeId, paymentIntentId);
  }
  return {
    orgId, orderId, order, sessionId,
    paymentIntentId: paymentIntentId ?? null,
    chargeAmountCents, via,
  };
}

/** cents → µ$, with the safety checks that keep a bad amount out of the ledger. */
function centsToMicros(amount: unknown, currency: unknown, label: string): number | { refuse: string } {
  if (typeof currency === 'string' && currency.toLowerCase() !== 'usd') {
    // We only ever charge USD, so a non-USD minor unit would make ×10_000 wrong
    // by whatever the FX rate is. Permanent: refuse rather than retry forever.
    return { refuse: `${label} is in ${currency}, not usd` };
  }
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0) {
    return { refuse: `${label} amount is not a positive whole number of cents (${String(amount)})` };
  }
  if (amount > 99_999_999) return { refuse: `${label} amount ${amount}¢ is out of range` };
  return amount * 10_000;
}

// ── refunds ───────────────────────────────────────────────────────────────

/**
 * `refund.created` and `refund.updated`. Idempotent on `refund:<refund.id>`, so
 * the two events for one refund collapse to a single clawback — and so does a
 * redelivery of either.
 */
export async function handleRefund(event: any): Promise<void> {
  const refundId: unknown = event?.data?.object?.id;
  if (typeof refundId !== 'string' || !refundId) return;
  // ONE HANDLER PER REFUND AT A TIME, and Stripe is read INSIDE that turn. A
  // 'succeeded' handler that read Stripe before the refund failed, and then waited
  // on the payment lock while the 'failed' handler found no clawback to reverse,
  // went on to claw the credit back for a refund the customer never received.
  // Serialized, whichever handler runs second reads the newer status.
  await withRefundLock(refundId, () => handleRefundLocked(event, refundId));
}

/** Hold an advisory lock on one refund id for the duration of `fn`. The work in
 *  `fn` runs on its own connections; this transaction only owns the lock. */
async function withRefundLock(refundId: string, fn: () => Promise<void>): Promise<void> {
  await withClawbackSlot(() => db.transaction(async (tx: any) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`refund-status:${refundId}`}))`);
    await fn();
  }));
}

// ── clawback admission ───────────────────────────────────────────────────
//
// A clawback turn HOLDS a pooled connection while it ASKS for more: the refund
// lock transaction stays open across the Stripe read and the work below, which
// runs on other connections, and the payment-lock transaction issues plain
// queries (audit rows, the redelivery check) while it is open. That is up to
// three connections at once per turn. Unbounded, enough concurrent refund
// webhooks each take their first connection and then wait for a second that
// nobody will ever return: with the default pool of 8, eight refunds in flight
// held all eight and none finished (and nor did anything else on the pool).
//
// So the turns that hold-and-wait are admitted through a FIFO slot count derived
// from the real pool size, strictly below it, leaving a reserve for everything
// that is not a clawback. A waiter holds no connection, so waiting is safe; the
// webhook is slower under a burst, never stuck. Same argument as
// spawnAdmission.ts, minus the shed: a refund must not be dropped, and Stripe's
// own delivery timeout is the outer bound.
const CLAWBACK_CONNS_PER_TURN = 3;
const CLAWBACK_POOL_RESERVE = 2;
let clawbackInFlight = 0;
const clawbackWaiters: Array<() => void> = [];

function clawbackCap(): number {
  return Math.max(1, Math.floor((requestPoolMax() - CLAWBACK_POOL_RESERVE) / CLAWBACK_CONNS_PER_TURN));
}

async function withClawbackSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (clawbackInFlight < clawbackCap()) clawbackInFlight += 1;
  // release() hands an already-counted slot straight to the next waiter.
  else await new Promise<void>((resolve) => clawbackWaiters.push(resolve));
  try {
    return await fn();
  } finally {
    const next = clawbackWaiters.shift();
    if (next) next();
    else clawbackInFlight = Math.max(0, clawbackInFlight - 1);
  }
}

async function handleRefundLocked(event: any, refundId: string): Promise<void> {
  const snapshot = event?.data?.object ?? {};

  // The event is a SNAPSHOT. A refund can go succeeded → failed days later (a
  // closed card), and Stripe can deliver the older 'succeeded' after the newer
  // 'failed'. Money follows the refund's CURRENT status, read from Stripe; a read
  // failure throws so Stripe retries. The snapshot only fills in when Stripe
  // gives no status at all.
  const current: any = await getStripe().refunds.retrieve(refundId);
  const refund = { ...snapshot, ...(current ?? {}), status: typeof current?.status === 'string' ? current.status : snapshot.status };

  // Only a SUCCEEDED refund has actually returned money. pending/failed/canceled
  // must not move the balance — a failed refund the customer never received
  // would otherwise be clawed back from them.
  if (refund.status !== 'succeeded') {
    // Bookkeeping only, never money: if an operator issued this refund from the
    // panel, its request row is still sitting at 'pending' from claim time.
    // A refund that Stripe went on to FAIL or CANCEL has to stop reading as
    // in-flight, or the panel shows a refund that will never arrive.
    if (refund.status === 'failed' || refund.status === 'canceled') {
      await markRefundRequestState(refundId, 'failed', {
        code: typeof refund.status === 'string' ? refund.status : null,
        message: typeof refund.failure_reason === 'string' ? refund.failure_reason : null,
      }, refund.metadata?.platinum_request_id);
      // The money never reached the customer, so a clawback taken while the
      // refund read 'succeeded' has to be given back.
      await reverseFailedRefundClawback(refundId, refund, event);
    }
    console.log(`[refunds] ${event.type} ${refundId} status=${refund.status} — no clawback yet`);
    return;
  }

  const amountMicros = centsToMicros(refund.amount, refund.currency, 'refund');
  if (typeof amountMicros !== 'number') {
    console.error(`[refunds] REFUSING ${refundId}: ${amountMicros.refuse}`);
    await billingAudit({
      orgId: null,
      action: 'billing.refund_refused',
      resourceType: 'refund',
      resourceId: refundId,
      metadata: { reason: amountMicros.refuse, amount: refund.amount, currency: refund.currency, event: event.id },
      status: 'error',
    });
    return;                                                  // permanent — do not retry
  }

  const res = await resolveOrgForCharge({
    chargeId: idOf(refund.charge),
    paymentIntentId: isPi(refund.payment_intent) ? refund.payment_intent : idOf(refund.payment_intent),
    metadata: refund.metadata ?? null,
    what: `refund ${refundId}`,
    // A refund DEBITS. A hand-typed org_id may not decide whose credit disappears.
    allowMetadataFallback: false,
  });

  // What this payment granted, and what remains after clawbacks already applied.
  // Held from the read of what is still granted through the ledger write.
  const applied = await withPaymentLock(res, async (tx) => {
    const { net: granted, gross } = await grantedMicrosFor(res, tx);

    // The refund returns CASH; the ledger holds CREDIT, and a bonus pack means the
    // two are not the same quantity. Convert at the payment's own exchange rate so a
    // full refund revokes the whole grant (bonus included) and a partial refund
    // revokes exactly its share.
    const basis = clawbackBasisMicros({
      refundCents: refund.amount as number,
      refundMicros: amountMicros,
      order: res.order,
      grossGranted: gross,
      chargeAmountCents: res.chargeAmountCents,
    });

    // CLAMP to what is left of the grant. Two proven ways an unclamped clawback
    // corrupts the ledger:
    //   - a second refund of an already-fully-reversed payment would debit twice;
    //   - a charge that granted NOTHING (the old int4 ceiling, or unusable metadata)
    //     could still be refunded, driving the balance negative and getting the org's
    //     sandboxes stopped by the reaper for money they never received.
    // Clawing back more than was granted is always a bug, never a legitimate operation.
    const clawback = Math.min(basis.micros, Math.max(0, granted));
    if (clawback <= 0) {
      // A redelivery AFTER the clawback landed lands here too (the grant is already
      // net zero), and that is not an anomaly — do not cry wolf in the audit log.
      if (await alreadyApplied(`refund:${refundId}`)) {
        console.log(`[refunds] ${refundId}: clawback already applied — redelivery, nothing to do`);
        return null;
      }
      // IS THE GRANT MERELY LATE? Two very different situations end up here with
      // clawback == 0, and acking both is what loses money:
      //   - nothing was granted and nothing ever will be (unusable metadata, an
      //     order/amount mismatch we correctly refused, a clawback that already
      //     landed). Acking is right; retrying could never change the answer.
      //   - the purchase simply has not been applied yet, because this refund
      //     overtook it. Acking drops the clawback for ever.
      // The order state tells them apart: a quoted/paid order is one we still owe
      // a grant for, so refuse to ack and let Stripe's ladder bring the refund
      // back after the grant lands.
      const pendingGrant = await grantPending(res);
      if (pendingGrant) {
        await billingAudit({
          orgId: res.orgId, action: 'billing.refund_before_grant', resourceType: 'refund',
          resourceId: refundId,
          metadata: {
            refundMicros: amountMicros, paymentIntent: res.paymentIntentId,
            session: res.sessionId, orderId: res.orderId, orderState: pendingGrant,
            event: event.id,
          },
          status: 'error',
        });
        throw new GrantNotYetAppliedError(refundId, res.paymentIntentId, pendingGrant);
      }
      console.warn(
        `[refunds] ${refundId}: nothing to claw back (net granted=${granted}µ$ for ` +
        `pi=${res.paymentIntentId} session=${res.sessionId} order=${res.orderId}) — auditing only`,
      );
      await billingAudit({
        orgId: res.orgId, action: 'billing.refund_nothing_granted', resourceType: 'refund',
        resourceId: refundId,
        metadata: {
          refundMicros: amountMicros, grantedMicros: granted, grossGrantedMicros: gross,
          paymentIntent: res.paymentIntentId, session: res.sessionId, orderId: res.orderId,
          event: event.id,
        },
        status: 'error',
      });
      // A HELD order (paid, never credited) refunded by an operator is resolved:
      // the customer has their money back, so it stops reading as owed.
      if (res.order?.state === 'held' && res.orderId) await markOrderState(res.orderId, 'refunded');
      return null;
    }
    if (clawback !== amountMicros) {
      console.warn(
        `[refunds] ${refundId}: cash ${amountMicros}µ$ → clawback ${clawback}µ$ ` +
        `(basis=${basis.micros}µ$ via ${basis.via}, net granted=${granted}µ$)`,
      );
    }

    const adj = await applyCreditAdjustment({
      tx,
      orgId: res.orgId,
      amountMicros: -clawback,                                 // NEGATIVE — a clawback
      // REAL cash returned to the customer (USD cents), negative. This is the money
      // Stripe actually moved, distinct from the clamped credit clawback above — so
      // net cash for tier qualification drops by exactly what was refunded.
      cashDeltaCents: Number.isFinite(Number(refund.amount)) ? -Number(refund.amount) : undefined,
      type: 'refund',
      // The REFUND id, not the event id: refund.created and refund.updated are two
      // events for one refund and must not claw back twice.
      idempotencyKey: `refund:${refundId}`,
      externalRef: refundId,
      description: 'Refund',
      actorType: 'stripe',
      reason: typeof refund.reason === 'string' ? refund.reason : undefined,
      metadata: {
        refund: refundId,
        charge: idOf(refund.charge),
        // Both halves of the payment's identity. grantedMicrosFor() reads these back
        // so a LATER refund of the same payment can see this clawback and stop
        // itself from reversing the same credit twice.
        payment_intent: res.paymentIntentId,
        checkout_session: res.sessionId,
        order_id: res.orderId,
        amount_cents: refund.amount,
        clawback_micros: clawback,
        clawback_basis: basis.via,
        source_event: event.type,
        event_id: event.id,
        resolved_via: res.via,
      },
    });
    return { adj, granted, clawback, basis };
  });
  if (!applied) return;
  const { adj, granted, clawback, basis } = applied;

  if (res.orderId) await markOrderState(res.orderId, 'refunded');

  await billingAudit({
    orgId: res.orgId,
    action: 'billing.refund_applied',
    resourceType: 'refund',
    resourceId: refundId,
    metadata: {
      amount_cents: refund.amount, clawback_micros: clawback, clawback_basis: basis.via,
      granted_micros: granted, applied: adj.applied, balance_micros: adj.balanceMicros,
      order_id: res.orderId, resolved_via: res.via, event_id: event.id,
    },
    status: adj.applied ? 'ok' : 'denied',
  });
  // The refund has settled and its credit is clawed back. If this refund was
  // issued from the admin panel, close its request row out — this is the ONLY
  // path that runs for a refund created 'pending' on a slow rail and settled by
  // Stripe hours later, so without it that row reads 'pending' forever.
  await markRefundRequestState(refundId, 'succeeded', undefined, refund.metadata?.platinum_request_id);

  console.log(
    `[refunds] ${event.type} ${refundId} org=${res.orgId} −${clawback}µ$ (cash ${refund.amount}¢) ` +
    `applied=${adj.applied} balance=${adj.balanceMicros}µ$ via=${res.via}/${basis.via}`,
  );
  void maybeEvaluateOrg(res.orgId);   // net cash dropped — reclaim the tier if it no longer qualifies
  afterCashMoved(res.orgId);         // reverse the referrer's commission on it, in proportion (referrals.ts)
}

/**
 * How much CREDIT a cash refund reverses.
 *
 * A refund is denominated in the currency the customer was charged; the ledger is
 * denominated in granted credit, and a bonus pack breaks the 1:1 between them.
 * Reversing the cash amount is only correct when charge == credit, which is
 * exactly the case bonus packs are not — a full $500 refund of a $500/$600 pack
 * used to leave $100 of free credit behind.
 *
 * Three sources for the exchange rate, best first:
 *   1. the FROZEN QUOTE. billing_orders holds both sides of the deal as they were
 *      at purchase time, immune to a later config edit. A refund of the whole
 *      quoted charge revokes exactly the whole quoted credit — computed as an
 *      equality, not a ratio, so rounding cannot leave a microdollar behind.
 *   2. the CHARGE TOTAL against what this payment actually granted. Covers the
 *      legacy no-order path: gross ÷ charge is the same rate the quote encodes.
 *   3. the CASH itself. Only when neither denominator is knowable; correct for the
 *      1:1 top-up path, and conservative (never over-claws) everywhere else since
 *      the caller still clamps to what remains granted.
 */
function clawbackBasisMicros(args: {
  refundCents: number;
  refundMicros: number;
  order: BillingOrder | null;
  grossGranted: number;
  chargeAmountCents: number | null;
}): { micros: number; via: string } {
  const o = args.order;
  const chargeCents = o ? Number(o.quotedChargeCents) : NaN;
  const creditMicros = o ? Number(o.quotedCreditMicros) : NaN;
  if (Number.isSafeInteger(chargeCents) && chargeCents > 0
      && Number.isSafeInteger(creditMicros) && creditMicros > 0) {
    return args.refundCents >= chargeCents
      ? { micros: creditMicros, via: 'order.quote(full)' }
      : { micros: Math.round((args.refundCents * creditMicros) / chargeCents), via: 'order.quote(partial)' };
  }

  const charged = args.chargeAmountCents;
  if (charged && charged > 0 && args.grossGranted > 0) {
    return args.refundCents >= charged
      ? { micros: args.grossGranted, via: 'charge.amount(full)' }
      : { micros: Math.round((args.refundCents * args.grossGranted) / charged), via: 'charge.amount(partial)' };
  }

  return { micros: args.refundMicros, via: 'cash' };
}

// ── disputes ──────────────────────────────────────────────────────────────

/** `charge.dispute.created` — record only. No money moves until the funds are
 *  actually withdrawn, which is a separate event. */
export async function handleDisputeCreated(event: any): Promise<void> {
  const d = event?.data?.object ?? {};
  if (!d.id) return;
  const res = await resolveOrgForCharge({
    chargeId: idOf(d.charge),
    paymentIntentId: isPi(d.payment_intent) ? d.payment_intent : idOf(d.payment_intent),
    metadata: d.metadata ?? null,
    what: `dispute ${d.id}`,
  });
  if (res.orderId) await markOrderState(res.orderId, 'disputed');
  // Stop charging the card that just charged back. Left running, auto top-up
  // re-charged it every cooldown and each charge was disputed again (a fee and
  // a card-network strike every time). A hold: only an operator lifts it.
  await suspendAutoTopup(res.orgId, `dispute: ${d.id}`);
  await billingAudit({
    orgId: res.orgId,
    action: 'billing.dispute_created',
    resourceType: 'dispute',
    resourceId: d.id,
    metadata: {
      amount_cents: d.amount, currency: d.currency, reason: d.reason, status: d.status,
      charge: idOf(d.charge), order_id: res.orderId, event_id: event.id, resolved_via: res.via,
    },
    status: 'error',
  });
  // Explicitly NOT stopping the org's sandboxes: a dispute is often a stolen-card
  // report or a billing-descriptor misunderstanding, and terminating live
  // workloads on that signal is a product decision no accounting event should make.
  console.warn(`[refunds] dispute OPENED ${d.id} org=${res.orgId} ${d.amount}¢ reason=${d.reason}`);
}

/** `charge.dispute.funds_withdrawn` — Stripe has taken the money back. */
export async function handleDisputeFundsWithdrawn(event: any): Promise<void> {
  await applyDisputeAdjustment(event, 'withdrawn');
}

/** `charge.dispute.funds_reinstated` — we won; the money came back, so the
 *  customer's credit must too. Without this a won dispute permanently robs them. */
export async function handleDisputeFundsReinstated(event: any): Promise<void> {
  await applyDisputeAdjustment(event, 'reinstated');
}

async function applyDisputeAdjustment(event: any, kind: 'withdrawn' | 'reinstated'): Promise<void> {
  const d = event?.data?.object ?? {};
  const disputeId: string | undefined = d.id;
  if (!disputeId) return;
  // The two halves are NOT symmetric and must not share a code path. A withdrawal
  // computes how much CREDIT the disputed cash bought and clamps it; a
  // reinstatement replays that recorded number back. Deriving both from `d.amount`
  // is exactly how the pair stops netting to zero.
  return kind === 'withdrawn'
    ? withdrawDisputedFunds(event, d, disputeId)
    : reinstateDisputedFunds(event, d, disputeId);
}

/**
 * `charge.dispute.funds_withdrawn` — the money is gone, so the credit it bought
 * must go too. This is a refund in everything but name, so it runs the SAME
 * arithmetic: the frozen quote's exchange rate for the basis, and a clamp to what
 * this payment still has granted.
 *
 * The bug this closes: it used to debit `d.amount × 10 000` flat. A $500
 * chargeback on a pack that granted $600 took $500 and left $100 of free credit —
 * the identical leak the refund path was fixed for. Unclamped, it also stacked on
 * top of an earlier partial refund and removed the same credit twice.
 */
async function withdrawDisputedFunds(event: any, d: any, disputeId: string): Promise<void> {
  const amountMicros = centsToMicros(d.amount, d.currency, 'dispute');
  if (typeof amountMicros !== 'number') {
    console.error(`[refunds] REFUSING dispute ${disputeId} (withdrawn): ${amountMicros.refuse}`);
    await billingAudit({
      orgId: null,
      action: 'billing.dispute_refused',
      resourceType: 'dispute',
      resourceId: disputeId,
      metadata: { kind: 'withdrawn', reason: amountMicros.refuse, amount: d.amount, currency: d.currency, event: event.id },
      status: 'error',
    });
    return;                                                  // permanent — do not retry
  }

  const res = await resolveOrgForCharge({
    chargeId: idOf(d.charge),
    paymentIntentId: isPi(d.payment_intent) ? d.payment_intent : idOf(d.payment_intent),
    metadata: d.metadata ?? null,
    what: `dispute ${disputeId} withdrawn`,
    // A withdrawal DEBITS: a hand-typed org_id may not pick the victim.
    allowMetadataFallback: false,
  });

  // What this payment granted, and what survives the clawbacks already applied to
  // it — a partial refund yesterday is already gone and cannot be taken again.
  // Held from the read of what is still granted through the ledger write.
  // Admitted like a refund turn: the payment-lock transaction below also holds
  // its connection while it queries on others.
  const applied = await withClawbackSlot(() => withPaymentLock(res, async (tx) => {
    const { net: granted, gross } = await grantedMicrosFor(res, tx);
    const basis = clawbackBasisMicros({
      refundCents: d.amount as number,
      refundMicros: amountMicros,
      order: res.order,
      grossGranted: gross,
      chargeAmountCents: res.chargeAmountCents,
    });
    const clawback = Math.min(basis.micros, Math.max(0, granted));

    if (clawback <= 0) {
      // A redelivery AFTER the withdrawal landed reaches here too (the payment is
      // already net zero) and is not an anomaly — don't cry wolf in the audit log.
      if (await alreadyApplied(`dispute:${disputeId}:withdrawn`)) {
        console.log(`[refunds] dispute ${disputeId}: withdrawal already applied — redelivery, nothing to do`);
        return null;
      }
      // The purchase has not been applied yet: acking here let the grant land
      // later unopposed, so the org kept credit for charged-back cash.
      const pendingGrant = await grantPending(res);
      if (pendingGrant) {
        await billingAudit({
          orgId: res.orgId, action: 'billing.dispute_before_grant', resourceType: 'dispute', resourceId: disputeId,
          metadata: { paymentIntent: res.paymentIntentId, orderId: res.orderId, pending: pendingGrant, event: event.id },
          status: 'error',
        });
        throw new GrantNotYetAppliedError(disputeId, res.paymentIntentId, pendingGrant);
      }
      console.warn(
        `[refunds] dispute ${disputeId}: nothing to claw back (net granted=${granted}µ$ for ` +
        `pi=${res.paymentIntentId} session=${res.sessionId} order=${res.orderId}) — auditing only`,
      );
      if (res.orderId) await markOrderState(res.orderId, 'disputed');
      await billingAudit({
        orgId: res.orgId, action: 'billing.dispute_nothing_granted', resourceType: 'dispute',
        resourceId: disputeId,
        metadata: {
          disputeMicros: amountMicros, grantedMicros: granted, grossGrantedMicros: gross,
          paymentIntent: res.paymentIntentId, session: res.sessionId, orderId: res.orderId,
          event: event.id,
        },
        status: 'error',
      });
      return null;
    }
    if (clawback !== amountMicros) {
      console.warn(
        `[refunds] dispute ${disputeId}: cash ${amountMicros}µ$ → clawback ${clawback}µ$ ` +
        `(basis=${basis.micros}µ$ via ${basis.via}, net granted=${granted}µ$)`,
      );
    }

    const adj = await applyCreditAdjustment({
      tx,
      orgId: res.orgId,
      amountMicros: -clawback,                                 // NEGATIVE — a clawback
      // REAL cash Stripe pulled on the chargeback (USD cents), negative. The
      // reinstatement below records +d.amount, so the pair nets to zero cash.
      cashDeltaCents: Number.isFinite(Number(d.amount)) ? -Number(d.amount) : undefined,
      type: 'dispute',
      // DISTINCT per half. Same key for both would make the reinstatement a silent
      // no-op and leave the customer permanently short. It is also what makes a
      // redelivered withdrawal a no-op instead of a second debit.
      idempotencyKey: `dispute:${disputeId}:withdrawn`,
      externalRef: disputeId,
      description: 'Chargeback',
      actorType: 'stripe',
      reason: typeof d.reason === 'string' ? d.reason : undefined,
      metadata: {
        dispute: disputeId, kind: 'withdrawn', charge: idOf(d.charge),
        // Both halves of the payment's identity. grantedMicrosFor() reads these back,
        // so a later refund of the same payment sees this chargeback and cannot
        // reverse the same credit a second time — and so the reinstatement below can
        // carry the identity forward without re-deriving it from Stripe.
        payment_intent: res.paymentIntentId,
        checkout_session: res.sessionId,
        order_id: res.orderId,
        amount_cents: d.amount,
        clawback_micros: clawback,
        clawback_basis: basis.via,
        source_event: event.type, event_id: event.id,
        resolved_via: res.via,
      },
    });
    return { adj, granted, clawback, basis };
  }));
  if (!applied) return;
  const { adj, granted, clawback, basis } = applied;

  if (res.orderId) await markOrderState(res.orderId, 'disputed');

  await billingAudit({
    orgId: res.orgId,
    action: 'billing.dispute_funds_withdrawn',
    resourceType: 'dispute',
    resourceId: disputeId,
    metadata: {
      amount_cents: d.amount, clawback_micros: clawback, clawback_basis: basis.via,
      granted_micros: granted, applied: adj.applied, balance_micros: adj.balanceMicros,
      order_id: res.orderId, resolved_via: res.via, event_id: event.id,
    },
    status: 'error',
  });
  console.warn(
    `[refunds] dispute withdrawn ${disputeId} org=${res.orgId} −${clawback}µ$ (cash ${d.amount}¢) ` +
    `applied=${adj.applied} balance=${adj.balanceMicros}µ$ via=${res.via}/${basis.via}`,
  );
  void maybeEvaluateOrg(res.orgId);   // chargeback pulled cash — reclaim the tier if warranted
  afterCashMoved(res.orgId);
}

/**
 * `charge.dispute.funds_reinstated` — we won; the money came back, so the
 * customer's credit must too. Without this a won dispute permanently robs them.
 *
 * IT REPLAYS, IT DOES NOT RECOMPUTE. The credited amount is read straight off the
 * `dispute:<id>:withdrawn` ledger row — the one number we know actually left the
 * account — and never re-derived from `d.amount`, the quote, or the current grant.
 * That is the only way the pair still nets to EXACTLY zero now that the withdrawal
 * is credit-denominated and clamped: recomputing would sail past a $500/$600 pack
 * (crediting the cash), past a clamp that took less than the full basis, and past
 * any refund that landed in between.
 *
 * The same row also names the org the money came OUT of, and carries the payment's
 * identity forward, so a Stripe lookup that fails months later cannot block the
 * customer's money from coming back.
 */
async function reinstateDisputedFunds(event: any, d: any, disputeId: string): Promise<void> {
  // A reinstatement REVERSES a withdrawal, so it may only credit when this dispute
  // actually withdrew funds first. Stripe should never send a lone reinstate, but
  // an unmatched one (redelivery of an old event, a hand-fired test, a dispute
  // whose withdrawal was clamped to nothing) would otherwise mint credit from air.
  const prior = await db.execute(sql`
    SELECT org_id, amount_micros, metadata
      FROM credit_ledger WHERE idempotency_key = ${`dispute:${disputeId}:withdrawn`} LIMIT 1
  `) as any[];
  const row = prior[0];
  // The withdrawal is stored NEGATIVE; give back its magnitude, to the microdollar.
  const reinstateMicros = row ? Math.abs(num(row.amount_micros)) : 0;
  if (!row || reinstateMicros <= 0) {
    console.warn(`[refunds] dispute ${disputeId} reinstated with no recorded withdrawal — refusing to credit`);
    await billingAudit({
      orgId: (row?.org_id as string | undefined) ?? null,
      action: 'billing.dispute_reinstate_unmatched', resourceType: 'dispute',
      resourceId: disputeId, metadata: { event: event.id }, status: 'error',
    });
    // Unmatched. If the payment still holds credit a withdrawal would take, the
    // withdrawal is in flight (retrying, or delivered after this): acking here
    // left a customer who WON the dispute short for good. Retry instead, and the
    // replay below credits once the withdrawal has landed. Nothing left to take
    // (a zero-clamped or refused withdrawal) is a genuine no-op: acked as before,
    // so a withdrawal that recorded nothing never makes this retry forever.
    if (await withdrawalStillExpected(d, disputeId)) throw new WithdrawalNotYetAppliedError(disputeId);
    return;
  }

  const orgId = row.org_id as string;
  const priorMeta: Record<string, any> = (row.metadata ?? {}) as Record<string, any>;
  const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

  // Best effort ONLY: the order id for the state transition, and a `via` for the
  // log. Attribution is allowed to fail here — the withdrawal row already answers
  // every question that decides money — so a Stripe outage or a deleted session
  // must not turn "give the customer their credit back" into a permanent retry.
  let res: Resolution | null = null;
  try {
    res = await resolveOrgForCharge({
      chargeId: idOf(d.charge),
      paymentIntentId: isPi(d.payment_intent) ? d.payment_intent : idOf(d.payment_intent),
      metadata: d.metadata ?? null,
      what: `dispute ${disputeId} reinstated`,
      // Harmless: the org is pinned to the withdrawal row regardless of what this
      // returns. Nothing here can redirect the credit.
      allowMetadataFallback: true,
    });
  } catch (e: any) {
    console.warn(`[refunds] dispute ${disputeId} reinstate: attribution failed (${e?.message ?? e}) — replaying the withdrawal row anyway`);
  }

  // The payment's identity comes from the withdrawal row first, so the reinstating
  // row files under the SAME payment. grantedMicrosFor() sums both halves, which is
  // what makes a won dispute restore the payment's net grant — without it a later
  // legitimate refund of that payment would find nothing left to claw back.
  const paymentIntent = str(priorMeta.payment_intent) ?? res?.paymentIntentId ?? null;
  const checkoutSession = str(priorMeta.checkout_session) ?? res?.sessionId ?? null;
  const orderId = str(priorMeta.order_id) ?? res?.orderId ?? null;

  const adj = await applyCreditAdjustment({
    orgId,
    amountMicros: reinstateMicros,                           // POSITIVE — exactly what left
    // REAL cash restored when the dispute is won (USD cents), positive — mirrors
    // the withdrawal's -d.amount so the chargeback pair nets to zero cash.
    cashDeltaCents: Number.isFinite(Number(d.amount)) ? Number(d.amount) : undefined,
    type: 'dispute',
    idempotencyKey: `dispute:${disputeId}:reinstated`,
    externalRef: disputeId,
    description: 'Chargeback reversed',
    actorType: 'stripe',
    reason: typeof d.reason === 'string' ? d.reason : undefined,
    metadata: {
      dispute: disputeId, kind: 'reinstated', charge: idOf(d.charge),
      payment_intent: paymentIntent,
      checkout_session: checkoutSession,
      order_id: orderId,
      amount_cents: d.amount,
      reinstated_micros: reinstateMicros,
      // The row this replays, so the netting is auditable without arithmetic.
      withdrawn_micros: num(row.amount_micros),
      reinstate_basis: 'dispute.withdrawal_row',
      source_event: event.type, event_id: event.id,
      resolved_via: 'dispute.withdrawal_row',
    },
  });

  // A reinstatement leaves the order 'disputed' rather than pretending it was never
  // disputed — the ledger already nets to zero and the history stays true.
  if (orderId) await markOrderState(orderId, 'disputed');

  await billingAudit({
    orgId,
    action: 'billing.dispute_funds_reinstated',
    resourceType: 'dispute',
    resourceId: disputeId,
    metadata: {
      amount_cents: d.amount, reinstated_micros: reinstateMicros,
      withdrawn_micros: num(row.amount_micros),
      applied: adj.applied, balance_micros: adj.balanceMicros,
      order_id: orderId, resolved_via: 'dispute.withdrawal_row', event_id: event.id,
    },
    status: 'error',
  });
  console.warn(
    `[refunds] dispute reinstated ${disputeId} org=${orgId} +${reinstateMicros}µ$ ` +
    `(replaying the ${num(row.amount_micros)}µ$ withdrawal; event claimed ${d.amount}¢) ` +
    `applied=${adj.applied} balance=${adj.balanceMicros}µ$`,
  );
  void maybeEvaluateOrg(orgId);   // cash restored — re-qualify the tier if warranted
  afterCashMoved(orgId);
}

/** `charge.dispute.closed` — audit only. The money already moved via the
 *  funds_withdrawn / funds_reinstated pair. */
export async function handleDisputeClosed(event: any): Promise<void> {
  const d = event?.data?.object ?? {};
  if (!d.id) return;
  let orgId: string | null = null;
  try {
    orgId = (await resolveOrgForCharge({
      chargeId: idOf(d.charge),
      paymentIntentId: isPi(d.payment_intent) ? d.payment_intent : idOf(d.payment_intent),
      metadata: d.metadata ?? null,
      what: `dispute ${d.id} closed`,
    })).orgId;
  } catch {
    // Attribution failure on a no-money event is not worth a Stripe retry storm.
    orgId = null;
  }
  await billingAudit({
    orgId,
    action: 'billing.dispute_closed',
    resourceType: 'dispute',
    resourceId: d.id,
    metadata: { status: d.status, amount_cents: d.amount, reason: d.reason, event_id: event.id },
    status: d.status === 'won' ? 'ok' : 'error',
  });
  console.warn(`[refunds] dispute CLOSED ${d.id} status=${d.status} org=${orgId ?? 'unresolved'}`);
}


/**
 * What this payment granted the org — `gross` as originally granted, `net` after
 * the clawbacks already applied against it.
 *
 * THE BUG THIS EXISTS TO CLOSE: it used to match `external_ref = <pi_…>` only. A
 * purchase was filed under the CHECKOUT SESSION id, so `cs_…` never equalled
 * `pi_…`, the sum came back 0, the caller read that as "this payment granted
 * nothing", and a refunded customer kept every credit they had bought. Only the
 * top-up path (which does file under `pi_…`) ever worked, which is exactly why a
 * live top-up refund test passed and the purchase leak shipped.
 *
 * So a payment is identified by EVERY name it goes by, and a row is attributable
 * when any of them matches:
 *   external_ref            — pi_… (top-ups, and purchases from this deploy on)
 *                             or cs_… (purchases granted by the earlier deploy)
 *   metadata.payment_intent — set on top-up grants and on every clawback here
 *   metadata.checkout_session — set on every purchase grant
 *   metadata.order_id       — session → billing_orders → the order's purchase row,
 *                             the last link that still answers when a legacy row
 *                             carries neither id in external_ref
 *
 * Clawbacks count because they carry the payment in their METADATA (their own
 * external_ref is the refund/dispute id). Without that, two partial refunds would
 * each clamp against the full original grant and could reverse it twice.
 */
export async function grantedMicrosFor(res: {
  orgId: string;
  paymentIntentId: string | null;
  sessionId?: string | null;
  orderId?: string | null;
}, ex: { execute: (q: any) => Promise<any> } = db): Promise<{ net: number; gross: number }> {
  const refs = [res.paymentIntentId, res.sessionId ?? null].filter((v): v is string => !!v);
  const conds: any[] = [];
  if (refs.length) {
    const list = sql.join(refs.map((r) => sql`${r}`), sql`, `);
    conds.push(sql`external_ref IN (${list})`);
    conds.push(sql`metadata->>'payment_intent' IN (${list})`);
    conds.push(sql`metadata->>'checkout_session' IN (${list})`);
  }
  if (res.orderId) conds.push(sql`metadata->>'order_id' = ${res.orderId}`);
  if (!conds.length) return { net: 0, gross: 0 };

  const rows = await ex.execute(sql`
    SELECT COALESCE(SUM(amount_micros), 0) AS net,
           COALESCE(SUM(amount_micros) FILTER (WHERE type IN ('purchase', 'topup')), 0) AS gross
      FROM credit_ledger
     WHERE org_id = ${res.orgId}
       AND type IN ('purchase', 'topup', 'refund', 'dispute')
       AND (${sql.join(conds, sql` OR `)})
  `) as any[];
  return {
    net: Math.max(0, num(rows[0]?.net)),
    gross: Math.max(0, num(rows[0]?.gross)),
  };
}

/**
 * Give back the credit clawed for a refund that later FAILED or was CANCELED.
 * Keyed `refund_reversal:<refund id>`, so a redelivery (or the refund.updated +
 * refund.failed pair) returns it once. The row repeats the clawback's payment
 * metadata, so grantedMicrosFor() sees the grant restored and a later genuine
 * refund of the same payment still clamps correctly.
 */
async function reverseFailedRefundClawback(refundId: string, refund: any, event: any): Promise<void> {
  const rows = await db.execute(sql`
    SELECT org_id, amount_micros, cash_delta_cents, metadata
      FROM credit_ledger WHERE idempotency_key = ${`refund:${refundId}`} LIMIT 1
  `) as any[];
  const claw = rows[0];
  if (!claw || num(claw.amount_micros) >= 0) return;   // nothing was clawed
  const md = (claw.metadata ?? {}) as Record<string, unknown>;
  const adj = await applyCreditAdjustment({
    orgId: claw.org_id,
    amountMicros: -num(claw.amount_micros),
    cashDeltaCents: claw.cash_delta_cents == null ? undefined : -Number(claw.cash_delta_cents),
    type: 'refund',
    idempotencyKey: `refund_reversal:${refundId}`,
    externalRef: refundId,
    description: 'Refund failed, credit returned',
    actorType: 'stripe',
    metadata: {
      refund: refundId, reverses: `refund:${refundId}`, refund_status: refund.status,
      payment_intent: md.payment_intent ?? null, checkout_session: md.checkout_session ?? null,
      order_id: md.order_id ?? null, source_event: event?.type, event_id: event?.id,
    },
  });
  await billingAudit({
    orgId: claw.org_id, action: 'billing.refund_reversed', resourceType: 'refund', resourceId: refundId,
    metadata: { returned_micros: -num(claw.amount_micros), refund_status: refund.status, applied: adj.applied, event_id: event?.id },
    status: 'ok',
  });
  console.log(`[refunds] ${refundId} ${refund.status}: returned ${-num(claw.amount_micros)}µ$ to ${claw.org_id} applied=${adj.applied}`);
  void maybeEvaluateOrg(claw.org_id);
  afterCashMoved(claw.org_id);
}

/**
 * Is a grant for this payment still owed? A clawback that finds nothing to take
 * must not be acked while the credit is merely late, or the grant lands later
 * unopposed. Covers both payment kinds: a Checkout order still quoted/paid, and
 * an auto top-up whose charge exists but whose credit has not been applied.
 */
async function grantPending(res: Resolution): Promise<string | null> {
  if (res.order && (res.order.state === 'quoted' || res.order.state === 'paid')) {
    // BOUNDED. A grant arrives by Stripe redelivering the checkout event, and
    // Stripe stops after ~72h. An order still quoted/paid past that will never be
    // granted by itself, so waiting on it only turned this refund or dispute into
    // a retry loop that Stripe eventually dropped with no clawback recorded. Past
    // the bound it is not pending: the clawback proceeds against what was
    // actually granted, and an operator is paged about the order.
    const since = res.order.updatedAt ? new Date(res.order.updatedAt).getTime() : Date.now();
    if (Date.now() - since > GRANT_PENDING_MAX_MS) {
      try {
        captureMessage('[billing] an order stayed ungranted past the Stripe retry horizon', 'error', {
          alertKey: 'billing.order_grant_never_landed', orgId: res.order.orgId, orderId: res.order.id, state: res.order.state,
        });
      } catch { /* alerting must not fail the clawback */ }
      return null;
    }
    return `order ${res.order.state}`;
  }
  if (!res.paymentIntentId) return null;
  const rows = await db.execute(sql`
    SELECT state FROM topup_attempts
     WHERE stripe_payment_intent_id = ${res.paymentIntentId} AND granted_at IS NULL
       AND state IN ('pending', 'processing', 'requires_action', 'succeeded')
     LIMIT 1
  `) as any[];
  return rows[0] ? `top-up ${rows[0].state}` : null;
}

/**
 * Serialize every clawback of ONE payment. A refund and a chargeback on the same
 * payment each read "what is still granted" and then debit; unserialized, both
 * read the full grant and together took more than it (reproduced: a $4 refund
 * and a $10 chargeback on a $10 payment clawed $14). The lock is held from that
 * read through the ledger write.
 */
async function withPaymentLock<T>(res: Resolution, fn: (tx: any) => Promise<T>): Promise<T> {
  const key = res.paymentIntentId ?? res.sessionId ?? res.orderId ?? null;
  return db.transaction(async (tx: any) => {
    if (key) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`payment-clawback:${key}`}))`);
    return fn(tx);
  });
}

/** Would a withdrawal for this dispute still claw something? True while the
 *  payment has credit left, or its grant is still owed. Unresolvable ⇒ false. */
async function withdrawalStillExpected(d: any, disputeId: string): Promise<boolean> {
  try {
    const res = await resolveOrgForCharge({
      chargeId: idOf(d.charge),
      paymentIntentId: isPi(d.payment_intent) ? d.payment_intent : idOf(d.payment_intent),
      metadata: d.metadata ?? null,
      what: `dispute ${disputeId} reinstated`,
      allowMetadataFallback: false,
    });
    if (await grantPending(res)) return true;
    return (await grantedMicrosFor(res)).net > 0;
  } catch {
    return false;
  }
}

/** Has this exact business key already moved money? Distinguishes a redelivery
 *  from a genuine "there was nothing here to reverse". */
async function alreadyApplied(idempotencyKey: string): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT org_id FROM credit_ledger WHERE idempotency_key = ${idempotencyKey} LIMIT 1
  `) as any[];
  return rows.length > 0;
}
