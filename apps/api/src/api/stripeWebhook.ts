// Stripe webhook — PUBLIC (no auth) and signature-verified. Mounted in
// server.ts BEFORE the /v1/* authMiddleware so it bypasses auth (Hono applies
// middleware only to routes registered after it), exactly like the Better Auth
// handler. Stripe authenticates itself via the stripe-signature header, which we
// verify against the raw request bytes.
//
// This is the ONLY code path that grants purchased credit, and it is
// unauthenticated, so every decision here is defensive:
//
//   BOUNDED BODY. The read is capped at 1 MiB by STREAMING and aborting, not by
//   trusting Content-Length. A header check alone is bypassable (chunked transfer,
//   absent or lying header) and `c.req.text()` buffers the whole thing before any
//   check can run — an unauthenticated OOM. Rejection is a 413 BEFORE verification.
//
//   GRANT AGAINST THE FROZEN QUOTE, never the session metadata. billing_orders
//   holds what we promised; the session tells us what Stripe collected; we grant
//   only when they agree. Trusting `metadata.credit_micros` is what let a pack
//   with `bonus_pct:"oops"` charge $10 and grant NaN → warn → 200 → customer paid,
//   wallet empty, no retry.
//
//   IDEMPOTENCY IS THE PURCHASE KEY. The order or checkout session names the
//   business purchase; stripeEventId retains legacy event replay protection. We DO NOT pre-INSERT into stripe_webhook_events: that
//   used to commit in its own tx BEFORE the grant, so a transient DB blip plus a
//   swallow-and-200 poisoned every retry.
//
//   THE GRANT IS FILED UNDER THE PAYMENT INTENT. Checkout events know a Session
//   (`cs_…`); every LATER event about that money — refund, dispute, balance
//   transaction — knows only the PaymentIntent (`pi_…`). Filing the ledger row
//   under the session id made the grant invisible to the clawback path, which
//   clamps by PI: a refunded customer kept every purchased credit while their
//   money went back. external_ref is the PI; the session id stays in metadata.
//
//   TRANSIENT ERRORS RETURN 5xx. Stripe's ~72h ladder is the recovery mechanism.
//   An unresolvable refund THROWS rather than acking, because acking a clawback
//   that arrived before its grant drops it forever.

import type { Context } from 'hono';
import { getStripe, stripeWebhookSecret } from '../stripe';
import { applyCreditAdjustment } from '../credits';
import { db } from '../db/client';
import { sql } from 'drizzle-orm';
import { ledgerDedupReady, ledgerGuardReport } from '../billingGuard';
import { describeBreach } from '../billingLedgerGuards';
import {
  billingAudit, getOrderById, getOrderBySession, markOrderState, type BillingOrder,
} from '../billingOrders';
import { captureCardFromCheckoutSession, captureCardFromSetupSession } from '../paymentMethods';
import { isTopupPaymentIntent, reconcileTopupFailed, reconcileTopupSucceeded } from '../autoTopup';
import { upsertInvoice } from '../billingInvoices';
import { maybeEvaluateOrg } from '../tierUpgrade';
import { afterCashMoved } from '../referralHook';
import { captureMessage } from '../observability';
import {
  handleDisputeClosed, handleDisputeCreated, handleDisputeFundsReinstated,
  handleDisputeFundsWithdrawn, handleRefund,
} from '../refunds';

/** Stripe's own event payloads top out well under this; the largest documented
 *  objects are a few tens of KiB. 1 MiB is generous and still bounded. */
export const MAX_WEBHOOK_BYTES = 1_048_576;

/**
 * The event types whose handlers write a credit_ledger row, and are therefore
 * safe ONLY while the ledger's uniqueness keys are enforcing. Everything else
 * this switch handles (card capture, invoice mirroring, order bookkeeping, the
 * types we ignore) is either idempotent by its own key or writes no money.
 */
export const MONEY_EVENTS: ReadonlySet<string> = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'payment_intent.succeeded',
  'refund.created',
  'refund.updated',
  'refund.failed',
  'charge.dispute.created',
  'charge.dispute.funds_withdrawn',
  'charge.dispute.funds_reinstated',
  'charge.dispute.closed',
]);

