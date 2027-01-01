// Off-session auto top-up. Charges a saved card when an org's balance falls
// below its threshold, so long-running work doesn't die at $0.
//
// This is the first code that ever moves money with NO human in the loop, so
// every guarantee below is load-bearing:
//
//   TOP-UP-TO-TARGET, not add-a-fixed-amount. target = threshold + amount and we
//   charge target − balance. "Add a fixed amount" cannot terminate: at balance
//   −$100 / threshold $500 / amount $501 it lands on $401, still below threshold,
//   and re-fires every cooldown window forever. Requiring amount > threshold does
//   NOT fix that, which is why the naive design is absent here entirely.
//
//   ONE CLAIM AT A TIME PER ORG, serialized on the credit_accounts row. Deciding
//   to charge and claiming the right to charge happen in ONE transaction that
//   opens with SELECT ... FROM credit_accounts WHERE org_id = $1 FOR UPDATE and
//   then RE-READS everything the decision rests on (balance, settings, cooldown,
//   the rolling 24h attempt count and charged total) inside that lock. Settlement
//   updates the same credit_accounts row, so a worker that decided on a stale
//   balance parks on the lock and observes the charge that invalidated it before
//   it can claim.
//
//   Reading eligibility outside the claim was a genuine double-charge: two workers
//   read the same below-threshold balance, the first charged and settled — freeing
//   the partial index slot — and the second then claimed on its stale decision and
//   charged again. The same staleness let two workers each see the full remaining
//   daily-cap headroom and jointly spend twice it. Reachable on leader failover, a
//   stalled leader resuming, blue-green overlap, or any two concurrent sweeps.
//
//   AT MOST ONE in-flight attempt per org is still enforced by the DATABASE
//   (topup_attempts_one_inflight_idx, a partial UNIQUE on org_id WHERE state IN
//   ('pending','processing')) as the second line of defence, and a 23505 on the
//   claim is still "someone else is mid-charge, skip". It is not sufficient ALONE,
//   because a settled attempt vacates the slot while a stale decision is still in
//   flight. A leader lock would not be sufficient either: a split-brained leader is
//   exactly the scenario that double-charges.
//
//   THE ROW LOCK IS NEVER HELD ACROSS A NETWORK CALL. The transaction commits, and
//   only then is Stripe called. Holding it would stall every other billing write
//   for that org behind a Stripe timeout.
//
//   ONE STRIPE IDEMPOTENCY KEY PER ATTEMPT, derived from the attempt id. A static
//   or per-org key is wrong twice over: Stripe prunes keys after ~24h (so it
//   cannot represent future top-ups), and within the window it would either
//   collapse two legitimate top-ups into one charge or replay a stale response.
//
//   CHARGE AND CREDIT RECONCILE EXACTLY. chargeCents = ceil(want / 10_000) and we
//   grant chargeCents × 10_000 µ$ — never a µ$ more than the customer paid.
//
//   requires_action SUSPENDS. SCA needs the customer back ON-session; a background
//   sweep can never satisfy it, so retrying only piles up failed PaymentIntents
//   and trips the issuer's velocity checks.
//
// sweepAutoTopups() NEVER throws: it runs inside the billing sampler loop.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { cfgBool, cfgNumber, K } from './config';
import { getStripe } from './stripe';
import {
  applyCreditAdjustment, getAccount, suspendAutoTopup, clearAutoTopupSuspension, isAutoTopupHold,
} from './credits';
import { captureMessage } from './observability';
import { getPaymentMethodById, markPaymentMethodGone } from './paymentMethods';
import { billingAudit } from './billingOrders';
import { attachInvoiceToAttempt, invoicePaymentIntentId, upsertInvoice } from './billingInvoices';
import { CREDIT_MEMO, TOPUP_LINE, orgCustomFields } from './billingDocText';
import { maybeEvaluateOrg } from './tierUpgrade';
import { afterCashMoved } from './referralHook';
import { deliverTopupPaused, type TopupPauseCause } from './billingNotify';

import { moveAttempt, attemptStateList, type AttemptState } from './topupAttemptState';

/** Stripe's floor for a USD charge. Below this the API rejects with amount_too_small. */
const STRIPE_MIN_CENTS = 50;
/** Orgs examined per cycle. Bounds the Stripe fan-out of one sweep. */
const MAX_ORGS_PER_CYCLE = 100;
/**
 * An attempt with no PaymentIntent id this old is presumed dead (the CP died
 * between the claim and the Stripe call). We free the in-flight slot, but only
 * after confirming with Stripe that no charge exists for it — see reapStale().
 */
const STALE_NO_PI_MIN = 30;
/** An attempt WITH a PaymentIntent id this old is reconciled straight off Stripe. */
const STALE_WITH_PI_MIN = 60;
/**
 * How old an attempt may be and still be resolved by REPLAYING its original
 * PaymentIntent creation under its stored idempotency key. Stripe prunes keys
 * after ~24h; past that a "replay" is just a brand-new charge nothing can
 * collapse, so we stop well short and fall back to scanning instead.
 */
const IDEMPOTENT_REPLAY_MAX_AGE_MIN = 20 * 60;
/** Fallback PaymentIntent scan: pages, and rows per page. */
const PI_SCAN_PAGES = 4;
const PI_SCAN_PAGE_SIZE = 100;

// Decline codes that will keep failing on the same card. Suspend so the sweep
// stops re-presenting it: 6 failed authorisations a day is how a card gets
// flagged, and the customer has to act either way.
const HARD_DECLINES = new Set([
  'card_declined', 'expired_card', 'insufficient_funds', 'incorrect_cvc',
  'card_not_supported', 'currency_not_supported', 'lost_card', 'stolen_card',
  'pickup_card', 'restricted_card', 'do_not_honor', 'transaction_not_allowed',
  'invalid_account', 'card_velocity_exceeded', 'authentication_required',
]);

// Declines that mean "the network hiccuped, present it again later". These arrive
// as StripeCardError like a real decline, so without this carve-out a transient
// issuer blip would suspend the org's auto top-up and need manual re-enabling.
const TRANSIENT_DECLINES = new Set([
  'processing_error', 'try_again_later', 'issuer_not_available',
  'approve_with_id', 'reenter_transaction',
]);

/**
 * THE decline policy. Every place a charge can come back refused — the sweep's
 * own Stripe call, the payment_failed webhook, the reaper reading a PaymentIntent
 * back — classifies through this one function. They used to keep separate lists,
 * and the webhook's saw `code=card_declined` as hard even when the decline_code
 * said the issuer was merely unavailable, so a blip Stripe says to retry
 * suspended auto top-up until the customer noticed and re-enabled it.
 *
 * Transient wins over everything else: card_declined is the envelope Stripe uses
 * for both kinds, and only decline_code tells them apart.
 */
type DeclineClass = 'authentication' | 'transient' | 'missing' | 'hard' | 'invalid' | 'other';
function classifyDecline(code: string, declineCode: string, type = ''): DeclineClass {
  if (code === 'authentication_required' || declineCode === 'authentication_required') return 'authentication';
  if (TRANSIENT_DECLINES.has(code) || TRANSIENT_DECLINES.has(declineCode)) return 'transient';
  if (code === 'resource_missing' || declineCode === 'resource_missing') return 'missing';
  if (HARD_DECLINES.has(code) || HARD_DECLINES.has(declineCode) || type === 'StripeCardError') return 'hard';
  if (type === 'StripeInvalidRequestError') return 'invalid';
  return 'other';
}

interface TopupConfig {
  minMicros: number;
  maxMicros: number;
  dailyCapCents: number;   // 0 == uncapped
  maxAttempts: number;
  cooldownMin: number;
}

function readConfig(): TopupConfig {
  const num = (k: string, fallback: number) => {
    const v = cfgNumber(k);
    return Number.isFinite(v) && v >= 0 ? v : fallback;
  };
  const minUsd = num(K.TOPUP_MIN_USD, 5);
  const maxUsd = Math.max(minUsd, num(K.TOPUP_MAX_USD, 2000));
  return {
    minMicros: Math.round(minUsd * 1_000_000),
    maxMicros: Math.round(maxUsd * 1_000_000),
    dailyCapCents: Math.round(num(K.TOPUP_DAILY_CAP_USD, 500) * 100),
    maxAttempts: Math.max(1, Math.round(num(K.TOPUP_MAX_ATTEMPTS, 6))),
    cooldownMin: Math.max(1, Math.round(num(K.TOPUP_COOLDOWN_MIN, 15))),
  };
}

/** Exported for the API boundary so /auto-topup validates against the same numbers. */
export function topupBoundsUsd(): { min_usd: number; max_usd: number; min_gap_usd: number } {
  const c = readConfig();
  const gap = cfgNumber(K.TOPUP_MIN_GAP_USD);
  return {
    min_usd: c.minMicros / 1_000_000,
    max_usd: c.maxMicros / 1_000_000,
    // How far above the threshold the target must sit. The engine still works in
    // "amount to add" internally (target = threshold + amount), so this is the
    // floor on that derived amount.
    min_gap_usd: Number.isFinite(gap) && gap > 0 ? gap : 10,
  };
}

interface Candidate {
  orgId: string;
  balanceMicros: number;
  thresholdMicros: number;
  amountMicros: number;
  paymentMethodId: string;
}

/**
 * What to charge, given the live balance. Pure so the termination property is
 * directly testable.
 *
 * Returns null when nothing should be charged. `clampedBelowThreshold` means the
 * configured maximum cannot reach the target in one go: we charge the max and let
 * the NEXT cooldown window continue climbing, rather than looping now.
 */
export function planTopup(
  c: { balanceMicros: number; thresholdMicros: number; amountMicros: number },
  cfg: TopupConfig,
): null | {
  targetMicros: number; creditMicros: number; chargeCents: number;
  clampedBelowThreshold: boolean; clamped: 'min' | 'max' | null;
} {
  const { balanceMicros: balance, thresholdMicros: threshold, amountMicros: amount } = c;
  if (![balance, threshold, amount].every((v) => Number.isFinite(v))) return null;
  if (!(threshold > 0) || !(amount > 0)) return null;
  if (balance >= threshold) return null;                    // no longer eligible

  const targetMicros = threshold + amount;
  const want = targetMicros - balance;                      // > 0 by the guard above
  let creditMicros = want;
  let clamped: 'min' | 'max' | null = null;
  if (creditMicros < cfg.minMicros) { creditMicros = cfg.minMicros; clamped = 'min'; }
  if (creditMicros > cfg.maxMicros) { creditMicros = cfg.maxMicros; clamped = 'max'; }

  // Charge whole cents, then grant EXACTLY what we charged so the two reconcile.
  const chargeCents = Math.ceil(creditMicros / 10_000);
  creditMicros = chargeCents * 10_000;
  if (!Number.isSafeInteger(chargeCents) || chargeCents <= 0) return null;

  return {
    targetMicros,
    creditMicros,
    chargeCents,
    clampedBelowThreshold: balance + creditMicros < threshold,
    clamped,
  };
}

// ── the sweep ─────────────────────────────────────────────────────────────

/**
 * One cycle. Called from the billing sampler loop (NOT wired here). Never throws;
 * every org is isolated so one bad card cannot stall the rest.
 */
export async function sweepAutoTopups(): Promise<void> {
  if (!cfgBool(K.AUTO_TOPUP)) return;                       // cheap-return when off

  const cfg = readConfig();
  let candidates: Candidate[] = [];
  await retryPauseNotices();
  try {
    await reapStaleAttempts();
    candidates = await findCandidates(cfg);
  } catch (e: any) {
    console.warn(`[topup] sweep setup failed: ${e?.message ?? e}`);
    return;
  }
  if (candidates.length === 0) return;

  let charged = 0, skipped = 0, failed = 0;
  for (const cand of candidates) {
    try {
      const outcome = await topUpOrg(cand, cfg);
      if (outcome === 'charged') charged++;
      else if (outcome === 'failed') failed++;
      else skipped++;
    } catch (e: any) {
      failed++;
      console.error(`[topup] org=${cand.orgId} unhandled error: ${e?.message ?? e}`);
    }
  }
  console.log(`[topup] cycle: candidates=${candidates.length} charged=${charged} skipped=${skipped} failed=${failed}`);
}

