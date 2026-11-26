// The referral program: a link brings a new user, the new user's payments earn
// the referrer a commission, and the referrer is paid out by request.
//
//   link     platinum.dev/?r=CODE or /r/CODE. The web proxy (apps/web/proxy.ts)
//            sets the first-party cookie pt_ref=CODE (first touch wins) and the
//            dashboard also sends the code as `ref` with the sign-up request.
//   signup   attributeSignup(), from better-auth's user.create.after hook: the
//            cookie, else the body field, names the referrer. One row per NEW
//            user, never updated. Self-referral (the same user, or the same
//            mailbox under Gmail's dot and +tag folding) stays unattributed. It
//            never throws and the hook does not wait for it, so a referral can
//            never block or slow a signup.
//   earn     accrueReferralEarnings(orgId): one referral_earnings row per cash
//            row of the referred org's credit_ledger (unique on the source row).
//            Cash = purchase and topup rows with cash_delta_cents > 0; never a
//            trial, grant or promotion row. A refund or chargeback that names a
//            payment reverses that payment's commission in proportion; a won
//            dispute or a failed refund puts it back the same way. Called after
//            each cash write commits AND by the reconcile sweep, so nothing is
//            missed and the unique key means nothing is counted twice.
//   hold     an earning is pending for referrals.hold_days, then available.
//   payout   requestPayout(): the whole available balance, one open request at
//            a time. Credits are granted at once (a 'grant' ledger row,
//            description 'Referral credit'); PayPal and bank wait for an operator.
//
// Every number is a config key (config.ts referrals.*). Money is integer: cash
// in cents, earnings in micro-dollars. 1 cent = 10,000 µ$, so a commission of
// `bp` basis points on `c` cents is exactly c × bp µ$ — no rounding at all.
//
// All tables are GLOBAL (db/ownership.ts) and every write goes through dbGlobal.

import { createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from './db/client';
import { dbGlobal } from './db/global';
import { cfgBool, cfgNumber, cfgString, K } from './config';
// Namespace imports for the two modules other suites mock with partial objects:
// a missing named export would fail this file's import, a namespace member is
// only read when called.
import * as credits from './credits';
import * as stripe from './stripe';
import { auditRaw } from './audit';
import { sendEmail, appBaseUrl, type SendArgs, type SendResult } from './email/client';
import { publicAppOrigin } from './publicUrl';

// ── codes ─────────────────────────────────────────────────────────────────

/** 31 characters: digits and lowercase letters without 0, 1, i, l, o (nothing a reader can confuse). */
export const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
/** 31^8 ≈ 8.5e11 codes: a scan at the hit endpoint's rate limit would take millennia to find one. */
export const CODE_LENGTH = 8;
/** What a link may carry, after lowercasing. Wider than what we generate, so a future vanity code still parses. */
export const CODE_RE = /^[a-z0-9]{6,16}$/;
/** The cookie the web proxy sets (apps/web/lib/referral.ts REF_COOKIE). */
export const REF_COOKIE = 'pt_ref';

/**
 * A fresh code: CODE_LENGTH characters drawn uniformly from CODE_ALPHABET. Bytes
 * at or above 248 (8 × 31) are thrown away, so every character is exactly 1/31.
 */
export function generateReferralCode(random: (n: number) => Uint8Array = (n) => randomBytes(n)): string {
  let out = '';
  while (out.length < CODE_LENGTH) {
    for (const b of random(16)) {
      if (b >= 248) continue;
      out += CODE_ALPHABET[b % 31];
      if (out.length === CODE_LENGTH) break;
    }
  }
  return out;
}

/** The code a link or cookie carries, lowercased; null when it is not a code at all. Case-insensitive by construction. */
export function normalizeReferralCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  return CODE_RE.test(s) ? s : null;
}

/**
 * pt_ref out of a Cookie header, normalized; null when absent, malformed, or
 * when the header carries pt_ref more than once with different values.
 *
 * Why the last: pt_ref is Domain=.platinum.dev, and so is every sandbox preview
 * (*.sbx.platinum.dev), whose page is tenant code. A preview can set its own
 * `pt_ref=<its code>; Domain=platinum.dev; Path=/api/auth` (document.cookie can
 * add one beside the HttpOnly original, it just cannot replace it), the browser
 * sends the narrower Path first, and the first copy used to win: the tenant was
 * paid the referral of whoever really brought the user. Two copies that
 * disagree name nobody, and the sign-up falls back to the body's `ref` (the
 * dashboard's localStorage, which no other host can write).
 */
export function refFromCookieHeader(cookie: string | null | undefined): string | null {
  if (!cookie) return null;
  let found: string | null | undefined;
  for (const part of cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== REF_COOKIE) continue;
    let v = part.slice(eq + 1).trim();
    try { v = decodeURIComponent(v); } catch { /* keep the raw value; it fails the shape check */ }
    const code = normalizeReferralCode(v);
    if (found === undefined) found = code;
    else if (found !== code) return null;
  }
  return found ?? null;
}

/** Two addresses are one mailbox when Gmail would deliver both to the same inbox (credits.ts mailboxHash). */
export function sameMailbox(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || !a.includes('@') || !b.includes('@')) return false;
  return credits.mailboxHash(a) === credits.mailboxHash(b);
}

/**
 * What a referrer sees of the people they brought: the first letter of the
 * mailbox, the first letter of the domain and the top-level domain.
 * alice@gmail.com → a•••@g•••.com. Nothing else of the address leaves the server.
 */
