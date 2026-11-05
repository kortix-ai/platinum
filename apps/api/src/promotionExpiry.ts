// Expiring promotion credit.
//
// A campaign with credit_ttl_seconds gives credit that lasts that long after
// each redemption (redemption.expires_at). At expiry this takes back what is
// left of it and nothing more: promotion credit is spent FIRST, so what is left
// is the grant minus every usage debit since the redemption, never below zero,
// never more than the wallet holds. Cash the org paid is never touched.
//
//   left = clamp(credit - usage_since_redemption, 0, credit)
//   take = min(left, max(balance, 0))
//
// The take-back is one ledger row (type 'promotion', negative, key
// `promo-expire:<redemption id>`), in the same transaction that stamps the
// redemption expired, with the wallet row locked so no debit lands in between.
// A replay finds expired_at set, or the key taken, and moves nothing.
//
// Why it matters: a free org's pools (limits.tiers.free) burn at most ~$37 of
// compute in 7 days. The credit's life, not its face value, is what bounds a
// $100 campaign's real cost per person.

import { sql } from 'drizzle-orm';
import { dbGlobal } from './db/global';
import { applyCreditAdjustment } from './credits';

// Usage that ran before expires_at settles in batches, a little after it. The
// sweep waits this long so that usage is already on the ledger and counts as
// promotion spend, not as cash owed after the take-back.
export const EXPIRY_GRACE_MS = 15 * 60_000;
const SWEEP_EVERY_MS = 5 * 60_000;
const BATCH = 200;

/** What is left of a promotion grant, as the take-back counts it (see the header). */
export function unspentPromoMicros(creditMicros: number, usageSinceMicros: number, balanceMicros: number): number {
  const left = Math.max(0, Math.min(creditMicros, creditMicros - Math.max(0, usageSinceMicros)));
  return Math.max(0, Math.min(left, balanceMicros));
}

/** Expire one redemption. Returns the µ$ taken back, or null when there was nothing to do. */
export async function expireRedemption(id: string): Promise<number | null> {
  return dbGlobal.transaction(async (tx: any) => {
    const [r] = await tx.execute(sql`
      SELECT r.id, r.org_id, r.amount_micros, r.redeemed_at, r.expires_at, r.expired_at,
             p.code_normalized
        FROM billing_promotion_redemptions r
        JOIN billing_promotions p ON p.id = r.promotion_id
       WHERE r.id = ${id}
       FOR UPDATE OF r SKIP LOCKED
    `) as any[];
    if (!r || r.expired_at || !r.expires_at) return null;
    if (new Date(r.expires_at).getTime() > Date.now()) return null;

    // The wallet first, so no debit can land between the reads and the take-back.
    const [acct] = await tx.execute(sql`
      SELECT balance_micros FROM credit_accounts WHERE org_id = ${r.org_id} FOR UPDATE
    `) as any[];
    const balance = Number(acct?.balance_micros ?? 0);
    const [u] = await tx.execute(sql`
      SELECT COALESCE(-SUM(amount_micros), 0)::bigint AS spent
        FROM credit_ledger
       WHERE org_id = ${r.org_id} AND type = 'usage' AND created_at >= ${new Date(r.redeemed_at).toISOString()}::timestamptz
    `) as any[];
    const take = unspentPromoMicros(Number(r.amount_micros), Number(u?.spent ?? 0), balance);

    if (take > 0) {
      await applyCreditAdjustment({
        orgId: r.org_id,
        amountMicros: -take,
        type: 'promotion',
        idempotencyKey: `promo-expire:${r.id}`,
        description: `Promotion credit expired · ${r.code_normalized}`,
        actorType: 'system',
        metadata: { redemption_id: r.id, promotion_code: r.code_normalized, expired: true },
        tx,
      });
    }
    await tx.execute(sql`
      UPDATE billing_promotion_redemptions
         SET expired_at = now(), expired_micros = ${take}
       WHERE id = ${r.id}
    `);
    return take;
  });
}

/** One pass: every redemption past expires_at + grace that has not been expired yet. */
export async function expireDuePromotions(opts: { graceMs?: number; limit?: number } = {}): Promise<{ expired: number; tookBackMicros: number }> {
  const cutoff = new Date(Date.now() - (opts.graceMs ?? EXPIRY_GRACE_MS));
  const due = await dbGlobal.execute(sql`
    SELECT id FROM billing_promotion_redemptions
     WHERE expires_at IS NOT NULL AND expired_at IS NULL AND expires_at <= ${cutoff.toISOString()}::timestamptz
     ORDER BY expires_at
     LIMIT ${opts.limit ?? BATCH}
  `) as any[];
  let expired = 0; let tookBackMicros = 0;
  for (const row of due) {
    try {
      const took = await expireRedemption(row.id);
      if (took === null) continue;
      expired++; tookBackMicros += took;
    } catch (e: any) {
      console.error(`[promo-expiry] redemption=${row.id} failed: ${e?.message ?? e}`);
    }
  }
  if (expired) console.log(`[promo-expiry] expired=${expired} took_back_usd=${(tookBackMicros / 1_000_000).toFixed(2)}`);
  return { expired, tookBackMicros };
}

/**
 * The sweep, every 5 minutes, on the GLOBAL leader only (the tables are global;
 * two leaders would each lock a row and the second would skip it, but one is
 * the contract). Same shape as startBoundarySentinel: the predicate is asked
 * on every tick, so a lost lease stops the work.
 */
export function startPromotionExpiry(isLeader: () => boolean): void {
  let running = false;
  setInterval(() => {
    if (running || !isLeader()) return;
    running = true;
    expireDuePromotions()
      .catch((e) => console.error(`[promo-expiry] pass failed: ${e?.message ?? e}`))
      .finally(() => { running = false; });
  }, SWEEP_EVERY_MS).unref();
}