/**
 * The accounts worth trying this cycle, lowest balance first.
 *
 * Accounts that CANNOT be charged this cycle — an attempt in flight, inside the
 * cooldown, out of attempts for the day — are filtered out BEFORE the limit. The
 * limit used to come first, and those accounts sort to the front (they are the
 * ones sitting deepest in the red), so 100 of them filled every batch and a
 * chargeable account behind them was never reached until their budgets recovered.
 * This is only a pre-filter: topUpOrg re-checks all of it under the row lock.
 */
async function findCandidates(cfg: TopupConfig): Promise<Candidate[]> {
  const rows = await db.execute(sql`
    SELECT ca.org_id, ca.balance_micros, ca.auto_topup_threshold_micros AS threshold,
           ca.auto_topup_amount_micros AS amount, ca.auto_topup_payment_method_id AS pm_id
      FROM credit_accounts ca
      JOIN bauth_organization o ON o.id = ca.org_id
     WHERE ca.auto_topup_enabled
       AND ca.auto_topup_suspended_at IS NULL
       AND ca.auto_topup_payment_method_id IS NOT NULL
       AND ca.auto_topup_threshold_micros IS NOT NULL
       AND ca.auto_topup_amount_micros IS NOT NULL
       AND ca.balance_micros < ca.auto_topup_threshold_micros
       -- Internal orgs are never charged (same bypass billingGate.ts applies).
       AND COALESCE(o.metadata->>'internal', '') <> 'true'
       -- A soft-deleted tenant must never have its card charged again.
       AND NOT EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = ca.org_id)
       AND NOT EXISTS (
         SELECT 1 FROM topup_attempts ta
          WHERE ta.org_id = ca.org_id
            AND (ta.state IN ('pending', 'processing')
                 OR ta.created_at > now() - make_interval(mins => ${cfg.cooldownMin}::int)))
       AND (SELECT COUNT(*) FROM topup_attempts ta
             WHERE ta.org_id = ca.org_id AND ta.created_at > now() - interval '24 hours') < ${cfg.maxAttempts}
       -- Paused on the daily cap: no room left for a minimum top-up.
       AND (${cfg.dailyCapCents}::bigint = 0
            OR (SELECT COALESCE(SUM(ta.charge_cents), 0) FROM topup_attempts ta
                 WHERE ta.org_id = ca.org_id AND ta.state = 'succeeded'
                   AND ta.created_at > now() - interval '24 hours') + ${capFloorCents(cfg)} <= ${cfg.dailyCapCents})
     ORDER BY ca.balance_micros ASC
     LIMIT ${MAX_ORGS_PER_CYCLE}
  `) as any[];
  return rows.map((r) => ({
    orgId: r.org_id,
    balanceMicros: Number(r.balance_micros),
    thresholdMicros: Number(r.threshold),
    amountMicros: Number(r.amount),
    paymentMethodId: r.pm_id,
  }));
}

type Outcome = 'charged' | 'skipped' | 'failed';

/** Anything our SQL can run on: the pool, or an open transaction handle. */
type Executor = { execute: (q: any) => Promise<any> };

type SavedCard = { id: string; stripeCustomerId: string; stripePaymentMethodId: string };

/**
 * The EXACT PaymentIntent body for an attempt. One builder, used by the sweep and
 * by the reaper's idempotent replay — Stripe rejects a replay whose parameters
 * differ from the original (idempotency_error), so these two callers drifting
 * would silently disable the reaper's only definitive answer.
 */
function paymentIntentParams(orgId: string, attemptId: string, card: SavedCard, chargeCents: number) {
  return {
    amount: chargeCents,
    currency: 'usd',
    customer: card.stripeCustomerId,
    payment_method: card.stripePaymentMethodId,
    off_session: true,
    confirm: true,
    description: 'Platinum auto top-up',
    metadata: { org_id: orgId, topup_attempt_id: attemptId },
  };
}

// ── invoice charging (flags.topup_invoices) ───────────────────────────────
// Same money, same guarantees, one extra artifact: a numbered invoice with a PDF,
// so an automatic recharge leaves the customer the paperwork a manual purchase
// gets from Checkout. Everything the PaymentIntent route promises still holds —
// one claim per org, one settlement keyed `topup:<attemptId>`, requires_action
// suspends — because this only changes HOW the charge is presented to Stripe.
//
// Three calls instead of one, so three things had to be handled that the bare-PI
// route never faced:
//
//   RESUMABILITY. Each call carries its own key derived from the attempt's
//   stripe_idempotency_key (`:inv`, `:item`, `:fin`, `:pay`). Stripe replays the
//   stored response for a key it has seen, so re-running the sequence after a
//   crash converges on the SAME invoice rather than raising a second one. This is
//   also why the reaper must never replay a bare PaymentIntent create for an
//   invoice-mode attempt: that key is unused, so the "replay" would be a brand-new
//   charge on top of the invoice's own. topup_attempts.charge_mode is what keeps
//   the two recovery routes apart.
//
//   THE PI's METADATA IS NOT THE INVOICE's. Stripe does not copy invoice metadata
//   onto the PaymentIntent it creates at finalization, and the webhook settles a
//   top-up off pi.metadata.topup_attempt_id. Left alone, every invoice-mode charge
//   whose sweep call died before settling would sit unsettled forever: money taken,
//   credit never granted. So the PI is stamped explicitly, BEFORE it is paid, and
//   the webhook additionally resolves attempts by PI id (see reconcile* below).
//
//   AN UNPAID INVOICE IS NOT INERT. Left open it is a document Stripe will dun the
//   customer about — emails, retries, an "unpaid invoice" balance on their account
//   — for a top-up we already recorded as failed. auto_advance:false turns off
//   Stripe's collection automation, and a definitive failure voids the invoice.

/**
 * The EXACT invoice-create body for an attempt, and its one line item. One
 * builder, used by the sweep and by the reaper's replay, for the same reason as
 * paymentIntentParams(): Stripe rejects a replay under the `:inv` key whose
 * parameters differ from the original (idempotency_error), and the reaper's
 * replay is the definitive "was an invoice ever raised" answer. Everything in it
 * is a pure function of the attempt (see billingDocText.ts).
 */
export function topupInvoiceParams(orgId: string, attemptId: string, card: SavedCard) {
  return {
    customer: card.stripeCustomerId,
    collection_method: 'charge_automatically',
    default_payment_method: card.stripePaymentMethodId,
    currency: 'usd',
    description: CREDIT_MEMO,
    custom_fields: orgCustomFields(orgId),
    // No dunning. Stripe must not chase, retry or email about this invoice on its
    // own schedule: the sweep owns the retry policy (cooldown, daily cap, attempt
    // budget) and a parallel Stripe retry would charge outside every one of them.
    auto_advance: false,
    // pending_invoice_items_behavior:'exclude' is load-bearing. Any unrelated
    // pending invoice item on this customer would otherwise be swept onto OUR
    // invoice and charged with it — a bigger charge than the attempt was claimed
    // for, which would then disagree with the credit granted.
    pending_invoice_items_behavior: 'exclude',
    metadata: topupInvoiceMetadata(orgId, attemptId),
  };
}

/** The line item, attached to THIS invoice explicitly (never left as a floating
 *  pending item, which is what the exclude above defends against). */
export function topupInvoiceItemParams(orgId: string, attemptId: string, card: SavedCard, invoiceId: string, chargeCents: number) {
  return {
    customer: card.stripeCustomerId,
    invoice: invoiceId,
    amount: chargeCents,
    currency: 'usd',
    description: TOPUP_LINE,
    metadata: topupInvoiceMetadata(orgId, attemptId),
  };
}

function topupInvoiceMetadata(orgId: string, attemptId: string) {
  return { org_id: orgId, topup_attempt_id: attemptId, source: 'topup' };
}

interface InvoiceCharge {
  invoiceId: string;
  piId: string | null;
  status: string;               // Stripe invoice status after the pay attempt
  piStatus: string | null;      // the PaymentIntent's status — what 'not paid' MEANS
  invoice: any;
}

/**
 * Raise + pay one invoice for a claimed attempt. Throws whatever Stripe throws —
 * the caller routes it through handleChargeError() exactly like the PI path, so
 * decline classification, suspension and the unknown-outcome rule stay in one place.
 */
async function chargeViaInvoice(args: {
  orgId: string; attemptId: string; card: SavedCard; chargeCents: number; idemKey: string;
}): Promise<InvoiceCharge> {
  const { orgId, attemptId, card, chargeCents, idemKey } = args;
  const stripe = getStripe();
  const metadata = topupInvoiceMetadata(orgId, attemptId);

  let invoice: any = await stripe.invoices.create(
    topupInvoiceParams(orgId, attemptId, card) as any, { idempotencyKey: `${idemKey}:inv` },
  );

  await stripe.invoiceItems.create(
    topupInvoiceItemParams(orgId, attemptId, card, invoice.id, chargeCents) as any,
    { idempotencyKey: `${idemKey}:item` },
  );

  // Finalization is what mints the number, the PDF and the PaymentIntent.
  invoice = await stripe.invoices.finalizeInvoice(
    invoice.id, { auto_advance: false }, { idempotencyKey: `${idemKey}:fin` },
  );

  // Persist BEFORE paying: if the process dies during the charge, the attempt row
  // already names the invoice, which is how the reaper finds out what happened.
  await attachInvoiceToAttempt(attemptId, invoice.id);
  await upsertInvoice(invoice, { orgId, source: 'topup', topupAttemptId: attemptId });

  const piId = invoicePaymentIntentId(invoice);
  if (piId) {
    await db.execute(sql`
      UPDATE topup_attempts SET stripe_payment_intent_id = ${piId}, updated_at = now()
       WHERE id = ${attemptId} AND stripe_payment_intent_id IS NULL
    `);
    // The webhook settles off pi.metadata.topup_attempt_id, and an invoice's PI
    // does not inherit invoice metadata. Stamp it before the charge exists, so
    // even the first event Stripe emits can be attributed.
    try {
      await stripe.paymentIntents.update(piId, { metadata });
    } catch (e: any) {
      // Not fatal: reconcileTopup*() also resolves an attempt by PI id, and the
      // reaper reads the invoice directly. Worth a line either way.
      console.warn(`[topup] attempt=${attemptId} could not stamp pi=${piId} metadata: ${e?.message ?? e}`);
    }
  }

  // expand the PaymentIntent: 'not paid' is ambiguous on the invoice alone, and
  // the caller has to tell "the customer must authenticate" (suspend + void) from
  // "the capture is still in flight" (leave it alone) without a second round trip.
  const paid = await stripe.invoices.pay(
    invoice.id,
    { off_session: true, payment_method: card.stripePaymentMethodId, expand: ['payment_intent'] } as any,
    { idempotencyKey: `${idemKey}:pay` },
  );
  // Past this point Stripe has answered, and money may have moved. The mirror
  // write is paperwork: a database error here used to throw into the decline
  // handler, which recorded a PAID charge as failed and freed the slot for a
  // second charge. The invoice.* webhook writes the same row again anyway.
  try {
    await upsertInvoice(paid, { orgId, source: 'topup', topupAttemptId: attemptId });
  } catch (e: any) {
    console.warn(`[topup] attempt=${attemptId} invoice ${paid?.id} mirror write failed: ${e?.message ?? e}`);
  }
  const piStatus = typeof (paid as any)?.payment_intent === 'object'
    ? ((paid as any).payment_intent?.status ?? null) : null;
  return {
    invoiceId: paid.id, status: String(paid.status ?? ''), invoice: paid, piStatus,
    piId: invoicePaymentIntentId(paid) ?? piId,
  };
}

/** The attempt's state right now — read after handleChargeError() to find out
 *  whether it classified the failure as definitive (only then may we void). */
async function attemptStateOf(attemptId: string): Promise<AttemptState | null> {
  const rows = await db.execute(sql`SELECT state FROM topup_attempts WHERE id = ${attemptId} LIMIT 1`) as any[];
  return rows.length ? (rows[0].state as AttemptState) : null;
}

/** The invoice this attempt was charged through, if it got that far. */
async function attemptInvoiceId(attemptId: string): Promise<string | null> {
  const rows = await db.execute(sql`SELECT stripe_invoice_id FROM topup_attempts WHERE id = ${attemptId} LIMIT 1`) as any[];
  return rows.length ? (rows[0].stripe_invoice_id ?? null) : null;
}