export function maskEmail(email: string | null | undefined): string {
  const e = String(email ?? '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1 || at === e.length - 1) return '•••';
  const local = e.slice(0, at);
  const domain = e.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const tld = dot > 0 && dot < domain.length - 1 ? domain.slice(dot + 1) : '';
  return `${local[0]}•••@${domain[0]}•••${tld ? `.${tld}` : ''}`;
}

// ── money math (pure) ─────────────────────────────────────────────────────

export const MICROS_PER_CENT = 10_000;
export const MICROS_PER_USD = 1_000_000;

/** A percentage as integer basis points, clamped to [0, 10000]. 10 → 1000. */
export function rateBp(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  return Math.min(10_000, Math.max(0, Math.round(pct * 100)));
}

/** The commission on `cashCents` at `bp` basis points, in µ$. Exact: cents × bp. */
export function commissionMicros(cashCents: number, bp: number): number {
  if (!Number.isSafeInteger(cashCents) || !Number.isSafeInteger(bp)) throw new Error(`commissionMicros: integers only (cash=${cashCents}, bp=${bp})`);
  if (cashCents <= 0 || bp <= 0) return 0;
  return cashCents * bp;
}

export const usdToMicros = (usd: number): number => (Number.isFinite(usd) && usd > 0 ? Math.round(usd * MICROS_PER_USD) : 0);

/** What may still be earned under the cap after `netMicros` (never negative). */
export function capHeadroomMicros(capMicros: number, netMicros: number): number {
  return Math.max(0, capMicros - Math.max(0, netMicros));
}

/** A commission clipped to the cap's headroom. */
export function cappedCommission(fullMicros: number, capMicros: number, netMicros: number): { amount: number; capped: boolean } {
  const head = capHeadroomMicros(capMicros, netMicros);
  const amount = Math.min(fullMicros, head);
  return { amount, capped: amount < fullMicros };
}

/**
 * The end of the earning window: `months` calendar months after signup, in UTC.
 * Jan 31 + 1 month is Feb 28 (or 29): the day is clamped to the month's last.
 */
export function windowEndsAt(signupAt: Date, months: number): Date {
  const m = Math.max(0, Math.floor(months));
  const y = signupAt.getUTCFullYear();
  const mo = signupAt.getUTCMonth() + m;
  const lastDay = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  const day = Math.min(signupAt.getUTCDate(), lastDay);
  return new Date(Date.UTC(y, mo, day, signupAt.getUTCHours(), signupAt.getUTCMinutes(), signupAt.getUTCSeconds(), signupAt.getUTCMilliseconds()));
}

/** Did a payment at `at` land inside the window? The end is exclusive. */
export function inWindow(at: Date, signupAt: Date, months: number): boolean {
  return at.getTime() >= signupAt.getTime() && at.getTime() < windowEndsAt(signupAt, months).getTime();
}

/**
 * The signed earning for a refund, chargeback, failed-refund return or won
 * dispute against one payment, in proportion to what that payment earned.
 *
 * `cumBeforeCents` is the net cash already adjusted against the payment (≤ 0
 * after refunds), `deltaCents` this row's cash. The reversal is the change in
 * floor(refunded × commission / paid) as the refunded share moves, so any split
 * of a full refund reverses exactly the whole commission, never a µ$ more, and
 * the refunded share is clamped to [0, paid].
 */
export function adjustmentMicros(a: { paymentCents: number; commissionMicros: number; cumBeforeCents: number; deltaCents: number }): number {
  const { paymentCents: p, commissionMicros: c } = a;
  if (!(p > 0) || !(c > 0)) return 0;
  const clamp = (refunded: number) => Math.min(p, Math.max(0, refunded));
  const before = clamp(-a.cumBeforeCents);
  const after = clamp(-(a.cumBeforeCents + a.deltaCents));
  // BigInt: cents × µ$ can pass 2^53 for a large payment.
  const share = (refunded: number) => Number((BigInt(refunded) * BigInt(c)) / BigInt(p));
  const delta = share(before) - share(after);
  return delta === 0 ? 0 : delta;   // never -0
}

export type EarningState = 'pending' | 'available' | 'in_payout' | 'paid' | 'rejected_self' | 'void';
export type PayoutState = 'requested' | 'paid' | 'rejected';
export type PayoutMethod = 'paypal' | 'bank' | 'credits';

/** Every legal move. Anything not listed is refused (assertMove). */
export const EARNING_MOVES: Readonly<Record<EarningState, readonly EarningState[]>> = {
  pending: ['available'],
  available: ['in_payout', 'paid'],
  in_payout: ['paid', 'available'],
  paid: [],
  rejected_self: [],
  void: [],
};
export const PAYOUT_MOVES: Readonly<Record<PayoutState, readonly PayoutState[]>> = {
  requested: ['paid', 'rejected'],
  paid: [],
  rejected: [],
};
export const canMoveEarning = (from: EarningState, to: EarningState): boolean => EARNING_MOVES[from]?.includes(to) ?? false;
export const canMovePayout = (from: PayoutState, to: PayoutState): boolean => PAYOUT_MOVES[from]?.includes(to) ?? false;

/** States whose amount counts toward what the referrer earned (and toward the cap). */
export const COUNTED_STATES: readonly EarningState[] = ['pending', 'available', 'in_payout', 'paid'];

export type ReferredStatus = 'signed_up' | 'paying' | 'capped' | 'window_ended';

/** What the Referrals screen says about one referred account. Capped wins, then the window, then paying. */
export function referredStatus(a: { paid: boolean; netMicros: number; capMicros: number; windowEnd: Date; now?: Date }): ReferredStatus {
  if (a.capMicros > 0 && a.netMicros >= a.capMicros) return 'capped';
  if ((a.now ?? new Date()).getTime() >= a.windowEnd.getTime()) return 'window_ended';
  return a.paid ? 'paying' : 'signed_up';
}

/** Why a payout request is refused, or null when it may go ahead. */
export function payoutRefusal(a: { availableMicros: number; minMicros: number; openRequest: boolean; method: PayoutMethod }):
  { code: 'payout_open' | 'below_minimum' | 'nothing_available'; message: string } | null {
  if (a.openRequest && a.method !== 'credits') return { code: 'payout_open', message: 'a payout request is already open; wait for it to be paid or rejected' };
  if (a.openRequest) return { code: 'payout_open', message: 'a payout request is already open: its earnings are reserved until it is paid or rejected' };
  if (a.availableMicros <= 0) return { code: 'nothing_available', message: 'there is no available balance to pay out' };
  if (a.availableMicros < a.minMicros) return { code: 'below_minimum', message: `the available balance is under the $${(a.minMicros / MICROS_PER_USD).toFixed(2)} minimum` };
  return null;
}

// ── config ────────────────────────────────────────────────────────────────

export interface ReferralTerms {
  enabled: boolean;
  commission_pct: number;
  window_months: number;
  cap_per_referral_usd: number;
  hold_days: number;
  min_payout_usd: number;
}

export function referralTerms(): ReferralTerms {
  return {
    enabled: cfgBool(K.REFERRALS_ENABLED),
    commission_pct: cfgNumber(K.REFERRAL_COMMISSION_PCT),
    window_months: cfgNumber(K.REFERRAL_WINDOW_MONTHS),
    cap_per_referral_usd: cfgNumber(K.REFERRAL_CAP_USD),
    hold_days: cfgNumber(K.REFERRAL_HOLD_DAYS),
    min_payout_usd: cfgNumber(K.REFERRAL_MIN_PAYOUT_USD),
  };
}

/** Where a PayPal or bank request is emailed: the config key, else the contact form's recipient. */
export function payoutNotifyEmail(): string {
  return cfgString(K.REFERRAL_PAYOUT_NOTIFY_EMAIL) || process.env.CONTACT_INBOX || 'hello@platinum.dev';
}

export function referralLinks(code: string): { query: string; short: string } {
  const origin = publicAppOrigin().replace(/\/+$/, '');
  return { query: `${origin}/?r=${code}`, short: `${origin}/r/${code}` };
}

// ── seams the tests replace ───────────────────────────────────────────────

export interface PaymentCard { fingerprint: string | null; customer: string | null }

export const referralHooks: {
  /** Every email this module sends goes through here (tests capture it). */
  sendEmail: (args: SendArgs) => Promise<SendResult>;
  /** The card and customer behind a payment, from Stripe; null when it cannot be told. */
  paymentCard: (externalRef: string | null) => Promise<PaymentCard | null>;
} = {
  sendEmail,
  paymentCard: stripePaymentCard,
};

/** Best effort, bounded: the charge's card fingerprint and the PaymentIntent's customer. */
async function stripePaymentCard(externalRef: string | null): Promise<PaymentCard | null> {
  if (!externalRef || !externalRef.startsWith('pi_') || !stripe.billingConfigured?.()) return null;
  try {
    const pi: any = await Promise.race([
      stripe.getStripe().paymentIntents.retrieve(externalRef, { expand: ['latest_charge'] }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('stripe lookup timed out')), 4000)),
    ]);
    const charge = typeof pi?.latest_charge === 'object' ? pi.latest_charge : null;
    const fp = charge?.payment_method_details?.card?.fingerprint;
    const customer = typeof pi?.customer === 'string' ? pi.customer : (pi?.customer?.id ?? null);
    return { fingerprint: typeof fp === 'string' ? fp : null, customer };
  } catch (e: any) {
    console.warn(`[referrals] card lookup for ${externalRef} failed: ${e?.message ?? e}`);
    return null;
  }
}

