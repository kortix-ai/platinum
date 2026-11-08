// Promo-code redemption engine.
//
// A promo grants a FIXED amount of prepaid wallet credit, once per org, user and
// verified mailbox, within a campaign window. The credit lands through
// applyCreditAdjustment, so it is atomic and idempotent like every other grant.
// The window controls WHEN a code may be redeemed; credit_ttl_seconds, when set,
// makes the credit itself expire that long after the redemption
// (promotionExpiry.ts takes back what is left unspent). A campaign with a
// claim_group is one offer across its codes: one per person in the group.
//
// Who may redeem: a signed-in person (actor_user_id) with a VERIFIED mailbox.
// The mailbox is folded the way the trial folds it (credits.ts mailboxHash), so
// a second account on the same inbox is the same person. A system redemption
// (actorUserId null: ADMIN_TOKEN) skips the person checks; that credential can
// move credit directly anyway.
//
// The whole redemption is ONE transaction:
//   1. SELECT the promotion FOR UPDATE  (serializes the cap race)
//   2. validate: enabled, in-window (UTC), count < cap
//   3. INSERT the (promotion, org) redemption  (UNIQUE = one-per-org gate)
//   4. applyCreditAdjustment({ tx })            (the grant, on the same tx)
//   5. increment redemption_count
// Two orgs racing for the final slot both hold the FOR UPDATE lock in turn; the
// second sees count == cap and loses. A repeat by the same org trips the UNIQUE.

import { db } from './db/client';
import { dbGlobal } from './db/global';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { applyCreditAdjustment, mailboxHash } from './credits';
import { ledgerDedupReady } from './billingGuard';
import { isDisposableEmail, velocityAllows } from './promoAbuse';
import { cfgNumber, K } from './config';
import { captureMessage } from './observability';

// Ambiguous glyphs removed: no O/0, I/1. 30 symbols, 4x4 body = ~20 bits/group,
// 3 groups = ~60 bits of entropy, far beyond guessing a live code.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CUSTOM_CODE_RE = /^[A-Z0-9_-]{6,48}$/;
// A PUBLIC code is printed (a QR on a banner, a flyer) and meant to be found, so
// it may be short: platinum.dev/g4j42. Guessing one gains nothing a passer-by
// does not already have; the one-per-person guards are what hold.
const PUBLIC_CODE_RE = /^[A-Z0-9_-]{4,48}$/;
// A public code is also a path on the site (platinum.dev/<code> is its claim
// page), so it may not shadow a page the site already serves at the top level.
export const RESERVED_PUBLIC_CODES: ReadonlySet<string> = new Set([
  'ADMIN', 'API', 'AUTH', 'BLOG', 'BRAND', 'CLAIM', 'CLI-AUTH', 'CONTACT', 'DASHBOARD', 'DOCS',
  'DOCS-OG', 'FONTS', 'LEGAL', 'LLMS', 'LOGIN', 'MD', 'PRICING', 'PRIVACY', 'PTXP', 'SIGNUP',
  'STATUS', 'TABS', 'TERMS', '_ADMIN', '_AGENT', '_NEXT',
]);

/** Canonical form used for storage and lookup: uppercased, whitespace-trimmed. */
export function normalizeCode(raw: string): string {
  return String(raw ?? '').trim().toUpperCase();
}

/** A custom code is valid when its normalized form matches the charset + length (4+ for a public code). */
export function isValidCustomCode(raw: string, opts: { public?: boolean } = {}): boolean {
  const n = normalizeCode(raw);
  if (!opts.public) return CUSTOM_CODE_RE.test(n);
  return PUBLIC_CODE_RE.test(n) && !RESERVED_PUBLIC_CODES.has(n);
}

/** PT-XXXX-XXXX-XXXX from CSPRNG bytes over the unambiguous alphabet. */
export function generateCode(): string {
  const groups: string[] = [];
  for (let g = 0; g < 3; g++) {
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    let s = '';
    for (const b of bytes) s += CODE_ALPHABET[b % CODE_ALPHABET.length];
    groups.push(s);
  }
  return 'PT-' + groups.join('-');
}

export type PromoStatus = 'scheduled' | 'active' | 'exhausted' | 'expired' | 'disabled';