/**
 * Close out an invoice whose charge definitively failed. Best-effort and never
 * throws: the attempt is already settled as failed by the time this runs, and an
 * invoice we could not void is a cosmetic wrong, not a money one.
 *
 * Voiding matters because an `open` invoice is a live receivable at Stripe — it
 * shows on the customer's invoice list and counts toward their balance — for a
 * charge we have already given up on.
 */
async function voidInvoiceBestEffort(orgId: string, invoiceId: string | null): Promise<void> {
  if (!invoiceId) return;
  try {
    const voided: any = await getStripe().invoices.voidInvoice(invoiceId);
    await upsertInvoice(voided, { orgId, source: 'topup' });
    console.log(`[topup] voided unpaid invoice ${invoiceId} org=${orgId}`);
  } catch (e: any) {
    console.warn(`[topup] could not void invoice ${invoiceId}: ${e?.message ?? e}`);
  }
}

/** What the locked claim decided. Side effects are deliberately NOT done inside
 *  the transaction — suspendAutoTopup() writes the very row we hold locked, from a
 *  different pooled connection, which would deadlock against ourselves. */
type ClaimDecision =
  | { kind: 'claimed'; chargeCents: number; creditMicros: number }
  | { kind: 'skipped' }
  | { kind: 'cap_exhausted'; chargedCents24h: number; wouldChargeCents: number; remainingCents: number };

async function topUpOrg(cand: Candidate, cfg: TopupConfig): Promise<Outcome> {
  const { orgId } = cand;

  // ── CHEAP PRE-CHECKS, unlocked. These may only SKIP: every value read here is
  // read AGAIN under the row lock before a cent is committed to. Their job is to
  // avoid opening a transaction (and taking a lock) for an org that obviously
  // isn't going to be charged this cycle. ──
  const pre = await readGuards(db, orgId, cfg.cooldownMin);
  if (pre.inCooldown) {
    console.log(`[topup] org=${orgId} skip: cooldown (last attempt ${pre.lastAttemptMinAgo}m ago < ${cfg.cooldownMin}m)`);
    return 'skipped';
  }
  if (pre.attempts24h >= cfg.maxAttempts) {
    console.warn(`[topup] org=${orgId} skip: attempt cap (${pre.attempts24h}/${cfg.maxAttempts} in 24h)`);
    return 'skipped';
  }

  // ── the card must exist and be chargeable BEFORE we burn an attempt row ──
  const card = await getPaymentMethodById(cand.paymentMethodId);
  if (!card || card.orgId !== orgId) {
    console.warn(`[topup] org=${orgId} suspend: auto-topup card ${cand.paymentMethodId} not found`);
    await suspendAutoTopup(orgId, 'saved card missing');
    await notifySuspended(orgId, 'saved card missing');
    return 'skipped';
  }
  if (card.detachedAt) {
    console.warn(`[topup] org=${orgId} suspend: auto-topup card ${card.id} was removed`);
    await suspendAutoTopup(orgId, 'saved card removed');
    await notifySuspended(orgId, 'saved card removed');
    return 'skipped';
  }

  // The balance may have recovered since the candidate query (a purchase landed, a
  // refund reversed). Cheap exit; the authoritative read is under the lock.
  const acct = await getAccount(orgId);
  if (!acct.autoTopupEnabled || acct.autoTopupSuspendedAt || acct.autoTopupPaymentMethodId !== card.id) {
    console.log(`[topup] org=${orgId} skip: settings changed under the sweep`);
    return 'skipped';
  }
  if (!planTopup({
    balanceMicros: acct.balanceMicros,
    thresholdMicros: acct.autoTopupThresholdMicros ?? cand.thresholdMicros,
    amountMicros: acct.autoTopupAmountMicros ?? cand.amountMicros,
  }, cfg)) {
    console.log(`[topup] org=${orgId} skip: balance ${acct.balanceMicros}µ$ no longer below threshold`);
    return 'skipped';
  }

  // ── CLAIM, serialized per org. Decide and claim inside ONE transaction that
  // holds the credit_accounts row lock, so no two workers can both decide on the
  // same balance / the same remaining daily-cap headroom. ──
  const attemptId = 'tua_' + ulid();
  const idempotencyKey = `topup_${attemptId}`;
  let decision: ClaimDecision;
  try {
    decision = await db.transaction(async (tx: any) =>
      claimUnderLock(tx as Executor, cand, card, cfg, attemptId, idempotencyKey));
  } catch (e: any) {
    const code = e?.code ?? e?.cause?.code;
    if (code === '23505') {
      // Second line of defence: an attempt is already pending/processing for this
      // org — almost always the previous cycle's charge whose webhook has not
      // landed yet. Reachable even with the lock, because recoverAutoTopup() and
      // the reaper move attempts between states outside it.
      console.log(`[topup] org=${orgId} skip: an attempt is already in flight`);
      return 'skipped';
    }
    throw e;
  }

  if (decision.kind === 'cap_exhausted') {
    // THE DAILY-CAP CONTRACT: the cap bounds money per rolling 24h; it is not a
    // failure. Charging pauses and resumes by itself once the window frees
    // enough headroom for a minimum top-up — the customer is told once, and has
    // nothing to re-enable. It used to SUSPEND, which needed a manual re-enable,
    // and a re-enable inside the same window simply suspended again.
    // (findCandidates already skips capped accounts; reaching here means the cap
    // filled between that read and this lock.)
    console.warn(
      `[topup] org=${orgId} paused: daily cap reached (charged ${decision.chargedCents24h}¢ of ` +
      `${cfg.dailyCapCents}¢, ${decision.remainingCents}¢ left) — resumes when the 24h window frees headroom`,
    );
    await notifyCapReached(orgId, cfg);
    await billingAudit({
      orgId,
      action: 'billing.topup_daily_cap',
      resourceType: 'credit_account',
      resourceId: orgId,
      metadata: {
        charged_cents_24h: decision.chargedCents24h, would_charge_cents: decision.wouldChargeCents,
        cap_cents: cfg.dailyCapCents, remaining_cents: decision.remainingCents,
      },
      status: 'error',
    });
    return 'skipped';
  }
  if (decision.kind !== 'claimed') return 'skipped';
  const { chargeCents, creditMicros } = decision;

  // ── charge, with the lock RELEASED (the transaction above has committed) ──
  // 'processing' BEFORE the network call: if the CP dies mid-flight the row still
  // holds the in-flight slot (no second charge), and reapStaleAttempts() resolves
  // it against Stripe later.
  // charge_mode is written with the SAME statement that claims the in-flight slot
  // for the network call, so the row records how it was charged before the charge
  // exists. Recovery reads the row, never the live flag: flipping
  // flags.topup_invoices mid-flight must not make the reaper replay a bare
  // PaymentIntent for an attempt an invoice already charged (that would be a
  // second, uncollapsible charge).
  const viaInvoice = cfgBool(K.TOPUP_INVOICES);
  await moveAttempt(db, attemptId, 'processing',
    sql`charge_mode = ${viaInvoice ? 'invoice' : 'payment_intent'},`, { from: ['pending'] });

  if (viaInvoice) {
    let charged: InvoiceCharge;
    try {
      charged = await chargeViaInvoice({ orgId, attemptId, card, chargeCents, idemKey: idempotencyKey });
    } catch (e: any) {
      // One classifier for both routes. It decides failed / suspended / unknown
      // outcome, and only a DEFINITIVE failure (a settled 'failed' row) may void
      // the invoice — an unknown outcome keeps the slot AND the invoice, because
      // the charge may well have gone through.
      await handleChargeError(orgId, attemptId, card.id, e);
      const state = await attemptStateOf(attemptId);
      if (state === 'failed' || state === 'requires_action') {
        await voidInvoiceBestEffort(orgId, await attemptInvoiceId(attemptId));
      }
      return 'failed';
    }
    if (charged.status === 'paid') {
      await settleSucceeded(orgId, attemptId, charged.piId, creditMicros, chargeCents);
      return 'charged';
    }
    // Not paid, and Stripe did not throw. The invoice status alone cannot tell
    // these apart, so the PaymentIntent decides:
    //   requires_* — the customer must authenticate on-session. The sweep can
    //                never satisfy that: suspend, and void the invoice so Stripe
    //                is not left chasing a receivable we have given up on.
    //   processing — an async capture is still in flight. Money may yet move, so
    //                the row keeps the slot and the invoice STAYS: the webhook (or
    //                the reaper) settles it. Voiding here could cancel a charge
    //                that was about to succeed.
    const ps = String(charged.piStatus ?? '');
    if (ps === 'requires_action' || ps === 'requires_confirmation' || ps === 'requires_payment_method' || !ps) {
      await settleUnpaidInvoice(orgId, attemptId, card.id, charged.invoice, ps, 'sweep');
      await voidInvoiceBestEffort(orgId, charged.invoiceId);
      return 'failed';
    }
    console.log(
      `[topup] org=${orgId} attempt=${attemptId} invoice=${charged.invoiceId} status=${charged.status} ` +
      `pi=${charged.piId} status=${ps} — awaiting webhook`,
    );
    return 'skipped';
  }

  let pi: any;
  try {
    pi = await getStripe().paymentIntents.create(
      paymentIntentParams(orgId, attemptId, card, chargeCents), { idempotencyKey },
    );
  } catch (e: any) {
    await handleChargeError(orgId, attemptId, card.id, e);
    return 'failed';
  }

  await db.execute(sql`
    UPDATE topup_attempts SET stripe_payment_intent_id = ${pi?.id ?? null}, updated_at = now()
     WHERE id = ${attemptId} AND stripe_payment_intent_id IS NULL
  `);

  if (pi?.status === 'succeeded') {
    await settleSucceeded(orgId, attemptId, pi.id, creditMicros, chargeCents);
    return 'charged';
  }
  // Stripe normally THROWS authentication_required for off_session; a returned
  // requires_action/requires_confirmation means the same thing.
  if (pi?.status === 'requires_action' || pi?.status === 'requires_confirmation' || pi?.status === 'requires_payment_method') {
    await settleUnpaidPI(orgId, attemptId, card.id, pi, 'sweep');
    return 'failed';
  }
  // processing (async capture) — leave the row in flight; the webhook settles it.
  console.log(`[topup] org=${orgId} attempt=${attemptId} pi=${pi?.id} status=${pi?.status} — awaiting webhook`);
  return 'skipped';
}

/**
 * DECIDE AND CLAIM, atomically, for one org. Runs inside a transaction.
 *
 * The lock is taken on credit_accounts and NOT on topup_attempts, because
 * credit_accounts is the row every settlement writes (applyCreditAdjustment →
 * bumpBalance). That is what makes a stale worker safe: it blocks here until the
 * charge it did not know about has committed, and its re-reads below then see it.
 *
 * Everything the plan rests on is re-read INSIDE the lock. Reading any of it
 * outside is the double-charge: the partial unique index cannot help once the
 * first attempt has settled and vacated the slot.
 *
 * Returns a decision; the caller performs the side effects AFTER the commit. Do
 * not call suspendAutoTopup()/notifySuspended()/billingAudit() from in here —
 * they write through the pool on a different connection and would block forever
 * on the very row lock this transaction holds.
 */
