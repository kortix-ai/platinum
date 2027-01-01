// Billing router — prepaid credits over Stripe Checkout. Org-scoped via the
// auth context the global authMiddleware set. Mounted at /v1/billing.
//
//   GET  /v1/billing/account        balance + auto-topup + customer presence
//   GET  /v1/billing/credit-packs   purchasable packs (from admin config)
//   POST /v1/billing/checkout       { pack_id } → Stripe hosted Checkout URL
//   GET  /v1/billing/ledger         credit ledger rows (?limit, ?offset, ?type=a,b)
//   GET  /v1/billing/invoices       Stripe invoices for this org (PDF + hosted links)
//   GET  /v1/billing/charges        every payment attempt, including the failed ones
//   POST /v1/billing/auto-topup     { enabled, threshold_usd, target_usd }
//   GET  /v1/billing/usage          metered-usage roll-up (moved from server.ts)
//   GET  /v1/billing/tier           automatic tier status (ladder, next rung, signals)
//
// The Stripe webhook that GRANTS credits on a completed checkout is a SEPARATE,
// pre-auth route (see src/api/stripeWebhook.ts + its mount in server.ts) — it
// can't live here because everything under /v1/* requires auth.

import { configuredPublicAppOrigin } from '../publicUrl';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db/client';
import { billingCustomers } from '../db/schema';
import { sql } from 'drizzle-orm';
import { billingMode, browserAccountsEnabled, cfgBool, cfgJson, cfgNumber } from '../config';
import { K } from '../config';
import { billingEnforcedFor, orgIsPostpaid } from '../billingGate';
import { isDashboardOrigin } from '../dashboardOrigins';
import { billingConfigured, getStripe } from '../stripe';
import { getAccount, getLedger, isAutoTopupHold, setAutoTopup, setAutoTopupPaymentMethod, type LedgerType } from '../credits';
import { getOrgUsageFromRollup, getOrgUsageBySandbox, getOrgUsageSeries, countSandboxesCreated } from '../billing';
import { usageReadDb } from '../usageReadDb';
import { getVolumeUsage } from '../volumeMeteringUsage';
import { getUsageLimits, setUsageLimits, refreshOrgOverLimit, otherRegionsUsageMicros } from '../spendLimits';
import { getUserLimit, getUserLimitsBulk, setUserLimit, refreshUserOverLimit, sumOtherUserLimitMicros, sumUserLimitMicros } from '../userSpendLimits';
import { attachSession, createOrder, getOrderBySession, listOrders, validateQuote } from '../billingOrders';
import { getInvoice, listInvoices, upsertInvoice, type InvoiceStatus } from '../billingInvoices';
import { listOrgCharges } from '../orgCharges';
import {
  cardPublic, claimCardFromSetupSession, detachPaymentMethod, getPaymentMethod, getPaymentMethodById,
  listPaymentMethods, listPaymentMethodsPage, setDefaultPaymentMethod, syncPaymentMethodsFromStripe,
} from '../paymentMethods';
import { autoTopupStatus, recoverAutoTopup, topupBoundsUsd } from '../autoTopup';
import { getTierStatus } from '../tierUpgrade';
import { err } from '../apiError';
import { audit } from '../audit';
import { rateAllow, clientIp, rateIpKey } from '../rateLimit';
import { ulid } from 'ulid';
import type { AuthCtx } from '../auth';
import { refuseOAuth } from './_helpers';
import { CREDIT_MEMO, orgCustomFields, purchaseLine } from '../billingDocText';
import { BALANCE_LINE, monthKey, monthOf, nextMonth, parseMonth } from '../usageInvoiceLines';

// Upper bound (USD) for any spend cap/alert we accept. Keeps a fat-fingered
// value from overflowing the bigint µ$ column ($1B × 1e6 = 1e15, well within int8).
const MAX_LIMIT_USD = 1_000_000_000;

// Saved cards are paginated, never returned as one unbounded list. Five is the
// dashboard's page size; a client can ask for up to 100.
const PM_PAGE_DEFAULT = 5;

type CreditPack = { id: string; usd: number; bonus_pct?: number };
type CustomAmountCfg = { enabled: boolean; min_usd: number; max_usd: number };

function packs(): CreditPack[] {
  const raw = cfgJson<CreditPack[]>(K.CREDIT_PACKS);
  return Array.isArray(raw) ? raw : [];
}

function customCfg(): CustomAmountCfg {
  const c = cfgJson<CustomAmountCfg>(K.CUSTOM_AMOUNT);
  return {
    enabled: !!c?.enabled,
    min_usd: Number.isFinite(c?.min_usd) ? c.min_usd : 5,
    max_usd: Number.isFinite(c?.max_usd) ? c.max_usd : 1000,
  };
}

// Credit a buyer receives for a pack, in µ$: usd × (1 + bonus%) × 1e6.
// CAN return NaN — bonus_pct comes from live admin-editable JSON config, so a
// typo like `bonus_pct: "oops"` propagates arithmetic garbage. Callers MUST run
// the result through validateQuote() before it can reach Stripe; that is the gate
// that stops "charged $10, granted nothing".
function packCreditMicros(p: CreditPack): number {
  return Math.round(p.usd * (1 + (p.bonus_pct ?? 0) / 100) * 1_000_000);
}

/**
 * The one query-integer parser for this router.
 *
 * Two live 500s came from hand-rolled parseInt: `?limit=abc` reached Postgres as
 * `LIMIT NaN` (22P02), and `?since_ms=9999999999999999` reached
 * `new Date(...).toISOString()` and threw RangeError. Both are unauthenticated-ish
 * user input on a member-readable endpoint, so both are trivially reproducible.
 *
 * Garbage falls back; out-of-range CLAMPS (a caller asking for more than we allow
 * wants as much as we allow, not an error).
 */
export function finiteInt(
  raw: string | undefined | null,
  o: { min: number; max: number; fallback?: number },
): number | undefined {
  if (raw == null || raw === '') return o.fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return o.fallback;
  const i = Math.trunc(n);
  if (i < o.min) return o.min;
  if (i > o.max) return o.max;
  return i;
}

const LEDGER_LIMIT = { min: 1, max: 500 } as const;
// The only values ?type= may filter the ledger on. Kept here, not exported from
// credits.ts, so suites that mock that module need nothing new.
const LEDGER_TYPES = new Set<LedgerType>(['purchase', 'usage', 'grant', 'refund', 'dispute', 'topup', 'admin_adjustment', 'promotion']);
/** Stripe's invoice statuses — the only values ?status= may filter on. */
const INVOICE_STATUSES = new Set(['draft', 'open', 'paid', 'void', 'uncollectible']);
// A `since_ms` past now() would only ever select an empty window; clamping there
// keeps every downstream `new Date(ms)` inside the valid Date range.
const sinceBounds = () => ({ min: 0, max: Date.now() });

// Correlation id for an upstream failure: the operator greps the log, the customer
// quotes the id. The upstream text itself is NEVER returned — with no key
// configured, Stripe's message is "STRIPE_SECRET_KEY is not set … Set it in
// apps/api/.env", which is internal deployment detail shown to a paying customer.
function upstreamFail(c: any, where: string, e: any) {
  const ref = 'ref_' + ulid().slice(-10).toLowerCase();
  console.error(`[billing] ${where} failed (${ref}): ${e?.message ?? e}`);
  return err(c, 502, 'upstream_error',
    `the payment provider could not be reached — please try again (reference ${ref})`,
    { reference: ref });
}

// Where Stripe sends receipts and invoices: the person buying, else the org's
// owner (an API-key call made without a user). Both callers used to create the
// customer with no email at all, so no purchase or auto top-up ever produced a
// receipt anyone received.
async function billingEmail(orgId: string, userId?: string): Promise<string | undefined> {
  try {
    const rows = await db.execute(sql`
      SELECT email, 0 AS pref FROM bauth_user WHERE id = ${userId ?? ''}
      UNION ALL
      SELECT u.email, 1 AS pref FROM bauth_member m JOIN bauth_user u ON u.id = m.user_id
       WHERE m.organization_id = ${orgId} AND m.role = 'owner'
      ORDER BY pref LIMIT 1`) as any[];
    return typeof rows[0]?.email === 'string' && rows[0].email.includes('@') ? rows[0].email : undefined;
  } catch {
    return undefined;   // a receipt address is never a reason to refuse a payment
  }
}

// Find-or-create the org's Stripe customer, persisting the mapping. A customer
// made before it had an email gets one the next time its org pays or adds a card.
async function getOrCreateStripeCustomer(orgId: string, email?: string): Promise<string> {
  const [row] = await db.select().from(billingCustomers).where(sql`${billingCustomers.orgId} = ${orgId}`).limit(1);
  if (row) {
    if (email && !row.email) {
      try {
        await getStripe().customers.update(row.stripeCustomerId, { email });
        await db.execute(sql`UPDATE billing_customers SET email = ${email} WHERE org_id = ${orgId} AND email IS NULL`);
      } catch (e: any) {
        console.warn(`[billing] customer email backfill failed org=${orgId}: ${e?.message ?? e}`);
      }
    }
    return row.stripeCustomerId;
  }
  const customer = await getStripe().customers.create({ metadata: { org_id: orgId }, email });
  await db.execute(sql`
    INSERT INTO billing_customers (org_id, stripe_customer_id, email, created_at)
    VALUES (${orgId}, ${customer.id}, ${email ?? null}, now())
    ON CONFLICT (org_id) DO NOTHING
  `);
  // Re-read in case a concurrent request won the insert (keep one customer/org).
  const [again] = await db.select().from(billingCustomers).where(sql`${billingCustomers.orgId} = ${orgId}`).limit(1);
  return again?.stripeCustomerId ?? customer.id;
}

// Where Stripe redirects the BROWSER back to after checkout. This is a dashboard
// URL, and the request's own origin is a bad guess for it: the dashboard proxies
// /v1/* server-side, so `c.req.url` is the control plane (…:3011), and Stripe
// then returned the customer to an API host that answers `no such route` in JSON.
//
// Order: explicit config, then the calling browser's own origin but ONLY when it
// is on the dashboard allowlist, then the request origin as a last resort. The
// allowlist gate matters — a redirect target taken from an unvetted Origin header
// is an open redirect with a Stripe session id attached to it.
function appOrigin(c: any): string {
  const configured = configuredPublicAppOrigin();
  if (configured) return configured;
  const hdr = c.req.header('origin') || '';
  if (hdr && isDashboardOrigin(hdr)) return hdr;
  const ref = c.req.header('referer') || '';
  if (ref) {
    try {
      const o = new URL(ref).origin;
      if (isDashboardOrigin(o)) return o;
    } catch { /* unparseable Referer — fall through */ }
  }
  return new URL(c.req.url).origin;
}