/** Computed lifecycle status. Order matters: disabled and expired outrank active. */
export function promoStatus(p: {
  enabled: boolean; disabledAt: Date | null; startsAt: Date; endsAt: Date;
  redemptionCount: number; maxRedemptions: number;
}, now: Date = new Date()): PromoStatus {
  if (!p.enabled || p.disabledAt) return 'disabled';
  if (now > p.endsAt) return 'expired';
  if (p.redemptionCount >= p.maxRedemptions) return 'exhausted';
  if (now < p.startsAt) return 'scheduled';
  return 'active';
}

// The single customer-facing error. Invalid, expired, exhausted, disabled and
// not-yet-started all return THIS, so a probe cannot tell a real-but-unavailable
// code from a nonexistent one — no enumeration oracle.
export class PromotionUnavailableError extends Error {
  code = 'promotion_unavailable' as const;
  constructor() { super('This promotion code is invalid or unavailable.'); }
}
// Billing not ready — the ledger dedup index is missing, so a grant would not be
// idempotent. Distinct from unavailable: this is our fault, not the code's.
export class BillingNotReadyError extends Error {
  code = 'billing_not_ready' as const;
  constructor() { super('Billing is temporarily unavailable. Please try again shortly.'); }
}

// A refusal that may say WHY. Each says something only about the redeemer
// (email_unverified, sign_in_required) or about a PUBLIC code, whose existence
// is printed (already_claimed, ended). A private code still answers every
// code-side failure with PromotionUnavailableError.
export type PromotionRefusal = 'email_unverified' | 'email_not_eligible' | 'sign_in_required' | 'already_claimed' | 'ended' | 'busy';
const REFUSAL_TEXT: Record<PromotionRefusal, string> = {
  email_unverified: 'Verify your email address to claim this offer.',
  email_not_eligible: 'Use a permanent email address to claim this offer; disposable addresses are not eligible.',
  sign_in_required: 'Sign in to claim this offer.',
  already_claimed: 'This offer has already been claimed by you, your organization or your email address.',
  ended: 'This offer has ended.',
  busy: 'This offer is taking many claims right now. Try again in an hour.',
};
export class PromotionRefusedError extends Error {
  constructor(public readonly code: PromotionRefusal) { super(REFUSAL_TEXT[code]); }
}

export interface RedeemResult {
  applied: boolean;
  balanceMicros: number;
  creditMicros: number;
  promotionCode: string;
  campaignName: string;
  /** When the granted credit expires; null = never. */
  expiresAt: Date | null;
}

// The four unique indexes the one-per-person rule stands on
// (migrations/2026-11-05-promo-claim-indexes.sql, built in the hand lane). Until
// all four exist and are valid, a redemption would be guarded only by the old
// per-org/per-user uniques, so redeem refuses (billing_not_ready) instead.
// Answered from the GLOBAL database, where the rows are written.
const GUARD_INDEXES = [
  'billing_promo_redemption_mailbox_uniq', 'billing_promo_group_user_uniq',
  'billing_promo_group_org_uniq', 'billing_promo_group_mailbox_uniq',
];
let guardsOk = false;
let guardsCheckedAt = 0;
export async function promoGuardsReady(): Promise<boolean> {
  if (guardsOk) return true;                       // indexes are never dropped once built
  if (Date.now() - guardsCheckedAt < 30_000) return false;
  guardsCheckedAt = Date.now();
  try {
    const [r] = await dbGlobal.execute(sql`
      SELECT count(*)::int AS n
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname IN (${sql.join(GUARD_INDEXES.map((n) => sql`${n}`), sql`, `)})
         AND i.indisvalid AND i.indisunique
    `) as any[];
    guardsOk = Number(r?.n) === GUARD_INDEXES.length;
  } catch { guardsOk = false; }
  return guardsOk;
}
/** Test seam: forget the cached answer. */
export function _resetPromoGuardsForTest(): void { guardsOk = false; guardsCheckedAt = 0; }

// One alert per group per hour: the breaker refuses every claim past the limit,
// and each refusal must not page.
const breakerAlertedAt = new Map<string, number>();
function alertBreaker(group: string, n: number, max: number): void {
  const last = breakerAlertedAt.get(group) ?? 0;
  if (Date.now() - last < 3_600_000) return;
  breakerAlertedAt.set(group, Date.now());
  const msg = `promotion velocity breaker: ${group} took ${n} claims in the last hour (limit ${max}); further claims refused 'busy'`;
  console.warn(`[promotions] ${msg}`);
  try { captureMessage(msg, 'warning', { alertKey: 'promo.velocity_breaker', group, claims: n, limit: max }); } catch { /* alerting must not fail a claim */ }
}