async function claimUnderLock(
  tx: Executor, cand: Candidate, card: { id: string }, cfg: TopupConfig,
  attemptId: string, idempotencyKey: string,
): Promise<ClaimDecision> {
  const { orgId } = cand;

  const acctRows = await tx.execute(sql`
    SELECT balance_micros, auto_topup_enabled,
           auto_topup_threshold_micros AS threshold,
           auto_topup_amount_micros AS amount,
           auto_topup_payment_method_id AS pm_id,
           auto_topup_suspended_at AS suspended_at
      FROM credit_accounts
     WHERE org_id = ${orgId}
     FOR UPDATE
  `) as any[];
  const a = acctRows[0];
  if (!a) {
    console.log(`[topup] org=${orgId} skip: no credit_accounts row under the lock`);
    return { kind: 'skipped' };
  }
  if (!a.auto_topup_enabled || a.suspended_at || a.pm_id !== card.id) {
    console.log(`[topup] org=${orgId} skip: settings changed under the claim lock`);
    return { kind: 'skipped' };
  }

  // Cooldown and the rolling 24h counters, re-read under the lock. A worker that
  // read these before another worker's charge settled would otherwise re-charge
  // inside the cooldown window AND spend the same cap headroom twice.
  const g = await readGuards(tx, orgId, cfg.cooldownMin);
  if (g.inCooldown) {
    console.log(`[topup] org=${orgId} skip: cooldown under the claim lock (last attempt ${g.lastAttemptMinAgo}m ago)`);
    return { kind: 'skipped' };
  }
  if (g.attempts24h >= cfg.maxAttempts) {
    console.warn(`[topup] org=${orgId} skip: attempt cap under the claim lock (${g.attempts24h}/${cfg.maxAttempts} in 24h)`);
    return { kind: 'skipped' };
  }

  const balanceMicros = Number(a.balance_micros);
  const thresholdMicros = a.threshold == null ? cand.thresholdMicros : Number(a.threshold);
  const amountMicros = a.amount == null ? cand.amountMicros : Number(a.amount);
  const plan = planTopup({ balanceMicros, thresholdMicros, amountMicros }, cfg);
  if (!plan) {
    console.log(`[topup] org=${orgId} skip: balance ${balanceMicros}µ$ no longer below threshold (under the lock)`);
    return { kind: 'skipped' };
  }
  if (plan.chargeCents < STRIPE_MIN_CENTS) {
    console.warn(`[topup] org=${orgId} skip: computed charge ${plan.chargeCents}¢ below Stripe's ${STRIPE_MIN_CENTS}¢ minimum`);
    return { kind: 'skipped' };
  }

  // ── money cap over a rolling 24h of SUCCEEDED attempts ──
  // The cap is an ABSOLUTE bound on money: we never charge past it. But refusing
  // outright whenever one top-up would exceed it is wrong, because the shipped
  // defaults make that self-contradictory — max amount $2000 against a $500 daily
  // cap means an org configuring amount=$600 could never top up at all, it would
  // just suspend on its first sweep. So: charge the remaining headroom, and
  // suspend only once the headroom can no longer fund a minimum top-up.
  let chargeCents = plan.chargeCents;
  let creditMicros = plan.creditMicros;
  let capClamped = false;
  if (cfg.dailyCapCents > 0) {
    const remaining = cfg.dailyCapCents - g.chargedCents24h;
    if (remaining < capFloorCents(cfg)) {
      return {
        kind: 'cap_exhausted',
        chargedCents24h: g.chargedCents24h,
        wouldChargeCents: plan.chargeCents,
        remainingCents: remaining,
      };
    }
    if (chargeCents > remaining) {
      chargeCents = remaining;
      creditMicros = chargeCents * 10_000;      // charge and credit stay identical
      capClamped = true;
      console.warn(
        `[topup] org=${orgId} clamped to the remaining daily cap: charging ${chargeCents}¢ ` +
        `instead of ${plan.chargeCents}¢ (${g.chargedCents24h}¢ of ${cfg.dailyCapCents}¢ already used)`,
      );
    }
  }
  if (plan.clampedBelowThreshold || (capClamped && balanceMicros + creditMicros < thresholdMicros)) {
    console.warn(
      `[topup] org=${orgId} charging $${(creditMicros / 1_000_000).toFixed(2)} — still below threshold ` +
      `afterwards; the next cooldown window continues (NOT looping now)`,
    );
  }

  // The claim itself. A 23505 here aborts the transaction and propagates to the
  // caller, which treats it as "someone else is mid-charge".
  await tx.execute(sql`
    INSERT INTO topup_attempts (
      id, org_id, state, trigger_balance_micros, threshold_micros, target_micros,
      charge_cents, credit_micros, stripe_idempotency_key, payment_method_id, created_at, updated_at
    ) VALUES (
      ${attemptId}, ${orgId}, 'pending', ${balanceMicros},
      ${thresholdMicros}, ${plan.targetMicros},
      ${chargeCents}, ${creditMicros}, ${idempotencyKey}, ${card.id}, now(), now()
    )
  `);
  return { kind: 'claimed', chargeCents, creditMicros };
}

/** The smallest charge worth making: Stripe's floor, or the configured minimum. */
function capFloorCents(cfg: TopupConfig): number {
  return Math.max(STRIPE_MIN_CENTS, Math.ceil(cfg.minMicros / 10_000));
}

interface Guards {
  inCooldown: boolean;
  lastAttemptMinAgo: number | null;
  attempts24h: number;
  chargedCents24h: number;
}

async function readGuards(x: Executor, orgId: string, cooldownMin: number): Promise<Guards> {
  // 48h window covers the maximum cooldown (1440 min) and the 24h counters while
  // still riding topup_attempts_org_time_idx.
  const rows = await x.execute(sql`
    SELECT
      EXTRACT(EPOCH FROM (now() - MAX(created_at))) / 60 AS last_min_ago,
      COUNT(*) FILTER (WHERE created_at > now() - interval '24 hours') AS attempts_24h,
      COALESCE(SUM(charge_cents) FILTER (
        WHERE state = 'succeeded' AND created_at > now() - interval '24 hours'
      ), 0) AS charged_cents_24h
    FROM topup_attempts
    WHERE org_id = ${orgId} AND created_at > now() - interval '48 hours'
  `) as any[];
  const r = rows[0] ?? {};
  const lastMinAgo = r.last_min_ago == null ? null : Number(r.last_min_ago);
  return {
    inCooldown: lastMinAgo != null && lastMinAgo < cooldownMin,
    lastAttemptMinAgo: lastMinAgo == null ? null : Math.round(lastMinAgo),
    attempts24h: Number(r.attempts_24h ?? 0),
    chargedCents24h: Number(r.charged_cents_24h ?? 0),
  };
}

/**
 * Grant + settle. The ledger key `topup:<attemptId>` is what makes this safe to
 * call from BOTH the sweep and the webhook — whoever gets there second is a no-op.
 */
async function settleSucceeded(
  orgId: string, attemptId: string, piId: string | null, creditMicros: number, chargeCents: number,
): Promise<void> {
  const res = await applyCreditAdjustment({
    orgId,
    amountMicros: creditMicros,
    // REAL cash charged off-session (USD cents) — counts toward tier qualification.
    cashDeltaCents: chargeCents,
    type: 'topup',
    idempotencyKey: `topup:${attemptId}`,
    externalRef: piId ?? undefined,
    description: 'Auto top-up',
    actorType: 'system',
    metadata: { topup_attempt_id: attemptId, payment_intent: piId, charge_cents: chargeCents },
  });
  // From any state but succeeded itself: Stripe took the money, so a failed or
  // canceled record was wrong and is corrected. A redelivered success for an
  // attempt already succeeded does not move it (and so does nothing below).
  const moved = await moveAttempt(db, attemptId, 'succeeded', sql`
           stripe_payment_intent_id = COALESCE(t.stripe_payment_intent_id, ${piId}),
           granted_at = COALESCE(t.granted_at, now()),
           settled_at = COALESCE(t.settled_at, now()),
           failure_code = NULL, failure_message = NULL,`);
  // Only the settle that actually moved the attempt speaks for the org's state
  // NOW. A redelivered success for an old top-up used to clear the notice of a
  // pause that happened after it, so the customer was never told.
  if (moved.moved) {
    await clearNotification(orgId, 'topup_failed');
    await clearNotification(orgId, 'topup_requires_action');
    await clearNotification(orgId, 'topup_cap_reached');
    // Whichever path settled the charge (the sweep, the webhook for an async
    // capture or an invoice, the reaper) reports a day's cap it used up. Only the
    // sweep's synchronous path did, so a partial top-up settled any other way
    // never told the customer that auto top-up was done for the day.
    const cfg = readConfig();
    if (cfg.dailyCapCents > 0) {
      const g = await readGuards(db, orgId, cfg.cooldownMin);
      if (cfg.dailyCapCents - g.chargedCents24h < capFloorCents(cfg)) await notifyCapReached(orgId, cfg);
    }
  }
  console.log(
    `[topup] org=${orgId} attempt=${attemptId} CHARGED ${chargeCents}¢ → +${creditMicros}µ$ ` +
    `applied=${res.applied} balance=${res.balanceMicros}µ$ pi=${piId}`,
  );
  void maybeEvaluateOrg(orgId);
  afterCashMoved(orgId);   // the referrer's commission on this top-up (referrals.ts)
}

async function settleRequiresAction(orgId: string, attemptId: string, piId: string | null, status: string): Promise<void> {
  // Only an attempt still in flight can come to need authentication. A settled
  // or customer-canceled one is history: a late event must not reopen it and
  // pause an org the customer already re-armed.
  const moved = await moveAttempt(db, attemptId, 'requires_action', sql`
           failure_code = 'authentication_required',
           failure_message = ${`PaymentIntent status ${status}`},
           stripe_payment_intent_id = COALESCE(t.stripe_payment_intent_id, ${piId}),
           settled_at = COALESCE(t.settled_at, now()),`);
  if (!moved.moved) return;
  // SCA cannot be completed by a background sweep — only the customer, on-session.
  await suspendAutoTopup(orgId, 'authentication required');
  await notifySuspended(orgId, 'authentication required', 'topup_requires_action');
  await billingAudit({
    orgId,
    action: 'billing.topup_requires_action',
    resourceType: 'topup_attempt',
    resourceId: attemptId,
    metadata: { payment_intent: piId, status },
    status: 'error',
  });
  console.warn(`[topup] org=${orgId} attempt=${attemptId} REQUIRES ACTION (${status}) — auto top-up suspended`);
}

/**
 * Classify a Stripe throw. The split that matters: a HARD decline suspends (the
 * card will keep failing and the customer must act), a TRANSIENT fault does NOT
 * (the next cooldown window retries), and an INVALID REQUEST suspends because
 * looping on our own misconfiguration burns the org's attempt budget daily.
 */
async function handleChargeError(orgId: string, attemptId: string, cardId: string, e: any): Promise<void> {
  const code: string = e?.code ?? e?.raw?.code ?? '';
  const declineCode: string = e?.decline_code ?? e?.raw?.decline_code ?? '';
  const type: string = e?.type ?? e?.raw?.type ?? '';
  const piId: string | null = e?.payment_intent?.id ?? e?.raw?.payment_intent?.id ?? null;
  const message = String(e?.message ?? e).slice(0, 500);

  if (classifyDecline(code, declineCode, type) === 'authentication') {
    await settleRequiresAction(orgId, attemptId, piId, 'authentication_required');
    return;
  }

  // UNKNOWN OUTCOME. A connection error or timeout means we never learned whether
  // the PaymentIntent succeeded, and it very well may have. Recording it as
  // 'failed' released the one-in-flight slot AND put the row outside
  // reapStaleAttempts' scan (which only sees pending/processing), so nothing could
  // ever reconcile it. The next sweep then charged the same shortfall again under a
  // FRESH Stripe idempotency key, which Stripe cannot collapse: the customer paid
  // twice for one top-up. Keep the slot claimed and let the reaper settle it
  // against Stripe. Holding a slot is recoverable; double-charging is not.
  //
  // A 409 on the attempt's own idempotency key is the same case: another request
  // under that key (the SDK's own retry of a call that timed out) is still in
  // progress at Stripe and may yet charge. It arrives as an invalid request, which
  // the decline policy would otherwise treat as our misconfiguration and suspend.
  if (type === 'StripeConnectionError' || type === 'StripeAPIError' || code === 'lock_timeout'
      || type === 'StripeIdempotencyError' || code === 'idempotency_key_in_use' || code === 'idempotency_error') {
    // Only an attempt still in flight is held. The webhook may already have
    // settled it while this call was timing out, and dragging a succeeded (or
    // failed) attempt back to processing re-held the slot for a charge that was
    // over and hid it from the daily-cap sum.
    const held = await moveAttempt(db, attemptId, 'processing', sql`
             stripe_payment_intent_id = COALESCE(t.stripe_payment_intent_id, ${piId}),
             failure_code = ${(code || type || 'unknown_outcome').slice(0, 64)},
             failure_message = ${message},`);
    if (!held.moved) {
      console.warn(`[topup] org=${orgId} attempt=${attemptId} unknown outcome (${type || code}) after it already settled — left as is`);
      return;
    }
    console.warn(`[topup] org=${orgId} attempt=${attemptId} UNKNOWN OUTCOME (${type || code}) — slot held for reconciliation`);
    return;
  }

  await settleDeclined({ orgId, attemptId, cardId, piId, code, declineCode, type, message, via: 'sweep' });
}

/**
 * Record a definitive refusal and apply the decline policy. The one path every
 * source of a decline ends in, so the same code has the same consequence whether
 * the sweep saw it thrown, the webhook delivered it, or the reaper read it back.
 */