// Money-moving / policy actions (buy credits, auto-topup, set spend limits) are
// owner/admin only — a plain member must not be able to charge the org or change
// its limits. Reads (balance/usage/limits/ledger) stay open to any member.
// `auth.role === 'admin'` is the PLATFORM super-admin (ADMIN_TOKEN/host tokens),
// not the org admin role — that lives in `auth.orgRole`.
function canManageBilling(auth: AuthCtx): boolean {
  return auth.role === 'admin' || auth.orgRole === 'owner' || auth.orgRole === 'admin';
}

// ── checkout-session status helpers ────────────────────────────────────────
// 5s per-session cache for the Stripe retrieve: N tabs / members polling one
// session collapse to ≤1 upstream call per TTL (poll cadence never needs
// fresher). Values are role-agnostic; resume_url is redacted per caller below.
//
// KEYED ON `${orgId}:${sessionId}`, and that is a security property, not tidiness.
// Keyed on the session id alone, the handler returned the cache hit BEFORE the
// `metadata.org_id` equality check ran — so within the TTL an owner/admin of ANY
// other org could read a foreign session's state and its `resume_url`, which is a
// live Stripe Checkout bearer link. The org-scoped key makes the cross-org read
// structurally impossible instead of ordering-dependent.
const ckCache = new Map<string, { body: any; exp: number; missing?: boolean }>();
const CK_TTL_MS = 5_000;
// Bogus `cs_…` ids are also cached (as 404s). Without this, a loop of random ids
// is an uncached Stripe retrieve each — one caller can burn the ACCOUNT-WIDE
// Stripe read budget and 429 the webhook and every other org's checkout.
const CK_MISS_TTL_MS = 30_000;

// TTL sweep, not `size > N → clear()`. A full flush at the cap dumps every warm
// entry at once and every poller immediately re-fetches: a self-inflicted
// thundering herd against Stripe, precisely when the map is hot.
function ckSweep(): void {
  const now = Date.now();
  for (const [k, v] of ckCache) if (v.exp <= now) ckCache.delete(k);
  if (ckCache.size > 20_000) {
    // Still oversized after evicting the expired: shed the oldest insertions
    // (Map iterates in insertion order) instead of everything.
    let toDrop = ckCache.size - 20_000;
    for (const k of ckCache.keys()) { ckCache.delete(k); if (--toDrop <= 0) break; }
  }
}

// resume_url is a live Stripe Checkout capability (bearer link) — members can
// see honest status but only owners/admins get the resume handle.
function redactForRole(body: any, auth: AuthCtx): any {
  if (body?.resume_url && !canManageBilling(auth)) {
    const { resume_url, ...rest } = body;
    return rest;
  }
  return body;
}


// Deployment-level auto top-up state, next to the org's own settings.
//   available        — automatic charging is live here. False means saved
//                      settings are kept but no card is charged yet, and the
//                      dashboard must not describe top-ups as active.
//   daily_cap_usd    — the most auto top-up charges in any rolling 24h (null = no cap).
//   charged_24h_usd  — how much of that the org has used.
//   paused_until     — set while the cap is used up: charging resumes by itself then.
//
// Fail-soft: the account view also carries the balance and credit packs every
// member reads, so a failed status lookup omits these four fields instead of
// failing the whole response.
async function statusFields(orgId: string) {
  try {
    const s = await autoTopupStatus(orgId);
    return {
      available: s.available,
      daily_cap_usd: s.dailyCapUsd,
      charged_24h_usd: s.charged24hUsd,
      paused_until: s.capPausedUntil,
    };
  } catch (e: any) {
    console.warn(`[billing] auto top-up status failed for ${orgId}: ${e?.message ?? e}`);
    return {};
  }
}
// The signup trial still owed to a personal org: it is granted when the
// owner's email verifies, once per mailbox (grantTrialCredits). A mailbox that
// already had its trial on another account still reads as owed here; verifying
// then grants nothing, which the ledger decides, not this hint.
export async function pendingTrialUsd(orgId: string): Promise<number> {
  try {
    const usd = cfgNumber(K.TRIAL_CREDIT_USD);
    if (!(usd > 0)) return 0;
    const rows = await db.execute(sql`
      SELECT (o.metadata->>'personal') = 'true' AS personal,
             EXISTS (SELECT 1 FROM credit_ledger l WHERE l.stripe_event_id = ${`trial:${orgId}`}) AS granted
        FROM bauth_organization o WHERE o.id = ${orgId}`) as any[];
    return rows[0]?.personal === true && rows[0]?.granted === false ? usd : 0;
  } catch {
    return 0;   // a hint, never a reason for /account to fail
  }
}