/** The redeemer's folded mailbox hash, or the refusal. Null for a system redemption. */
async function redeemerMailbox(actorUserId: string | null): Promise<string | null> {
  if (!actorUserId) return null;
  const [u] = await db.execute(sql`
    SELECT email, email_verified FROM bauth_user WHERE id = ${actorUserId} LIMIT 1
  `) as any[];
  if (!u?.email || u.email_verified !== true) throw new PromotionRefusedError('email_unverified');
  // A throwaway inbox is a new person for free (promoAbuse.ts).
  if (isDisposableEmail(String(u.email))) throw new PromotionRefusedError('email_not_eligible');
  return mailboxHash(String(u.email));
}

/**
 * Redeem a code for an org. Throws PromotionUnavailableError for every
 * code-side failure of a private code (uniform, non-enumerable),
 * PromotionRefusedError for a refusal that may say why (see above), and
 * BillingNotReadyError if the ledger or the one-per-person guards are not in
 * place. The caller has already checked auth + rate limits.
 */
export async function redeemPromotion(args: {
  code: string; orgId: string; actorUserId: string | null;
}): Promise<RedeemResult> {
  const codeNorm = normalizeCode(args.code);
  if (!codeNorm) throw new PromotionUnavailableError();

  // A soft-deleted org has no business redeeming. Same uniform error.
  const [tomb] = await db.execute(sql`
    SELECT 1 FROM org_tombstones WHERE org_id = ${args.orgId} LIMIT 1
  `) as any[];
  if (tomb) throw new PromotionUnavailableError();

  // Fail CLOSED if the ledger's idempotency guarantee is absent — a double
  // submit would otherwise double-grant. Checked BEFORE we touch the promotion.
  if (!(await ledgerDedupReady())) throw new BillingNotReadyError();
  if (!(await promoGuardsReady())) throw new BillingNotReadyError();

  // The person, before the code: the answer says nothing about the code.
  const mailboxKey = await redeemerMailbox(args.actorUserId);

  // Through dbGlobal: billing_promotions, its redemptions and the ledger are
  // GLOBAL tables (db/ownership.ts). On a regional control plane `db` is a
  // read-only replica, where this transaction could never commit.
  return dbGlobal.transaction(async (tx) => {
    const [promo] = await tx.execute(sql`
      SELECT id, name, code_normalized, credit_micros, starts_at, ends_at,
             max_redemptions, redemption_count, enabled, disabled_at,
             credit_ttl_seconds, claim_group, is_public
        FROM billing_promotions
       WHERE code_normalized = ${codeNorm}
       FOR UPDATE
    `) as any[];
    if (!promo) throw new PromotionUnavailableError();
    const isPublic = promo.is_public === true;

    const status = promoStatus({
      enabled: promo.enabled,
      disabledAt: promo.disabled_at ? new Date(promo.disabled_at) : null,
      startsAt: new Date(promo.starts_at),
      endsAt: new Date(promo.ends_at),
      redemptionCount: Number(promo.redemption_count),
      maxRedemptions: Number(promo.max_redemptions),
    });
    // Only an ACTIVE promotion redeems. A public code may say it has ended;
    // every other state of a private code → uniform error.
    if (status !== 'active') throw isPublic ? new PromotionRefusedError('ended') : new PromotionUnavailableError();

    const creditMicros = Number(promo.credit_micros);
    const ttlS = promo.credit_ttl_seconds == null ? null : Number(promo.credit_ttl_seconds);
    const claimGroup = promo.claim_group ?? null;

    // Velocity breaker (promoAbuse.ts): a person redeems, never a script. Counted
    // under the promotion's row lock, so concurrent claims see each other. A
    // grouped campaign counts the whole group (each code's row is its own lock,
    // so two codes racing can each pass once at the edge: off by one, not by many).
    const maxPerHour = cfgNumber(K.PROMO_MAX_CLAIMS_PER_HOUR);
    if (maxPerHour > 0) {
      const [v] = await tx.execute(claimGroup
        ? sql`SELECT count(*)::int AS n FROM billing_promotion_redemptions
               WHERE claim_group = ${claimGroup} AND redeemed_at > now() - interval '1 hour'`
        : sql`SELECT count(*)::int AS n FROM billing_promotion_redemptions
               WHERE promotion_id = ${promo.id} AND redeemed_at > now() - interval '1 hour'`) as any[];
      if (!velocityAllows(Number(v?.n ?? 0), maxPerHour)) {
        alertBreaker(claimGroup ?? promo.code_normalized, Number(v?.n ?? 0), maxPerHour);
        throw isPublic ? new PromotionRefusedError('busy') : new PromotionUnavailableError();
      }
    }
    const idempotencyKey = `promo:${promo.id}:org:${args.orgId}`;

    // Claim the slot. Any of the uniques (promotion × org | user | mailbox, and
    // group × org | user | mailbox) tripping is a repeat by this person.
    const redemptionId = `pr_${ulid()}`;
    let expiresAt: Date | null = null;
    try {
      const [ins] = await tx.execute(sql`
        INSERT INTO billing_promotion_redemptions
          (id, promotion_id, org_id, actor_user_id, amount_micros, redeemed_at,
           mailbox_key, claim_group, expires_at)
        VALUES (${redemptionId}, ${promo.id}, ${args.orgId}, ${args.actorUserId ?? null},
                ${creditMicros}, now(), ${mailboxKey}, ${claimGroup},
                CASE WHEN ${ttlS}::int IS NULL THEN NULL ELSE now() + make_interval(secs => ${ttlS}::int) END)
        RETURNING expires_at
      `) as any[];
      expiresAt = ins?.expires_at ? new Date(ins.expires_at) : null;
    } catch (e: any) {
      if (String(e?.code ?? e?.cause?.code) === '23505') {
        throw isPublic ? new PromotionRefusedError('already_claimed') : new PromotionUnavailableError();
      }
      throw e;
    }

    // Grant on the SAME transaction, so credit + redemption + count commit as one.
    // No cash moved, so cash_delta stays NULL (0 for tier qualification): a
    // promo org stays a free org, on the free pools (limits.tiers.free).
    const grant = await applyCreditAdjustment({
      orgId: args.orgId,
      amountMicros: creditMicros,
      type: 'promotion',
      idempotencyKey,
      description: `Promotion credit · ${promo.code_normalized}`,
      actorId: args.actorUserId ?? undefined,
      actorType: 'user',
      metadata: {
        promotion_id: promo.id,
        promotion_code: promo.code_normalized,
        campaign_name: promo.name,
        redemption_id: redemptionId,
        ...(expiresAt ? { expires_at: expiresAt.toISOString() } : {}),
      },
      tx,
    });

    await tx.execute(sql`
      UPDATE billing_promotion_redemptions SET ledger_id = ${grant.ledgerId} WHERE id = ${redemptionId}
    `);
    // Increment inside the lock so the cap count is exact under concurrency.
    await tx.execute(sql`
      UPDATE billing_promotions
         SET redemption_count = redemption_count + 1, updated_at = now()
       WHERE id = ${promo.id}
    `);

    return {
      applied: grant.applied,
      balanceMicros: grant.balanceMicros,
      creditMicros,
      promotionCode: promo.code_normalized,
      campaignName: promo.name,
      expiresAt,
    };
  });
}