// ── hashing for fraud review ──────────────────────────────────────────────

const HASH_KEY = (): string => process.env.PT_BAUTH_SECRET || 'pt-referrals-dev-key';

/** A keyed hash, so a stored IP cannot be recovered by hashing the IPv4 space. */
export function reviewHash(kind: 'ip' | 'ua', value: string | null | undefined): string | null {
  if (!value) return null;
  return createHmac('sha256', HASH_KEY()).update(`pt-referral-${kind}:${value}`).digest('hex').slice(0, 32);
}

type Exec = { execute: (q: any) => Promise<any> };
const rows = async (h: Exec, q: any): Promise<any[]> => (await h.execute(q)) as any[];

// ── codes (DB) ────────────────────────────────────────────────────────────

/** The user's code, made on first call. Concurrent first calls agree on one code. */
export async function ensureReferralCode(userId: string): Promise<string> {
  const [have] = await rows(db, sql`SELECT code FROM referral_codes WHERE user_id = ${userId}`);
  if (have) return have.code;
  for (let i = 0; i < 8; i++) {
    const code = generateReferralCode();
    const ins = await rows(dbGlobal, sql`
      INSERT INTO referral_codes (user_id, code) VALUES (${userId}, ${code})
      ON CONFLICT DO NOTHING RETURNING code`);
    if (ins.length) return ins[0].code;
    // Lost a race for this user (their code now exists) or drew a taken code.
    const [now] = await rows(dbGlobal, sql`SELECT code FROM referral_codes WHERE user_id = ${userId}`);
    if (now) return now.code;
  }
  throw new Error('could not draw an unused referral code');
}

/** The owner of a code, or null. */
export async function codeOwner(code: string, handle: Exec = db): Promise<string | null> {
  const [r] = await rows(handle, sql`SELECT user_id FROM referral_codes WHERE code = ${code}`);
  return r?.user_id ?? null;
}

/** One landing on a referral link. Counts only for a code that exists; returns whether it counted. */
export async function recordHit(rawCode: unknown): Promise<boolean> {
  const code = normalizeReferralCode(rawCode);
  if (!code) return false;
  const r = await rows(dbGlobal, sql`
    INSERT INTO referral_hits (code, day, count)
    SELECT code, (now() AT TIME ZONE 'UTC')::date, 1 FROM referral_codes WHERE code = ${code}
    ON CONFLICT (code, day) DO UPDATE SET count = referral_hits.count + 1
    RETURNING count`);
  return r.length > 0;
}

// ── attribution at signup ─────────────────────────────────────────────────

export interface SignupContext {
  user: { id: string; email?: string | null };
  orgId: string;
  /** The raw Cookie header of the signup request (or OAuth callback). */
  cookie?: string | null;
  /** The `ref` field of the sign-up body: the dashboard's localStorage copy. */
  bodyRef?: unknown;
  ip?: string | null;
  userAgent?: string | null;
}

export type AttributionResult =
  | { attributed: true; referralId: string; referrerUserId: string; source: 'cookie' | 'body'; code: string }
  | { attributed: false; reason: 'disabled' | 'no_code' | 'unknown_code' | 'self' | 'self_email' | 'already' | 'error' };

/**
 * Attach a NEW user to the referrer their link names. Called once, from the
 * user.create hook, which fires for a new account only: a sign-in never gets
 * here, and the unique referred_user_id makes a second call a no-op. Never
 * throws; a failure is logged and the signup is untouched.
 */
