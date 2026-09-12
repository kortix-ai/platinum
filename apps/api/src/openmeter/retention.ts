// Bounded retention for the shadow outbox.
//
// Delivered rows otherwise accumulate for ever. Every one of them is paid for
// three times: by the partial index behind the backlog probe, by the delivery
// scan's own indexes, and by the reconciliation read that sums a period. A
// table that only grows makes the cheapest operation in this integration -- "is
// the backlog above the ceiling" -- get slower every day, for rows that have
// nothing left to say individually.
//
// ── WHAT MAY NEVER BE DELETED ──────────────────────────────────────────────
//
//   * pending and delivering rows: they are undelivered usage. Deleting one is
//     silent loss, which is the failure this whole integration exists to detect.
//   * quarantined rows: a human has to resolve them, and the payload is the
//     only record of what the aggregator refused.
//   * anything inside the aggregator's deduplication window: a resend is only
//     idempotent while the aggregator still remembers the id, and an
//     investigation into a suspected double count needs the row that was sent.
//   * anything a reconciliation sweep still re-checks.
//
// The floor below enforces all four regardless of what an operator sets, so the
// knob can be turned down without turning off the guarantees.
//
// ── AND WHY A DELETE ALONE WOULD BE WRONG ──────────────────────────────────
//
// Reconciliation compares what native committed, what capture recorded, and
// what the aggregator reports. The middle number is read from this table. Delete
// delivered rows on age and every older period starts reporting a mismatch
// against its own history -- retention would manufacture the discrepancy it
// exists to keep cheap to find. So a pruned row's quantity is folded into
// `billing_usage_export_rollup` in the SAME statement that removes it, and the
// reconciler reads outbox plus rollup. The fold and the delete cannot come
// apart: there is no window in which a row is gone and unaccounted for.

import { sql } from 'drizzle-orm';
import { cfgNumber, K } from '../config';

export type RetentionDeps = {
  db: { execute: (q: any) => Promise<any> };
  now: () => number;
  /** The aggregator's deduplication window, in ms. The floor is derived from
   *  it, so a shorter window genuinely allows shorter retention. */
  dedupWindowMs: () => number;
};

/** Extra margin over the deduplication window. Matches the exporter's own
 *  margin: inside it a resend is idempotent, and a row that could still be
 *  resent must still exist. */
const DEDUP_MARGIN_MS = 2 * 24 * 3600_000;
/** Rows removed per statement. Small enough that the delete never holds a long
 *  transaction on a table the settlement path inserts into. */
export const PRUNE_BATCH = 1_000;
/** Statements per run. The pruner is scheduled, so an oversized backlog is
 *  worked down over several runs rather than in one long transaction. */
const MAX_BATCHES = 50;

/** The cutoff a run may prune behind, honouring every floor.
 *
 * Returns null when retention is disabled, which is the shipped default: the
 * integration must not start deleting anything because it was deployed. */
export function retentionCutoffMs(deps: RetentionDeps, reconcileLookbackMs: number): number | null {
  const days = Math.max(0, Math.round(cfgNumber(K.USAGE_EXPORT_RETENTION_DAYS)));
  if (days <= 0) return null;
  const configured = days * 24 * 3600_000;
  // The floor, not a suggestion. A row younger than the deduplication window
  // can still be resent, and a period the reconciler still re-checks still
  // needs its rows even though the rollup would cover the sum -- an id-level
  // investigation cannot be done against a rollup.
  const floor = Math.max(deps.dedupWindowMs() + DEDUP_MARGIN_MS, reconcileLookbackMs);
  return deps.now() - Math.max(configured, floor);
}

export type PruneResult = { pruned: number; rolled: number; batches: number; cutoff: string | null };

/** Fold and remove one bounded slice of delivered history.
 *
 * BOTH timestamps are tested. `delivered_at` is when the row stopped being
 * needed for delivery; `usage_ts` is the period it belongs to, and a period is
 * what reconciliation asks about. A late settlement delivers an old period's
 * row today, and pruning it on `delivered_at` alone would leave a period whose
 * rows were removed at three different ages. */
export async function pruneDelivered(deps: RetentionDeps, reconcileLookbackMs: number): Promise<PruneResult> {
  const cutoffMs = retentionCutoffMs(deps, reconcileLookbackMs);
  if (cutoffMs === null) return { pruned: 0, rolled: 0, batches: 0, cutoff: null };
  const cutoff = new Date(cutoffMs).toISOString();
  let pruned = 0, rolled = 0, batches = 0;

  for (let i = 0; i < MAX_BATCHES; i++) {
    // One statement. The fold and the delete share a snapshot and a
    // transaction, so there is no instant at which a row has been removed and
    // not yet counted. SKIP LOCKED so a concurrent pruner (blue-green runs two
    // control planes briefly) takes different rows rather than blocking.
    const rows: any = await deps.db.execute(sql`
      WITH doomed AS (
        SELECT id, org_id, meter, usage_ts, quantity, delivered_at
          FROM billing_usage_outbox
         WHERE state = 'delivered'
           AND delivered_at IS NOT NULL
           AND delivered_at < ${cutoff}::timestamptz
           AND usage_ts    < ${cutoff}::timestamptz
         ORDER BY delivered_at
         LIMIT ${PRUNE_BATCH}
         FOR UPDATE SKIP LOCKED
      ), folded AS (
        INSERT INTO billing_usage_export_rollup
          (org_id, meter, usage_ts, delivered_quantity, delivered_events,
           first_delivered_at, last_delivered_at, pruned_at)
        SELECT org_id, meter, usage_ts, SUM(quantity), COUNT(*),
               MIN(delivered_at), MAX(delivered_at), now()
          FROM doomed GROUP BY org_id, meter, usage_ts
        ON CONFLICT (org_id, meter, usage_ts) DO UPDATE SET
          delivered_quantity = billing_usage_export_rollup.delivered_quantity + EXCLUDED.delivered_quantity,
          delivered_events   = billing_usage_export_rollup.delivered_events + EXCLUDED.delivered_events,
          first_delivered_at = LEAST(billing_usage_export_rollup.first_delivered_at, EXCLUDED.first_delivered_at),
          last_delivered_at  = GREATEST(billing_usage_export_rollup.last_delivered_at, EXCLUDED.last_delivered_at),
          pruned_at          = now()
        RETURNING 1
      ), gone AS (
        DELETE FROM billing_usage_outbox o
         USING doomed d
         WHERE o.id = d.id
        RETURNING o.id
      )
      SELECT (SELECT count(*)::int FROM gone) AS pruned,
             (SELECT count(*)::int FROM folded) AS rolled`);
    const r = (rows as any[])[0] ?? {};
    const n = Number(r.pruned ?? 0);
    rolled += Number(r.rolled ?? 0);
    pruned += n;
    batches++;
    if (n < PRUNE_BATCH) break;
  }
  return { pruned, rolled, batches, cutoff };
}