// Postgres error codes that are PERMANENT for a given payload — retrying with the
// same event will never succeed. Return 200 so Stripe stops hammering; log +
// audit so an operator sees it. Everything else (connection, deadlock, timeout,
// unknown) rethrows → Hono onError → 500 → Stripe retries.
// 22003 (numeric out of range) is deliberately NOT here. It signals an
// arithmetic/typing BUG on our side, not an unprocessable payload, and acking it
// 200 meant a real payment was swallowed with no retry and no credit. Let Stripe
// redeliver so a fix within the 72h ladder still lands the grant.
const PERMANENT_PG_CODES = new Set(['23503', '22P02', '22001']);
function isPermanent(err: any): boolean {
  // An unattributable clawback is explicitly NOT permanent — the whole point is
  // that Stripe retries until the purchase grant it reverses has landed. Same for
  // a refund that arrived BEFORE its grant: acking it would drop the clawback for
  // ever, which was measured costing a customer's refund on a live rig.
  if (err?.name === 'UnresolvedChargeError' || err?.name === 'GrantNotYetAppliedError') return false;
  const code = err?.code ?? err?.cause?.code;
  if (code && PERMANENT_PG_CODES.has(code)) return true;
  const msg = String(err?.message ?? '');
  if (msg.includes('amountMicros must be > 0')) return true;
  if (msg.includes('must be a non-zero finite number')) return true;
  return false;
}

// ── bounded raw-body read ─────────────────────────────────────────────────

type BodyRead =
  | { ok: true; payload: Buffer }
  | { ok: false; tooLarge: true }
  | { ok: false; tooLarge: false; reason: string };

/**
 * Read the request body as EXACT bytes, aborting past MAX_WEBHOOK_BYTES.
 *
 * The bytes must be exact because that is what the signature covers — one
 * re-encode round trip through a lossy decode would fail verification on any
 * non-ASCII payload. So we accumulate Uint8Array chunks and hand Stripe a Buffer
 * over them, never a decoded-then-re-encoded string.
 */
export async function readBoundedBody(c: Context): Promise<BodyRead> {
  // Fast path: an honest oversize Content-Length lets us refuse without reading a
  // byte. NOT a substitute for the streaming cap — a chunked or lying request has
  // no usable header, which is exactly why the cap below is unconditional.
  const cl = c.req.header('content-length');
  if (cl) {
    const n = Number(cl);
    if (Number.isFinite(n) && n > MAX_WEBHOOK_BYTES) return { ok: false, tooLarge: true };
  }

  const stream = c.req.raw.body;
  if (!stream) {
    // No stream (empty body, or a runtime that already buffered). arrayBuffer() is
    // safe here only because the header check above bounds the honest case; the
    // length is re-checked after the fact regardless.
    try {
      const ab = await c.req.raw.arrayBuffer();
      if (ab.byteLength > MAX_WEBHOOK_BYTES) return { ok: false, tooLarge: true };
      return { ok: true, payload: Buffer.from(new Uint8Array(ab)) };
    } catch (e: any) {
      return { ok: false, tooLarge: false, reason: String(e?.message ?? e) };
    }
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_WEBHOOK_BYTES) {
        // Stop pulling immediately — do not buffer the rest to find out how big it is.
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch (e: any) {
    return { ok: false, tooLarge: false, reason: String(e?.message ?? e) };
  }

  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) { out.set(ch, off); off += ch.byteLength; }
  return { ok: true, payload: Buffer.from(out) };
}

// ── purchase grants ───────────────────────────────────────────────────────

/**
 * The PaymentIntent behind a Checkout Session — the id every LATER Stripe event
 * about this money will use.
 *
 * A refund, a dispute and a balance transaction all name the PaymentIntent; only
 * the checkout events know the Session. Filing the purchase grant under `cs_…`
 * therefore made it invisible to the clawback path, which looks up by `pi_…`: a
 * refunded customer kept every purchased credit. So the grant is filed under the
 * PI and the session id is kept in metadata.
 *
 * `payment_intent` is present on `checkout.session.completed` for mode=payment;
 * the retrieve is the belt-and-braces path for a payload that somehow lacks it.
 * Best-effort throughout — falling back to the session id still grants (and the
 * refund path resolves that shape too), whereas throwing here would turn a
 * collected payment into a retry.
 */