export async function attributeSignup(s: SignupContext): Promise<AttributionResult> {
  try {
    if (!cfgBool(K.REFERRALS_ENABLED)) return { attributed: false, reason: 'disabled' };
    const candidates: { code: string; source: 'cookie' | 'body' }[] = [];
    const fromCookie = refFromCookieHeader(s.cookie);
    if (fromCookie) candidates.push({ code: fromCookie, source: 'cookie' });
    const fromBody = normalizeReferralCode(s.bodyRef);
    if (fromBody && fromBody !== fromCookie) candidates.push({ code: fromBody, source: 'body' });
    if (!candidates.length) return { attributed: false, reason: 'no_code' };

    // First touch: the cookie's code when it names a user, else the body's.
    let pick: { code: string; source: 'cookie' | 'body'; owner: string } | null = null;
    for (const c of candidates) {
      const owner = await codeOwner(c.code, dbGlobal);
      if (owner) { pick = { ...c, owner }; break; }
    }
    if (!pick) return { attributed: false, reason: 'unknown_code' };
    if (pick.owner === s.user.id) return { attributed: false, reason: 'self' };
    const [referrer] = await rows(dbGlobal, sql`SELECT email FROM bauth_user WHERE id = ${pick.owner}`);
    if (sameMailbox(referrer?.email, s.user.email)) return { attributed: false, reason: 'self_email' };

    const id = `ref_${ulid()}`;
    const ins = await rows(dbGlobal, sql`
      INSERT INTO referrals (id, referrer_user_id, referred_user_id, referred_org_id, code, source, signup_ip_hash, user_agent_hash)
      VALUES (${id}, ${pick.owner}, ${s.user.id}, ${s.orgId}, ${pick.code}, ${pick.source},
              ${reviewHash('ip', s.ip)}, ${reviewHash('ua', s.userAgent)})
      ON CONFLICT DO NOTHING RETURNING id`);
    if (!ins.length) return { attributed: false, reason: 'already' };
    void auditRaw({
      orgId: s.orgId, action: 'referral.attributed', resourceType: 'referral', resourceId: id,
      actorUserId: s.user.id, actorType: 'user', status: 'ok', source: 'web',
      metadata: { referrer_user_id: pick.owner, source: pick.source },
    });
    return { attributed: true, referralId: id, referrerUserId: pick.owner, source: pick.source, code: pick.code };
  } catch (e: any) {
    console.warn(`[referrals] attribution failed for user ${s.user?.id}: ${e?.message ?? e}`);
    return { attributed: false, reason: 'error' };
  }
}

// ── earnings ──────────────────────────────────────────────────────────────

const CASH_TYPES = sql`('purchase', 'topup', 'refund', 'dispute')`;
const ACCRUE_BATCH = 500;