async function settleDeclined(d: {
  orgId: string; attemptId: string; cardId: string | null; piId: string | null;
  code: string; declineCode: string; type?: string; message: string; via: string; eventId?: string;
}): Promise<void> {
  const { orgId, attemptId, cardId, piId, code, declineCode, message, via } = d;
  const type = d.type ?? '';
  const cls = classifyDecline(code, declineCode, type);
  if (cls === 'authentication') {
    await settleRequiresAction(orgId, attemptId, piId, 'authentication_required');
    return;
  }

  await moveAttempt(db, attemptId, 'failed', sql`
           failure_code = ${(declineCode || code || type || 'unknown').slice(0, 64)},
           failure_message = ${message},
           stripe_payment_intent_id = COALESCE(t.stripe_payment_intent_id, ${piId}),
           settled_at = COALESCE(t.settled_at, now()),`);

  if (cls === 'missing') {
    // The card no longer exists at Stripe (removed in the dashboard, or the
    // customer object was deleted). Our row is stale — mark it so the UI stops
    // offering it and the sweep stops choosing it.
    if (cardId) await markPaymentMethodGone(cardId);
    await suspendAutoTopup(orgId, 'saved card unavailable');
    await notifySuspended(orgId, 'saved card unavailable');
  } else if (cls === 'hard') {
    const reason = `card declined (${declineCode || code || 'declined'})`;
    await suspendAutoTopup(orgId, reason);
    await notifySuspended(orgId, reason);
  } else if (cls === 'invalid') {
    const reason = `payment could not be set up (${code || 'invalid_request'})`;
    await suspendAutoTopup(orgId, reason);
    await notifySuspended(orgId, reason);
  }

  const suspended = cls === 'missing' || cls === 'hard' || cls === 'invalid';
  await billingAudit({
    orgId,
    action: 'billing.topup_failed',
    resourceType: 'topup_attempt',
    resourceId: attemptId,
    metadata: {
      code, decline_code: declineCode, type, payment_intent: piId, suspended, error: message, via,
      ...(d.eventId ? { event: d.eventId } : {}),
    },
    status: 'error',
  });
  console.warn(
    `[topup] org=${orgId} attempt=${attemptId} FAILED via=${via} code=${code || type || 'unknown'} ` +
    `decline=${declineCode || '-'} suspended=${suspended}${suspended ? '' : ' (transient — will retry next window)'}`,
  );
}

/**
 * A PaymentIntent that ended without succeeding. requires_action and
 * requires_confirmation are SCA: only the customer, on-session, can finish them.
 * requires_payment_method WITH a last_payment_error is not — it is where an
 * off-session decline leaves the intent, so it goes through the decline policy
 * instead of being suspended as if it needed authentication.
 */
async function settleUnpaidPI(orgId: string, attemptId: string, cardId: string | null, pi: any, via: string): Promise<void> {
  const err = pi?.last_payment_error;
  if (pi?.status === 'requires_payment_method' && err) {
    await settleDeclined({
      orgId, attemptId, cardId, piId: pi?.id ?? null,
      code: String(err.code ?? ''), declineCode: String(err.decline_code ?? ''),
      message: String(err.message ?? 'payment failed').slice(0, 500), via,
    });
    return;
  }
  if (pi?.status === 'requires_payment_method') {
    // No error means no payment was ever attempted: an invoice finalized by a
    // sweep that died before paying it. Nothing was charged and nothing asked the
    // customer to authenticate, so this must not pause auto top-up as if it had.
    // Fail the attempt; the caller voids the invoice and the next window retries.
    await moveAttempt(db, attemptId, 'failed', sql`
             failure_code = 'not_attempted',
             failure_message = 'no payment was attempted for this charge',
             stripe_payment_intent_id = COALESCE(t.stripe_payment_intent_id, ${pi?.id ?? null}),
             settled_at = COALESCE(t.settled_at, now()),`, { from: ['pending', 'processing'] });
    console.warn(`[topup] org=${orgId} attempt=${attemptId} via=${via}: payment never attempted — failed without pausing`);
    return;
  }
  await settleRequiresAction(orgId, attemptId, pi?.id ?? null, String(pi?.status ?? 'unknown'));
}

/**
 * An invoice whose PaymentIntent ended unpaid. The expanded PaymentIntent goes
 * through settleUnpaidPI, so an off-session decline sitting in
 * requires_payment_method is classified by the decline policy like every other
 * route: a transient issuer fault fails this attempt without suspending. Only
 * when the invoice carries no PaymentIntent object is there nothing to classify,
 * and the attempt is suspended as needing the customer, as before.
 */
async function settleUnpaidInvoice(
  orgId: string, attemptId: string, cardId: string | null, invoice: any, piStatus: string, via: string,
): Promise<void> {
  const pi = typeof invoice?.payment_intent === 'object' ? invoice.payment_intent : null;
  if (pi) {
    await settleUnpaidPI(orgId, attemptId, cardId, pi, via);
    return;
  }
  await settleRequiresAction(
    orgId, attemptId, invoicePaymentIntentId(invoice),
    `invoice ${invoice?.status || 'open'} (pi ${piStatus || 'unknown'})`,
  );
}

// ── webhook reconciliation ────────────────────────────────────────────────
// Off-session top-ups emit PaymentIntent events, NOT Checkout Session events, so
// the purchase grant path in the webhook cannot see them at all.

/**
 * Which attempt a PaymentIntent belongs to.
 *
 * metadata.topup_attempt_id is the primary handle — the sweep stamps it on every
 * PaymentIntent it creates. But an INVOICE-mode top-up does not create the
 * PaymentIntent: Stripe does, at finalization, and Stripe does NOT copy invoice
 * metadata onto it. The sweep stamps it right after finalizing, yet that is one
 * more call that can fail, and the events for that PI can be in flight before it
 * lands. So the attempt row's own stripe_payment_intent_id is the fallback, and it
 * is what makes an invoice-mode charge settle no matter which side got there first.
 *
 * Without this, an invoice-mode attempt whose sweep call died mid-charge would sit
 * unsettled until the reaper: money taken, credit not granted.
 */
async function attemptIdForPaymentIntent(pi: any): Promise<string | null> {
  const fromMeta = pi?.metadata?.topup_attempt_id;
  if (typeof fromMeta === 'string' && fromMeta) return fromMeta;
  const piId = typeof pi?.id === 'string' ? pi.id : null;
  if (!piId) return null;
  const rows = await db.execute(sql`
    SELECT id FROM topup_attempts WHERE stripe_payment_intent_id = ${piId} LIMIT 1
  `) as any[];
  return rows.length ? (rows[0].id as string) : null;
}

/** True when this PaymentIntent belongs to an auto top-up — lets the webhook route
 *  an event to the top-up reconciler instead of the purchase-failure audit. */
export async function isTopupPaymentIntent(pi: any): Promise<boolean> {
  return (await attemptIdForPaymentIntent(pi)) != null;
}

/** `payment_intent.succeeded` for a top-up (by metadata, or by the attempt row's PI). */
export async function reconcileTopupSucceeded(pi: any, eventId: string): Promise<void> {
  const attemptId = await attemptIdForPaymentIntent(pi);
  if (!attemptId) return;
  const attempt = await getAttempt(attemptId);
  if (!attempt) {
    console.warn(`[topup] ${eventId}: pi ${pi.id} references unknown attempt ${attemptId}`);
    await billingAudit({
      orgId: pi?.metadata?.org_id ?? null,
      action: 'billing.topup_unknown_attempt',
      resourceType: 'payment_intent',
      resourceId: pi?.id ?? null,
      metadata: { topup_attempt_id: attemptId, event: eventId },
      status: 'error',
    });
    return;
  }
  // Trust the ATTEMPT row's amounts, never the event's — the row is what the
  // charge was computed from, and the ledger key makes a re-run a no-op whether
  // the sweep already granted or not.
  await settleSucceeded(
    attempt.orgId, attempt.id, pi.id ?? attempt.stripePaymentIntentId ?? null,
    attempt.creditMicros, attempt.chargeCents,
  );
}

/** `payment_intent.payment_failed` for a top-up (by metadata, or by the attempt row's PI). */
export async function reconcileTopupFailed(pi: any, eventId: string): Promise<void> {
  const attemptId = await attemptIdForPaymentIntent(pi);
  if (!attemptId) return;
  const attempt = await getAttempt(attemptId);
  if (!attempt) return;
  if (attempt.state === 'succeeded') {
    // A later failure event for an already-granted attempt would be Stripe
    // re-ordering; do not un-grant. Money already moved and is reconciled.
    console.warn(`[topup] ${eventId}: ignoring payment_failed for already-succeeded attempt ${attemptId}`);
    return;
  }
  if (attempt.state === 'failed' || attempt.state === 'canceled') {
    // Already settled: the sweep recorded this decline (and paused), or the
    // customer has since re-armed and the attempt was canceled. Re-applying a
    // stale or resent event paused auto top-up again AFTER the customer fixed
    // their card (reproduced with a resent payment_failed).
    console.log(`[topup] ${eventId}: payment_failed for already-${attempt.state} attempt ${attemptId} — nothing to do`);
    return;
  }
  const err = pi?.last_payment_error ?? {};
  await settleDeclined({
    orgId: attempt.orgId, attemptId: attempt.id, cardId: attempt.paymentMethodId, piId: pi?.id ?? null,
    code: String(err.code ?? '') || 'payment_failed', declineCode: String(err.decline_code ?? ''),
    message: String(err.message ?? 'payment failed').slice(0, 500), via: 'webhook', eventId,
  });
  // An invoice-mode attempt leaves a live receivable behind when its charge
  // fails. Void it, or Stripe dunning-emails the customer about a top-up we
  // have already given up on.
  await voidInvoiceBestEffort(attempt.orgId, attempt.stripeInvoiceId);
}

/**
 * Re-arm after the customer authenticates or replaces a card.
 *
 * Cancelling the stuck 'requires_action' attempt is the important half: the
 * suspension it caused is what stops the sweep, and lifting it while the
 * attempt's PaymentIntent is still live at Stripe left TWO ways to pay for one
 * shortfall: the customer completing the old authentication, and the next
 * sweep's fresh charge. So the old charge is closed AT STRIPE first (the
 * PaymentIntent canceled, or an invoice-mode attempt's invoice voided), and only
 * an attempt Stripe confirms is dead is canceled here. If Stripe cannot confirm
 * it, nothing is re-armed: the customer gets an error and can retry, which is
 * recoverable; a second charge is not.
 *
 * Never lifts a HOLD (admin:/dispute:), even one that lands while this runs:
 * clearAutoTopupSuspension() refuses it in SQL.
 */
type RecoverResult =
  | { cleared: true; canceled: number }
  | { cleared: false; canceled: number; reason: 'hold' | 'stripe_unresolved' };

export async function recoverAutoTopup(orgId: string): Promise<RecoverResult> {
  const acct = await getAccount(orgId);
  if (acct.autoTopupSuspendedAt && isAutoTopupHold(acct.autoTopupSuspendedReason)) {
    return { cleared: false, canceled: 0, reason: 'hold' };
  }
  const rows = await db.execute(sql`
    SELECT id, state, stripe_payment_intent_id, stripe_invoice_id, charge_mode, charge_cents, credit_micros
      FROM topup_attempts
     WHERE org_id = ${orgId}
       AND state IN (${attemptStateList(['requires_action', 'pending', 'processing'])})
       AND granted_at IS NULL
       -- Never cancel an attempt that might still be a live authorisation.
       -- An in-flight attempt with no PaymentIntent id is an UNKNOWN outcome (the
       -- Stripe call may be running now, or timed out after charging), and the
       -- reaper settles it from Stripe. Canceling it freed the slot and let the
       -- next sweep charge the card again under a fresh key. Release it only once
       -- it is past the age at which the reaper can still get a definitive answer.
       AND (state = 'requires_action'
            OR (stripe_payment_intent_id IS NULL
                AND created_at < now() - make_interval(mins => ${IDEMPOTENT_REPLAY_MAX_AGE_MIN}::int)))
  `) as any[];

  let canceled = 0;
  let unresolved = 0;
  for (const r of rows) {
    const attempt = {
      id: r.id as string, state: r.state as AttemptState,
      piId: (r.stripe_payment_intent_id ?? null) as string | null,
      invoiceId: (r.stripe_invoice_id ?? null) as string | null,
      chargeMode: String(r.charge_mode ?? 'payment_intent'),
      chargeCents: Number(r.charge_cents), creditMicros: Number(r.credit_micros),
    };
    if (attempt.state === 'requires_action') {
      const atStripe = await closeAtStripe(orgId, attempt);
      if (atStripe === 'succeeded') continue;              // settled and granted instead
      if (atStripe === 'unresolved') { unresolved++; continue; }
    }
    const moved = await moveAttempt(db, attempt.id, 'canceled', sql`settled_at = COALESCE(t.settled_at, now()),`,
      { from: [attempt.state], where: sql`t.granted_at IS NULL` });
    if (moved.moved) canceled++;
  }

  if (unresolved) {
    console.warn(`[topup] org=${orgId} recovery: ${unresolved} attempt(s) could not be closed at Stripe; NOT re-armed`);
    alertOps('auto top-up recovery could not close a requires_action charge at Stripe', {
      alertKey: 'billing.topup_recover_unresolved', orgId, unresolved,
    });
    return { cleared: false, canceled, reason: 'stripe_unresolved' };
  }
  if (!(await clearAutoTopupSuspension(orgId))) {
    return { cleared: false, canceled, reason: 'hold' };
  }
  await clearNotification(orgId, 'topup_failed');
  await clearNotification(orgId, 'topup_requires_action');
  await clearNotification(orgId, 'topup_cap_reached');
  if (canceled) {
    console.log(`[topup] org=${orgId} recovery: suspension cleared, ${canceled} stuck attempt(s) canceled`);
  }
  return { cleared: true, canceled };
}