/**
 * What the public claim page may show about a PUBLIC code, signed out. Null
 * for anything else (unknown or private): the page 404s, and a private code
 * stays non-enumerable. Never the campaign name, cap or count.
 */
export async function publicPromotionPreview(raw: string): Promise<null | {
  code: string; credit_usd: number; credit_ttl_seconds: number | null;
  starts_at: string; ends_at: string; status: 'active' | 'scheduled' | 'ended';
}> {
  const codeNorm = normalizeCode(raw);
  if (!PUBLIC_CODE_RE.test(codeNorm)) return null;
  const [p] = await db.execute(sql`
    SELECT code_normalized, credit_micros, credit_ttl_seconds, starts_at, ends_at,
           max_redemptions, redemption_count, enabled, disabled_at
      FROM billing_promotions
     WHERE code_normalized = ${codeNorm} AND is_public
     LIMIT 1
  `) as any[];
  if (!p) return null;
  const s = promoStatus({
    enabled: p.enabled, disabledAt: p.disabled_at ? new Date(p.disabled_at) : null,
    startsAt: new Date(p.starts_at), endsAt: new Date(p.ends_at),
    redemptionCount: Number(p.redemption_count), maxRedemptions: Number(p.max_redemptions),
  });
  return {
    code: p.code_normalized,
    credit_usd: Number(p.credit_micros) / 1_000_000,
    credit_ttl_seconds: p.credit_ttl_seconds == null ? null : Number(p.credit_ttl_seconds),
    starts_at: new Date(p.starts_at).toISOString(),
    ends_at: new Date(p.ends_at).toISOString(),
    status: s === 'active' ? 'active' : s === 'scheduled' ? 'scheduled' : 'ended',
  };
}