async function sessionPaymentIntentId(s: any): Promise<string | null> {
  const direct = typeof s?.payment_intent === 'string' ? s.payment_intent : (s?.payment_intent?.id ?? null);
  if (direct) return direct;
  if (!s?.id) return null;
  try {
    const full: any = await getStripe().checkout.sessions.retrieve(s.id);
    return typeof full?.payment_intent === 'string' ? full.payment_intent : (full?.payment_intent?.id ?? null);
  } catch (e: any) {
    console.warn(`[stripe] could not resolve payment_intent for session ${s.id}: ${e?.message ?? e}`);
    return null;
  }
}

/** Find the frozen quote: by session id (UNIQUE), else by the id we stamped into
 *  the session metadata (covers the window where attachSession lost a race). */
async function findOrder(session: any): Promise<BillingOrder | null> {
  if (session?.id) {
    const bySession = await getOrderBySession(session.id);
    if (bySession) return bySession;
  }
  const metaId = session?.metadata?.order_id;
  if (typeof metaId === 'string' && metaId.startsWith('bo_')) {
    const byId = await getOrderById(metaId);
    if (byId) return byId;
  }
  return null;
}

async function applyPurchaseGrant(
  args: Omit<Parameters<typeof applyCreditAdjustment>[0], 'idempotencyKey' | 'tx'>,
  businessKey: string,
  identity: { paymentIntentId?: string | null; sessionId: string },
) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${businessKey}))`);
    // idempotency_key is unique and external_ref has the existing payment
    // identity index. The legacy session expression index is a hand-migration
    // performance prerequisite (reported when absent); do not OR arbitrary
    // metadata into this compatibility probe.
    const conditions = [sql`idempotency_key = ${businessKey}`, sql`metadata->>'checkout_session' = ${identity.sessionId}`];
    if (identity.paymentIntentId) conditions.push(sql`external_ref = ${identity.paymentIntentId}`);
    const prior = await tx.execute(sql`
      SELECT id FROM credit_ledger WHERE type = 'purchase'
       AND (${sql.join(conditions, sql` OR `)}) LIMIT 1`) as any[];
    if (prior.length) {
      const balances = await tx.execute(sql`SELECT balance_micros FROM credit_accounts WHERE org_id = ${args.orgId}`) as any[];
      return { applied: false, balanceMicros: Number(balances[0]?.balance_micros ?? 0), ledgerId: null };
    }
    return applyCreditAdjustment({ ...args, idempotencyKey: businessKey, tx });
  });
}

/**
 * Page an operator about an order Stripe was paid for and we did not credit.
 * Never throws: the alert must not turn a refused grant into a Stripe retry.
 */
function alertOrderHeld(orgId: string, orderId: string, cause: string, detail: Record<string, unknown>): void {
  try {
    captureMessage('[billing] a paid order was not credited and is held for an operator', 'error', {
      alertKey: 'billing.order_held', orgId, orderId, cause, ...detail,
    });
  } catch { /* alerting must not fail the webhook */ }
}

/**
 * Run the grant; on a PERMANENT error (the one the handler acks 200, so Stripe
 * never redelivers), move the order to 'held' and page before rethrowing. It
 * used to stay 'paid' forever: no credit, no retry, and every refund or dispute
 * of the payment looping on "grant pending".
 */
async function grantOrHold<T>(order: { id: string; orgId: string }, grant: () => Promise<T>): Promise<T> {
  try {
    return await grant();
  } catch (e: any) {
    if (isPermanent(e)) {
      await markOrderState(order.id, 'held').catch(() => false);
      alertOrderHeld(order.orgId, order.id, 'grant_permanent_error', {
        error: String(e?.message ?? e).slice(0, 300), pg_code: e?.code ?? e?.cause?.code ?? null,
      });
    }
    throw e;
  }
}

/**
 * Shared grant path for checkout.session.completed (card) and
 * async_payment_succeeded (SEPA/ACH/OXXO once settled). Stripe's contract says
 * these are mutually exclusive per session; the ledger's idempotency key defends
 * against a redelivery of either.
 */
export async function grantFromCheckoutSession(event: any): Promise<void> {
  const s = event.data.object as any;
  if (s.mode !== 'payment') return;

  const order = await findOrder(s);
  // Resolved BEFORE the grant so the ledger row carries it: this is the id the
  // refund/dispute path will search by months from now.
  const piId = await sessionPaymentIntentId(s);

  // ADAPTIVE PRICING. Stripe can present the buyer a local currency (this account
  // offers INR alongside USD, and defaults to INR for an India session). When the
  // buyer actually pays in the presented currency, Stripe sets session.currency /
  // amount_total to the PRESENTMENT values and reports the settlement values under
  // currency_conversion. Comparing presentment values against a USD quote would
  // then refuse a perfectly good payment: the customer is charged and receives no
  // credit. Always validate against the settlement values when a conversion applies.
  const conv = (s as any).currency_conversion ?? null;
  const settledCurrency = String(conv?.source_currency ?? s.currency ?? 'usd').toLowerCase();
  const settledAmount = Number(conv?.amount_total ?? s.amount_total);
  const sessionCurrency = settledCurrency;

  if (order) {
    // ── the two assertions that make the quote meaningful ──
    // A mismatch means the money collected is not the money quoted, so the credit
    // quoted is not the credit owed. Refuse and escalate rather than guess.
    const amountOk = settledAmount === order.quotedChargeCents;
    const currencyOk = sessionCurrency === order.currency.toLowerCase();
    const orgOk = !s.metadata?.org_id || s.metadata.org_id === order.orgId;
    if (!amountOk || !currencyOk || !orgOk) {
      console.error(
        `[stripe] ORDER MISMATCH ${event.type} session=${s.id} order=${order.id}: ` +
        `amount ${settledAmount} (presented ${s.amount_total} ${String(s.currency)}) vs quoted ${order.quotedChargeCents}, ` +
        `currency ${sessionCurrency} vs ${order.currency}, ` +
        `session org ${s.metadata?.org_id ?? '-'} vs order org ${order.orgId} — NOT granting`,
      );
      await billingAudit({
        orgId: order.orgId,
        action: 'billing.order_mismatch',
        resourceType: 'billing_order',
        resourceId: order.id,
        metadata: {
          checkout_session: s.id,
          amount_total: s.amount_total ?? null,
          quoted_charge_cents: order.quotedChargeCents,
          session_currency: sessionCurrency,
          quoted_currency: order.currency,
          session_org_id: s.metadata?.org_id ?? null,
          order_org_id: order.orgId,
          event_id: event.id,
          event_type: event.type,
        },
        status: 'error',
      });
      // 'held', not 'quoted': a refused order is no longer owed a grant. Left
      // 'quoted', a refund of this payment (the operator making the customer
      // whole) read it as "grant pending" and returned 5xx on every retry for
      // Stripe's 72h. And 'held', not 'canceled': the customer WAS charged, so
      // this is money an operator has to give back or credit, not a dead quote.
      // It used to be recorded only as an audit row nobody was paged for.
      await markOrderState(order.id, 'held');
      alertOrderHeld(order.orgId, order.id, 'order_mismatch', {
        checkout_session: s.id, amount: settledAmount, quoted: order.quotedChargeCents,
        currency: sessionCurrency, quoted_currency: order.currency,
      });
      return;                                                // 200 — retrying cannot fix a mismatch
    }

    await markOrderState(order.id, 'paid');
    const res = await grantOrHold(order, () => applyPurchaseGrant({
      orgId: order.orgId,
      amountMicros: order.quotedCreditMicros,                // EXACTLY the frozen quote
      // REAL cash (USD cents). The mismatch guards above proved settledAmount ===
      // quotedChargeCents AND the settled currency === the order currency, so this
      // is the actual money collected in the order's (USD) currency — the figure
      // tier qualification counts, distinct from quotedCreditMicros (may include bonus).
      cashDeltaCents: order.quotedChargeCents,
      type: 'purchase',
      // Legacy dedup mirror: a redelivery of an event the OLD addCredits already
      // granted still collides on credit_ledger.stripe_event_id.
      stripeEventId: event.id,
      // The PAYMENT INTENT, not the session. It is the id a refund names, and the
      // one the clawback path clamps against. Session id falls back only when the
      // PI could not be resolved at all, and stays in metadata either way.
      externalRef: piId ?? s.id,
      description: 'Credit purchase',
      actorType: 'stripe',
      metadata: {
        checkout_session: s.id,
        payment_intent: piId,
        order_id: order.id,
        pack_id: order.packId,
        charge_cents: order.quotedChargeCents,
        source_event: event.type,
      },
    }, `purchase:checkout:${s.id}`, { paymentIntentId: piId, sessionId: s.id }));
    await markOrderState(order.id, 'granted');
    void maybeEvaluateOrg(order.orgId);
    afterCashMoved(order.orgId);          // the referrer's commission on this payment (referrals.ts)
    console.log(
      `[stripe] ${event.type} org=${order.orgId} order=${order.id} +${order.quotedCreditMicros}µ$ ` +
      `(charged ${order.quotedChargeCents}¢) applied=${res.applied} balance=${res.balanceMicros}µ$`,
    );
    return;
  }

  // ── legacy path: a session created before billing_orders existed ──
  // In-flight sessions must still pay out, so metadata.credit_micros is honoured —
  // but only through the safe-integer gate that the original bug drove straight
  // through, and it is audited so the tail of legacy grants is visible.
  const orgId = s.metadata?.org_id;
  const rawCredit = s.metadata?.credit_micros;
  // Number(), NOT parseInt(): parseInt('1e19', 10) is 1, so a corrupted value
  // used to grant one microdollar and look successful.
  const creditMicros = Number(rawCredit);
  // SETTLEMENT amount, not presentment. Under Adaptive Pricing an India session
  // presents INR while settling USD, and Stripe reports the settlement values
  // under currency_conversion — already resolved at the top of this function and
  // used by the order branch. Reading s.amount_total directly here made both the
  // ceiling below and the cash figure wrong by the exchange rate.
  const amountTotal = Number.isFinite(settledAmount) ? settledAmount : Number(s.amount_total);
  const sane = Number.isSafeInteger(creditMicros) && creditMicros > 0;
  // Loose ceiling relative to what Stripe actually collected. No real pack bonus
  // comes close to 10×; a value that does is corruption, not generosity.
  // FAIL CLOSED. The old form short-circuited to "within ceiling" whenever
  // amount_total was absent, zero or non-finite, so a $0 session could grant an
  // arbitrary credit_micros straight out of attacker-adjacent metadata. On this
  // legacy branch there is no order to validate against, so an unknown amount is
  // exactly when we must refuse, not when we should wave it through.
  const withinCeiling = Number.isFinite(amountTotal) && amountTotal > 0
    && creditMicros <= amountTotal * 10_000 * 10;
  if (!orgId || !sane || !withinCeiling) {
    console.error(
      `[stripe] ${event.type} session=${s.id} has NO order row and unusable metadata ` +
      `(org=${orgId ?? '-'} credit_micros=${String(rawCredit)} amount_total=${String(s.amount_total)}) — NOT granting`,
    );
    await billingAudit({
      orgId: orgId ?? null,
      action: 'billing.grant_unusable_metadata',
      resourceType: 'checkout_session',
      resourceId: s.id,
      metadata: {
        credit_micros: String(rawCredit ?? ''), amount_total: s.amount_total ?? null,
        event_id: event.id, event_type: event.type,
        reason: !orgId ? 'missing org_id' : (!sane ? 'credit_micros not a positive safe integer' : 'credit_micros exceeds 10x the amount charged'),
      },
      status: 'error',
    });
    return;
  }
  // cash_delta_cents must be USD cents. amount_total alone is minor units of
  // whatever currency was PRESENTED, so recording it unconditionally over-counted
  // real cash by the exchange rate: a live INR session for 88000 paise (about
  // US$10) was written as $880. That column is what tierUpgrade sums, so the one
  // payment carried the org from the free floor to t3, a rung that asks for $500.
  //
  // settledCurrency/settledAmount resolve Adaptive Pricing, so an INR-presented
  // session that actually settles USD still records the correct figure — which
  // is the common case on this account and the one worth getting right. Only a
  // genuinely non-USD SETTLEMENT records nothing, because there is no honest
  // conversion available here. The credit is unaffected either way: it comes
  // from metadata.credit_micros and is bounded by the ceiling above.
  const isUsd = settledCurrency === 'usd';
  if (!isUsd) {
    console.warn(
      `[stripe] LEGACY PATH ${event.type} session=${s.id} settled in ${settledCurrency || 'unknown'} — ` +
      'granting credit but recording NO real cash (no USD settlement figure available)',
    );
  }
  const res = await applyPurchaseGrant({
    orgId,
    amountMicros: creditMicros,
    cashDeltaCents: isUsd && Number.isFinite(amountTotal) ? amountTotal : undefined,
    type: 'purchase',
    stripeEventId: event.id,
    externalRef: piId ?? s.id,
    description: 'Credit purchase',
    actorType: 'stripe',
    metadata: {
      checkout_session: s.id, payment_intent: piId, pack_id: s.metadata?.pack_id ?? null,
      source_event: event.type, legacy_metadata_grant: true,
    },
  }, `purchase:checkout:${s.id}`, { paymentIntentId: piId, sessionId: s.id });
  void maybeEvaluateOrg(orgId);
  afterCashMoved(orgId);
  console.warn(
    `[stripe] LEGACY PATH ${event.type} org=${orgId} +${creditMicros}µ$ applied=${res.applied} ` +
    `balance=${res.balanceMicros}µ$ — no billing_orders row for session ${s.id}`,
  );
  await billingAudit({
    orgId,
    action: 'billing.legacy_metadata_grant',
    resourceType: 'checkout_session',
    resourceId: s.id,
    metadata: {
      credit_micros: creditMicros, amount_total: s.amount_total ?? null, applied: res.applied, event_id: event.id,
      // Recorded so "why is this org's cash total lower than its payments"
      // is answerable without re-deriving it from Stripe.
      currency: settledCurrency || null, cash_recorded: isUsd,
    },
  });
}

/**
 * Record the invoice Stripe raised for a completed Checkout session.
 *
 * Redundant with the invoice.* handlers ON PURPOSE. Those only fire if the webhook
 * endpoint is subscribed to invoice events, which is a setting in the Stripe
 * dashboard rather than something this deploy controls — and an endpoint listening
 * for a hand-picked list of events would otherwise show every customer an empty
 * Invoices tab with no error anywhere. One retrieve per purchase, best-effort:
 * paperwork must never turn a settled grant into a Stripe retry.
 */
async function recordSessionInvoice(session: any): Promise<void> {
  const invoiceId = typeof session?.invoice === 'string' ? session.invoice : (session?.invoice?.id ?? null);
  if (!invoiceId) return;                                   // invoice_creation off, or an older session
  try {
    const inv: any = await getStripe().invoices.retrieve(invoiceId);
    await upsertInvoice(inv, {
      source: 'purchase',
      orderId: typeof session?.metadata?.order_id === 'string' ? session.metadata.order_id : null,
    });
  } catch (e: any) {
    console.warn(`[stripe] could not record invoice ${invoiceId} for session ${session?.id}: ${e?.message ?? e}`);
  }
}

/** Card capture is best-effort AFTER the grant: a failure here must not turn a
 *  webhook whose credit already landed into an endless Stripe retry.
 *
 *  Only sessions from an older deploy can still yield a card here — a purchase no
 *  longer asks Stripe to keep the payment method (the capture itself re-checks
 *  setup_future_usage and bails when it is absent). */
async function captureCardBestEffort(session: any): Promise<void> {
  try {
    await captureCardFromCheckoutSession(session);
  } catch (e: any) {
    console.warn(`[stripe] card capture failed for session ${session?.id}: ${e?.message ?? e}`);
  }
}

// ── handler ───────────────────────────────────────────────────────────────

export async function stripeWebhookHandler(c: Context): Promise<Response> {
  const sig = c.req.header('stripe-signature');
  if (!sig) return c.json({ error: 'missing stripe-signature', code: 'bad_request' }, 400);

  const read = await readBoundedBody(c);
  if (!read.ok) {
    if (read.tooLarge) {
      console.warn(`[stripe] rejected oversize webhook body (> ${MAX_WEBHOOK_BYTES} bytes)`);
      return c.json({ error: 'request body too large', code: 'payload_too_large' }, 413);
    }
    console.warn(`[stripe] could not read webhook body: ${read.reason}`);
    return c.json({ error: 'could not read request body', code: 'bad_request' }, 400);
  }

  let event: any;
  try {
    // MUST be the async variant: Bun's crypto is SubtleCrypto (async), and the
    // synchronous constructEvent throws "SubtleCryptoProvider cannot be used in a
    // synchronous context" under Bun/Workers/Deno.
    event = await getStripe().webhooks.constructEventAsync(read.payload, sig, stripeWebhookSecret());
  } catch (e: any) {
    console.warn(`[stripe] signature verification failed: ${e?.message ?? e}`);
    return c.json({ error: 'invalid signature', code: 'bad_request' }, 400);
  }

  // THE REPLAY GUARD HAS TO BE ENFORCING BEFORE WE MOVE MONEY.
  //
  // Every grant and every clawback below is made idempotent by ONE thing: a
  // targetless ON CONFLICT DO NOTHING hitting a unique key on credit_ledger.
  // Stripe redelivers — that is its recovery mechanism, and it is the normal
  // case, not the exception. If those keys are absent, or present but not
  // enforcing (an interrupted CREATE INDEX CONCURRENTLY leaves exactly that),
  // a redelivery grants the same purchase again with no error anywhere.
  //
  // Refuse with a 5xx instead and let Stripe's ~72h ladder redeliver once an
  // operator has repaired the index: the money is already collected, so
  // deferring the grant is recoverable and granting it twice is not.
  //
  // SCOPED TO THE EVENTS THAT ACTUALLY WRITE THE LEDGER. A card capture, an
  // invoice mirror or an event we ignore has no replay hazard, and 503-ing
  // those would turn a repairable index into a stream of Stripe retries for
  // work that was never at risk.
  //
  // Deliberately AFTER signature verification, so an unauthenticated caller
  // cannot use this to probe our schema state.
  // checkout.session.completed carries BOTH the purchase and the "add a card"
  // (mode:'setup') flow. The setup half writes no ledger row, so it is excluded
  // by hand — the type alone is not a fine enough signal here.
  const movesMoney = MONEY_EVENTS.has(event.type)
    && !(event.type === 'checkout.session.completed' && (event.data?.object as any)?.mode === 'setup');
  if (movesMoney && !(await ledgerDedupReady())) {
    const report = ledgerGuardReport();
    console.error(
      `[stripe] REFUSING ${event.type} ${event.id}: the ledger replay guard is not enforcing. `
      + (report ? describeBreach(report).join('; ') : 'the guard has not been probed yet')
      + ' — Stripe will redeliver; repair the index.',
    );
    return c.json({ error: 'billing replay protection unavailable', code: 'service_unavailable' }, 503);
  }

  try {
    switch (event.type) {
      // ── purchases ──────────────────────────────────────────────────────
      // Sync path: card / any method that settles at checkout completion. An
      // unpaid completed is a silent no-op here; the resend that carries the money
      // is a different event with its own id.
      case 'checkout.session.completed': {
        const s = event.data.object as any;
        // mode:'setup' is the explicit "add a card" flow — no money moved, so
        // there is nothing to grant. The SetupIntent has attached a reusable
        // PaymentMethod to the Customer; record it. (The dashboard also syncs on
        // return, so a slow webhook costs visibility, not correctness.)
        if (s.mode === 'setup') {
          try {
            await captureCardFromSetupSession(s);
          } catch (e: any) {
            console.warn(`[stripe] setup capture failed for session ${s?.id}: ${e?.message ?? e}`);
          }
          break;
        }
        if (s.payment_status === 'paid') {
          await grantFromCheckoutSession(event);
          // Legacy only: sessions created before purchases stopped saving cards.
          await captureCardBestEffort(s);
          await recordSessionInvoice(s);
        }
        break;
      }
      // Async path: SEPA/ACH/OXXO/Bacs. Arrives when funds actually settle, hours
      // to days after the checkout completed.
      case 'checkout.session.async_payment_succeeded': {
        await grantFromCheckoutSession(event);
        await captureCardBestEffort(event.data.object);
        await recordSessionInvoice(event.data.object);
        break;
      }
      case 'checkout.session.async_payment_failed': {
        const s = event.data.object as any;
        const order = await findOrder(s);
        if (order) await markOrderState(order.id, 'canceled');
        await billingAudit({
          orgId: s.metadata?.org_id ?? order?.orgId ?? null,
          action: 'billing.async_payment_failed',
          resourceType: 'checkout_session',
          resourceId: s.id,
          metadata: { payment_method_types: s.payment_method_types ?? null, order_id: order?.id ?? null },
          status: 'error',
        });
        break;
      }
      case 'checkout.session.expired': {
        const s = event.data.object as any;
        const order = await findOrder(s);
        if (order) await markOrderState(order.id, 'expired');
        break;
      }

      // ── auto top-up (off-session) ──────────────────────────────────────
      // These are PaymentIntent events, not Checkout Session events, so the grant
      // path above cannot see them at all.
      // metadata.topup_attempt_id is checked INSIDE the reconciler now, together
      // with a lookup by PaymentIntent id: an invoice-charged top-up gets its
      // PaymentIntent from Stripe at finalization, and Stripe does not copy invoice
      // metadata onto it. Gating on the metadata here meant such a charge could
      // collect money and never settle a grant.
      case 'payment_intent.succeeded': {
        await reconcileTopupSucceeded(event.data.object as any, event.id);
        break;
      }
      case 'payment_intent.payment_failed': {
        const pi = event.data.object as any;
        if (await isTopupPaymentIntent(pi)) {
          await reconcileTopupFailed(pi, event.id);
          break;
        }
        // A one-off purchase that failed: nothing to revoke in a prepaid model.
        // org_id is present because checkout.sessions.create sets
        // payment_intent_data.metadata (Stripe does not copy Session metadata down).
        await billingAudit({
          orgId: pi.metadata?.org_id ?? null,
          action: 'billing.payment_failed',
          resourceType: 'payment_intent',
          resourceId: pi.id,
          metadata: { last_payment_error: pi.last_payment_error?.message ?? null },
          status: 'error',
        });
        break;
      }

      // ── invoices (paperwork only) ──────────────────────────────────────
      // A mirror of the customer's Stripe invoices so the billing tab can list and
      // link them without an upstream call per page load. These handlers MUST NOT
      // touch credit: the money for a purchase is granted from the frozen quote on
      // checkout.session.completed, and for a top-up from the attempt row — both
      // keyed idempotently. An invoice.paid that also granted would double-credit
      // every purchase.
      case 'invoice.created':
      case 'invoice.finalized':
      case 'invoice.updated':
      case 'invoice.paid':
      case 'invoice.payment_succeeded':
      case 'invoice.payment_failed':
      case 'invoice.voided':
      case 'invoice.marked_uncollectible': {
        await upsertInvoice(event.data.object as any);
        break;
      }

      // ── clawbacks ──────────────────────────────────────────────────────
      // refund.* rather than charge.refunded: refunds are partial-capable and
      // pass through pending/failed states, and only 'succeeded' means money moved.
      case 'refund.created':
      case 'refund.updated':
      case 'refund.failed': {
        await handleRefund(event);
        break;
      }
      case 'charge.dispute.created': {
        await handleDisputeCreated(event);
        break;
      }
      case 'charge.dispute.funds_withdrawn': {
        await handleDisputeFundsWithdrawn(event);
        break;
      }
      case 'charge.dispute.funds_reinstated': {
        await handleDisputeFundsReinstated(event);
        break;
      }
      case 'charge.dispute.closed': {
        await handleDisputeClosed(event);
        break;
      }

      default:
        // Unknown/uninteresting event type — Stripe delivers many. Ack + skip.
        break;
    }
  } catch (e: any) {
    if (isPermanent(e)) {
      // Payload can never succeed — 200 so Stripe stops retrying; loud log +
      // audit for operator triage.
      console.error(`[stripe] PERMANENT handler error for ${event.type} ${event.id}: ${e?.message ?? e} (code=${e?.code ?? e?.cause?.code ?? 'n/a'})`);
      await billingAudit({
        orgId: event?.data?.object?.metadata?.org_id ?? null,
        action: 'billing.webhook_permanent_error',
        resourceType: 'stripe_event',
        resourceId: event.id,
        metadata: {
          event_type: event.type,
          error: String(e?.message ?? e),
          pg_code: e?.code ?? e?.cause?.code ?? null,
        },
        status: 'error',
      });
      return c.json({ received: true, error: 'permanent' });
    }
    // Transient — rethrow. Hono onError renders 500 with code:'internal', and
    // Stripe's redelivery ladder (5m, 15m, 1h, up to ~72h) replays this event. The
    // ledger's idempotency key stops any double-grant when the retry lands. An
    // UnresolvedChargeError takes this path DELIBERATELY: the refund it carries
    // must be applied once its purchase grant exists, and only a retry gets there.
    console.error(`[stripe] TRANSIENT handler error for ${event.type} ${event.id}: ${e?.message ?? e} — rethrowing so Stripe retries`);
    throw e;
  }

  return c.json({ received: true });
}
