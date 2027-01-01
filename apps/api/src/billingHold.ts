// A browser's sandbox is not billed until the browser is handed out (browsers/service.ts).
//
// The browsers service asks for its sandbox through the service channel only it can use
// (api/sandboxes.ts serviceMetadataOf: browserBillingHeld, stripped from any caller's metadata), and
// the sandbox create opens its billing watermark held (sandbox_billing_watermark.held, in the same
// transaction as the sandbox row). The usage sampler skips a held watermark (billing.ts candidate
// walk), so nothing of a starting browser is billed while its create runs. Then:
//   - handed out (its ready mark): startBilling lifts the hold and moves the watermark to that
//     instant, in one statement. The browser is billed from its hand-out on, by the sampler and
//     every terminal flush, as any sandbox.
//   - never handed out (its create failed, was abandoned, or the browser was deleted while
//     starting): forfeitUnbilled moves the watermark to now before the sandbox is deleted, so the
//     delete's flush (and any later one) bills nothing of the start. A failed create costs nothing.
// The watermark is the compare-and-swap anchor every biller claims an interval against
// (db/schema.ts sandboxBillingWatermark), so a biller that read the old one bills nothing; the
// accumulators' open_ver is bumped for the same reason, as an undelete's reopen does
// (api/sandboxes.ts restore).
import { sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { billingSinks } from './config';

/** The service channel's key for a held create (api/sandboxes.ts serviceMetadataOf). */
export const BILLING_HELD_KEY = 'browserBillingHeld';

/** Moves a held, unfinalized watermark to `at` (now when absent), never backwards; `lift` also ends
 *  the hold. True when the sandbox was held. */
async function moveHeld(sandboxId: string, at: Date | undefined, lift: boolean): Promise<boolean> {
  const rows = await db.execute(moveHeldSql(sandboxId, at, lift)) as unknown as unknown[];
  return rows.length > 0;
}

/** moveHeld's UPDATE, RETURNING the sandbox when it was held; `onlyIf` narrows it further. */
function moveHeldSql(sandboxId: string, at: Date | undefined, lift: boolean, onlyIf?: SQL): SQL {
  // Moving past unbilled startup is a zero-usage interval. Stamp the same
  // CAS update as the segment writers, without adding any usage or debit.
  const stamp = billingSinks().accumulators
    ? sql`, open_ver = open_ver + 1, seg_writer_at = clock_timestamp()`
    : sql``;
  const to = at ? sql`${at.toISOString()}::timestamptz` : sql`now()`;
  return sql`
    UPDATE sandbox_billing_watermark
       SET billed_through = GREATEST(billed_through, ${to}),
           storage_billed_through = GREATEST(coalesce(storage_billed_through, billed_through), ${to}),
           updated_at = now()${lift ? sql`, held = NULL` : sql``}${stamp}
     WHERE sandbox_id = ${sandboxId} AND held IS TRUE AND finalized_at IS NULL${onlyIf ? sql` AND (${onlyIf})` : sql``}
    RETURNING sandbox_id`;
}

/**
 * The browser was handed out at `at` (its ready mark; now when absent): billing starts then. True
 * when the sandbox was held (a second call, or a sandbox never held, changes nothing).
 */
export const startBilling = (sandboxId: string, at?: Date): Promise<boolean> => moveHeld(sandboxId, at, true);

/** startBilling as a statement, for a caller that starts billing in the same transaction as the hand-out
 *  it bills from (browsers/service.ts claimFromPool's fast hand-out): only while `onlyIf` holds. */
export const startBillingSql = (sandboxId: string, at: Date, onlyIf?: SQL): SQL => moveHeldSql(sandboxId, at, true, onlyIf);

/**
 * The browser was never handed out and its sandbox is about to be deleted: nothing of its start is
 * billed. Only for a held sandbox (one whose hold was never lifted). True when it was.
 */
export const forfeitUnbilled = (sandboxId: string): Promise<boolean> => moveHeld(sandboxId, undefined, false);