/**
 * Close a requires_action attempt's charge at Stripe so it can never complete.
 *   'canceled'   Stripe confirms nothing can be collected (or there is nothing at
 *                Stripe to close: no PaymentIntent and no invoice).
 *   'succeeded'  it had already been paid; settled (and granted) here.
 *   'unresolved' Stripe confirmed neither; leave everything as it is.
 * Idempotent: the cancel is keyed per attempt, and a repeat finds it canceled.
 */
async function closeAtStripe(orgId: string, a: {
  id: string; piId: string | null; invoiceId: string | null; chargeMode: string; chargeCents: number; creditMicros: number;
}): Promise<'canceled' | 'succeeded' | 'unresolved'> {
  const stripe = getStripe();
  try {
    if (a.chargeMode === 'invoice' && a.invoiceId) {
      // An invoice's PaymentIntent cannot be canceled directly; voiding the
      // invoice is what closes it.
      let inv: any;
      try { inv = await stripe.invoices.voidInvoice(a.invoiceId); }
      catch { inv = await stripe.invoices.retrieve(a.invoiceId); }
      await upsertInvoice(inv, { orgId, source: 'topup', topupAttemptId: a.id });
      const st = String(inv?.status ?? '');
      if (st === 'void' || st === 'uncollectible') return 'canceled';
      if (st === 'paid') {
        await settleSucceeded(orgId, a.id, invoicePaymentIntentId(inv) ?? a.piId, a.creditMicros, a.chargeCents);
        return 'succeeded';
      }
      return 'unresolved';
    }
    if (!a.piId) return 'canceled';                         // nothing at Stripe to complete
    let pi: any;
    try {
      pi = await stripe.paymentIntents.cancel(a.piId, { cancellation_reason: 'abandoned' } as any,
        { idempotencyKey: `topup_${a.id}:cancel` });
    } catch {
      // Already canceled, already succeeded, or still processing: Stripe refuses
      // the cancel, and the PaymentIntent itself says which.
      pi = await stripe.paymentIntents.retrieve(a.piId);
    }
    const st = String(pi?.status ?? '');
    if (st === 'canceled') return 'canceled';
    if (st === 'succeeded') {
      await settleSucceeded(orgId, a.id, pi.id ?? a.piId, a.creditMicros, a.chargeCents);
      return 'succeeded';
    }
    return 'unresolved';
  } catch (e: any) {
    // Stripe has no such object: there is nothing left that could be collected.
    if ((e?.code ?? e?.raw?.code) === 'resource_missing') return 'canceled';
    console.warn(`[topup] org=${orgId} attempt=${a.id} could not close at Stripe: ${e?.message ?? e}`);
    return 'unresolved';
  }
}

/** A money condition no automatic path can resolve: page an operator. Never throws. */
function alertOps(message: string, context: Record<string, unknown>): void {
  try { captureMessage(`[billing] ${message}`, 'error', context); } catch { /* alerting must not fail billing */ }
}

// ── stale-attempt reaper ──────────────────────────────────────────────────

/**
 * Free in-flight slots wedged by a CP that died mid-charge.
 *
 * Two cases, deliberately handled differently:
 *   • A PaymentIntent id IS recorded → ask Stripe what happened and settle. The
 *     money question has a definite answer; take it.
 *   • No PaymentIntent id → we never learned whether a charge exists. REPLAY the
 *     original creation under the attempt's stored idempotency key: Stripe returns
 *     the original PaymentIntent (or replays the original error) instead of making
 *     a second one, which is the only definitive answer available. Listing the
 *     customer's recent PaymentIntents is the fallback, never the primary: a busy
 *     customer pushes the real intent off the page, the reaper concludes "no
 *     charge", frees the slot, and the next sweep charges the customer twice.
 *
 * An INVOICE-mode attempt (charge_mode = 'invoice') takes neither path. Its money
 * question is answered by the invoice — retrieve it and read the status — and the
 * PaymentIntent replay is actively DANGEROUS there: that idempotency key was never
 * spent on a PaymentIntent, so "replaying" it would create a brand-new off-session
 * charge alongside the one the invoice already made. charge_mode is read from the
 * row, not from the live flag, precisely so this stays true across a flag flip.
 */
async function reapStaleAttempts(): Promise<void> {
  const rows = await db.execute(sql`
    SELECT id, org_id, state, charge_cents, credit_micros, stripe_payment_intent_id, payment_method_id,
           stripe_idempotency_key, charge_mode, stripe_invoice_id,
           EXTRACT(EPOCH FROM (now() - created_at)) / 60 AS age_min
      FROM topup_attempts
     WHERE state IN ('pending', 'processing')
       AND updated_at < now() - make_interval(mins => ${STALE_NO_PI_MIN}::int)
     ORDER BY updated_at
     LIMIT 50
  `) as any[];
  for (const r of rows) {
    const attempt = {
      id: r.id as string,
      orgId: r.org_id as string,
      chargeCents: Number(r.charge_cents),
      creditMicros: Number(r.credit_micros),
      piId: (r.stripe_payment_intent_id ?? null) as string | null,
      cardId: (r.payment_method_id ?? null) as string | null,
      idemKey: (r.stripe_idempotency_key ?? null) as string | null,
      chargeMode: String(r.charge_mode ?? 'payment_intent'),
      invoiceId: (r.stripe_invoice_id ?? null) as string | null,
      ageMin: r.age_min == null ? Infinity : Number(r.age_min),
    };
    try {
      if (attempt.chargeMode === 'invoice') {
        await reapInvoiceAttempt(attempt);
        continue;
      }
      if (attempt.piId) {
        const ageOkRows = await db.execute(sql`
          SELECT 1 AS ok FROM topup_attempts
           WHERE id = ${attempt.id} AND updated_at < now() - make_interval(mins => ${STALE_WITH_PI_MIN}::int)
        `) as any[];
        if (!ageOkRows.length) continue;                    // give the webhook longer
        const pi: any = await getStripe().paymentIntents.retrieve(attempt.piId);
        await settleFromRetrievedPI(attempt, pi);
        continue;
      }
      // No PI id. Ask Stripe what OUR original request did, under its own key —
      // but only while the account still authorizes a charge. If the original
      // request never reached Stripe, the replay IS the charge, so it must not
      // run for a customer who has since turned auto top-up off, detached the
      // card, or no longer needs the money. Those go straight to the read-only
      // scan: it finds a charge that exists and cannot create one that does not.
      if (await mayStillCharge(attempt.orgId, attempt.cardId)) {
        const replay = await replayUnderIdempotencyKey(attempt);
        if (replay === 'resolved') continue;
        if (replay === 'inconclusive') continue;            // slot stays claimed
      } else {
        console.warn(`[topup] attempt=${attempt.id} org=${attempt.orgId} no longer authorized to charge — scanning instead of replaying`);
      }
      // A replay that was not possible (or not allowed) falls through to the scan.
      const found = await findPaymentIntentForAttempt(attempt.orgId, attempt.cardId, attempt.id);
      if (found) {
        await db.execute(sql`
          UPDATE topup_attempts SET stripe_payment_intent_id = ${found.id}, updated_at = now()
           WHERE id = ${attempt.id} AND stripe_payment_intent_id IS NULL
        `);
        await settleFromRetrievedPI({ ...attempt, piId: found.id }, found);
        continue;
      }
      await moveAttempt(db, attempt.id, 'failed', sql`
               failure_code = 'abandoned',
               failure_message = 'no PaymentIntent was created for this attempt',
               settled_at = now(),`, { from: ['pending', 'processing'] });
      console.warn(`[topup] reaped abandoned attempt=${attempt.id} org=${attempt.orgId} (no charge found at Stripe)`);
    } catch (e: any) {
      console.warn(`[topup] reap failed for attempt=${attempt.id}: ${e?.message ?? e}`);
    } finally {
      try { await alertIfStuck(attempt.id, attempt.orgId); } catch { /* alerting must not stop the reaper */ }
    }
  }
}

/**
 * Does the account, right now, still authorize an off-session charge on this
 * card? The same conditions the sweep requires to START a charge; the reaper
 * asks before any call that could start one.
 */
async function mayStillCharge(orgId: string, cardId: string | null): Promise<boolean> {
  if (!cardId) return false;
  const rows = await db.execute(sql`
    SELECT 1 AS ok
      FROM credit_accounts ca
      JOIN billing_payment_methods pm ON pm.id = ca.auto_topup_payment_method_id
     WHERE ca.org_id = ${orgId}
       AND ca.auto_topup_enabled
       AND ca.auto_topup_suspended_at IS NULL
       AND ca.auto_topup_payment_method_id = ${cardId}
       AND pm.detached_at IS NULL
       AND ca.auto_topup_threshold_micros IS NOT NULL
       AND ca.balance_micros < ca.auto_topup_threshold_micros
       AND NOT EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = ca.org_id)
  `) as any[];
  return rows.length > 0;
}

/**
 * Reconcile one wedged INVOICE-mode attempt against Stripe.
 *
 * The invoice is the record of the charge, so this is a read, not a gamble:
 *   • invoice id known → retrieve it and settle off its status.
 *   • invoice id NOT known → the sweep died before it could store one. Replay
 *     `invoices.create` under the attempt's `:inv` key. Unlike a PaymentIntent
 *     replay, this CANNOT charge anyone: a key Stripe has seen replays the
 *     original invoice (which may be paid — settle it), and a key it has not seen
 *     creates an empty DRAFT, which proves no charge was ever raised. The draft is
 *     deleted again so it never surfaces in the customer's invoice list.
 */