interface LedgerRow {
  id: string; type: string; cash: number; created_at: Date; external_ref: string | null; metadata: Record<string, unknown>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The referrer's and the referred org's Stripe customers and saved cards, for the self-payment check. */
async function identities(tx: Exec, orgIds: string[]): Promise<{ customers: Set<string>; cards: Set<string> }> {
  const customers = new Set<string>();
  const cards = new Set<string>();
  if (!orgIds.length) return { customers, cards };
  const list = sql.join(orgIds.map((o) => sql`${o}`), sql`, `);
  for (const r of await rows(tx, sql`SELECT stripe_customer_id FROM billing_customers WHERE org_id IN (${list})`)) {
    if (r.stripe_customer_id) customers.add(r.stripe_customer_id);
  }
  for (const r of await rows(tx, sql`SELECT stripe_customer_id, fingerprint FROM billing_payment_methods WHERE org_id IN (${list})`)) {
    if (r.stripe_customer_id) customers.add(r.stripe_customer_id);
    if (r.fingerprint) cards.add(r.fingerprint);
  }
  return { customers, cards };
}

/** 'same_customer' | 'same_card' when the referred org paid with the referrer's own customer or card; else null. */
async function selfPayment(tx: Exec, referrerUserId: string, referredOrgId: string, row: LedgerRow, card: PaymentCard | null): Promise<string | null> {
  const mine = (await rows(tx, sql`SELECT organization_id FROM bauth_member WHERE user_id = ${referrerUserId}`))
    .map((r) => r.organization_id as string).filter((o) => o !== referredOrgId);
  if (!mine.length) return null;
  const referrer = await identities(tx, mine);
  const referred = await identities(tx, [referredOrgId]);
  if (card?.customer) referred.customers.add(card.customer);
  if (card?.fingerprint) referred.cards.add(card.fingerprint);
  const fp = str(row.metadata?.card_fingerprint);
  if (fp) referred.cards.add(fp);
  for (const c of referred.customers) if (referrer.customers.has(c)) return 'same_customer';
  for (const c of referred.cards) if (referrer.cards.has(c)) return 'same_card';
  return null;
}

/** The payment (purchase or top-up) a refund or dispute row is about, by the identity the clawback paths record. */
async function paymentFor(tx: Exec, orgId: string, row: LedgerRow): Promise<{ id: string; cash: number } | null> {
  const pi = str(row.metadata?.payment_intent);
  const cs = str(row.metadata?.checkout_session);
  const order = str(row.metadata?.order_id);
  const conds = [];
  if (pi) conds.push(sql`external_ref = ${pi}`, sql`metadata->>'payment_intent' = ${pi}`);
  if (cs) conds.push(sql`metadata->>'checkout_session' = ${cs}`);
  if (order) conds.push(sql`metadata->>'order_id' = ${order}`);
  if (!conds.length) return null;
  const [p] = await rows(tx, sql`
    SELECT id, cash_delta_cents FROM credit_ledger
     WHERE org_id = ${orgId} AND type IN ('purchase', 'topup') AND cash_delta_cents > 0
       AND (${sql.join(conds, sql` OR `)})
     ORDER BY created_at, id LIMIT 1`);
  return p ? { id: p.id, cash: Number(p.cash_delta_cents) } : null;
}

export interface AccrualResult { org: string; referred: boolean; written: number; earnedMicros: number }

/**
 * Write the earnings for every cash row of `orgId` that has none yet. Safe to
 * call any number of times from anywhere: one transaction per call, the
 * referral row locked FOR UPDATE so two callers take turns over the cap, and the
 * unique source_ledger_id so a replay writes nothing. Never throws.
 */
export async function accrueReferralEarnings(orgId: string): Promise<AccrualResult> {
  const out: AccrualResult = { org: orgId, referred: false, written: 0, earnedMicros: 0 };
  try {
    if (!cfgBool(K.REFERRALS_ENABLED)) return out;
    const [ref0] = await rows(db, sql`SELECT id FROM referrals WHERE referred_org_id = ${orgId}`);
    if (!ref0) return out;
    out.referred = true;

    // The Stripe lookups happen before the transaction: no network call while
    // the referral row is locked.
    const pending = await rows(dbGlobal, sql`
      SELECT l.id, l.external_ref FROM credit_ledger l
       WHERE l.org_id = ${orgId} AND l.type IN ('purchase', 'topup') AND l.cash_delta_cents > 0
         AND NOT EXISTS (SELECT 1 FROM referral_earnings e WHERE e.source_ledger_id = l.id)
       ORDER BY l.created_at, l.id LIMIT ${ACCRUE_BATCH}`);
    const cards = new Map<string, PaymentCard | null>();
    for (const p of pending) cards.set(p.id, await referralHooks.paymentCard(p.external_ref ?? null).catch(() => null));

    const bp = rateBp(cfgNumber(K.REFERRAL_COMMISSION_PCT));
    const months = cfgNumber(K.REFERRAL_WINDOW_MONTHS);
    const capMicros = usdToMicros(cfgNumber(K.REFERRAL_CAP_USD));

    await dbGlobal.transaction(async (tx) => {
      const [ref] = await rows(tx, sql`
        SELECT id, referrer_user_id, created_at FROM referrals WHERE referred_org_id = ${orgId} FOR UPDATE`);
      if (!ref) return;
      const signupAt = new Date(ref.created_at);
      const todo: LedgerRow[] = (await rows(tx, sql`
        SELECT l.id, l.type, l.cash_delta_cents, l.created_at, l.external_ref, l.metadata FROM credit_ledger l
         WHERE l.org_id = ${orgId} AND l.type IN ${CASH_TYPES}
           AND COALESCE(l.cash_delta_cents, 0) <> 0 AND l.created_at >= ${signupAt.toISOString()}::timestamptz
           AND NOT EXISTS (SELECT 1 FROM referral_earnings e WHERE e.source_ledger_id = l.id)
         ORDER BY l.created_at, l.id LIMIT ${ACCRUE_BATCH}`)).map((r) => ({
        id: r.id, type: r.type, cash: Number(r.cash_delta_cents), created_at: new Date(r.created_at),
        external_ref: r.external_ref ?? null, metadata: (r.metadata ?? {}) as Record<string, unknown>,
      }));
      if (!todo.length) return;
      const [sum] = await rows(tx, sql`
        SELECT COALESCE(SUM(amount_micros), 0)::bigint AS net FROM referral_earnings
         WHERE referral_id = ${ref.id} AND state IN ('pending', 'available', 'in_payout', 'paid')`);
      let net = Number(sum?.net ?? 0);

      const write = async (row: LedgerRow, e: {
        kind: 'commission' | 'reversal'; amount: number; state: EarningState; note: string | null;
        paymentId: string | null; holdFrom: Date; bp: number;
      }) => {
        const ins = await rows(tx, sql`
          INSERT INTO referral_earnings (id, referral_id, referrer_user_id, referred_org_id, source_ledger_id,
                                         payment_ledger_id, kind, cash_cents, rate_bp, amount_micros, state, note,
                                         source_at, hold_from, available_at)
          VALUES (${`re_${ulid()}`}, ${ref.id}, ${ref.referrer_user_id}, ${orgId}, ${row.id},
                  ${e.paymentId}, ${e.kind}, ${row.cash}, ${e.bp}, ${e.amount}, ${e.state}, ${e.note},
                  ${row.created_at.toISOString()}::timestamptz, ${e.holdFrom.toISOString()}::timestamptz, ${e.state === 'available' ? sql`now()` : null})
          ON CONFLICT (source_ledger_id) DO NOTHING RETURNING id`);
        if (ins.length) {
          out.written++;
          if ((COUNTED_STATES as readonly string[]).includes(e.state)) { net += e.amount; out.earnedMicros += e.amount; }
        }
      };

      for (const row of todo) {
        const isPayment = (row.type === 'purchase' || row.type === 'topup') && row.cash > 0;
        if (isPayment) {
          const base = { kind: 'commission' as const, paymentId: row.id, holdFrom: row.created_at, bp };
          if (!inWindow(row.created_at, signupAt, months)) {
            await write(row, { ...base, amount: 0, state: 'void', note: 'window_ended' });
            continue;
          }
          const full = commissionMicros(row.cash, bp);
          if (full <= 0) { await write(row, { ...base, amount: 0, state: 'void', note: 'zero_rate' }); continue; }
          const self = await selfPayment(tx, ref.referrer_user_id, orgId, row, cards.get(row.id) ?? null);
          if (self) { await write(row, { ...base, amount: full, state: 'rejected_self', note: self }); continue; }
          const { amount, capped } = cappedCommission(full, capMicros, net);
          if (amount <= 0) { await write(row, { ...base, amount: 0, state: 'void', note: 'capped' }); continue; }
          await write(row, { ...base, amount, state: 'pending', note: capped ? 'capped' : null });
          continue;
        }
        if (row.type === 'refund' || row.type === 'dispute') {
          const pay = await paymentFor(tx, orgId, row);
          const base = { kind: 'reversal' as const, paymentId: pay?.id ?? null, holdFrom: row.created_at, bp: 0 };
          if (!pay) { await write(row, { ...base, amount: 0, state: 'void', note: 'unmatched' }); continue; }
          const [pe] = await rows(tx, sql`
            SELECT amount_micros, state, hold_from, rate_bp FROM referral_earnings
             WHERE source_ledger_id = ${pay.id}`);
          const [adj] = await rows(tx, sql`
            SELECT COALESCE(SUM(cash_cents), 0)::bigint AS cum FROM referral_earnings
             WHERE payment_ledger_id = ${pay.id} AND kind = 'reversal'`);
          const earned = pe && (COUNTED_STATES as readonly string[]).includes(pe.state) ? Number(pe.amount_micros) : 0;
          const amount = adjustmentMicros({ paymentCents: pay.cash, commissionMicros: earned, cumBeforeCents: Number(adj?.cum ?? 0), deltaCents: row.cash });
          if (amount === 0) { await write(row, { ...base, amount: 0, state: 'void', note: earned ? 'rounding' : 'no_commission' }); continue; }
          // A reversal of a commission still on hold is held with it (they release
          // together and net out); against a released one it counts at once.
          const held = pe.state === 'pending';
          await write(row, {
            ...base, amount, bp: Number(pe.rate_bp ?? 0),
            state: held ? 'pending' : 'available', holdFrom: held ? new Date(pe.hold_from) : row.created_at,
            note: row.type === 'dispute' ? (row.cash < 0 ? 'chargeback' : 'chargeback_reversed') : (row.cash < 0 ? 'refund' : 'refund_returned'),
          });
          continue;
        }
        await write(row, { kind: 'reversal', amount: 0, state: 'void', note: 'not_cash', paymentId: null, holdFrom: row.created_at, bp: 0 });
      }
    });
    if (out.written) console.log(`[referrals] accrued org=${orgId} rows=${out.written} earned=${out.earnedMicros}µ$`);
  } catch (e: any) {
    console.warn(`[referrals] accrual failed org=${orgId}: ${e?.message ?? e}`);
  }
  return out;
}

/** Fire-and-forget form for the cash write paths (registered as referralHook's afterCashMoved): never awaited, never throws. */
export function accrueAfterCash(orgId: string | null | undefined): void {
  if (!orgId) return;
  void accrueReferralEarnings(orgId);
}

/** Pending → available once hold_days have passed since hold_from (the CURRENT hold_days). */
export async function releaseHeldEarnings(userId?: string): Promise<number> {
  const days = Math.max(0, cfgNumber(K.REFERRAL_HOLD_DAYS));
  const who = userId ? sql`AND referrer_user_id = ${userId}` : sql``;
  const r = await rows(dbGlobal, sql`
    UPDATE referral_earnings SET state = 'available', available_at = now()
     WHERE state = 'pending' AND hold_from <= now() - (${days}::float8 * interval '1 day') ${who}
    RETURNING id`);
  return r.length;
}

/** Referred orgs with a cash row that has no earning yet (the reconcile sweep's work list). */
export async function orgsNeedingAccrual(limit = 200): Promise<string[]> {
  const r = await rows(dbGlobal, sql`
    SELECT r.referred_org_id FROM referrals r
     WHERE EXISTS (
       SELECT 1 FROM credit_ledger l
        WHERE l.org_id = r.referred_org_id AND l.type IN ${CASH_TYPES}
          AND COALESCE(l.cash_delta_cents, 0) <> 0 AND l.created_at >= r.created_at
          AND NOT EXISTS (SELECT 1 FROM referral_earnings e WHERE e.source_ledger_id = l.id))
     LIMIT ${limit}`);
  return r.map((x) => x.referred_org_id as string);
}

/** One reconcile pass: release what is due, then accrue whatever a cash write missed. */
export async function reconcileReferrals(): Promise<{ released: number; orgs: number; written: number }> {
  const out = { released: 0, orgs: 0, written: 0 };
  if (!cfgBool(K.REFERRALS_ENABLED)) return out;
  out.released = await releaseHeldEarnings();
  for (const org of await orgsNeedingAccrual()) {
    const r = await accrueReferralEarnings(org);
    out.orgs++;
    out.written += r.written;
  }
  return out;
}

export const RECONCILE_EVERY_MS = 10 * 60_000;

/** The sweep, on the global leader only (server.ts). */
export function startReferralSweep(isLeader: () => boolean): void {
  let running = false;
  const t = setInterval(async () => {
    if (running || !isLeader()) return;
    running = true;
    try {
      const r = await reconcileReferrals();
      if (r.released || r.written) console.log(`[referrals] sweep released=${r.released} orgs=${r.orgs} written=${r.written}`);
    } catch (e: any) {
      console.warn(`[referrals] sweep failed: ${e?.message ?? e}`);
    } finally { running = false; }
  }, RECONCILE_EVERY_MS);
  t.unref?.();
}

// ── the Referrals screen ──────────────────────────────────────────────────

const n = (v: unknown): number => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

/** Everything GET /v1/referrals answers for one user. Only that user's rows are read. */
export async function referralSummary(userId: string) {
  const terms = referralTerms();
  await releaseHeldEarnings(userId).catch((e) => console.warn(`[referrals] release on read failed: ${e?.message ?? e}`));
  const code = terms.enabled ? await ensureReferralCode(userId) : (await rows(db, sql`SELECT code FROM referral_codes WHERE user_id = ${userId}`))[0]?.code ?? null;
  const capMicros = usdToMicros(terms.cap_per_referral_usd);

  const [landings] = code ? await rows(db, sql`
    SELECT COALESCE(SUM(count), 0)::int AS n FROM referral_hits
     WHERE code = ${code} AND day >= (now() AT TIME ZONE 'UTC')::date - 29`) : [{ n: 0 }];
  const [tot] = await rows(db, sql`
    SELECT COALESCE(SUM(amount_micros) FILTER (WHERE state IN ('pending', 'available', 'in_payout', 'paid')), 0)::bigint AS earned,
           COALESCE(SUM(amount_micros) FILTER (WHERE state = 'pending'), 0)::bigint AS pending,
           COALESCE(SUM(amount_micros) FILTER (WHERE state = 'available'), 0)::bigint AS available,
           COALESCE(SUM(amount_micros) FILTER (WHERE state = 'in_payout'), 0)::bigint AS in_payout,
           COALESCE(SUM(amount_micros) FILTER (WHERE state = 'paid'), 0)::bigint AS paid,
           COUNT(DISTINCT referral_id) FILTER (WHERE kind = 'commission' AND cash_cents > 0) AS paying
      FROM referral_earnings WHERE referrer_user_id = ${userId}`);
  const [cnt] = await rows(db, sql`SELECT COUNT(*)::int AS n FROM referrals WHERE referrer_user_id = ${userId}`);

  const referred = await rows(db, sql`
    SELECT r.id, r.created_at, u.email,
           COALESCE(SUM(e.amount_micros) FILTER (WHERE e.state IN ('pending', 'available', 'in_payout', 'paid')), 0)::bigint AS net,
           COUNT(e.id) FILTER (WHERE e.kind = 'commission' AND e.cash_cents > 0) AS payments
      FROM referrals r
      LEFT JOIN bauth_user u ON u.id = r.referred_user_id
      LEFT JOIN referral_earnings e ON e.referral_id = r.id
     WHERE r.referrer_user_id = ${userId}
     GROUP BY r.id, r.created_at, u.email
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT 200`);
  const payouts = await rows(db, sql`
    SELECT id, amount_micros, method, state, payout_email, target_org_id, reference, reject_reason, requested_at, decided_at
      FROM referral_payouts WHERE user_id = ${userId}
     ORDER BY requested_at DESC, id DESC LIMIT 50`);
  const open = payouts.find((p) => p.state === 'requested') ?? null;
  const available = n(tot?.available);
  const minMicros = usdToMicros(terms.min_payout_usd);

  return {
    enabled: terms.enabled,
    code,
    links: code && terms.enabled ? referralLinks(code) : null,
    terms: {
      commission_pct: terms.commission_pct, window_months: terms.window_months,
      cap_per_referral_usd: terms.cap_per_referral_usd, hold_days: terms.hold_days, min_payout_usd: terms.min_payout_usd,
    },
    stats: {
      landings_30d: n(landings?.n),
      signups: n(cnt?.n),
      paying: n(tot?.paying),
      earned_micros: n(tot?.earned),
      pending_micros: n(tot?.pending),
      available_micros: available,
      in_payout_micros: n(tot?.in_payout),
      paid_micros: n(tot?.paid),
    },
    referred: referred.map((r) => {
      const joined = new Date(r.created_at);
      const windowEnd = windowEndsAt(joined, terms.window_months);
      return {
        id: r.id,
        email: r.email ? maskEmail(r.email) : 'deleted account',
        joined_at: joined.toISOString(),
        window_ends_at: windowEnd.toISOString(),
        status: referredStatus({ paid: n(r.payments) > 0, netMicros: n(r.net), capMicros, windowEnd }),
        earned_micros: n(r.net),
      };
    }),
    payouts: payouts.map(presentPayout),
    open_payout_id: open?.id ?? null,
    can_request: payoutRefusal({ availableMicros: available, minMicros, openRequest: !!open, method: 'paypal' }) === null,
  };
}

export function presentPayout(p: any) {
  return {
    id: p.id,
    amount_micros: n(p.amount_micros),
    method: p.method as PayoutMethod,
    state: p.state as PayoutState,
    payout_email: p.payout_email ?? null,
    target_org_id: p.target_org_id ?? null,
    reference: p.reference ?? null,
    reject_reason: p.reject_reason ?? null,
    requested_at: p.requested_at ? new Date(p.requested_at).toISOString() : null,
    decided_at: p.decided_at ? new Date(p.decided_at).toISOString() : null,
  };
}

// ── payouts ───────────────────────────────────────────────────────────────

export interface PayoutRequest {
  userId: string;
  method: PayoutMethod;
  /** paypal: the PayPal address; bank: where we follow up. */
  email?: string | null;
  /** credits: the org to credit (the user must belong to it). */
  orgId?: string | null;
  /** A client retry key: the same key answers the same payout. */
  clientKey?: string | null;
}

export type PayoutOutcome =
  | { ok: true; replay: boolean; payout: ReturnType<typeof presentPayout>; earnings: number }
  | { ok: false; status: 400 | 403 | 409; code: string; message: string; available_micros?: number; min_micros?: number };

/**
 * Pay out the user's whole available balance. One transaction: an advisory lock
 * per user serializes this user's requests, the balance is summed from the
 * ledger rows it then moves (never from the client), and the partial unique
 * index on open requests refuses a second open one even if the lock were
 * bypassed. Credits are granted in the same transaction, keyed on the payout
 * id, so the payout row, the earnings move and the ledger row commit together.
 */
export async function requestPayout(req: PayoutRequest): Promise<PayoutOutcome> {
  const minMicros = usdToMicros(cfgNumber(K.REFERRAL_MIN_PAYOUT_USD));
  await releaseHeldEarnings(req.userId);
  if (req.method === 'credits') {
    const target = req.orgId ?? '';
    const [m] = await rows(dbGlobal, sql`
      SELECT 1 AS ok FROM bauth_member mb
       WHERE mb.user_id = ${req.userId} AND mb.organization_id = ${target}
         AND NOT EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = mb.organization_id)`);
    if (!m) return { ok: false, status: 400, code: 'invalid_org', message: 'credits go to an organization you belong to' };
  }
  try {
    return await dbGlobal.transaction(async (tx): Promise<PayoutOutcome> => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'referral-payout:' + req.userId}))`);
      if (req.clientKey) {
        const [prior] = await rows(tx, sql`SELECT * FROM referral_payouts WHERE user_id = ${req.userId} AND client_key = ${req.clientKey}`);
        if (prior) return { ok: true, replay: true, payout: presentPayout(prior), earnings: 0 };
      }
      const [open] = await rows(tx, sql`SELECT id FROM referral_payouts WHERE user_id = ${req.userId} AND state = 'requested'`);
      const avail = await rows(tx, sql`
        SELECT id, amount_micros FROM referral_earnings
         WHERE referrer_user_id = ${req.userId} AND state = 'available' FOR UPDATE`);
      const total = avail.reduce((s, r) => s + n(r.amount_micros), 0);
      const refusal = payoutRefusal({ availableMicros: total, minMicros, openRequest: !!open, method: req.method });
      if (refusal) {
        return { ok: false, status: refusal.code === 'payout_open' ? 409 : 400, code: refusal.code, message: refusal.message, available_micros: total, min_micros: minMicros };
      }
      const id = `rp_${ulid()}`;
      const toCredits = req.method === 'credits';
      const ids = sql.join(avail.map((r) => sql`${r.id}`), sql`, `);
      await tx.execute(sql`
        INSERT INTO referral_payouts (id, user_id, amount_micros, method, payout_email, target_org_id, state, client_key, decided_at, decided_by)
        VALUES (${id}, ${req.userId}, ${total}, ${req.method}, ${toCredits ? null : req.email ?? null}, ${toCredits ? req.orgId : null},
                ${toCredits ? 'paid' : 'requested'}, ${req.clientKey ?? null}, ${toCredits ? sql`now()` : null}, ${toCredits ? 'auto:credits' : null})`);
      await tx.execute(sql`
        UPDATE referral_earnings SET state = ${toCredits ? 'paid' : 'in_payout'}, payout_id = ${id},
               paid_at = ${toCredits ? sql`now()` : null}
         WHERE id IN (${ids}) AND state = 'available'`);
      if (toCredits) {
        const adj = await credits.applyCreditAdjustment({
          tx, orgId: req.orgId!, amountMicros: total, type: 'grant',
          idempotencyKey: `referral-payout:${id}`, description: 'Referral credit',
          actorId: req.userId, actorType: 'user', metadata: { referral_payout: id, referral_credit: true },
        });
        await tx.execute(sql`UPDATE referral_payouts SET credit_ledger_id = ${adj.ledgerId} WHERE id = ${id}`);
      }
      const [p] = await rows(tx, sql`SELECT * FROM referral_payouts WHERE id = ${id}`);
      return { ok: true, replay: false, payout: presentPayout(p), earnings: avail.length };
    });
  } catch (e: any) {
    // The open-request index caught a race the lock did not see (another
    // process inside the same instant): the other request won.
    if (e?.code === '23505' || e?.cause?.code === '23505') {
      return { ok: false, status: 409, code: 'payout_open', message: 'a payout request is already open; wait for it to be paid or rejected' };
    }
    throw e;
  }
}

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const usd = (micros: number) => `$${(micros / MICROS_PER_USD).toFixed(2)}`;
const METHOD_LABEL: Record<PayoutMethod, string> = { paypal: 'PayPal', bank: 'bank transfer', credits: 'Platinum credits' };

/** The team's email for a PayPal or bank request, and the user's confirmation. Best effort; never throws. */
export async function notifyPayoutRequested(payoutId: string): Promise<{ team: SendResult | null; user: SendResult | null }> {
  const out = { team: null as SendResult | null, user: null as SendResult | null };
  try {
    const [p] = await rows(dbGlobal, sql`
      SELECT p.*, u.email AS user_email, u.name AS user_name FROM referral_payouts p
        LEFT JOIN bauth_user u ON u.id = p.user_id WHERE p.id = ${payoutId}`);
    if (!p || p.method === 'credits') return out;
    const earnings = await rows(dbGlobal, sql`
      SELECT e.id, e.kind, e.cash_cents, e.amount_micros, e.source_at, e.referred_org_id, e.source_ledger_id
        FROM referral_earnings e WHERE e.payout_id = ${payoutId} ORDER BY e.source_at, e.id`);
    const amount = n(p.amount_micros);
    const method = METHOD_LABEL[p.method as PayoutMethod] ?? p.method;
    const admin = `${appBaseUrl()}/_admin#orgs/referral-payouts`;
    const lines = [
      `Payout request ${p.id}`,
      '',
      `User:          ${p.user_email ?? '(no email)'} (${p.user_id})`,
      `Amount:        ${usd(amount)}`,
      `Method:        ${method}`,
      `Payout email:  ${p.payout_email ?? '—'}`,
      `Requested at:  ${new Date(p.requested_at).toISOString()}`,
      '',
      `Earnings (${earnings.length}):`,
      ...earnings.map((e) => `  ${new Date(e.source_at).toISOString().slice(0, 10)}  ${e.kind.padEnd(10)} ${usd(n(e.amount_micros)).padStart(10)}  on ${(n(e.cash_cents) / 100).toFixed(2)} USD cash  org ${e.referred_org_id}  ledger ${e.source_ledger_id}`),
      '',
      `Mark it paid or rejected: ${admin}`,
    ];
    out.team = await referralHooks.sendEmail({
      to: payoutNotifyEmail(),
      subject: `[platinum referrals] payout request ${usd(amount)} via ${method} — ${p.user_email ?? p.user_id}`,
      text: lines.join('\n'),
      html: `<pre style="font-family:ui-monospace,Menlo,monospace;font-size:13px">${esc(lines.join('\n'))}</pre><p><a href="${esc(admin)}">Open referral payouts in the admin panel</a></p>`,
      category: 'referral_payout',
    });
    if (p.user_email) {
      const userLines = [
        `We received your referral payout request for ${usd(amount)} by ${method}.`,
        p.method === 'paypal'
          ? `We will send it to the PayPal account ${p.payout_email}.`
          : `We will email ${p.payout_email} to arrange the bank transfer.`,
        'Requests are usually handled within a few business days. You can follow it on the Referrals page of your dashboard.',
        '',
        `Request: ${p.id}`,
      ];
      out.user = await referralHooks.sendEmail({
        to: p.user_email,
        subject: `Your Platinum referral payout request (${usd(amount)})`,
        text: userLines.join('\n'),
        html: userLines.map((l) => (l ? `<p>${esc(l)}</p>` : '')).join(''),
        category: 'referral_payout',
      });
    }
  } catch (e: any) {
    console.warn(`[referrals] payout notification for ${payoutId} failed: ${e?.message ?? e}`);
  }
  return out;
}