// Methods that only read. Every other method on this router changes money or
// policy: cards, checkout, auto-topup, spend limits, promo redemption.
const BILLING_READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const billingRoute = new Hono<{ Variables: { auth: AuthCtx } }>()

  // An OAuth app's token never changes billing. A `*` grant comes from a consent
  // screen any anonymously registered client can show (oauth.ts), and with an
  // owner's consent canManageBilling() let it buy credits on the saved card,
  // switch auto-topup on, lift the spend limits and remove cards. Refused by
  // METHOD here rather than route by route, so a mutation added later is covered
  // too; reads stay open to it exactly as before. No MCP tool calls billing.
  .use('*', async (c, next) => {
    if (!BILLING_READ_METHODS.has(c.req.method)) {
      const no = refuseOAuth(c as any, 'changing billing');
      if (no) return no;
    }
    await next();
  })

  .get('/account', async (c) => {
    const auth = c.get('auth');
    const acct = await getAccount(auth.orgId);
    const trialOnVerifyUsd = await pendingTrialUsd(auth.orgId);
    const [cust] = await db.select().from(billingCustomers).where(sql`${billingCustomers.orgId} = ${auth.orgId}`).limit(1);
    // enforced + low_balance_warn_usd drive the dashboard's low-credit banner.
    // enforced is PER-ORG truth (flag + allowlist scope + internal bypass) so
    // the banner never threatens consequences that don't apply to this org.
    // A postpaid org is debited but never blocked or stopped, so it is not
    // "enforced" here: its negative balance is an amount due, not a countdown.
    const [enforcedFor, postpaid] = await Promise.all([billingEnforcedFor(auth.orgId), orgIsPostpaid(auth.orgId)]);
    const enforced = enforcedFor && !postpaid;
    const cards = await listPaymentMethods(auth.orgId);
    const bounds = topupBoundsUsd();
    const status = await statusFields(auth.orgId);
    // The card auto top-up is actually pointed at, and only while it is still
    // chargeable: a detached row would render as a working funding source in the
    // UI when the next sweep is going to suspend on it.
    const atCard = acct.autoTopupPaymentMethodId
      ? cards.find((k) => k.id === acct.autoTopupPaymentMethodId) ?? null
      : null;
    return c.json({
      balance_micros: acct.balanceMicros,
      balance_usd: acct.balanceMicros / 1_000_000,
      auto_topup: {
        enabled: acct.autoTopupEnabled,
        threshold_usd: acct.autoTopupThresholdMicros == null ? null : acct.autoTopupThresholdMicros / 1_000_000,
        // The absolute balance the customer asked us to restore. That is what the
        // panel takes as input; amount_usd is the derived delta we actually charge.
        target_usd: (acct.autoTopupThresholdMicros == null || acct.autoTopupAmountMicros == null)
          ? null
          : (acct.autoTopupThresholdMicros + acct.autoTopupAmountMicros) / 1_000_000,
        amount_usd: acct.autoTopupAmountMicros == null ? null : acct.autoTopupAmountMicros / 1_000_000,
        payment_method: atCard
          ? { brand: atCard.brand, last4: atCard.last4, exp_month: atCard.expMonth, exp_year: atCard.expYear }
          : null,
        suspended_reason: acct.autoTopupSuspendedReason ?? null,
        ...status,
        min_usd: bounds.min_usd,
        max_usd: bounds.max_usd,
        min_gap_usd: bounds.min_gap_usd,
      },
      has_customer: !!cust,
      has_saved_card: cards.length > 0,
      // billingConfigured() had ZERO callers: the dashboard could offer a Buy
      // Credits button on a CP with no Stripe key, whose only feedback was a 502.
      billing_configured: billingConfigured(),
      negative_since: acct.negativeSince ? new Date(acct.negativeSince).toISOString() : null,
      grace_minutes: cfgNumber(K.NEGATIVE_GRACE_MINUTES),
      enforced,
      // Debited like any customer, but a negative balance is money owed: no
      // 402 at $0 and no stop after the grace window (billingGate.ts).
      postpaid,
      low_balance_warn_usd: cfgNumber(K.LOW_BALANCE_WARN_USD),
      // Deployment-level: false means usage is metered but no wallet is debited,
      // so the dashboard must not present the 30-day figure as money spent.
      billing_live: billingMode() === 'live',
      // Same gate as POST /promotions/redeem, so the redeem link only shows
      // where a code can actually be redeemed.
      promotions_available: cfgBool(K.PROMOTIONS),
      // What verifying the owner's email still grants this org: the signup trial,
      // while it waits (auth/index.ts). 0 once granted, or for a non-personal org.
      trial_on_verify_usd: trialOnVerifyUsd,
    });
  })

  // ── saved cards ────────────────────────────────────────────────────────
  // Member-readable (same rule as /account and /ledger): seeing that a card is on
  // file is not a capability. Adding, removing and re-defaulting are money/policy
  // actions, so those are owner/admin only.
  //
  // Paginated: `?limit&offset`, with the total so a client can render page counts.
  // Callers that omit both get the first page at the default size, never an
  // unbounded list.
  .get('/payment-methods', async (c) => {
    const auth = c.get('auth');
    const limit = finiteInt(c.req.query('limit'), { min: 1, max: 100, fallback: PM_PAGE_DEFAULT })!;
    const offset = finiteInt(c.req.query('offset'), { min: 0, max: 100_000, fallback: 0 })!;
    const acct = await getAccount(auth.orgId);
    const { cards, total } = await listPaymentMethodsPage(auth.orgId, { limit, offset });
    return c.json({
      payment_methods: cards.map((k) => ({
        ...cardPublic(k)!,
        is_auto_topup: acct.autoTopupPaymentMethodId === k.id,
      })),
      total,
      limit,
      offset,
    });
  })

  // Start the "add a card" flow: a Checkout Session in mode:'setup'. No charge —
  // Stripe collects and vaults the card, the SetupIntent attaches it to the org's
  // Customer, and the webhook (or the sync below, if the webhook is slow) records
  // it. This is the ONLY path that puts a card on file: buying credits no longer
  // saves one.
  .post('/payment-methods/setup', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only — members cannot add a card');
    if (!billingConfigured()) {
      return err(c, 503, 'unavailable', 'card payments are not configured on this deployment');
    }
    // Same budget as /checkout: session creation is Stripe API calls, and an
    // unthrottled loop here burns the account-wide rate budget for every org.
    if (!rateAllow(`pmsetup:${auth.orgId}`, 1 / 12, 5)) {
      return err(c, 429, 'rate_limited', 'too many card attempts — try again shortly');
    }
    try {
      const customerId = await getOrCreateStripeCustomer(auth.orgId, await billingEmail(auth.orgId, auth.userId));
      const origin = appOrigin(c);
      const session = await getStripe().checkout.sessions.create({
        mode: 'setup',
        customer: customerId,
        payment_method_types: ['card'],
        // off_session: the card must be chargeable later WITHOUT the customer
        // present, which is exactly what the auto top-up sweep does.
        setup_intent_data: { metadata: { org_id: auth.orgId, purpose: 'save_card' } },
        metadata: { org_id: auth.orgId, purpose: 'save_card' },
        // Deliberately NOT `billing=`/`cs=`: those belong to the purchase watcher,
        // which strips them on mount — it would eat this return before the card
        // handler ever saw it. `card_cs` carries the session id so the dashboard
        // can claim THIS card immediately (and say whether it was already on
        // file) instead of waiting on webhook latency.
        success_url: `${origin}/dashboard?card=saved&card_cs={CHECKOUT_SESSION_ID}#billing`,
        cancel_url: `${origin}/dashboard?card=cancel#billing`,
      });
      if (!session.url) throw new Error('Stripe returned no setup URL');
      void audit(c, 'billing.card_setup_started', {
        resourceType: 'checkout_session', resourceId: session.id, metadata: { mode: 'setup' },
      });
      return c.json({ url: session.url });
    } catch (e: any) {
      return upstreamFail(c, `card setup for org=${auth.orgId}`, e);
    }
  })

  // Claim the card from a just-completed add-card session. The browser comes back
  // with the session id, so the new card is visible immediately instead of at
  // webhook speed — and this is the only place that can honestly answer "you
  // already had this card", which a plain list refresh cannot tell you.
  .post('/payment-methods/claim', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    if (!billingConfigured()) {
      return err(c, 503, 'unavailable', 'card payments are not configured on this deployment');
    }
    if (!rateAllow(`pmclaim:${auth.orgId}`, 1 / 3, 8)) {
      return err(c, 429, 'rate_limited', 'too many attempts — try again shortly');
    }
    const body = z.object({ session_id: z.string().min(8).max(255) }).parse(await c.req.json());
    // Same shape guard the checkout-session status endpoint uses: refuse anything
    // that isn't a plausible Stripe id before spending an upstream call on it.
    if (!/^cs_[A-Za-z0-9_]{8,250}$/.test(body.session_id)) {
      return err(c, 400, 'bad_request', 'not a checkout session id');
    }
    let session: any;
    try {
      session = await getStripe().checkout.sessions.retrieve(body.session_id);
    } catch (e: any) {
      return upstreamFail(c, `claim card session ${body.session_id}`, e);
    }
    // A session id from another org must not be claimable here: the capture would
    // otherwise attach THEIR card to THIS org.
    if (!session || session.metadata?.org_id !== auth.orgId) {
      return err(c, 404, 'not_found', 'unknown checkout session');
    }
    if (session.mode !== 'setup') return err(c, 400, 'bad_request', 'that session did not add a card');
    const res = await claimCardFromSetupSession(session);
    if (!res.card) {
      // The webhook still records it, so this is a display delay, not a lost card.
      return c.json({ ok: false, pending: true, already_on_file: false, payment_method: null });
    }
    const acct = await getAccount(auth.orgId);
    await audit(c, 'billing.card_claimed', { resourceType: 'billing',
      metadata: { payment_method_id: res.card.id, already_on_file: res.alreadyOnFile } });
    return c.json({
      ok: true,
      already_on_file: res.alreadyOnFile,
      payment_method: { ...cardPublic(res.card)!, is_auto_topup: acct.autoTopupPaymentMethodId === res.card.id },
    });
  })

  // Reconcile our card rows against Stripe and collapse duplicates of the same
  // physical card. Called by the dashboard when the customer returns from the
  // add-card flow without a session id, and available as a manual repair for orgs
  // that accumulated duplicate rows back when every purchase saved its own
  // PaymentMethod.
  .post('/payment-methods/sync', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    if (!billingConfigured()) {
      return err(c, 503, 'unavailable', 'card payments are not configured on this deployment');
    }
    if (!rateAllow(`pmsync:${auth.orgId}`, 1 / 3, 8)) {
      return err(c, 429, 'rate_limited', 'too many sync attempts — try again shortly');
    }
    const [cust] = await db.select().from(billingCustomers).where(sql`${billingCustomers.orgId} = ${auth.orgId}`).limit(1);
    // No customer means no cards can exist yet — an honest empty answer, not a 502.
    if (!cust) return c.json({ payment_methods: [], total: 0, duplicates_removed: 0 });
    let res;
    try {
      res = await syncPaymentMethodsFromStripe(auth.orgId, cust.stripeCustomerId);
    } catch (e: any) {
      return upstreamFail(c, `payment method sync for org=${auth.orgId}`, e);
    }
    const acct = await getAccount(auth.orgId);
    await audit(c, 'billing.cards_synced', { resourceType: 'billing',
      metadata: { total: res.cards.length, duplicates_removed: res.duplicatesRemoved ?? 0 } });
    return c.json({
      payment_methods: res.cards.slice(0, PM_PAGE_DEFAULT).map((k) => ({
        ...cardPublic(k)!,
        is_auto_topup: acct.autoTopupPaymentMethodId === k.id,
      })),
      total: res.cards.length,
      duplicates_removed: res.duplicatesRemoved,
    });
  })

  // Choose the card everything charges: auto top-up follows the default, so this
  // is one decision for the customer, not two.
  .post('/payment-methods/:id/default', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only — members cannot change the default card');
    const id = c.req.param('id');
    let card;
    try {
      card = await setDefaultPaymentMethod(auth.orgId, id);
    } catch (e: any) {
      return upstreamFail(c, `set default payment method ${id}`, e);
    }
    if (!card) return err(c, 404, 'not_found', 'unknown payment method');
    await audit(c, 'billing.default_card_set', { resourceType: 'billing',
      metadata: { payment_method_id: id } });
    return c.json({ ok: true, payment_method: cardPublic(card) });
  })

  .delete('/payment-methods/:id', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only — members cannot remove a card');
    const id = c.req.param('id');
    const card = await getPaymentMethod(auth.orgId, id);
    if (!card || card.detachedAt) return err(c, 404, 'not_found', 'unknown payment method');
    let res;
    try {
      res = await detachPaymentMethod(auth.orgId, card);
    } catch (e: any) {
      return upstreamFail(c, `payment method detach ${id}`, e);
    }
    await audit(c, 'billing.card_deleted', { resourceType: 'billing',
      metadata: { payment_method_id: id, auto_topup_disabled: res.autoTopupDisabled, reason: res.reason } });
    return c.json({
      deleted: true,
      id: card.id,
      // The UI needs to EXPLAIN this, not discover it on the next /account poll:
      // removing the funding card silently switching auto top-up off is exactly
      // how a customer's balance hits zero without warning.
      auto_topup_disabled: res.autoTopupDisabled,
      reason: res.reason,
    });
  })

  // Purchase history — the orders the webhook granted (or refused) against.
  .get('/orders', async (c) => {
    const auth = c.get('auth');
    const limit = finiteInt(c.req.query('limit'), { min: 1, max: 200, fallback: 25 })!;
    const orders = await listOrders(auth.orgId, limit);
    return c.json({
      orders: orders.map((o) => ({
        id: o.id,
        pack_id: o.packId,
        charge_cents: o.quotedChargeCents,
        charge_usd: o.quotedChargeCents / 100,
        credit_usd: o.quotedCreditMicros / 1_000_000,
        currency: o.currency,
        state: o.state,
        created_at: o.createdAt,
      })),
    });
  })

  // ── invoices ───────────────────────────────────────────────────────────
  // The org's Stripe invoices, newest first: number, amount, status, and the
  // links to the hosted page + PDF. Served from our mirror (billing_invoices),
  // never from Stripe — see billingInvoices.ts for why.
  //
  // Owner/admin only, like every other org-money surface here. A member's Billing
  // tab is their own spend and nothing else, and an invoice names what the ORG
  // paid.
  .get('/invoices', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    const limit = finiteInt(c.req.query('limit'), { min: 1, max: 100, fallback: 10 })!;
    const offset = finiteInt(c.req.query('offset'), { min: 0, max: 100_000, fallback: 0 })!;
    const rawStatus = c.req.query('status');
    const status = rawStatus && INVOICE_STATUSES.has(rawStatus) ? rawStatus as InvoiceStatus : null;
    const { rows, total } = await listInvoices(auth.orgId, {
      limit, offset, q: c.req.query('q') ?? null, status,
    });
    return c.json({
      invoices: rows.map((i) => ({
        id: i.id,
        number: i.number,
        status: i.status,
        amount_due_usd: i.amount_due_cents / 100,
        amount_paid_usd: i.amount_paid_cents / 100,
        currency: i.currency,
        // 'purchase' | 'topup' | 'other' — what the customer did to earn this
        // document, which is the column Daytona calls TYPE.
        type: i.source,
        hosted_url: i.hosted_url,
        pdf_url: i.pdf_url,
        issued_at: i.issued_at,
        due_at: i.due_at,
        paid_at: i.paid_at,
      })),
      total, offset, limit, has_more: offset + rows.length < total,
    });
  })

  // GET /v1/billing/invoices/:id/pdf — the invoice PDF, fresh from Stripe.
  //
  // The mirror's pdf_url cannot be handed out as-is: Stripe's invoice_pdf link
  // goes stale (prod, 2026-12: a stored link six weeks old served the hosted
  // page's 745-byte HTML instead of the PDF, while a fresh retrieve gave a
  // working one). So the dashboard links here, and this asks Stripe for the
  // current link and redirects to it. Cookie auth rides the same-origin
  // navigation, so a plain <a href> works.
  //
  // The org check comes FIRST: the id arrives in a URL, and getInvoice() only
  // finds invoices filed under the caller's org, so one org can never pull
  // another's document through this route.
  .get('/invoices/:id/pdf', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    const id = c.req.param('id');
    if (!/^in_[A-Za-z0-9]{1,255}$/.test(id)) return err(c, 404, 'not_found', 'invoice not found');
    const row = await getInvoice(auth.orgId, id);
    if (!row) return err(c, 404, 'not_found', 'invoice not found');
    // One Stripe read per click. Bounded per org so a scripted loop cannot spend
    // the account-wide Stripe rate budget the webhook and checkouts share.
    if (!rateAllow(`invpdf:${auth.orgId}`, 1, 10)) {
      return err(c, 429, 'rate_limited', 'too many invoice downloads, try again shortly');
    }
    if (!billingConfigured()) return err(c, 503, 'billing_unavailable', 'billing is not configured');
    let fresh: any;
    try {
      fresh = await getStripe().invoices.retrieve(id);
    } catch (e: any) {
      console.warn(`[invoices] pdf link for ${id} could not be read from Stripe: ${e?.message ?? e}`);
      return err(c, 502, 'upstream_error', 'the invoice could not be fetched from the payment provider, try again shortly');
    }
    // Keep the mirror's links current while we hold a fresh copy. Paperwork only:
    // a failed write must not fail the download.
    try { await upsertInvoice(fresh, { orgId: auth.orgId }); } catch (e: any) {
      console.warn(`[invoices] mirror refresh for ${id} failed: ${e?.message ?? e}`);
    }
    const url = [fresh?.invoice_pdf, fresh?.hosted_invoice_url]
      .find((u) => typeof u === 'string' && u.startsWith('https://'));
    if (!url) return err(c, 404, 'not_found', 'this invoice has no document yet');
    return c.redirect(url, 302);
  })

  // GET /v1/billing/usage-statement?month=YYYY-MM — what this org's credit
  // balance was charged for in one month, as the lines of a usage statement:
  // one line per resource with its quantity, small ones folded into "Other
  // usage", and the balance line that brings the total to $0 (usageInvoices.ts).
  //
  // This region is read live; other regions come from the shares their leaders
  // record after the month closes, so a month in progress (or an org not opted
  // in to statements) may be `complete: false`. Read-only: no Stripe call, no
  // write. Owner/admin, like every other org-money read here. The month-long
  // exact read costs real IO on a big org, hence the per-org throttle and the
  // twelve-month bound.
  .get('/usage-statement', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    const now = monthOf(Date.now());
    const raw = c.req.query('month');
    const monthMs = raw === undefined ? now : parseMonth(raw);
    if (monthMs == null) return err(c, 400, 'bad_request', 'month must be "YYYY-MM"');
    if (monthMs > now) return err(c, 400, 'bad_request', 'month is in the future');
    if (monthMs < Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() - 12, 1)) {
      return err(c, 400, 'bad_request', 'month is more than twelve months ago');
    }
    if (!rateAllow(`usage-stmt:${auth.orgId}`, 1 / 10, 3)) {
      return err(c, 429, 'rate_limited', 'too many usage statement reads, try again shortly');
    }
    // Loaded on use, like ../billingEvents: the route suites stub ../billing and
    // friends partially, and a static import would fail them at load.
    const { chargedInFull, chargedMicros, issuedStatement, previewStatement, STATEMENT_DELAY_MS } = await import('../usageInvoices');
    const [p, issued, charged] = await Promise.all([
      previewStatement(auth.orgId, monthMs, { live: true, ex: usageReadDb() }),
      issuedStatement(auth.orgId, monthMs),
      chargedMicros(auth.orgId, monthMs),
    ]);
    // The balance line says the usage was charged. A CLOSED month metered but
    // not (or only partly) debited, such as one before billing was enforced,
    // shows the usage without it, and what the ledger did charge. A month still
    // running keeps it: its debits settle after the usage is read live, so the
    // ledger trails it by design, and the month is not complete anyway.
    const closed = Date.now() >= nextMonth(monthMs) + STATEMENT_DELAY_MS;
    const inFull = chargedInFull(charged, p);
    const lines = !closed || inFull ? p.lines : p.lines.filter((l) => l.description !== BALANCE_LINE);
    return c.json({
      month: monthKey(monthMs),
      // The month is closed, settled, every region's share is in and the
      // balance was charged for it: these lines are its final word. Never true
      // for a month still running.
      complete: p.complete && inFull && closed,
      usage_usd: p.usage_cents / 100,
      charged_usd: charged / 1e6,
      lines: lines.map((l) => ({ description: l.description, amount_cents: l.amount_cents, amount_usd: l.amount_cents / 100 })),
      // The Stripe statement raised for this month, once there is one.
      invoice_id: issued?.invoice_id ?? null,
      invoice_number: issued?.number ?? null,
    });
  })

  // ── charges ────────────────────────────────────────────────────────────
  // Every payment attempt on this org INCLUDING the failures — which is the half
  // that did not exist anywhere in the product before. A declined auto top-up
  // used to be visible only as a "top-up suspended" banner with no amount, no
  // date and no decline reason; the reason was sitting in topup_attempts the
  // whole time.
  .get('/charges', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    const limit = finiteInt(c.req.query('limit'), { min: 1, max: 100, fallback: 10 })!;
    const offset = finiteInt(c.req.query('offset'), { min: 0, max: 100_000, fallback: 0 })!;
    const { rows, total } = await listOrgCharges(auth.orgId, { limit, offset });
    return c.json({
      charges: rows.map((r) => ({
        id: r.id,
        created_at: r.created_at,
        kind: r.kind,
        description: r.description,
        amount_usd: r.amount_cents / 100,
        refunded_usd: r.refunded_cents / 100,
        status: r.status,
        // The issuer's own words, already truncated at write time. Shown verbatim:
        // "your card was declined" from the bank beats anything we could paraphrase.
        failure_code: r.failure_code,
        failure_message: r.failure_message,
        invoice_id: r.invoice_id,
        invoice_number: r.invoice_number,
        invoice_hosted_url: r.invoice_hosted_url,
        invoice_pdf_url: r.invoice_pdf_url,
      })),
      total, offset, limit, has_more: offset + rows.length < total,
    });
  })

  .get('/credit-packs', (c) =>
    c.json({
      packs: packs().map((p) => ({
        id: p.id,
        usd: p.usd,
        bonus_pct: p.bonus_pct ?? 0,
        credit_usd: packCreditMicros(p) / 1_000_000,
      })),
      custom: customCfg(),
    }),
  )

  // Start a checkout. Accepts EITHER a fixed pack ({pack_id}) OR a custom
  // amount ({amount_usd}). Custom amounts are credited 1:1 (no bonus) and must
  // fall within billing.custom_amount {min,max}.
  .post('/checkout', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only — members cannot add credits');
    // Session creation is two Stripe API calls; unthrottled, one org could
    // burn the account-wide Stripe rate budget (429s would then starve the
    // webhook + other orgs' checkouts). ~1 create/12s sustained, burst 5 —
    // far above any human buying flow.
    if (!rateAllow(`ckout:${auth.orgId}`, 1 / 12, 5)) {
      return err(c, 429, 'rate_limited', 'too many checkout attempts — try again shortly');
    }
    const body = z.object({
      pack_id: z.string().optional(),
      amount_usd: z.number().positive().optional(),
    }).refine((b) => !!b.pack_id !== (b.amount_usd != null), {
      message: 'provide exactly one of pack_id or amount_usd',
    }).parse(await c.req.json());

    // Resolve what to charge + how much credit to grant.
    let label: string, usd: number, creditMicros: number, metaPackId: string;
    let snapshot: Record<string, unknown>;
    if (body.pack_id) {
      const pack = packs().find((p) => p.id === body.pack_id);
      if (!pack) return err(c, 400, 'bad_request', `unknown credit pack '${body.pack_id}'`);
      usd = pack.usd;
      creditMicros = packCreditMicros(pack);
      label = purchaseLine({ packId: pack.id, creditUsd: creditMicros / 1_000_000 });
      metaPackId = pack.id;
      snapshot = { ...pack };
    } else {
      const cfg = customCfg();
      const amt = body.amount_usd!;
      if (!cfg.enabled) return err(c, 400, 'bad_request', 'custom amounts are disabled');
      if (amt < cfg.min_usd || amt > cfg.max_usd) {
        return err(c, 400, 'bad_request', `amount must be between $${cfg.min_usd} and $${cfg.max_usd}`);
      }
      // Round to whole cents so the Stripe charge and the credit match exactly.
      usd = Math.round(amt * 100) / 100;
      label = purchaseLine({ custom: true });
      creditMicros = Math.round(usd * 1_000_000);
      metaPackId = 'custom';
      snapshot = { id: 'custom', usd, source: 'custom_amount' };
    }

    // ── HARD VALIDATION BEFORE ANY STRIPE CALL ──
    // The packs come from live admin-editable JSON, so every number above can be
    // garbage. A pack authored as `{usd:10, bonus_pct:"oops"}` produced
    // credit_micros = NaN, `String(NaN)` went into session metadata, Stripe
    // charged $10, and the webhook logged a warn and returned 200: the customer
    // was charged, got zero credit, and no retry ever happened because a 200 is
    // final. Refusing here is the only place that failure mode can be stopped —
    // once the charge exists, the money is real.
    const chargeCents = Math.round(usd * 100);
    const invalid = validateQuote({ usd, chargeCents, creditMicros });
    if (invalid) {
      console.error(
        `[billing] refusing checkout for org=${auth.orgId} pack=${metaPackId}: ${invalid} ` +
        `(usd=${String(usd)} chargeCents=${String(chargeCents)} creditMicros=${String(creditMicros)})`,
      );
      return err(c, 400, 'bad_request',
        `${invalid} — contact support; no charge was made`, { pack_id: metaPackId });
    }

    let url: string | null;
    let orderId: string;
    try {
      const customerId = await getOrCreateStripeCustomer(auth.orgId, await billingEmail(auth.orgId, auth.userId));
      // FREEZE THE QUOTE FIRST. The webhook grants `quoted_credit_micros` from
      // this row, never a number re-derived from config at delivery time: an admin
      // editing bonus_pct between the redirect and the webhook would otherwise
      // grant the NEW amount for the OLD charge.
      const order = await createOrder({
        orgId: auth.orgId,
        packId: metaPackId,
        quotedChargeCents: chargeCents,
        quotedCreditMicros: creditMicros,
        currency: 'usd',
        packSnapshot: snapshot,
        createdBy: auth.userId ?? null,
        stripeCustomerId: customerId,
      });
      orderId = order.id;
      const origin = appOrigin(c);
      const session = await getStripe().checkout.sessions.create({
        mode: 'payment',
        customer: customerId,
        // Card-only: async methods (SEPA/ACH/OXXO/Bacs) settle days after the
        // checkout completes, requiring separate async_payment_succeeded/failed
        // handling. The webhook now handles them defensively, but pinning here
        // keeps the surface small — enable async methods only when we're ready
        // to hold provisional state for the settlement window.
        payment_method_types: ['card'],
        // Inline price_data — no pre-created Stripe Price object needed. The
        // webhook asserts this exact unit_amount against the frozen quote before
        // granting, which is what makes a bonus pack (credit > charge) safe to
        // support at all.
        line_items: [{
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: chargeCents,
            product_data: { name: label },
          },
        }],
        // order_id is the handle the webhook grants against. credit_micros is kept
        // ONLY so sessions created by the previous deploy still pay out through the
        // webhook's legacy branch — the webhook does NOT trust it when an order
        // row exists.
        metadata: {
          org_id: auth.orgId, pack_id: metaPackId,
          order_id: order.id, credit_micros: String(creditMicros),
        },
        // Ask Stripe for a real, numbered invoice (PDF + hosted page) alongside the
        // payment, so a purchase leaves the customer paperwork they can file.
        // PURELY A DOCUMENT: the credit still comes from the frozen quote above,
        // and the invoice.* webhook handlers are forbidden from touching credit.
        // The metadata is what lets those handlers file the invoice against this
        // org and this order without a lookup chain.
        ...(cfgBool(K.PURCHASE_INVOICES) ? {
          invoice_creation: {
            enabled: true,
            invoice_data: {
              // The memo says what the credit pays for; the line item (label)
              // says which purchase it was. Organization ID is the handle a
              // customer quotes to support.
              description: CREDIT_MEMO,
              custom_fields: orgCustomFields(auth.orgId),
              metadata: {
                org_id: auth.orgId, order_id: order.id, pack_id: metaPackId, source: 'purchase',
              },
            },
          },
        } : {}),
        // Propagate org_id to the PaymentIntent too — Stripe does NOT auto-copy
        // Session metadata onto the underlying PI, so the payment_intent.payment_failed
        // audit row would land with org_id=NULL and be unattributable.
        payment_intent_data: {
          metadata: { org_id: auth.orgId, pack_id: metaPackId, order_id: order.id },
          // NO setup_future_usage. Buying credits once is not consent to keep the
          // card on file: this session charges and forgets. A customer who wants a
          // card stored adds it deliberately via POST /payment-methods/setup, and
          // that is the only thing auto top-up can ever charge.
        },
        // Land the user back on the Billing tab specifically — the dashboard
        // reads location.hash to select the tab, so #billing pre-selects it.
        // {CHECKOUT_SESSION_ID} is a LITERAL Stripe substitutes server-side:
        // the returning browser carries its own cs_… id, which the dashboard's
        // pending-purchase watcher polls against GET /checkout-session/:id
        // until the webhook's grant is OBSERVED in the ledger — the redirect
        // itself asserts nothing (it used to fire a premature "credits added"
        // toast off the untrusted query param). cancel_url carries it too so
        // the cancel toast only fires for a checkout this browser really
        // started (forged/stale ?billing=cancel is ignored).
        success_url: `${origin}/dashboard?billing=pending&cs={CHECKOUT_SESSION_ID}#billing`,
        cancel_url: `${origin}/dashboard?billing=cancel&cs={CHECKOUT_SESSION_ID}#billing`,
      });
      url = session.url;
      // Bind session → order. Best-effort: if this loses (process death), the
      // webhook still resolves the order from session.metadata.order_id.
      await attachSession(order.id, session.id);
    } catch (e: any) {
      // Never interpolate the upstream text. With no key configured, Stripe's
      // message is "STRIPE_SECRET_KEY is not set … Set it in apps/api/.env" — the
      // CP's own deployment detail, rendered to a paying customer.
      return upstreamFail(c, `checkout for org=${auth.orgId}`, e);
    }
    if (!url) return upstreamFail(c, `checkout for org=${auth.orgId}`, new Error('Stripe returned no checkout URL'));
    await audit(c, 'billing.checkout_created', { resourceType: 'billing',
      metadata: { order_id: orderId } });
    return c.json({ url, order_id: orderId });
  })

  .get('/ledger', async (c) => {
    const auth = c.get('auth');
    // finiteInt, not parseInt: `?limit=abc` used to reach getLedger's
    // Math.min(Math.max(1, NaN), 500) === NaN and then Postgres as `LIMIT NaN`,
    // which is a 22P02 → 500 on a member-readable endpoint.
    const limit = finiteInt(c.req.query('limit'), { ...LEDGER_LIMIT, fallback: undefined });
    const offset = finiteInt(c.req.query('offset'), { min: 0, max: 100_000, fallback: 0 })!;
    // Comma list; unknown values are dropped rather than 400'd, so a filter the
    // server does not know yet widens the result instead of breaking the page.
    const types = String(c.req.query('type') ?? '').split(',')
      .map((t) => t.trim()).filter((t): t is LedgerType => LEDGER_TYPES.has(t as LedgerType));
    // One extra row answers "is there a next page" without a COUNT over what
    // can be a very long per-org history.
    const pageSize = limit ?? 50;
    const rows = await getLedger(auth.orgId, pageSize + 1, { offset, types });
    return c.json({ ledger: rows.slice(0, pageSize), has_more: rows.length > pageSize, offset, limit: pageSize });
  })

  // ── checkout-session status ────────────────────────────────────────────
  // Read-only truth for the post-checkout "processing" UI. The dashboard's
  // pending-purchase watcher polls this after Stripe redirects back with
  // ?cs={CHECKOUT_SESSION_ID}. STRICTLY read-only: the webhook remains the
  // ONLY code path that grants credits — a grant-if-missing "self-heal" here
  // cannot share the webhook's idempotency domain (it keys on event.id, which
  // a poller can never know) and double-grants during blue-green overlap.
  //
  // States:
  //   granted       — ledger row exists (webhook landed). Terminal, honest.
  //   processing    — Stripe says paid, ledger row not yet visible (webhook
  //                   in flight / retrying). Keep polling.
  //   pending_async — session complete but unpaid via a slow rail. Poll slow.
  //   open          — buyer never finished; session still resumable (24h).
  //                   resume_url only for owner/admin (it's a live checkout
  //                   capability — don't hand it to plain members).
  //   expired       — abandoned; no charge.
  //   unknown       — Stripe unreachable; client keeps polling, asserts nothing.
  //
  // Member-readable like /ledger (the shared-tab return case); org-scoped by
  // the ledger WHERE and by refusing to expose foreign sessions: a cs id from
  // another org falls through the ledger miss into the Stripe lookup, whose
  // metadata.org_id is then required to match. Per-caller rate-limited and
  // the Stripe retrieve is cached ~5s per session so N tabs collapse to ≤1
  // upstream call per TTL.
  .get('/checkout-session/:id', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    // Real ids look like cs_test_a1B2… / cs_live_a1B2… — the underscore AFTER
    // the mode prefix is load-bearing (an audit of an earlier draft caught a
    // no-underscore regex that rejected 100% of genuine sessions).
    if (!/^cs_[A-Za-z0-9_]{8,250}$/.test(id)) {
      return err(c, 404, 'not_found', 'unknown checkout session');
    }
    if (!rateAllow(`ckstat:${auth.orgId}`, 5, 20)) {
      return err(c, 429, 'rate_limited', 'too many status checks — slow down');
    }

    // 1) Ledger first — no Stripe call once granted. However old the grant is:
    // a paid session never stops being paid, so a time bound here made an old
    // purchase read 'processing' for good and raise a false grant_delayed below.
    // The partial index on metadata->>'checkout_session' finds the row
    // (migrations/2026-09-09-credit-ledger-purchase-session-index.sql). No LIMIT:
    // with one, the planner may walk all purchases by date instead of using it.
    const [row] = await db.execute(sql`
      SELECT amount_micros, created_at FROM credit_ledger
       WHERE org_id = ${auth.orgId} AND type = 'purchase'
         AND metadata->>'checkout_session' = ${id}
       ORDER BY created_at DESC
    `) as any[];
    if (row) {
      return c.json({
        state: 'granted',
        amount_usd: Number(row.amount_micros) / 1_000_000,
        granted_at: row.created_at,
      });
    }

    // 2) Stripe truth, cached PER ORG. Short timeout + no SDK retries: during a
    // Stripe brownout (exactly when webhooks are also late) polls must fail FAST
    // to 'unknown', not pile up 80s-deep on the CP.
    const ckKey = `${auth.orgId}:${id}`;
    const cached = ckCache.get(ckKey);
    if (cached && cached.exp > Date.now()) {
      // A cached miss is still a miss — otherwise the negative cache below would
      // return a 200 body of `undefined` for a bogus id.
      if (cached.missing) return err(c, 404, 'not_found', 'unknown checkout session');
      return c.json(redactForRole(cached.body, auth));
    }
    let s: any;
    try {
      s = await getStripe().checkout.sessions.retrieve(
        id, { expand: ['payment_intent'] }, { timeout: 5000, maxNetworkRetries: 0 },
      );
    } catch (e: any) {
      if (e?.code === 'resource_missing') {
        // Negative-cache it. Every bogus `cs_…` used to be an uncached upstream
        // retrieve, so a loop of random ids burned the ACCOUNT-WIDE Stripe read
        // budget and 429'd the webhook along with every other org's checkout.
        ckCache.set(ckKey, { body: null, missing: true, exp: Date.now() + CK_MISS_TTL_MS });
        ckSweep();
        return err(c, 404, 'not_found', 'unknown checkout session');
      }
      console.warn(`[billing] checkout-session retrieve failed for ${id}: ${e?.message ?? e}`);
      return c.json({ state: 'unknown' });   // client keeps polling, asserts nothing
    }
    // Cross-org probe guard, FAIL-CLOSED. Sessions we create carry org_id in
    // server-authored metadata; the old check only rejected a MISMATCH, so a
    // session with no org_id at all (one created by hand in the Stripe dashboard,
    // or by an older/other integration on the same account) was readable by every
    // org. Now the session must prove it belongs to this org: matching metadata,
    // or a billing_orders row owned by the caller.
    const metaOrg = s?.metadata?.org_id;
    let owned = typeof metaOrg === 'string' && metaOrg.length > 0 && metaOrg === auth.orgId;
    if (!owned && !metaOrg) {
      const order = await getOrderBySession(id).catch(() => null);
      owned = !!order && order.orgId === auth.orgId;
    }
    if (!owned) {
      // Cached as a miss under THIS org's key so a repeated probe doesn't re-hit
      // Stripe — and, because the key is org-scoped, the real owner's cache entry
      // is untouched.
      ckCache.set(ckKey, { body: null, missing: true, exp: Date.now() + CK_MISS_TTL_MS });
      ckSweep();
      return err(c, 404, 'not_found', 'unknown checkout session');
    }
    let body: any;
    if (s.status === 'complete' && s.payment_status === 'paid') {
      body = { state: 'processing' };
      // Ops backstop: paid >10 min with no grant means the webhook is losing —
      // rotated signing secret, broken endpoint. Audit it (deduped hourly per
      // session by the WHERE NOT EXISTS) so an operator sees it before the
      // customer does.
      // Measured from the PAYMENT, not from when checkout opened: a customer who
      // spent ten minutes on the checkout page used to raise this alert on the
      // first poll after paying, before the webhook could possibly have landed.
      // Checkout creates the PaymentIntent when the customer pays.
      const paidAt = Number(typeof s.payment_intent === 'object' && s.payment_intent?.created
        ? s.payment_intent.created : s.created ?? 0);
      const paidAgeS = Math.floor(Date.now() / 1000) - paidAt;
      if (paidAgeS > 600) {
        await db.execute(sql`
          INSERT INTO audit_events (id, org_id, action, resource_type, resource_id, metadata, actor_type, status, created_at)
          SELECT ${'ae_' + ulid()}, ${auth.orgId}, 'billing.grant_delayed', 'checkout_session', ${id},
                 ${JSON.stringify({ paid_age_s: paidAgeS })}::jsonb, 'system', 'error', now()
          WHERE NOT EXISTS (
            SELECT 1 FROM audit_events
             WHERE action = 'billing.grant_delayed' AND resource_id = ${id}
               AND created_at > now() - interval '1 hour')
        `).catch(() => {});
      }
    } else if (s.status === 'complete') {
      body = { state: 'pending_async' };
    } else if (s.status === 'open') {
      body = { state: 'open', resume_url: s.url ?? null };
    } else {
      body = { state: 'expired' };
    }
    ckCache.set(ckKey, { body, exp: Date.now() + CK_TTL_MS });
    ckSweep();
    return c.json(redactForRole(body, auth));
  })

  // Configure auto top-up. Everything here is a real charge authorisation, so the
  // validation is deliberately strict and the failure modes are explicit.
  .post('/auto-topup', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only — members cannot change auto-topup');
    const body = z.object({
      enabled: z.boolean(),
      threshold_usd: z.number().nonnegative().max(MAX_LIMIT_USD).nullable().optional(),
      // The customer thinks in absolute balances: "when I drop below X, bring me
      // back up to Y". target_usd IS Y. amount_usd is the legacy delta and stays
      // accepted so older clients keep working; storage is unchanged either way,
      // because the engine already computes target = threshold + amount.
      target_usd: z.number().nonnegative().max(MAX_LIMIT_USD).nullable().optional(),
      amount_usd: z.number().positive().max(MAX_LIMIT_USD).nullable().optional(),
    }).parse(await c.req.json());

    const toMicros = (v: number) => Math.round(v * 1_000_000);
    const acct = await getAccount(auth.orgId);
    // `undefined` means "leave unchanged", `null` means "clear" — the same
    // convention PUT /limits already uses. Previously ANY body wrote both columns
    // verbatim, so a bare `{enabled:false}` (exactly what a UI toggle sends)
    // silently wiped the stored threshold and amount, and re-enabling came back
    // configured-but-inert.
    const thresholdMicros = body.threshold_usd === undefined
      ? (acct.autoTopupThresholdMicros ?? null)
      : (body.threshold_usd === null ? null : toMicros(body.threshold_usd));
    // Both fields at zero is the customer switching the feature off, whatever the
    // enabled flag says. Treat it as an explicit disable + clear rather than
    // failing validation on a perfectly reasonable gesture.
    const zeroedOff = body.threshold_usd === 0
      && (body.target_usd === 0 || (body.target_usd === undefined && body.amount_usd === 0));
    if (zeroedOff) {
      await setAutoTopup(auth.orgId, false, null, null);
      const off = await getAccount(auth.orgId);
      await audit(c, 'billing.auto_topup_changed', { resourceType: 'billing',
        metadata: { enabled: false, cleared: true } });
      return c.json({
        ok: true,
        auto_topup: {
          enabled: off.autoTopupEnabled, threshold_usd: null, target_usd: null, amount_usd: null,
          payment_method: null, suspended_reason: off.autoTopupSuspendedReason ?? null,
          ...topupBoundsUsd(),
        },
      });
    }

    const bounds = topupBoundsUsd();
    // amount is what we STORE; target is what the customer typed. Prefer the
    // target when given, otherwise fall back to the legacy delta, otherwise keep
    // what is already stored.
    let amountMicros: number | null;
    if (body.target_usd !== undefined) {
      if (body.target_usd === null) amountMicros = null;
      else {
        if (thresholdMicros == null) {
          return err(c, 400, 'bad_request', 'threshold_usd is required when target_usd is given');
        }
        amountMicros = toMicros(body.target_usd) - thresholdMicros;
      }
    } else if (body.amount_usd !== undefined) {
      amountMicros = body.amount_usd === null ? null : toMicros(body.amount_usd);
    } else {
      amountMicros = acct.autoTopupAmountMicros ?? null;
    }

    if (body.enabled) {
      if (thresholdMicros == null || amountMicros == null) {
        return err(c, 400, 'bad_request',
          'both threshold_usd and target_usd are required to enable auto top-up');
      }
      // The target has to clear the threshold by a real margin. Too small a gap and
      // the balance re-crosses almost immediately, churning attempts and tripping
      // card-issuer velocity limits for pennies.
      // Defensive: a non-finite gap must not make this comparison NaN and skip
      // the check silently. Fall back to the same default the config declares.
      const minGapUsd = Number.isFinite(bounds.min_gap_usd) && bounds.min_gap_usd > 0
        ? bounds.min_gap_usd : 10;
      if (amountMicros < toMicros(minGapUsd)) {
        const t = thresholdMicros / 1_000_000;
        return err(c, 400, 'bad_request',
          `the target balance must be at least $${minGapUsd} above the threshold ` +
          `(with a $${t} threshold, that means $${t + minGapUsd} or higher)`);
      }
      // A 0 threshold means "top up when the balance drops below zero", i.e. only
      // AFTER the spend gate has already started refusing work. Reject it rather
      // than store a setting that cannot do its job.
      if (thresholdMicros <= 0) {
        return err(c, 400, 'bad_request', 'threshold_usd must be greater than 0');
      }
      const topUpUsd = amountMicros / 1_000_000;
      if (amountMicros < toMicros(bounds.min_usd) || amountMicros > toMicros(bounds.max_usd)) {
        return err(c, 400, 'bad_request',
          `each top-up would charge $${topUpUsd}, outside the allowed $${bounds.min_usd}–$${bounds.max_usd} range`);
      }
      // A saved card is a hard prerequisite: without an attached PaymentMethod the
      // off-session charge cannot exist, and storing enabled=true would leave the
      // org in exactly the configured-but-inert state this whole change removes.
      const cards = await listPaymentMethods(auth.orgId);
      if (cards.length === 0) {
        return err(c, 409, 'conflict',
          'add a card under Payment methods before enabling auto top-up');
      }
      // Point at the org's default card when nothing is selected yet, or when the
      // stored selection no longer resolves to a live card.
      const selected = acct.autoTopupPaymentMethodId
        ? cards.find((k) => k.id === acct.autoTopupPaymentMethodId)
        : null;
      if (!selected) {
        const pick = cards.find((k) => k.isDefault) ?? cards[0];
        await setAutoTopupPaymentMethod(auth.orgId, pick.id);
      }
    }

    // An operator's or a chargeback's HOLD is not the customer's to lift: turning
    // auto top-up back on here used to clear it, and the next sweep charged.
    if (body.enabled && acct.autoTopupSuspendedAt && isAutoTopupHold(acct.autoTopupSuspendedReason)) {
      return err(c, 409, 'auto_topup_on_hold', String(acct.autoTopupSuspendedReason).startsWith('dispute:')
        ? 'A payment on this account was disputed, so automatic top-ups are on hold. Contact support to turn them back on.'
        : 'Automatic top-ups are on hold for this account. Contact support to turn them back on.');
    }
    await setAutoTopup(auth.orgId, body.enabled, thresholdMicros, amountMicros);
    // An explicit enable is the customer saying "I fixed it" — clear the circuit
    // breaker and release any attempt stuck in requires_action, which would
    // otherwise hold the org's one in-flight slot forever. The check above read
    // the account before this; a hold that landed since is refused in SQL, and a
    // stuck charge Stripe would not let us close keeps the breaker tripped.
    if (body.enabled && acct.autoTopupSuspendedAt) {
      const rec = await recoverAutoTopup(auth.orgId);
      if (!rec.cleared && rec.reason === 'hold') {
        return err(c, 409, 'auto_topup_on_hold',
          'Automatic top-ups are on hold for this account. Contact support to turn them back on.');
      }
      if (!rec.cleared) {
        return err(c, 502, 'upstream_error',
          'Could not cancel the previous top-up charge with the payment processor. Try again in a minute.');
      }
    }

    const after = await getAccount(auth.orgId);
    const card = after.autoTopupPaymentMethodId
      ? await getPaymentMethodById(after.autoTopupPaymentMethodId)
      : null;
    await audit(c, 'billing.auto_topup_changed', { resourceType: 'billing',
      metadata: { enabled: after.autoTopupEnabled, threshold_micros: after.autoTopupThresholdMicros, amount_micros: after.autoTopupAmountMicros, payment_method_id: after.autoTopupPaymentMethodId } });
    return c.json({
      ok: true,
      auto_topup: {
        enabled: after.autoTopupEnabled,
        threshold_usd: after.autoTopupThresholdMicros == null ? null : after.autoTopupThresholdMicros / 1_000_000,
        // target = threshold + amount. The customer set the target; amount is the
        // derived delta the engine charges. Both are returned so a client can use
        // whichever it thinks in.
        target_usd: (after.autoTopupThresholdMicros == null || after.autoTopupAmountMicros == null)
          ? null
          : (after.autoTopupThresholdMicros + after.autoTopupAmountMicros) / 1_000_000,
        amount_usd: after.autoTopupAmountMicros == null ? null : after.autoTopupAmountMicros / 1_000_000,
        payment_method: card && !card.detachedAt
          ? { brand: card.brand, last4: card.last4, exp_month: card.expMonth, exp_year: card.expYear }
          : null,
        suspended_reason: after.autoTopupSuspendedReason ?? null,
        ...(await statusFields(auth.orgId)),
        min_usd: bounds.min_usd,
        max_usd: bounds.max_usd,
        min_gap_usd: bounds.min_gap_usd,
      },
    });
  })

  // Spend limits. GET is read-only for any org member; PUT is
  // owner/admin only (self-serve). Amounts are USD in the wire format, µ$ in
  // storage. null clears a threshold. periodSpendUsd is this calendar month's
  // metered spend so the dashboard can render the gauge against the limit.
  .get('/limits', async (c) => {
    const auth = c.get('auth');
    // Also surface the CALLER's own per-user cap + spend so the Billing tab can
    // show a member their personal usage read-only. Only when we know the user
    // (sessions / user-minted keys); null otherwise. Both read at once.
    const [l, mine] = await Promise.all([
      getUsageLimits(auth.orgId),
      auth.userId ? getUserLimit(auth.orgId, auth.userId) : Promise.resolve(null),
    ]);
    return c.json({
      usage_limit_usd: l.usageLimitMicros == null ? null : l.usageLimitMicros / 1_000_000,
      usage_alert_usd: l.usageAlertMicros == null ? null : l.usageAlertMicros / 1_000_000,
      period_spend_usd: l.periodSpendMicros / 1_000_000,
      period_start: l.periodStart,
      my_limit_usd: mine?.usageLimitMicros == null ? null : mine.usageLimitMicros / 1_000_000,
      my_period_spend_usd: mine == null ? null : mine.periodSpendMicros / 1_000_000,
    });
  })

  .put('/limits', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    const body = z.object({
      // 0 is REFUSED, not merely discouraged: a 0 hard limit made every mutating
      // request 402 forever while the threshold emails were skipped (that loop is
      // gated on limit > 0), so the org was bricked with no explanation anywhere.
      // null clears the limit. Mirrors /user-limits/:userId, which already did this.
      // Enforced here so the caller gets a 400; setUsageLimits also throws, which
      // onError would otherwise render as a 500 for a caller error.
      usage_limit_usd: z.number().positive().max(MAX_LIMIT_USD).nullable().optional(),
      usage_alert_usd: z.number().nonnegative().max(MAX_LIMIT_USD).nullable().optional(),
    }).parse(await c.req.json());
    // `undefined` means "leave unchanged"; `null` means "clear". The unchanged
    // field is read from the row UNDER the lock below: read before it, a
    // limit-only PUT racing an alert-only PUT wrote the other field back from a
    // stale copy and one of the two changes vanished (reproduced 40/40).
    const cur = await getUsageLimits(auth.orgId);
    const resolveLimits = (stored: { limit: number | null; alert: number | null }) => {
      const limitMicros = body.usage_limit_usd === undefined
        ? stored.limit
        : (body.usage_limit_usd === null ? null : Math.round(body.usage_limit_usd * 1_000_000));
      let alertMicros = body.usage_alert_usd === undefined
        ? stored.alert
        : (body.usage_alert_usd === null ? null : Math.round(body.usage_alert_usd * 1_000_000));
      // The soft alert has to sit BELOW the hard limit or it is dead config: the
      // spend gate 402s every spend-increasing request once spend reaches the hard
      // limit, so spend can never climb to an alert at or above it and the one
      // informational alert email never fires. (The 50/80/90/100%-of-limit
      // threshold emails are a separate mechanism and still fire — this is only
      // about the soft alert.) A cleared limit (null) means no limit, so there is
      // no invariant to hold.
      let alertClamped = false;
      if (limitMicros != null && alertMicros != null && alertMicros >= limitMicros) {
        if (body.usage_alert_usd !== undefined) {
          // The caller named this alert in THIS request: refuse, rather than
          // accept a value that can never do anything and say nothing about it.
          return { error: 
            `usage_alert_usd ($${(alertMicros / 1_000_000).toFixed(2)}) must be below usage_limit_usd ` +
            `($${(limitMicros / 1_000_000).toFixed(2)}) — spend-increasing requests are blocked at the hard ` +
            'limit, so an alert at or above it can never fire' };
        }
        // The caller changed only the limit; the offending alert is the STORED one
        // they never mentioned (a limit moved either way can leave it stranded).
        // Failing the limit change over it would block the more important edit, so
        // clamp instead. 90% of the new limit is the highest
        // of the existing 50/80/90/100% threshold steps that is still strictly
        // below the limit, so the alert keeps firing ahead of the block and lands
        // where the customer already gets a warning.
        alertMicros = Math.floor(limitMicros * 0.9);
        alertClamped = true;
      }
      return { limitMicros, alertMicros, alertClamped };
    };
    // Per-member caps are allocated against this org cap. Don't let the org cap
    // drop below what's already handed out — that would silently violate the
    // Σ(member caps) ≤ org cap invariant the per-user endpoint enforces.
    // Same advisory lock the per-member endpoint takes, so lowering the org cap
    // and allocating against it are mutually exclusive rather than interleaved.
    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'spend-caps:' + auth.orgId}))`);
      const [row] = await tx.execute(sql`
        SELECT usage_limit_micros, usage_alert_micros FROM credit_accounts WHERE org_id = ${auth.orgId}
      `) as any[];
      const r = resolveLimits({
        // A stored 0 means "no limit" (effectiveHardLimit), inlined like below.
        limit: Number(row?.usage_limit_micros) > 0 ? Number(row.usage_limit_micros) : null,
        alert: row?.usage_alert_micros == null ? null : Number(row.usage_alert_micros),
      });
      if ('error' in r) return { error: r.error as string };
      if (r.limitMicros != null) {
        const allocated = await sumUserLimitMicros(auth.orgId, tx as any);
        if (allocated > r.limitMicros) {
          return { error: `org limit below allocated per-member caps — $${(allocated / 1_000_000).toFixed(2)} is already allocated; raise members' caps down first` };
        }
      }
      await setUsageLimits(auth.orgId, r.limitMicros, r.alertMicros, tx as any);
      return r;
    });
    if ('error' in outcome) return err(c, 400, 'bad_request', String(outcome.error));
    const { limitMicros, alertMicros, alertClamped } = outcome;

    // Refresh the gate outside the transaction, for the same reason as above.
    await refreshOrgOverLimit(auth.orgId);
    // Named action: "who changed this org's spend limit, and to what" is a
    // question the money trail has to answer by action, not by grepping
    // unaudited_mutation rows for a path.
    void audit(c, 'billing.spend_limit_updated', {
      resourceType: 'org', resourceId: auth.orgId,
      metadata: {
        usage_limit_usd: limitMicros == null ? null : limitMicros / 1_000_000,
        usage_alert_usd: alertMicros == null ? null : alertMicros / 1_000_000,
        usage_alert_clamped: alertClamped,
      },
    });
    // Echo what was PERSISTED, not what was asked for, and flag the clamp — a
    // caller that lowered its limit has to be able to see that its stored alert
    // moved.
    return c.json({
      usage_limit_usd: limitMicros == null ? null : limitMicros / 1_000_000,
      usage_alert_usd: alertMicros == null ? null : alertMicros / 1_000_000,
      usage_alert_clamped: alertClamped,
      period_spend_usd: cur.periodSpendMicros / 1_000_000,
      period_start: cur.periodStart,
    });
  })

  // ── Per-user spend caps ────────────────────────────────────────────────────
  // Owner/admin only. A member's monthly hard cap; over it their spend-increasing
  // calls 402 (server.ts gate via userSpendLimits.isUserOverLimit). Caps are
  // validated so their sum can't exceed the org's usage_limit.

  // List every member with their cap + this-period spend, plus the org cap and
  // how much of it is already allocated (for the allocation UI / validation).
  .get('/user-limits', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    const org = await getUsageLimits(auth.orgId);
    const members = (await db.execute(sql`
      SELECT m.user_id, m.role, u.name, u.email
        FROM bauth_member m JOIN bauth_user u ON u.id = m.user_id
       WHERE m.organization_id = ${auth.orgId}
       ORDER BY u.email
    `)) as any[];
    // ONE grouped cap read + ONE grouped spend aggregate. This was an unbounded
    // Promise.all doing two queries per member, so a 200-member org fired 401
    // queries and 200 concurrent month-to-date aggregates over billing_events on
    // every panel open and after every single cap save.
    const { byUser } = await getUserLimitsBulk(auth.orgId);
    const rows = members.map((m: any) => {
      const ul = byUser.get(m.user_id);
      return {
        user_id: m.user_id,
        name: m.name ?? null,
        email: m.email ?? null,
        role: m.role,
        limit_usd: ul?.usageLimitMicros == null ? null : ul.usageLimitMicros / 1_000_000,
        period_spend_usd: (ul?.periodSpendMicros ?? 0) / 1_000_000,
      };
    });
    const allocatedMicros = rows.reduce((s, r) => s + (r.limit_usd == null ? 0 : Math.round(r.limit_usd * 1_000_000)), 0);
    return c.json({
      org_limit_usd: org.usageLimitMicros == null ? null : org.usageLimitMicros / 1_000_000,
      total_allocated_usd: allocatedMicros / 1_000_000,
      members: rows,
    });
  })

  // Set/clear one member's cap. body { limit_usd: number | null }. Validates the
  // allocation against the org cap before writing.
  .put('/user-limits/:userId', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    const targetUserId = c.req.param('userId');
    // limit_usd: a positive dollar cap, or null to clear. Reject 0 (a 0 cap would
    // block the user forever with no signal — use null to remove a cap) and bound
    // the max so a typo can't store a value that overflows the bigint column.
    const body = z.object({ limit_usd: z.number().positive().max(MAX_LIMIT_USD).nullable() }).parse(await c.req.json());
    const newMicros = body.limit_usd == null ? null : Math.round(body.limit_usd * 1_000_000);

    // Target must be a member of this org. Capture their role: owners aren't
    // capped (they manage billing), so refuse to set a cap on one — matches the
    // UI, and prevents an owner accidentally 402-ing themselves.
    const [m] = (await db.execute(sql`
      SELECT role FROM bauth_member WHERE organization_id = ${auth.orgId} AND user_id = ${targetUserId} LIMIT 1
    `)) as any[];
    if (!m) return err(c, 404, 'not_found', 'not a member of this org');
    if (newMicros != null && m.role === 'owner') return err(c, 400, 'bad_request', 'owners cannot be capped');

    // Validation: the sum of per-member caps must not exceed the org's hard cap.
    // Only meaningful when an org cap is set; an unlimited org allows any caps.
    //
    // Check and write share ONE transaction under an advisory lock keyed on the
    // org. Read-then-write on separate connections let two concurrent PUTs each
    // observe the same pre-existing allocation, each conclude there was room,
    // and both commit — landing a Σ above the org cap (measured: two $30 caps
    // both accepted against a $50 org limit). The same lock key is taken by
    // PUT /limits, so lowering the org cap cannot interleave with allocating
    // against it either.
    const conflict = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'spend-caps:' + auth.orgId}))`);
      if (newMicros != null) {
        // Read on the TRANSACTION, never the outer pool. A query issued on the
        // outer handle from inside this transaction makes one request hold two
        // pooled connections while its peers queue on the advisory lock still
        // holding theirs — a burst of same-org writes can then exhaust the pool
        // and stall every DB-backed request until statement timeouts fire.
        // A stored 0 means "no limit" (see effectiveHardLimit); inlined rather
        // than imported so this route does not gain a new module dependency.
        const rows = (await tx.execute(sql`
          SELECT usage_limit_micros FROM credit_accounts WHERE org_id = ${auth.orgId} LIMIT 1
        `)) as any[];
        const rawLimit = rows[0]?.usage_limit_micros == null ? null : Number(rows[0].usage_limit_micros);
        const orgLimit = rawLimit != null && Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : null;
        if (orgLimit != null) {
          const others = await sumOtherUserLimitMicros(auth.orgId, targetUserId, tx as any);
          if (others + newMicros > orgLimit) {
            const remaining = Math.max(0, orgLimit - others);
            return `exceeds org cap — $${(remaining / 1_000_000).toFixed(2)} of the org's $${(orgLimit / 1_000_000).toFixed(2)} limit is left to allocate`;
          }
        }
      }
      await setUserLimit(auth.orgId, targetUserId, newMicros, tx as any);
      return null;
    });
    if (conflict) return err(c, 400, 'bad_request', conflict);
    // Cache refresh AFTER the transaction has committed and released both the
    // connection and the advisory lock.
    await refreshUserOverLimit(auth.orgId, targetUserId, newMicros);
    const ul = await getUserLimit(auth.orgId, targetUserId);
    void audit(c, 'billing.member_cap_updated', {
      resourceType: 'user', resourceId: targetUserId,
      metadata: { limit_usd: newMicros == null ? null : newMicros / 1_000_000 },
    });
    return c.json({
      user_id: targetUserId,
      limit_usd: ul.usageLimitMicros == null ? null : ul.usageLimitMicros / 1_000_000,
      period_spend_usd: ul.periodSpendMicros / 1_000_000,
    });
  })

  // ── Promotions ──────────────────────────────────────────────────────────
  // Redeem a promo code for FIXED wallet credit, once per org. Owner/admin only
  // (this mutates org billing). Gated on flags.promotions. Every failure that
  // concerns the CODE returns one uniform error so a probe cannot enumerate live
  // codes; only a system-side problem (billing not ready) differs.
  .post('/promotions/redeem', async (c) => {
    const auth = c.get('auth');
    if (!cfgBool(K.PROMOTIONS)) return err(c, 404, 'not_found', 'not found');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only — members cannot redeem promo codes');
    // Anti-enumeration throttle: per-org AND per-IP, ~5/min each. A genuine user
    // redeems once; a scanner trips this fast. (In-memory per process; that is
    // fine for a throttle, it is not a hard security boundary.)
    // clientIp, NOT a raw x-forwarded-for read: the raw header is fully
    // attacker-controlled, so rotating it reset this bucket every request and
    // the throttle may as well not have existed. clientIp trusts a forwarded
    // hop only from a known proxy layer (rateLimit.ts). A caller with many real
    // addresses still rotates it, which is why the actual farming defence is
    // the (promotion, user) unique, not this.
    const ip = rateIpKey(clientIp(c.req.raw.headers)) || 'noip';
    if (!rateAllow(`promo:org:${auth.orgId}`, 5 / 60, 5) || !rateAllow(`promo:ip:${ip}`, 5 / 60, 5)) {
      return err(c, 429, 'rate_limited', 'too many attempts — try again shortly');
    }
    const body = z.object({ code: z.string().trim().min(1).max(64) }).safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return err(c, 400, 'bad_request', 'a code is required');

    const { redeemPromotion, PromotionUnavailableError, PromotionRefusedError, BillingNotReadyError } = await import('../promotions');
    // A PERSON redeems: the one-per-person guards key on the user and their
    // verified mailbox. A credential with no user behind it (an old org API key)
    // would redeem with actor NULL, which those uniques do not bind, so one
    // person could farm a code across every org they create. Platform admins
    // keep the system path.
    if (auth.role !== 'admin' && !auth.userId) {
      return err(c, 403, 'sign_in_required', new PromotionRefusedError('sign_in_required').message);
    }
    try {
      const res = await redeemPromotion({ code: body.data.code, orgId: auth.orgId, actorUserId: auth.userId ?? null });
      // Re-read the org's tier on the way out. A claimer who never deposited is a
      // free org, whatever tier it held before t1 needed a deposit (reclaim lowers it).
      void import('../tierUpgrade').then((m) => m.maybeEvaluateOrg(auth.orgId)).catch(() => {});
      void audit(c, 'promotion.redeemed', {
        resourceType: 'promotion', resourceId: res.promotionCode,
        metadata: { code: res.promotionCode, campaign: res.campaignName, credit_usd: res.creditMicros / 1_000_000,
                    expires_at: res.expiresAt?.toISOString() ?? null },
      });
      return c.json({
        ok: true,
        credit_usd: res.creditMicros / 1_000_000,
        balance_usd: res.balanceMicros / 1_000_000,
        campaign_name: res.campaignName,
        expires_at: res.expiresAt?.toISOString() ?? null,
      });
    } catch (e: any) {
      if (e instanceof BillingNotReadyError) return err(c, 503, 'billing_not_ready', e.message);
      if (e instanceof PromotionRefusedError) {
        const status = e.code === 'busy' ? 429
          : (e.code === 'email_unverified' || e.code === 'email_not_eligible' || e.code === 'sign_in_required') ? 403 : 409;
        return err(c, status, e.code, e.message);
      }
      if (e instanceof PromotionUnavailableError) return err(c, 400, 'promotion_unavailable', e.message);
      throw e;
    }
  })

  // Has the caller already claimed this printed offer (promotions.ts
  // promotionClaimStatus)? The claim page asks before it draws the Claim button.
  // Public codes only: any other code is the preview's 404, so this finds
  // nothing the signed-out preview does not already show. Any member may ask:
  // it reads only their own org, user and mailbox.
  .get('/promotions/:code/claim-status', async (c) => {
    const auth = c.get('auth');
    if (!cfgBool(K.PROMOTIONS)) return err(c, 404, 'not_found', 'not found');
    const { promotionClaimStatus } = await import('../promotions');
    const s = await promotionClaimStatus({ code: c.req.param('code'), orgId: auth.orgId, userId: auth.userId ?? null });
    if (!s) return err(c, 404, 'not_found', 'not found');
    c.header('cache-control', 'no-store');
    return c.json(s);
  })

  .get('/promotions/redemptions', async (c) => {
    const auth = c.get('auth');
    const { listOrgRedemptions } = await import('../promotions');
    return c.json({ redemptions: await listOrgRedemptions(auth.orgId) });
  })

  // Metered-usage roll-up (moved from server.ts to consolidate /v1/billing).
  // Admin returns all-org with ?org_id=...; otherwise scoped to caller's org.
  // Volume metering. Separate from /usage because volumes keep their own
  // interval ledger and never write usage_events, and because metered and
  // debited must stay two numbers: while the meter runs with enforcement off,
  // debited is 0 and a single "cost" would hide that.
  .get('/volume-usage', async (c) => {
    const auth = c.get('auth');
    const orgId = auth.role === 'admin' && c.req.query('org_id') ? c.req.query('org_id')! : auth.orgId;
    const sinceMs = finiteInt(c.req.query('since_ms'), { ...sinceBounds(), fallback: undefined });
    const untilMs = finiteInt(c.req.query('until_ms'), { ...sinceBounds(), fallback: undefined });
    const limit = finiteInt(c.req.query('limit'), { min: 1, max: 1000, fallback: undefined });
    return c.json(await getVolumeUsage(orgId, { sinceMs, untilMs, limit }));
  })
  .get('/usage', async (c) => {
    const auth = c.get('auth');
    const series = c.req.query('series');
    // `?since_ms=9999999999999999` used to reach `new Date(ms).toISOString()` and
    // throw `RangeError: Invalid time value` → 500. Clamped to [0, now].
    // And not older than 93 days for ?series=hour, 400 days otherwise: since_ms=1
    // read an org's whole usage history (hourly: one point per hour of it).
    // Clamped silently; 0 and absent still mean the reader's default window.
    // The dashboard asks for at most 30 days.
    const sinceRaw = finiteInt(c.req.query('since_ms'), { ...sinceBounds(), fallback: undefined });
    const sinceFloor = Date.now() - (series === 'hour' ? 93 : 400) * 86_400_000;
    const since = sinceRaw ? Math.max(sinceRaw, sinceFloor) : sinceRaw;
    const orgId = auth.role === 'admin' && c.req.query('org_id') ? c.req.query('org_id')! : auth.orgId;
    if (series === 'hour' || series === 'day') {
      return c.json(await getOrgUsageSeries(orgId, since, series, usageReadDb()));
    }
    if (c.req.query('group') === 'sandbox') {
      const limit = finiteInt(c.req.query('limit'), { min: 1, max: 1000, fallback: undefined });
      return c.json(await getOrgUsageBySandbox(orgId, since, limit, usageReadDb()));
    }
    // The roll-up reads this region's database. Money settled in another region
    // is only in the global period rows, so it is added as its own line rather
    // than dropped (see otherRegionsUsageMicros for what it can and cannot cover).
    // Whole settled hours from the hourly rollup, edges raw (getOrgUsageFromRollup).
    const usage = await getOrgUsageFromRollup(orgId, since, usageReadDb());
    usage.sandboxes_created = await countSandboxesCreated(orgId, Date.parse(usage.since), usageReadDb());
    // On this route's own client like every other read here: it is an exact
    // month-to-date aggregate per period, seconds of IO for a heavy org.
    const other = await otherRegionsUsageMicros(orgId, Date.parse(usage.since), usageReadDb());
    if (other > 0) {
      usage.by_event['other_regions/-'] = { units: 0, micros: other, rows: 0 };
      usage.total_micros += other;
      usage.total_usd = usage.total_micros / 1_000_000;
    }
    return c.json(usage);
  })

  // GET /v1/billing/events?event_type=&limit=&cursor=
  //
  // This org's charges, oldest first, one row per settlement, so a consumer
  // that re-bills its own customers (an org fronting many users) reads every
  // charge exactly once: it stores the `cursor` of the last event it processed
  // and resumes from it. `next_cursor` is null at the end of what is available.
  // Events younger than two minutes are held back: a settlement stamps `ts`
  // inside its transaction, so a later-committing one could otherwise appear
  // behind a cursor that has already passed it.
  .get('/events', async (c) => {
    const auth = c.get('auth');
    const eventType = c.req.query('event_type');
    if (eventType !== undefined && !/^[a-z_.]{1,64}$/.test(eventType)) {
      return err(c, 400, 'invalid_event_type', 'event_type must be an event type such as sandbox.residential_proxy');
    }
    const limit = finiteInt(c.req.query('limit'), { min: 1, max: 500, fallback: 100 })!;
    const { decodeEventCursor, listBillingEvents } = await import('../billingEvents');
    const raw = c.req.query('cursor');
    const after = raw ? decodeEventCursor(raw) : null;
    if (raw && !after) return err(c, 400, 'invalid_cursor', 'cursor is not one this endpoint returned');
    // include=app: each event names the app its sandbox is a VM of.
    // include=browser: each event names the browser its sandbox runs. Browser profile accounts
    // (limits.org_overrides[org].browserAccounts); refused without the grant.
    const include = (c.req.queries('include') ?? []).flatMap((s) => s.split(','));
    if (include.some((s) => s !== 'app' && s !== 'browser')) return err(c, 400, 'bad_request', 'include takes app, browser');
    const browser = include.includes('browser');
    if (browser && !browserAccountsEnabled(auth.orgId, auth.role === 'admin')) {
      return err(c, 403, 'browser_accounts_not_enabled', 'include=browser is not enabled for this organization');
    }
    return c.json(await listBillingEvents(auth.orgId, { eventType, limit, after, browser, app: include.includes('app') }));
  })

  // ── Automatic tier upgrades ─────────────────────────────────────────────
  // Current tier, limits, and (when flags.tier_auto_upgrade is on and the org
  // is auto-managed) the ladder + what's missing for the next rung. Owner/admin
  // only — this surfaces the org's payment/verification signals, same posture
  // as every other billing read here. getTierStatus is flag-safe on its own
  // (enabled:false ⇒ currentTier + limits only); no separate gate needed.
  .get('/tier', async (c) => {
    const auth = c.get('auth');
    if (!canManageBilling(auth)) return err(c, 403, 'forbidden', 'owner/admin only');
    return c.json(await getTierStatus(auth.orgId));
  });