async function reapInvoiceAttempt(attempt: {
  id: string; orgId: string; chargeCents: number; creditMicros: number;
  piId: string | null; cardId: string | null; idemKey: string | null; invoiceId: string | null; ageMin: number;
}): Promise<void> {
  let invoiceId = attempt.invoiceId;
  const card = invoiceId || !attempt.cardId ? null : await getPaymentMethodById(attempt.cardId);

  if (!invoiceId) {
    if (!card || card.orgId !== attempt.orgId || !card.stripeCustomerId) {
      // Nothing to ask Stripe with. Held; reapStaleAttempts pages once it is old.
      console.warn(`[topup] attempt=${attempt.id} invoice-mode, cannot resolve the card — slot held`);
      return;
    }
    if (!attempt.idemKey || !(attempt.ageMin < IDEMPOTENT_REPLAY_MAX_AGE_MIN)) {
      // Past Stripe's key retention the replay would raise a NEW invoice rather
      // than return the original, which tells us nothing. Read the customer's
      // invoices instead: every invoice a top-up raises carries its attempt id in
      // metadata, so a full read of the history is a definitive answer. Before
      // this the slot was held until the customer acted, which a customer whose
      // card works never does: the org was silently never topped up again.
      const scan = await findInvoiceForAttempt(card.stripeCustomerId, attempt.id);
      if (scan === 'unknown') {
        console.warn(`[topup] attempt=${attempt.id} invoice-mode, no invoice id, history not fully readable — slot held`);
        return;
      }
      if (!scan) {
        // The invoice is created before anything can be charged, and only an
        // invoice carrying this attempt id is ever paid for it. None exists, so
        // no charge does.
        await moveAttempt(db, attempt.id, 'failed', sql`
                 failure_code = 'abandoned',
                 failure_message = 'no invoice was raised for this attempt',
                 settled_at = now(),`, { from: ['pending', 'processing'] });
        console.warn(`[topup] reaped abandoned invoice-mode attempt=${attempt.id} org=${attempt.orgId} (no invoice at Stripe)`);
        return;
      }
      invoiceId = scan.id as string;
      await attachInvoiceToAttempt(attempt.id, invoiceId);
    }
  }

  if (!invoiceId && card?.stripeCustomerId) {
    let replayed: any;
    try {
      replayed = await getStripe().invoices.create(
        topupInvoiceParams(attempt.orgId, attempt.id, card) as any,
        { idempotencyKey: `${attempt.idemKey}:inv` },
      );
    } catch (e: any) {
      console.warn(`[topup] attempt=${attempt.id} invoice replay inconclusive: ${e?.message ?? e} — slot held`);
      return;
    }
    if (String(replayed?.status ?? '') === 'draft' && !Number(replayed?.amount_due)) {
      // A fresh empty draft: the original request never reached Stripe, so no
      // charge exists. Clean it up and free the slot.
      try { await getStripe().invoices.del(replayed.id); } catch { /* cosmetic */ }
      await moveAttempt(db, attempt.id, 'failed', sql`
               failure_code = 'abandoned',
               failure_message = 'no invoice was raised for this attempt',
               settled_at = now(),`, { from: ['pending', 'processing'] });
      console.warn(`[topup] reaped abandoned invoice-mode attempt=${attempt.id} org=${attempt.orgId}`);
      return;
    }
    invoiceId = replayed.id;
    await attachInvoiceToAttempt(attempt.id, invoiceId!);
  }

  const inv: any = await getStripe().invoices.retrieve(invoiceId!, { expand: ['payment_intent'] } as any);
  await upsertInvoice(inv, { orgId: attempt.orgId, source: 'topup', topupAttemptId: attempt.id });
  const piId = invoicePaymentIntentId(inv) ?? attempt.piId;

  if (String(inv?.status ?? '') === 'paid') {
    await settleSucceeded(attempt.orgId, attempt.id, piId, attempt.creditMicros, attempt.chargeCents);
    console.log(`[topup] reaper settled invoice-mode attempt=${attempt.id} from Stripe (paid)`);
    return;
  }
  const piStatus = typeof inv?.payment_intent === 'object' ? String(inv.payment_intent?.status ?? '') : '';
  if (piStatus === 'processing') return;                    // still in flight; leave it
  if (piStatus === 'requires_action' || piStatus === 'requires_confirmation' || piStatus === 'requires_payment_method') {
    await settleUnpaidInvoice(attempt.orgId, attempt.id, attempt.cardId ?? null, inv, piStatus, 'reaper');
    await voidInvoiceBestEffort(attempt.orgId, invoiceId);
    return;
  }
  await moveAttempt(db, attempt.id, 'failed', sql`
           failure_code = ${String(inv?.status ?? 'unknown').slice(0, 64)},
           failure_message = 'resolved from Stripe by the stale-attempt reaper',
           stripe_payment_intent_id = COALESCE(t.stripe_payment_intent_id, ${piId}),
           settled_at = now(),`, { from: ['pending', 'processing'] });
  await voidInvoiceBestEffort(attempt.orgId, invoiceId);
  console.warn(`[topup] reaper failed invoice-mode attempt=${attempt.id} (invoice status ${inv?.status})`);
}

async function settleFromRetrievedPI(
  attempt: { id: string; orgId: string; chargeCents: number; creditMicros: number; piId: string | null; cardId?: string | null },
  pi: any,
): Promise<void> {
  if (pi?.status === 'succeeded') {
    await settleSucceeded(attempt.orgId, attempt.id, pi.id, attempt.creditMicros, attempt.chargeCents);
    console.log(`[topup] reaper settled attempt=${attempt.id} from Stripe (succeeded)`);
    return;
  }
  if (pi?.status === 'requires_action' || pi?.status === 'requires_confirmation' || pi?.status === 'requires_payment_method') {
    await settleUnpaidPI(attempt.orgId, attempt.id, attempt.cardId ?? null, pi, 'reaper');
    return;
  }
  if (pi?.status === 'processing') return;                  // still in flight; leave it
  await moveAttempt(db, attempt.id, 'failed', sql`
           failure_code = ${String(pi?.status ?? 'unknown').slice(0, 64)},
           failure_message = 'resolved from Stripe by the stale-attempt reaper',
           settled_at = now(),`, { from: ['pending', 'processing'] });
  console.warn(`[topup] reaper failed attempt=${attempt.id} (pi status ${pi?.status})`);
}

/**
 * Re-issue the attempt's ORIGINAL PaymentIntent creation, byte-identical, under
 * the idempotency key it was first sent with.
 *
 * This is the reaper's only definitive answer to "did my charge happen?". Stripe
 * replays the stored response for a key it has seen — the same PaymentIntent, or
 * the same error — so a charge that exists is FOUND rather than guessed at, no
 * matter how many other PaymentIntents the customer has made since.
 *
 * The one thing it cannot distinguish is a request that never reached Stripe at
 * all: that key is unused, so the replay CREATES the charge. That is the accepted
 * trade. This attempt was claimed for a top-up we decided to make, the ledger key
 * `topup:<attemptId>` grants it exactly once, and the alternative — freeing the
 * slot on an unverified guess — is a second charge for a shortfall already funded.
 * The replay is refused past IDEMPOTENT_REPLAY_MAX_AGE_MIN precisely so it can
 * never happen through an EXPIRED key, which would be a fresh charge Stripe has no
 * way to collapse.
 *
 * Returns:
 *   'resolved'     — Stripe answered; the attempt has been settled accordingly.
 *   'inconclusive' — no answer. The slot stays claimed; a later cycle retries.
 *   'unavailable'  — a replay was not possible; the caller may fall back to a scan.
 */
async function replayUnderIdempotencyKey(attempt: {
  id: string; orgId: string; chargeCents: number; creditMicros: number;
  cardId: string | null; idemKey: string | null; ageMin: number; chargeMode?: string;
}): Promise<'resolved' | 'inconclusive' | 'unavailable'> {
  // Belt and braces with the reaper's own branch: an invoice-mode attempt never
  // spent its key on a PaymentIntent, so this "replay" would be a fresh charge on
  // top of the invoice's. Never do it, whoever calls.
  if (attempt.chargeMode === 'invoice') return 'unavailable';
  if (!attempt.idemKey) return 'unavailable';
  if (!(attempt.ageMin < IDEMPOTENT_REPLAY_MAX_AGE_MIN)) {
    console.warn(
      `[topup] attempt=${attempt.id} is ${Math.round(attempt.ageMin)}m old — past Stripe's idempotency-key ` +
      `retention, a replay could create a NEW charge; falling back to a PaymentIntent scan`,
    );
    return 'unavailable';
  }
  const card = attempt.cardId ? await getPaymentMethodById(attempt.cardId) : null;
  if (!card || card.orgId !== attempt.orgId || !card.stripeCustomerId || !card.stripePaymentMethodId) {
    return 'unavailable';
  }

  let pi: any;
  try {
    pi = await getStripe().paymentIntents.create(
      paymentIntentParams(attempt.orgId, attempt.id, card, attempt.chargeCents),
      { idempotencyKey: attempt.idemKey },
    );
  } catch (e: any) {
    const type: string = e?.type ?? e?.raw?.type ?? '';
    const code: string = e?.code ?? e?.raw?.code ?? '';
    if (type === 'StripeIdempotencyError' || code === 'idempotency_error' || code === 'idempotency_key_in_use') {
      // The key IS in use — so a request DID reach Stripe — but this call cannot
      // read its outcome. Emphatically not "no charge": keep the slot.
      console.warn(`[topup] attempt=${attempt.id} idempotency replay inconclusive (${code || type}) — slot held`);
      return 'inconclusive';
    }
    if (type === 'StripeConnectionError' || type === 'StripeAPIError') {
      console.warn(`[topup] attempt=${attempt.id} idempotency replay unreachable (${type}) — slot held`);
      return 'inconclusive';
    }
    // Anything else is Stripe REPLAYING the original request's error (a decline, an
    // invalid request). Definitive: no money moved. Settle and free the slot.
    console.warn(`[topup] attempt=${attempt.id} idempotency replay returned the original error (${code || type})`);
    await handleChargeError(attempt.orgId, attempt.id, card.id, e);
    return 'resolved';
  }

  if (!pi?.id) {
    console.warn(`[topup] attempt=${attempt.id} idempotency replay returned no PaymentIntent — slot held`);
    return 'inconclusive';
  }
  await db.execute(sql`
    UPDATE topup_attempts SET stripe_payment_intent_id = ${pi.id}, updated_at = now()
     WHERE id = ${attempt.id} AND stripe_payment_intent_id IS NULL
  `);
  console.log(`[topup] attempt=${attempt.id} idempotency replay resolved to pi=${pi.id} status=${pi.status}`);
  await settleFromRetrievedPI({ ...attempt, piId: pi.id }, pi);
  return 'resolved';
}

/**
 * FALLBACK scan of the customer's recent PaymentIntents for one tagged with this
 * attempt. Paginated: a single page of 25 was the bug — the real intent sitting
 * one page back read as "no charge exists", the slot was freed, and the next sweep
 * charged again. Running out of pages THROWS rather than returning null, because
 * "I did not find it" is not "it is not there".
 */
async function findPaymentIntentForAttempt(
  orgId: string, cardId: string | null, attemptId: string,
): Promise<any | null> {
  try {
    const card = cardId ? await getPaymentMethodById(cardId) : null;
    const customer = card?.stripeCustomerId;
    // "I can't check" is NOT "there is no charge". Returning null here would free
    // the in-flight slot on an unverified guess; throwing leaves the row alone
    // (recoverAutoTopup() releases it when the customer fixes their card).
    if (!customer) throw new Error(`cannot resolve a Stripe customer for attempt ${attemptId}`);
    let startingAfter: string | undefined;
    for (let page = 0; page < PI_SCAN_PAGES; page++) {
      const args: any = { customer, limit: PI_SCAN_PAGE_SIZE };
      if (startingAfter) args.starting_after = startingAfter;
      const list: any = await getStripe().paymentIntents.list(args);
      const data: any[] = list?.data ?? [];
      for (const pi of data) {
        if (pi?.metadata?.topup_attempt_id === attemptId) return pi;
      }
      if (!list?.has_more || !data.length) return null;      // the history is exhausted
      startingAfter = data[data.length - 1]?.id;
      if (!startingAfter) return null;
    }
    throw new Error(
      `scanned ${PI_SCAN_PAGES} pages of PaymentIntents for attempt ${attemptId} without reaching the end`,
    );
  } catch (e: any) {
    console.warn(`[topup] org=${orgId} PI lookup for attempt=${attemptId} failed: ${e?.message ?? e}`);
    // Unknown is NOT "no charge": returning null would free the slot. Signal
    // "leave it alone" by throwing, which the caller logs and skips.
    throw e;
  }
}

/**
 * Read the customer's invoices for the one a top-up raised for this attempt.
 * Returns the invoice, null when the whole history was read and none carries the
 * attempt id (a definitive "no invoice"), or 'unknown' when it could not be read
 * to the end. Read-only: unlike a replay, nothing here can create anything.
 */
async function findInvoiceForAttempt(customer: string, attemptId: string): Promise<any | null | 'unknown'> {
  try {
    let startingAfter: string | undefined;
    for (let page = 0; page < PI_SCAN_PAGES; page++) {
      const args: any = { customer, limit: PI_SCAN_PAGE_SIZE };
      if (startingAfter) args.starting_after = startingAfter;
      const list: any = await getStripe().invoices.list(args);
      const data: any[] = list?.data ?? [];
      for (const inv of data) {
        if (inv?.metadata?.topup_attempt_id === attemptId) return inv;
      }
      if (!list?.has_more || !data.length) return null;
      startingAfter = data[data.length - 1]?.id;
      if (!startingAfter) return 'unknown';
    }
    return 'unknown';
  } catch (e: any) {
    console.warn(`[topup] invoice lookup for attempt=${attemptId} failed: ${e?.message ?? e}`);
    return 'unknown';
  }
}