/**
 * The operator's decision on an open PayPal or bank request. Paid moves its
 * earnings to paid; rejected returns them to available. Only a 'requested'
 * payout moves, checked in the same UPDATE, so a double click decides once.
 */
export async function decidePayout(a: { id: string; decision: 'paid' | 'rejected'; note: string; adminUserId: string | null }):
  Promise<{ ok: true; payout: ReturnType<typeof presentPayout>; earnings: number } | { ok: false; status: 404 | 409; code: string; message: string }> {
  return dbGlobal.transaction(async (tx) => {
    const [cur] = await rows(tx, sql`SELECT * FROM referral_payouts WHERE id = ${a.id} FOR UPDATE`);
    if (!cur) return { ok: false as const, status: 404 as const, code: 'not_found', message: 'no such payout' };
    if (!canMovePayout(cur.state as PayoutState, a.decision)) {
      return { ok: false as const, status: 409 as const, code: 'not_open', message: `this payout is ${cur.state}; only a requested payout can be marked ${a.decision}` };
    }
    const paid = a.decision === 'paid';
    await tx.execute(sql`
      UPDATE referral_payouts SET state = ${a.decision}, decided_at = now(), decided_by = ${a.adminUserId ?? 'admin-token'},
             reference = ${paid ? a.note : null}, reject_reason = ${paid ? null : a.note}
       WHERE id = ${a.id}`);
    const moved = paid
      ? await rows(tx, sql`UPDATE referral_earnings SET state = 'paid', paid_at = now() WHERE payout_id = ${a.id} AND state = 'in_payout' RETURNING id`)
      : await rows(tx, sql`UPDATE referral_earnings SET state = 'available', payout_id = NULL WHERE payout_id = ${a.id} AND state = 'in_payout' RETURNING id`);
    const [p] = await rows(tx, sql`SELECT * FROM referral_payouts WHERE id = ${a.id}`);
    return { ok: true as const, payout: presentPayout(p), earnings: moved.length };
  });
}

