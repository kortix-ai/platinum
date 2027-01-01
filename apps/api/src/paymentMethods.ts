// Saved cards. Card METADATA only — brand/last4/expiry. No PAN, no CVC, nothing
// PCI-relevant ever reaches this process; the card itself lives at Stripe and we
// hold an opaque `pm_…` handle.
//
// A card lands here ONLY when the customer explicitly adds one (Checkout in
// mode:'setup' → SetupIntent → PaymentMethod attached to the org's Customer).
// Buying credits does NOT save the card: a one-off purchase is not consent to
// keep the instrument on file, and the auto top-up sweep charges only what the
// customer deliberately put here.
//
// Card IDENTITY is the Stripe fingerprint, never the pm_ id. Entering the same
// card twice mints two PaymentMethods, which is how a single Visa showed up four
// times in the dashboard. Every write path collapses on fingerprint, and a
// partial unique index on (org_id, fingerprint) WHERE detached_at IS NULL is the
// backstop under the races.

import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { getStripe } from './stripe';
import { getAccount, setAutoTopup, setAutoTopupPaymentMethod } from './credits';
import { billingAudit } from './billingOrders';
import { maybeEvaluateOrg, grantCardMilestone } from './tierUpgrade';

interface SavedCard {
  id: string;                       // OUR row id — what the DELETE endpoint takes
  orgId: string;
  stripePaymentMethodId: string;
  stripeCustomerId: string;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
  fingerprint: string | null;
  isDefault: boolean;
  detachedAt: Date | null;
  createdAt: Date | null;
}

const COLS = sql`id, org_id, stripe_payment_method_id, stripe_customer_id, brand, last4,
                 exp_month, exp_year, fingerprint, is_default, detached_at, created_at`;

function toCard(r: any): SavedCard {
  const n = (v: unknown) => (v == null ? null : Number(v));
  return {
    id: r.id,
    orgId: r.org_id,
    stripePaymentMethodId: r.stripe_payment_method_id,
    stripeCustomerId: r.stripe_customer_id,
    brand: r.brand ?? null,
    last4: r.last4 ?? null,
    expMonth: n(r.exp_month),
    expYear: n(r.exp_year),
    fingerprint: r.fingerprint ?? null,
    isDefault: !!r.is_default,
    detachedAt: r.detached_at ?? null,
    createdAt: r.created_at ?? null,
  };
}

/** Active (non-detached) cards for an org, default first. Member-readable. */
export async function listPaymentMethods(orgId: string): Promise<SavedCard[]> {
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_payment_methods
     WHERE org_id = ${orgId} AND detached_at IS NULL
     ORDER BY is_default DESC, created_at DESC
  `) as any[];
  return rows.map(toCard);
}

/**
 * One page of active cards, newest first behind the default.
 *
 * Offset pagination, deliberately: the list is small and bounded (a handful of
 * cards), the UI needs a total to render "page 2 of 3", and a cursor would have
 * to be invalidated every time the default moves.
 */
export async function listPaymentMethodsPage(
  orgId: string,
  opts: { limit: number; offset: number },
): Promise<{ cards: SavedCard[]; total: number }> {
  const [{ n } = { n: 0 }] = await db.execute(sql`
    SELECT COUNT(*)::int AS n FROM billing_payment_methods
     WHERE org_id = ${orgId} AND detached_at IS NULL
  `) as any[];
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_payment_methods
     WHERE org_id = ${orgId} AND detached_at IS NULL
     ORDER BY is_default DESC, created_at DESC, id DESC
     LIMIT ${opts.limit} OFFSET ${opts.offset}
  `) as any[];
  return { cards: rows.map(toCard), total: Number(n) || 0 };
}

/** One card by OUR row id, org-scoped. Detached rows are still returned so a
 *  historical topup_attempt can be explained; callers that need a chargeable
 *  card must check `detachedAt`. */