/** How long an attempt may stay in flight before an operator is paged. */
const STUCK_ALERT_MIN = 6 * 60;
/** Last page per attempt, so a wedged slot pages hourly, not every sweep. */
const stuckAlerted = new Map<string, number>();

/**
 * Page when an attempt is still holding the org's in-flight slot long after the
 * reaper should have resolved it. Every "slot held" exit above is the right call
 * for the money (an unknown outcome is never guessed into "no charge"), but each
 * one used to end in a console.warn, so an org could go un-topped-up for days
 * with nobody told.
 */
async function alertIfStuck(attemptId: string, orgId: string): Promise<void> {
  const rows = await db.execute(sql`
    SELECT state, EXTRACT(EPOCH FROM (now() - created_at)) / 60 AS age_min
      FROM topup_attempts WHERE id = ${attemptId}
  `) as any[];
  const r = rows[0];
  if (!r || !['pending', 'processing'].includes(r.state) || Number(r.age_min) < STUCK_ALERT_MIN) {
    stuckAlerted.delete(attemptId);
    return;
  }
  const last = stuckAlerted.get(attemptId) ?? 0;
  if (Date.now() - last < 60 * 60_000) return;
  stuckAlerted.set(attemptId, Date.now());
  const ageMin = Math.round(Number(r.age_min));
  console.error(`[topup] attempt=${attemptId} org=${orgId} STUCK in ${r.state} for ${ageMin}m — the reaper cannot resolve it`);
  alertOps('an auto top-up attempt is stuck in flight and blocks every later top-up for its org', {
    alertKey: 'billing.topup_stuck', orgId, attemptId, state: r.state, ageMin,
  });
  await billingAudit({
    orgId, action: 'billing.topup_stuck', resourceType: 'topup_attempt', resourceId: attemptId,
    metadata: { state: r.state, age_min: ageMin }, status: 'error',
  });
}

interface AttemptRow {
  id: string; orgId: string; state: AttemptState; chargeCents: number; creditMicros: number;
  stripePaymentIntentId: string | null; grantedAt: Date | null;
  chargeMode: string; stripeInvoiceId: string | null; paymentMethodId: string | null;
}

async function getAttempt(id: string): Promise<AttemptRow | null> {
  const rows = await db.execute(sql`
    SELECT id, org_id, state, charge_cents, credit_micros, stripe_payment_intent_id, granted_at,
           charge_mode, stripe_invoice_id, payment_method_id
      FROM topup_attempts WHERE id = ${id} LIMIT 1
  `) as any[];
  if (!rows.length) return null;
  const r = rows[0];
  return {
    id: r.id,
    orgId: r.org_id,
    state: r.state,
    chargeCents: Number(r.charge_cents),
    creditMicros: Number(r.credit_micros),
    stripePaymentIntentId: r.stripe_payment_intent_id ?? null,
    grantedAt: r.granted_at ?? null,
    chargeMode: String(r.charge_mode ?? 'payment_intent'),
    stripeInvoiceId: r.stripe_invoice_id ?? null,
    paymentMethodId: r.payment_method_id ?? null,
  };
}

/** Most recent attempt for an org — surfaced by /account so the UI can explain
 *  a suspension with the real failure text instead of a generic banner. */
export async function lastAttempt(orgId: string): Promise<null | {
  id: string; state: AttemptState; charge_cents: number; failure_code: string | null;
  failure_message: string | null; created_at: Date | null;
}> {
  const rows = await db.execute(sql`
    SELECT id, state, charge_cents, failure_code, failure_message, created_at
      FROM topup_attempts WHERE org_id = ${orgId}
     ORDER BY created_at DESC LIMIT 1
  `) as any[];
  if (!rows.length) return null;
  const r = rows[0];
  return {
    id: r.id,
    state: r.state,
    charge_cents: Number(r.charge_cents),
    failure_code: r.failure_code ?? null,
    failure_message: r.failure_message ?? null,
    created_at: r.created_at ?? null,
  };
}

// ── notification bookkeeping ──────────────────────────────────────────────
// Edge-triggered, one row per (org, kind): notified on the way down, cleared when
// the condition resolves so the next failure notifies again. Writing the row is
// all this file does — delivery belongs to whoever owns the email surface.

async function notifySuspended(
  orgId: string, reason: string, kind = 'topup_failed',
  extra: { cause?: TopupPauseCause; dailyCapUsd?: number; resumesAtIso?: string | null } = {},
): Promise<void> {
  try {
    const acct = await getAccount(orgId);
    // The claim decides who delivers: only the write that actually (re)armed the
    // row returns it, so one pause is one notice however many paths report it,
    // and a pause that persists re-mails at most once a day. It also resets the
    // delivery state and stamps this attempt, so the retry pass leaves the first
    // send alone.
    const claimed = await db.execute(sql`
      INSERT INTO billing_notifications
        (org_id, kind, notified_at, balance_at_notify, cleared_at, delivered_at, delivery_attempted_at)
      VALUES (${orgId}, ${kind}, now(), ${acct.balanceMicros}, NULL, NULL, now())
      ON CONFLICT (org_id, kind) DO UPDATE SET
        notified_at = now(),
        balance_at_notify = ${acct.balanceMicros},
        cleared_at = NULL,
        delivered_at = NULL,
        delivery_attempted_at = now()
      WHERE billing_notifications.cleared_at IS NOT NULL
         OR billing_notifications.notified_at < now() - interval '24 hours'
      RETURNING org_id
    `) as any[];
    if (!claimed.length) return;
    console.log(`[topup] org=${orgId} notification armed kind=${kind} reason="${reason}"`);
    void deliverPauseNotice(orgId, kind, {
      cause: extra.cause ?? pauseCause(kind, reason), reason, balanceMicros: acct.balanceMicros,
      dailyCapUsd: extra.dailyCapUsd, resumesAtIso: extra.resumesAtIso, webhook: true,
    });
  } catch (e: any) {
    console.warn(`[topup] notification write failed org=${orgId} kind=${kind}: ${e?.message ?? e}`);
  }
}

const PAUSE_KINDS = ['topup_failed', 'topup_requires_action', 'topup_cap_reached'];
const PAUSE_RETRY_AFTER = '5 minutes';

function pauseCause(kind: string, reason: string): TopupPauseCause {
  if (kind === 'topup_cap_reached') return 'daily_cap';
  if (kind === 'topup_requires_action') return 'authentication';
  return /declin|card|payment could not/i.test(reason) ? 'card' : 'other';
}

/** Deliver, then record the outcome. Only a full delivery marks the row done. */
async function deliverPauseNotice(
  orgId: string, kind: string, n: Omit<Parameters<typeof deliverTopupPaused>[0], 'orgId'>,
): Promise<void> {
  const ok = await deliverTopupPaused({ orgId, ...n });
  if (!ok) {
    console.warn(`[topup] org=${orgId} pause notice kind=${kind} not delivered — will retry`);
    return;
  }
  try {
    await db.execute(sql`
      UPDATE billing_notifications SET delivered_at = now()
       WHERE org_id = ${orgId} AND kind = ${kind} AND cleared_at IS NULL AND delivered_at IS NULL
    `);
  } catch (e: any) {
    console.warn(`[topup] org=${orgId} pause notice kind=${kind} delivered but not recorded: ${e?.message ?? e}`);
  }
}

/**
 * Re-send pause notices whose email did not go out. A notice is retried while
 * the pause still stands (not cleared) and is less than a day old, at most once
 * per PAUSE_RETRY_AFTER. The conditional UPDATE is the claim, so two control
 * planes sharing the sweep cannot both send the same retry. The body is rebuilt
 * from the account as it is now, which is what the customer needs to read.
 */
export async function retryPauseNotices(limit = 50): Promise<number> {
  let due: any[];
  try {
    due = await db.execute(sql`
      UPDATE billing_notifications n
         SET delivery_attempted_at = now()
        FROM (
          SELECT org_id, kind FROM billing_notifications
           WHERE kind = ANY(${'{' + PAUSE_KINDS.join(',') + '}'}::text[])
             AND cleared_at IS NULL AND delivered_at IS NULL
             AND notified_at > now() - interval '24 hours'
             AND (delivery_attempted_at IS NULL
                  OR delivery_attempted_at < now() - ${PAUSE_RETRY_AFTER}::interval)
           ORDER BY notified_at
           LIMIT ${limit}
           FOR UPDATE SKIP LOCKED
        ) d
       WHERE n.org_id = d.org_id AND n.kind = d.kind
      RETURNING n.org_id, n.kind
    `) as any[];
  } catch (e: any) {
    console.warn(`[topup] pause notice retry scan failed: ${e?.message ?? e}`);
    return 0;
  }
  const cfg = readConfig();
  for (const row of due) {
    try {
      const acct = await getAccount(row.org_id);
      const cap = row.kind === 'topup_cap_reached';
      const reason = cap ? 'daily limit reached' : (acct.autoTopupSuspendedReason ?? 'auto top-up paused');
      await deliverPauseNotice(row.org_id, row.kind, {
        cause: pauseCause(row.kind, reason), reason, balanceMicros: acct.balanceMicros,
        ...(cap ? { dailyCapUsd: cfg.dailyCapCents / 100, resumesAtIso: await capResumesAt(row.org_id, cfg) } : {}),
        webhook: false,
      });
    } catch (e: any) {
      console.warn(`[topup] pause notice retry failed org=${row.org_id} kind=${row.kind}: ${e?.message ?? e}`);
    }
  }
  return due.length;
}

/** Auto top-up has used the day's cap. Not a suspension: it resumes by itself. */
async function notifyCapReached(orgId: string, cfg: TopupConfig): Promise<void> {
  const resumesAt = await capResumesAt(orgId, cfg);
  await notifySuspended(orgId, 'daily limit reached', 'topup_cap_reached', {
    cause: 'daily_cap', dailyCapUsd: cfg.dailyCapCents / 100, resumesAtIso: resumesAt,
  });
}

/**
 * When the rolling 24h window will next have room for a minimum top-up: walk the
 * window's succeeded charges oldest first until enough of them have aged out.
 * Null when there is no cap, or no succeeded charge to age out.
 */
async function capResumesAt(orgId: string, cfg: TopupConfig): Promise<string | null> {
  if (cfg.dailyCapCents <= 0) return null;
  try {
    const rows = await db.execute(sql`
      SELECT created_at + interval '24 hours' AS frees_at, charge_cents
        FROM topup_attempts
       WHERE org_id = ${orgId} AND state = 'succeeded' AND created_at > now() - interval '24 hours'
       ORDER BY created_at
    `) as any[];
    let used = rows.reduce((t, r) => t + Number(r.charge_cents), 0);
    for (const r of rows) {
      used -= Number(r.charge_cents);
      if (cfg.dailyCapCents - used >= capFloorCents(cfg)) return new Date(r.frees_at).toISOString();
    }
    return null;
  } catch { return null; }
}

/**
 * What the billing API shows next to the org's own settings: whether automatic
 * charging is live on this deployment at all, and where the org stands against
 * the daily cap. Without `available`, a customer could turn auto top-up on and
 * be told it was active while the sweep never ran.
 */
export async function autoTopupStatus(orgId: string): Promise<{
  available: boolean; dailyCapUsd: number | null; charged24hUsd: number; capPausedUntil: string | null;
}> {
  const cfg = readConfig();
  const g = await readGuards(db, orgId, cfg.cooldownMin);
  const capped = cfg.dailyCapCents > 0 && cfg.dailyCapCents - g.chargedCents24h < capFloorCents(cfg);
  return {
    available: cfgBool(K.AUTO_TOPUP),
    dailyCapUsd: cfg.dailyCapCents > 0 ? cfg.dailyCapCents / 100 : null,
    charged24hUsd: g.chargedCents24h / 100,
    capPausedUntil: capped ? await capResumesAt(orgId, cfg) : null,
  };
}

async function clearNotification(orgId: string, kind: string): Promise<void> {
  try {
    await db.execute(sql`
      UPDATE billing_notifications SET cleared_at = now()
       WHERE org_id = ${orgId} AND kind = ${kind} AND cleared_at IS NULL
    `);
  } catch { /* best-effort */ }
}