export interface ClaimStatus {
  /** This person may not claim the offer again: redeemPromotion would answer already_claimed. */
  claimed: boolean;
  /** The claim that blocks it is on the asking org (else another org, user or account on the same inbox). */
  on_this_org: boolean;
  /** When that claim's credit expires; null = never, or not claimed. */
  expires_at: string | null;
  /** The expiry sweep already took that credit back. */
  expired: boolean;
}

/**
 * Has this person already claimed this PUBLIC offer? The claim page asks before
 * it draws the Claim button, so a second visit says "Already claimed." instead
 * of offering a button that can only answer 409.
 *
 * The same rule as the uniques redeemPromotion trips on: a redemption of this
 * promotion, or of any promotion in its claim group, by this org, this user or
 * this folded mailbox. Expired credit still counts (the uniques ignore expiry).
 * Null for a code that is not public: the route answers the preview's 404, so a
 * private code stays unfindable. Read on the GLOBAL database, where redeem
 * writes, so a claim made a moment ago is never missed on a lagging replica.
 */
export async function promotionClaimStatus(args: {
  code: string; orgId: string; userId: string | null;
}): Promise<ClaimStatus | null> {
  const codeNorm = normalizeCode(args.code);
  if (!PUBLIC_CODE_RE.test(codeNorm)) return null;
  const [p] = await dbGlobal.execute(sql`
    SELECT id, claim_group FROM billing_promotions
     WHERE code_normalized = ${codeNorm} AND is_public
     LIMIT 1
  `) as any[];
  if (!p) return null;

  let mailboxKey: string | null = null;
  if (args.userId) {
    const [u] = await db.execute(sql`SELECT email FROM bauth_user WHERE id = ${args.userId} LIMIT 1`) as any[];
    if (u?.email) mailboxKey = mailboxHash(String(u.email));
  }
  // A NULL claim_group, user or mailbox matches nothing (= NULL is never true),
  // exactly as NULLs bind nothing in the unique indexes.
  const [r] = await dbGlobal.execute(sql`
    SELECT r.org_id = ${args.orgId} AS on_this_org, r.expires_at, r.expired_at
      FROM billing_promotion_redemptions r
     WHERE (r.promotion_id = ${p.id} OR r.claim_group = ${p.claim_group ?? null})
       AND (r.org_id = ${args.orgId} OR r.actor_user_id = ${args.userId} OR r.mailbox_key = ${mailboxKey})
     ORDER BY (r.org_id = ${args.orgId}) DESC, r.redeemed_at DESC
     LIMIT 1
  `) as any[];
  if (!r) return { claimed: false, on_this_org: false, expires_at: null, expired: false };
  return {
    claimed: true,
    on_this_org: r.on_this_org === true,
    expires_at: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    expired: r.expired_at != null,
  };
}

/** Redemptions an org has made, newest first, for the customer's own view. */
export async function listOrgRedemptions(orgId: string, limit = 50): Promise<any[]> {
  const lim = Math.min(Math.max(1, limit), 200);
  const rows = await db.execute(sql`
    SELECT r.id, r.amount_micros, r.redeemed_at, r.expires_at, r.expired_at, r.expired_micros,
           p.code_normalized, p.name AS campaign_name
      FROM billing_promotion_redemptions r
      JOIN billing_promotions p ON p.id = r.promotion_id
     WHERE r.org_id = ${orgId}
     ORDER BY r.redeemed_at DESC
     LIMIT ${lim}
  `) as any[];
  return rows.map((r) => ({
    id: r.id,
    amount_usd: Number(r.amount_micros) / 1_000_000,
    code: r.code_normalized,
    campaign_name: r.campaign_name,
    redeemed_at: r.redeemed_at,
    expires_at: r.expires_at ?? null,
    expired_at: r.expired_at ?? null,
    expired_usd: r.expired_micros == null ? null : Number(r.expired_micros) / 1_000_000,
  }));
}