export async function getPaymentMethod(orgId: string, id: string): Promise<SavedCard | null> {
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_payment_methods
     WHERE org_id = ${orgId} AND id = ${id} LIMIT 1
  `) as any[];
  return rows.length ? toCard(rows[0]) : null;
}

/** Same lookup without the org filter, for the sweep (which already trusts the
 *  credit_accounts row it read the id from). Returns the org so the caller can
 *  assert the pairing. */
export async function getPaymentMethodById(id: string): Promise<SavedCard | null> {
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_payment_methods WHERE id = ${id} LIMIT 1
  `) as any[];
  return rows.length ? toCard(rows[0]) : null;
}

export async function hasSavedCard(orgId: string): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT 1 AS ok FROM billing_payment_methods
     WHERE org_id = ${orgId} AND detached_at IS NULL LIMIT 1
  `) as any[];
  return rows.length > 0;
}

/** The org's live row for a card, looked up by Stripe's fingerprint (card
 *  identity), independent of which PaymentMethod object carries it. */
async function findLiveByFingerprint(orgId: string, fingerprint: string | null): Promise<SavedCard | null> {
  if (!fingerprint) return null;
  const rows = await db.execute(sql`
    SELECT ${COLS} FROM billing_payment_methods
     WHERE org_id = ${orgId} AND detached_at IS NULL AND fingerprint = ${fingerprint}
     ORDER BY is_default DESC, created_at ASC LIMIT 1
  `) as any[];
  return rows.length ? toCard(rows[0]) : null;
}

/** Detach at Stripe, tolerating a payment method Stripe has already lost. */
async function detachAtStripe(stripePaymentMethodId: string): Promise<boolean> {
  try {
    await getStripe().paymentMethods.detach(stripePaymentMethodId);
    return false;
  } catch (e: any) {
    if (e?.code === 'resource_missing' || e?.raw?.code === 'resource_missing') return true;
    throw e;
  }
}

/**
 * Idempotent upsert of one card, deduplicated on the CARD, not the pm_ handle.
 *
 * Three cases, in order:
 *   1. we already hold this exact pm_ id      → refresh metadata (and revive it
 *      if the customer had removed it);
 *   2. we already hold this card under a DIFFERENT pm_ id (same fingerprint)
 *      → keep our row, point it at the newer handle, and detach the redundant
 *      PaymentMethod at Stripe so it cannot come back on the next sync;
 *   3. genuinely new card                     → insert.
 *
 * `is_default` is computed as "this org has no other active card". Two concurrent
 * adds could both see that as true, so the winner clears everyone else's flag
 * immediately after — last writer wins, exactly one default survives.
 */
/**
 * Card mutations for one org run one at a time. Set-default, remove and add
 * each read a card and then wrote from that read; racing a set-default against
 * a remove of the same card left live cards with NO default (reproduced 3 of 8),
 * and two first cards added at once could do the same.
 */
async function withCardLock<T>(orgId: string, fn: (tx: any) => Promise<T>): Promise<T> {
  return db.transaction(async (tx: any) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`payment-methods:${orgId}`}))`);
    return fn(tx);
  });
}

/** Exactly one live card is the default whenever the org has any: none → the
 *  newest becomes default, several → the newest default is kept. */
