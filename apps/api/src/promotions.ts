// Promo-code redemption engine.
//
// A promo grants a FIXED amount of prepaid wallet credit, once per org, within a
// campaign window. The credit lands through applyCreditAdjustment, so it is
// atomic and idempotent like every other grant, and once redeemed it never
// expires — the window only controls WHEN a code may be redeemed.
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
import { billingPromotions, billingPromotionRedemptions } from './db/schema';
import { sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { applyCreditAdjustment } from './credits';
import { ledgerDedupReady } from './billingGuard';

// Ambiguous glyphs removed: no O/0, I/1. 30 symbols, 4x4 body = ~20 bits/group,
// 3 groups = ~60 bits of entropy, far beyond guessing a live code.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CUSTOM_CODE_RE = /^[A-Z0-9_-]{6,48}$/;

/** Canonical form used for storage and lookup: uppercased, whitespace-trimmed. */
export function normalizeCode(raw: string): string {
  return String(raw ?? '').trim().toUpperCase();
}

/** A custom code is valid when its normalized form matches the charset + length. */
export function isValidCustomCode(raw: string): boolean {
  return CUSTOM_CODE_RE.test(normalizeCode(raw));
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

export interface RedeemResult {
  applied: boolean;
  balanceMicros: number;
  creditMicros: number;
  promotionCode: string;
  campaignName: string;
}

/**
 * Redeem a code for an org. Throws PromotionUnavailableError for every
 * code-side failure (uniform, non-enumerable) and BillingNotReadyError if the
 * ledger cannot safely grant. The caller has already checked auth + rate limits.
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

  return db.transaction(async (tx) => {
    const [promo] = await tx.execute(sql`
      SELECT id, name, code_normalized, credit_micros, starts_at, ends_at,
             max_redemptions, redemption_count, enabled, disabled_at
        FROM billing_promotions
       WHERE code_normalized = ${codeNorm}
       FOR UPDATE
    `) as any[];
    if (!promo) throw new PromotionUnavailableError();

    const status = promoStatus({
      enabled: promo.enabled,
      disabledAt: promo.disabled_at ? new Date(promo.disabled_at) : null,
      startsAt: new Date(promo.starts_at),
      endsAt: new Date(promo.ends_at),
      redemptionCount: Number(promo.redemption_count),
      maxRedemptions: Number(promo.max_redemptions),
    });
    // Only an ACTIVE promotion redeems. Every other state → uniform error.
    if (status !== 'active') throw new PromotionUnavailableError();

    const creditMicros = Number(promo.credit_micros);
    const idempotencyKey = `promo:${promo.id}:org:${args.orgId}`;

    // Claim the (promotion, org) slot. A UNIQUE violation here is a repeat
    // redemption by this org → uniform error, not a 500.
    let redemptionId = `pr_${ulid()}`;
    try {
      await tx.execute(sql`
        INSERT INTO billing_promotion_redemptions
          (id, promotion_id, org_id, actor_user_id, amount_micros, redeemed_at)
        VALUES (${redemptionId}, ${promo.id}, ${args.orgId}, ${args.actorUserId ?? null},
                ${creditMicros}, now())
      `);
    } catch (e: any) {
      if (String(e?.code ?? e?.cause?.code) === '23505') throw new PromotionUnavailableError();
      throw e;
    }

    // Grant on the SAME transaction, so credit + redemption + count commit as one.
    // No cash moved, so cash_delta stays NULL (0 for tier qualification).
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
    };
  });
}

/** Redemptions an org has made, newest first, for the customer's own view. */
export async function listOrgRedemptions(orgId: string, limit = 50): Promise<any[]> {
  const lim = Math.min(Math.max(1, limit), 200);
  const rows = await db.execute(sql`
    SELECT r.id, r.amount_micros, r.redeemed_at, p.code_normalized, p.name AS campaign_name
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
  }));
}
