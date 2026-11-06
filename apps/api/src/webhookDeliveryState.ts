// webhook_deliveries.status: the state set and its transitions, in one place.
//
//   pending ──first attempt ok──▶ success
//      │    ──first attempt failed / orphan re-arm──▶ failed
//   failed ──retry ok──▶ success
//      │   ──retry failed──▶ failed (attempt + 1)
//      └── ──out of attempts / hook gone──▶ dead_letter
//
// success and dead_letter are terminal (the manual retry route re-arms a
// dead_letter row by hand). The schema comment (db/schema.ts) is the only other
// place these are written down.
//
// Two attempts can be in flight for one row: a first fire slower than the
// orphan re-arm, or a retry whose claim lease ran out mid-request. Each outcome
// write therefore carries the FENCE its attempt claimed under, and moves the row
// only if that fence still holds, so a late attempt cannot overwrite a newer
// one's outcome or move `attempt` backwards.
import { and, eq, sql } from 'drizzle-orm';
import { dbGlobal } from './db/global';
import { webhookDeliveries } from './db/schema';

export const DELIVERY_STATES = ['pending', 'success', 'failed', 'dead_letter'] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** to-state -> the states it may be entered from by an attempt's outcome. */
export const DELIVERY_TRANSITIONS: Readonly<Record<Exclude<DeliveryState, 'pending'>, readonly DeliveryState[]>> = {
  success: ['pending', 'failed'],
  failed: ['pending', 'failed'],
  dead_letter: ['failed'],
};

/**
 * What one attempt owns.
 *   first  — the first fire (deliverToHook): the row is still 'pending'.
 *   retry  — a retry-loop claim: the row is 'failed' at `attempt`, with the
 *            claim's lease as its next_retry_at (text, so microseconds survive).
 */
export type DeliveryFence =
  | { kind: 'first'; id: string }
  | { kind: 'retry'; id: string; attempt: number; lease: string };

/**
 * Record an attempt's outcome if the attempt still owns the row. Returns true
 * when the row moved. Losing is not an error: another attempt got there first,
 * and its outcome stands.
 */
export async function recordDeliveryOutcome(
  fence: DeliveryFence,
  to: Exclude<DeliveryState, 'pending'>,
  values: Partial<typeof webhookDeliveries.$inferInsert>,
): Promise<boolean> {
  const from: DeliveryState = fence.kind === 'first' ? 'pending' : 'failed';
  if (!DELIVERY_TRANSITIONS[to].includes(from)) throw new Error(`webhook delivery: ${from} -> ${to} is not a transition`);
  const rows = await dbGlobal.update(webhookDeliveries).set({ ...values, status: to }).where(and(
    eq(webhookDeliveries.id, fence.id),
    eq(webhookDeliveries.status, from),
    ...(fence.kind === 'retry'
      ? [eq(webhookDeliveries.attempt, fence.attempt), sql`${webhookDeliveries.nextRetryAt} = ${fence.lease}::timestamptz`]
      : []),
  )).returning({ id: webhookDeliveries.id });
  return rows.length > 0;
}