async function healDefault(tx: any, orgId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE billing_payment_methods
       SET is_default = (id = (
         SELECT id FROM billing_payment_methods
          WHERE org_id = ${orgId} AND detached_at IS NULL
          ORDER BY is_default DESC, created_at DESC LIMIT 1))
     WHERE org_id = ${orgId} AND detached_at IS NULL
       AND (SELECT count(*) FROM billing_payment_methods
             WHERE org_id = ${orgId} AND detached_at IS NULL AND is_default) <> 1
  `);
}

export async function recordPaymentMethod(args: {
  orgId: string;
  stripePaymentMethodId: string;
  stripeCustomerId: string;
  brand?: string | null;
  last4?: string | null;
  expMonth?: number | null;
  expYear?: number | null;
  fingerprint?: string | null;
}): Promise<SavedCard> {
  const id = 'pm_' + ulid();
  const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
  const str = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 64 ? v : null);
  const fingerprint = str(args.fingerprint);

  // Case 2 — same card, new handle. Rewriting the existing row (rather than
  // inserting a second one) is what keeps auto top-up pointed at a card the
  // customer nominated: the row id, the default flag and the auto-topup pointer
  // all survive a re-add.
  const twin = await findLiveByFingerprint(args.orgId, fingerprint);
  if (twin && twin.stripePaymentMethodId !== args.stripePaymentMethodId) {
    const rows = await db.execute(sql`
      UPDATE billing_payment_methods SET
        stripe_payment_method_id = ${args.stripePaymentMethodId},
        stripe_customer_id       = ${args.stripeCustomerId},
        brand     = COALESCE(${str(args.brand)}, brand),
        last4     = COALESCE(${str(args.last4)}, last4),
        exp_month = COALESCE(${int(args.expMonth)}, exp_month),
        exp_year  = COALESCE(${int(args.expYear)}, exp_year)
       WHERE id = ${twin.id} AND org_id = ${args.orgId}
       RETURNING ${COLS}
    `) as any[];
    // Best-effort: a redundant PaymentMethod left attached at Stripe is not a
    // correctness problem (nothing charges it), it just reappears on the next
    // sync. Never fail the add because the cleanup failed.
    try { await detachAtStripe(twin.stripePaymentMethodId); }
    catch (e: any) { console.warn(`[payment-methods] could not detach duplicate ${twin.stripePaymentMethodId}: ${e?.message ?? e}`); }
    return rows.length ? toCard(rows[0]) : twin;
  }

  const rows = await db.execute(sql`
    INSERT INTO billing_payment_methods (
      id, org_id, stripe_payment_method_id, stripe_customer_id,
      brand, last4, exp_month, exp_year, fingerprint, is_default, detached_at, created_at
    )
    SELECT ${id}, ${args.orgId}, ${args.stripePaymentMethodId}, ${args.stripeCustomerId},
           ${str(args.brand)}, ${str(args.last4)}, ${int(args.expMonth)}, ${int(args.expYear)},
           ${fingerprint},
           NOT EXISTS (
             SELECT 1 FROM billing_payment_methods
              WHERE org_id = ${args.orgId} AND detached_at IS NULL
           ),
           NULL, now()
    ON CONFLICT (stripe_payment_method_id) DO UPDATE SET
      brand       = COALESCE(EXCLUDED.brand, billing_payment_methods.brand),
      last4       = COALESCE(EXCLUDED.last4, billing_payment_methods.last4),
      exp_month   = COALESCE(EXCLUDED.exp_month, billing_payment_methods.exp_month),
      exp_year    = COALESCE(EXCLUDED.exp_year, billing_payment_methods.exp_year),
      fingerprint = COALESCE(EXCLUDED.fingerprint, billing_payment_methods.fingerprint),
      -- Revive a previously removed card.
      detached_at = NULL
    -- A pm_ id can never legitimately move tenants (Stripe mints a distinct
    -- PaymentMethod per Customer, and customers are 1:1 with orgs). Refusing the
    -- update rather than letting it through is what stops a colliding id from
    -- rewriting ANOTHER org's card row and handing us a cross-org row id below.
    WHERE billing_payment_methods.org_id = EXCLUDED.org_id
    RETURNING ${COLS}
  `) as any[];
  if (!rows.length) {
    throw new Error(
      `recordPaymentMethod: ${args.stripePaymentMethodId} is already recorded against a different org — refusing cross-tenant write`,
    );
  }
  const card = toCard(rows[0]);
  void grantCardMilestone(card.orgId);   // one-time card-linked bonus (new event)
  void maybeEvaluateOrg(card.orgId);      // a ladder rung may ask for a saved card (the default ladder has none)
  await withCardLock(card.orgId, (tx) => healDefault(tx, card.orgId));
  const fresh = await getPaymentMethod(card.orgId, card.id);
  return fresh ?? card;
}

/**
 * Make one card the org's default, and point auto top-up at it.
 *
 * The customer asked for ONE choice ("this is the card you charge"), so the
 * default flag and the auto top-up funding pointer move together. Splitting them
 * is how you end up topping up against a card the customer thought they'd
 * demoted. Returns null when the id is not a live card of this org.
 */
export async function setDefaultPaymentMethod(orgId: string, cardId: string): Promise<SavedCard | null> {
  // Liveness is decided under the lock: a remove that won the race means there
  // is no card left to make default, not a default pointing at a removed card.
  const card = await withCardLock(orgId, async (tx) => {
    const [row] = await tx.execute(sql`
      SELECT ${COLS} FROM billing_payment_methods
       WHERE id = ${cardId} AND org_id = ${orgId} AND detached_at IS NULL
    `) as any[];
    if (!row || row.detached_at) return null;
    await tx.execute(sql`
      UPDATE billing_payment_methods
         SET is_default = (id = ${cardId})
       WHERE org_id = ${orgId} AND detached_at IS NULL
    `);
    await setAutoTopupPaymentMethod(orgId, cardId);
    return toCard(row);
  });
  if (!card) return null;

  // Keep Stripe's own default in step so anything created outside this codebase
  // (a dashboard-issued invoice) charges the same card. Best-effort.
  try {
    await getStripe().customers.update(card.stripeCustomerId, {
      invoice_settings: { default_payment_method: card.stripePaymentMethodId },
    });
  } catch (e: any) {
    console.warn(`[payment-methods] could not set Stripe default for org=${orgId}: ${e?.message ?? e}`);
  }

  await billingAudit({
    orgId,
    action: 'billing.payment_method_default_set',
    resourceType: 'payment_method',
    resourceId: cardId,
    metadata: { brand: card.brand, last4: card.last4 },
  });
  return { ...card, isDefault: true };
}

/** Save a captured PaymentMethod and, when the account has no funding card yet,
 *  wire auto top-up to it. Never re-points an existing selection: the customer's
 *  choice of funding card is theirs to change, not ours. */
async function saveAndMaybeFund(args: {
  orgId: string; pmId: string; customerId: string; pm: any;
}): Promise<SavedCard> {
  const card = typeof args.pm === 'object' ? args.pm?.card : null;
  const saved = await recordPaymentMethod({
    orgId: args.orgId,
    stripePaymentMethodId: args.pmId,
    stripeCustomerId: args.customerId,
    brand: card?.brand ?? null,
    last4: card?.last4 ?? null,
    expMonth: card?.exp_month ?? null,
    expYear: card?.exp_year ?? null,
    fingerprint: card?.fingerprint ?? null,
  });
  const acct = await getAccount(args.orgId);
  if (!acct.autoTopupPaymentMethodId) {
    await setAutoTopupPaymentMethod(args.orgId, saved.id);
    console.log(`[payment-methods] org=${args.orgId} auto-topup card set to ${saved.brand ?? 'card'} ••••${saved.last4 ?? '????'}`);
  }
  return saved;
}

/** Only cards are storable (the table's columns are card-shaped) and only cards
 *  can be charged off-session by the sweep. */
function isCard(pm: any): boolean {
  return !(typeof pm === 'object' && pm?.type && pm.type !== 'card');
}

/**
 * Capture the card from a completed **mode:'setup'** Checkout Session — the
 * explicit "add a card" flow, and the only way a card gets stored now.
 *
 * Never throws: the webhook must stay a 200 even when the metadata write fails,
 * or Stripe redelivers forever. A miss self-heals on the next sync (the card IS
 * attached at Stripe by this point), and the operator sees the audit row.
 */
export async function captureCardFromSetupSession(session: any): Promise<SavedCard | null> {
  return (await claimCardFromSetupSession(session)).card;
}

/**
 * Same capture, but it also answers "was this card already on file?" — which the
 * webhook has no use for and the returning browser very much does. Re-adding a
 * card you already saved is a no-op that looks identical to a failure unless the
 * UI is told, so the answer is measured BEFORE the record collapses the two
 * handles into one row.
 */
export async function claimCardFromSetupSession(session: any): Promise<{
  card: SavedCard | null; alreadyOnFile: boolean;
}> {
  const orgId: string | undefined = session?.metadata?.org_id;
  if (!orgId) return { card: null, alreadyOnFile: false };
  try {
    const siId = typeof session.setup_intent === 'string' ? session.setup_intent : session.setup_intent?.id;
    if (!siId) return { card: null, alreadyOnFile: false };
    const si: any = await getStripe().setupIntents.retrieve(siId, { expand: ['payment_method'] });
    const pm = si?.payment_method;
    const pmId = typeof pm === 'string' ? pm : pm?.id;
    const customerId = (typeof si?.customer === 'string' ? si.customer : si?.customer?.id)
      ?? (typeof session.customer === 'string' ? session.customer : session.customer?.id);
    if (!pmId || !customerId) {
      console.warn(`[payment-methods] setup session ${session.id}: no payment method on ${siId}`);
      return { card: null, alreadyOnFile: false };
    }
    if (!isCard(pm)) {
      console.log(`[payment-methods] setup session ${session.id}: skipping non-card method (${pm.type})`);
      return { card: null, alreadyOnFile: false };
    }
    const fingerprint = typeof pm === 'object' ? (pm?.card?.fingerprint ?? null) : null;
    // A replayed OLD session (a bookmarked return link, a resent webhook) hands
    // back a method Stripe has since detached: a later re-add of the same card
    // collapsed onto a newer handle, or the card was removed. Recording it
    // repointed the live row at a dead method, detached the one it really uses,
    // or revived a removed card. Stripe says which customer a method belongs
    // to; one no longer attached to this customer is never recorded.
    if (pm && typeof pm === 'object' && 'customer' in pm) {
      const pmCustomer = typeof pm.customer === 'string' ? pm.customer : (pm.customer?.id ?? null);
      if (pmCustomer !== customerId) {
        const live = await findLiveByFingerprint(orgId, fingerprint);
        console.log(`[payment-methods] setup session ${session.id}: ${pmId} is no longer attached — not recording (replay)`);
        return { card: live, alreadyOnFile: !!live };
      }
    }
    // Measure first: after saveAndMaybeFund the twin IS this card's row.
    const twin = await findLiveByFingerprint(orgId, fingerprint);
    // ...but a twin carrying THIS SAME pm_ id is not a card the org already had.
    // It is our own webhook's write of the very session being claimed: the
    // setup-mode checkout.session.completed handler calls this same capture
    // (api/stripeWebhook.ts), and Stripe's delivery almost always beats the
    // browser back from Checkout. Counting that row made EVERY first-time add
    // report "already added" on an org with no cards at all.
    //
    // Only a DIFFERENT handle for the same fingerprint is a genuine re-add —
    // that is the case this flag exists for, and recordPaymentMethod's
    // ON CONFLICT (stripe_payment_method_id) keeps the id stable across the
    // webhook/claim pair, so the comparison holds however many times it runs.
    const alreadyOnFile = !!twin && twin.stripePaymentMethodId !== pmId;
    const card = await saveAndMaybeFund({ orgId, pmId, customerId, pm });
    return { card, alreadyOnFile };
  } catch (e: any) {
    console.warn(`[payment-methods] setup capture failed for session ${session?.id}: ${e?.message ?? e}`);
    await billingAudit({
      orgId,
      action: 'billing.card_capture_failed',
      resourceType: 'checkout_session',
      resourceId: session?.id ?? null,
      metadata: { error: String(e?.message ?? e), mode: 'setup' },
      status: 'error',
    });
    return { card: null, alreadyOnFile: false };
  }
}

/**
 * LEGACY capture from a paid Checkout Session.
 *
 * Purchases no longer ask Stripe to keep the card, so this is only reachable for
 * sessions created by an older deploy that still carried
 * `setup_future_usage:'off_session'` and completed after the rollout. Those
 * PaymentMethods really are attached to the Customer, so recording them is the
 * honest thing to do — a card attached at Stripe but invisible in the dashboard
 * is worse than one the customer can see and remove. The
 * `setup_future_usage` guard is what stops it from saving cards for NEW
 * purchases, where the payment method is single-use.
 *
 * Never throws (runs after the grant — see captureCardFromSetupSession).
 */
export async function captureCardFromCheckoutSession(session: any): Promise<SavedCard | null> {
  const orgId: string | undefined = session?.metadata?.org_id;
  if (!orgId) return null;
  try {
    const piId = typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id;
    if (!piId) return null;

    const pi: any = await getStripe().paymentIntents.retrieve(piId, { expand: ['payment_method'] });
    // The load-bearing line: no setup_future_usage means Stripe did NOT attach a
    // reusable PaymentMethod, so there is nothing to save and nothing the sweep
    // could ever charge. Recording it anyway is what used to put a card on file
    // for a customer who only wanted to buy credits once.
    if (!pi?.setup_future_usage) return null;

    const pm = pi?.payment_method;
    const pmId = typeof pm === 'string' ? pm : pm?.id;
    const customerId = (typeof pi?.customer === 'string' ? pi.customer : pi?.customer?.id)
      ?? (typeof session.customer === 'string' ? session.customer : session.customer?.id);
    if (!pmId || !customerId) {
      console.warn(`[payment-methods] session ${session.id}: no reusable payment method on ${piId}`);
      return null;
    }
    if (!isCard(pm)) {
      console.log(`[payment-methods] session ${session.id}: skipping non-card method (${pm.type})`);
      return null;
    }
    return await saveAndMaybeFund({ orgId, pmId, customerId, pm });
  } catch (e: any) {
    console.warn(`[payment-methods] capture failed for session ${session?.id}: ${e?.message ?? e}`);
    await billingAudit({
      orgId,
      action: 'billing.card_capture_failed',
      resourceType: 'checkout_session',
      resourceId: session?.id ?? null,
      metadata: { error: String(e?.message ?? e) },
      status: 'error',
    });
    return null;
  }
}

/**
 * Reconcile our rows against the cards actually attached to the org's Stripe
 * customer, collapsing duplicates of the same physical card.
 *
 * This is what clears the pile of identical rows an org accumulated back when
 * every purchase saved its own PaymentMethod. For each fingerprint group Stripe
 * reports, one PaymentMethod survives (the one auto top-up funds, else the
 * default, else the oldest — so a customer's nomination is never silently moved)
 * and the rest are detached at Stripe. Our rows follow.
 *
 * Never prunes when Stripe's list is truncated: deciding "gone at Stripe" from a
 * partial page would remove a live card.
 */
export async function syncPaymentMethodsFromStripe(orgId: string, customerId: string): Promise<{
  cards: SavedCard[]; duplicatesRemoved: number; prunedRows: number;
}> {
  const page: any = await getStripe().paymentMethods.list({ customer: customerId, type: 'card', limit: 100 });
  const listed: any[] = Array.isArray(page?.data) ? page.data : [];
  const truncated = !!page?.has_more;

  const before = await listPaymentMethods(orgId);
  const acct = await getAccount(orgId);
  const rank = (pmId: string): number => {
    const row = before.find((c) => c.stripePaymentMethodId === pmId);
    if (!row) return 3;
    if (acct.autoTopupPaymentMethodId && row.id === acct.autoTopupPaymentMethodId) return 0;
    if (row.isDefault) return 1;
    return 2;
  };

  // Group by card identity. A PaymentMethod with no fingerprint (shouldn't
  // happen for cards) is its own group so it is never collapsed into another.
  const groups = new Map<string, any[]>();
  for (const pm of listed) {
    if (!isCard(pm)) continue;
    const key = pm?.card?.fingerprint || `pm:${pm.id}`;
    const g = groups.get(key);
    if (g) g.push(pm); else groups.set(key, [pm]);
  }

  let duplicatesRemoved = 0;
  const keptPmIds: string[] = [];
  for (const [, pms] of groups) {
    pms.sort((a, b) => rank(a.id) - rank(b.id) || (Number(a.created) || 0) - (Number(b.created) || 0));
    const [keep, ...redundant] = pms;
    keptPmIds.push(keep.id);
    for (const dup of redundant) {
      try {
        await detachAtStripe(dup.id);
        duplicatesRemoved++;
      } catch (e: any) {
        console.warn(`[payment-methods] org=${orgId} could not detach duplicate ${dup.id}: ${e?.message ?? e}`);
        continue;
      }
      // Drop our row for the detached handle FIRST, so writing the survivor's
      // fingerprint below cannot trip the one-live-row-per-card index.
      await db.execute(sql`
        UPDATE billing_payment_methods
           SET detached_at = COALESCE(detached_at, now()), is_default = false
         WHERE org_id = ${orgId} AND stripe_payment_method_id = ${dup.id}
      `);
    }
    await recordPaymentMethod({
      orgId,
      stripePaymentMethodId: keep.id,
      stripeCustomerId: customerId,
      brand: keep?.card?.brand ?? null,
      last4: keep?.card?.last4 ?? null,
      expMonth: keep?.card?.exp_month ?? null,
      expYear: keep?.card?.exp_year ?? null,
      fingerprint: keep?.card?.fingerprint ?? null,
    });
  }

  // Rows for payment methods Stripe no longer has: the customer removed the card
  // in a Stripe-hosted surface, or it was collapsed above.
  let prunedRows = 0;
  if (!truncated) {
    const stale = before.filter((c) => !keptPmIds.includes(c.stripePaymentMethodId));
    for (const c of stale) {
      await db.execute(sql`
        UPDATE billing_payment_methods
           SET detached_at = COALESCE(detached_at, now()), is_default = false
         WHERE id = ${c.id} AND org_id = ${orgId}
      `);
      prunedRows++;
    }
  }

  const cards = await listPaymentMethods(orgId);
  // Never leave an org holding cards but no default — the UI pre-selects on it
  // and the sweep falls back to it.
  if (cards.length && !cards.some((c) => c.isDefault)) {
    const pick = cards.find((c) => c.id === acct.autoTopupPaymentMethodId) ?? cards[0];
    await setDefaultPaymentMethod(orgId, pick.id);
  }
  // The funding pointer may have named a row that just got pruned. Clear it and
  // switch auto top-up OFF, exactly as detachPaymentMethod does when the same
  // card is removed through our own UI.
  //
  // This used to silently re-point at whatever card happened to be default and
  // leave auto top-up ENABLED, so the next sweep charged a card the customer had
  // never nominated for recurring use — the precise outcome detachPaymentMethod
  // documents as unacceptable thirty lines below. Which policy applied depended
  // only on WHERE the card was removed: our UI disabled and said so, Stripe's
  // dashboard re-armed in silence. Threshold and amount are preserved either
  // way, so re-adding a card restores the previous configuration.
  const live = await listPaymentMethods(orgId);
  let autoTopupDisabled = false;
  const fundingGone = acct.autoTopupPaymentMethodId
    && !live.some((c) => c.id === acct.autoTopupPaymentMethodId);
  if (fundingGone) {
    await setAutoTopupPaymentMethod(orgId, null);
    if (acct.autoTopupEnabled) {
      await setAutoTopup(orgId, false, acct.autoTopupThresholdMicros, acct.autoTopupAmountMicros);
      autoTopupDisabled = true;
    }
  }
  if (duplicatesRemoved || prunedRows || autoTopupDisabled) {
    await billingAudit({
      orgId,
      action: 'billing.payment_methods_synced',
      resourceType: 'stripe_customer',
      resourceId: customerId,
      metadata: {
        duplicates_removed: duplicatesRemoved, rows_pruned: prunedRows, truncated,
        // The funding change was previously invisible in the audit trail.
        auto_topup_disabled: autoTopupDisabled,
        auto_topup_funding_cleared: !!fundingGone,
      },
    });
  }
  return { cards: live, duplicatesRemoved, prunedRows };
}

interface DetachResult {
  card: SavedCard;
  /** True when removing this card also switched auto top-up off. */
  autoTopupDisabled: boolean;
  /** Human explanation for the UI when autoTopupDisabled. */
  reason: string | null;
  /** True when Stripe had already lost the payment method (tolerated). */
  alreadyGoneAtStripe: boolean;
}

/**
 * Remove a card: detach at Stripe, soft-detach the row, and — if this was the
 * auto top-up card — clear the pointer AND switch auto top-up off, preserving the
 * stored threshold/amount so re-adding a card restores the old settings.
 *
 * Deliberately does NOT silently re-point auto top-up at another saved card:
 * charging a card the customer never nominated for recurring use is worse than
 * turning the feature off and saying so.
 *
 * The row is soft-detached rather than deleted so a historical topup_attempt
 * still resolves to the card that funded it.
 */
export async function detachPaymentMethod(orgId: string, card: SavedCard): Promise<DetachResult> {
  let alreadyGone = false;
  try {
    await getStripe().paymentMethods.detach(card.stripePaymentMethodId);
  } catch (e: any) {
    // resource_missing == the customer already removed it in the Stripe dashboard,
    // or it was never attached. Our row is the thing that must end up consistent.
    if (e?.code === 'resource_missing' || e?.raw?.code === 'resource_missing') {
      alreadyGone = true;
    } else if (await detachedAtStripe(card.stripePaymentMethodId)) {
      // Stripe refuses to detach a method that is no longer attached to anyone:
      // a second remove of the same card (a double click, two tabs) racing the
      // first. The card IS gone, which is what the caller asked for; answering
      // 502 told the customer the removal failed.
      alreadyGone = true;
    } else {
      throw e;
    }
  }

  // Mark it gone and restore a default in one serialized step. Whether it WAS
  // the default is decided here, under the lock, not from the caller's copy:
  // that copy predates a set-default racing this remove.
  await withCardLock(orgId, async (tx) => {
    await tx.execute(sql`
      UPDATE billing_payment_methods
         SET detached_at = COALESCE(detached_at, now()), is_default = false
       WHERE id = ${card.id} AND org_id = ${orgId}
    `);
    await healDefault(tx, orgId);
  });

  const acct = await getAccount(orgId);
  let autoTopupDisabled = false;
  let reason: string | null = null;
  if (acct.autoTopupPaymentMethodId === card.id) {
    await setAutoTopupPaymentMethod(orgId, null);
    if (acct.autoTopupEnabled) {
      // Preserve threshold + amount: the customer's configuration survives, only
      // the funding source is gone.
      await setAutoTopup(orgId, false, acct.autoTopupThresholdMicros, acct.autoTopupAmountMicros);
      autoTopupDisabled = true;
      reason = 'auto top-up was turned off because it was funded by this card — add a card and re-enable it';
    } else {
      reason = 'this card was selected for auto top-up; auto top-up now has no card';
    }
  }

  await billingAudit({
    orgId,
    action: 'billing.payment_method_detached',
    resourceType: 'payment_method',
    resourceId: card.id,
    metadata: {
      stripe_payment_method: card.stripePaymentMethodId,
      brand: card.brand,
      last4: card.last4,
      auto_topup_disabled: autoTopupDisabled,
      already_gone_at_stripe: alreadyGone,
    },
  });

  // Removing a card can revoke tier qualification when a ladder rung asks for a
  // card on file (the default ladder has none), so reclaim promptly instead of
  // waiting for the sweep.
  void maybeEvaluateOrg(orgId);

  return {
    card: { ...card, detachedAt: new Date(), isDefault: false },
    autoTopupDisabled,
    reason,
    alreadyGoneAtStripe: alreadyGone,
  };
}

/** True only when Stripe positively reports the method attached to no customer.
 *  Any failure to find out is "not known to be detached". */
async function detachedAtStripe(stripePaymentMethodId: string): Promise<boolean> {
  try {
    const pm: any = await getStripe().paymentMethods.retrieve(stripePaymentMethodId);
    return !!pm && pm.customer == null;
  } catch {
    return false;
  }
}

/** Mark a card unusable without a Stripe round-trip. Used by the sweep when
 *  Stripe reports the payment method no longer exists. */
export async function markPaymentMethodGone(cardId: string): Promise<void> {
  await db.execute(sql`
    UPDATE billing_payment_methods
       SET detached_at = COALESCE(detached_at, now()), is_default = false
     WHERE id = ${cardId}
  `);
}

/** Wire-shape for the API. Never exposes the Stripe pm_ handle. */
export function cardPublic(c: SavedCard | null): null | {
  id: string; brand: string | null; last4: string | null;
  exp_month: number | null; exp_year: number | null; is_default: boolean; created_at: Date | null;
} {
  if (!c) return null;
  return {
    id: c.id,
    brand: c.brand,
    last4: c.last4,
    exp_month: c.expMonth,
    exp_year: c.expYear,
    is_default: c.isDefault,
    created_at: c.createdAt,
  };
}
