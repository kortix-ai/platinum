// A browser's sandbox is not billed until the browser is handed out (browsers/service.ts).
//
// The browsers service creates its sandbox carrying BILLING_HELD_KEY (a reserved metadata key only
// that service can set: api/sandboxes.ts serviceMetadataOf, stripped from any caller's metadata).
// The usage sampler skips a held sandbox (billing.ts candidate query), so nothing of a starting
// browser is billed while its create runs. Then:
//   - handed out (its ready mark): startBilling removes the key and moves the billing watermark to
//     that instant, in one transaction. The browser is billed from its hand-out on, by the sampler
//     and every terminal flush, as any sandbox.
//   - never handed out (its create failed, was abandoned, or the browser was deleted while
//     starting): forfeitUnbilled moves the watermark to now before the sandbox is deleted, so the
//     delete's flush (and any later one) bills nothing of the start. A failed create costs nothing.
// Moving the watermark is the compare-and-swap anchor every biller claims an interval against
// (db/schema.ts sandboxBillingWatermark), so a biller that read the old one bills nothing; the
// accumulators' open_ver is bumped for the same reason, as an undelete's reopen does
// (api/sandboxes.ts restore).
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { billingSinks } from './config';

export const BILLING_HELD_KEY = 'browserBillingHeld';

/** Moves the sandbox's (unfinalized) billing watermark to `at` (now when absent), compute and
 *  storage, never backwards. */
const moveWatermark = (tx: { execute: (q: ReturnType<typeof sql>) => Promise<unknown> }, sandboxId: string, at?: Date) => {
  const to = at ? sql`${at.toISOString()}::timestamptz` : sql`now()`;
  return tx.execute(sql`
  UPDATE sandbox_billing_watermark
     SET billed_through = GREATEST(billed_through, ${to}),
         storage_billed_through = GREATEST(coalesce(storage_billed_through, billed_through), ${to}),
         updated_at = now()${billingSinks().accumulators ? sql`, open_ver = open_ver + 1` : sql``}
   WHERE sandbox_id = ${sandboxId} AND finalized_at IS NULL`);
};

/**
 * The browser was handed out at `at` (its ready mark; now when absent): billing starts then. True
 * when the sandbox was held (a second call, or a sandbox never held, changes nothing).
 */
export async function startBilling(sandboxId: string, at?: Date): Promise<boolean> {
  const started = await db.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      UPDATE sandboxes SET metadata = metadata - ${BILLING_HELD_KEY}
       WHERE id = ${sandboxId} AND metadata ? ${BILLING_HELD_KEY}
      RETURNING id`) as unknown as unknown[];
    if (!rows.length) return false;
    await moveWatermark(tx, sandboxId, at);
    return true;
  });
  // The row cache of this process (1 s elsewhere) must not keep the held key.
  if (started) (await import('./api/sandboxes')).invalidateSbx(sandboxId);
  return started;
}

/**
 * The browser was never handed out and its sandbox is about to be deleted: nothing of its start is
 * billed. Only for a held sandbox (one whose hold was never lifted). True when it was.
 */
export async function forfeitUnbilled(sandboxId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const held = await tx.execute(sql`
      SELECT 1 FROM sandboxes WHERE id = ${sandboxId} AND metadata ? ${BILLING_HELD_KEY} FOR UPDATE`) as unknown as unknown[];
    if (!held.length) return false;
    await moveWatermark(tx, sandboxId);
    return true;
  });
}
