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
  /** Elapsed-time source for the run budget, in ms. Separate from `now`
   *  deliberately: `now` is the wall clock the cutoff is measured against and
   *  a test pins it to a constant, which would make a budget derived from it
   *  never expire. */
  elapsedMs?: () => number;
  /** Injection point for the inter-statement pause. */
  sleep?: (ms: number) => Promise<void>;
};

/** Extra margin over the deduplication window. Matches the exporter's own
 *  margin: inside it a resend is idempotent, and a row that could still be
 *  resent must still exist. */
const DEDUP_MARGIN_MS = 2 * 24 * 3600_000;
/** Rows removed per statement, by default. Small enough that the delete never
 *  holds a long transaction on a table the settlement path inserts into.
 *
 * MEASURED (PostgreSQL 16.11, 950k-row outbox, 10k organizations, one row per
 * organization-hour so every row in a batch is its own rollup group -- the
 * worst case for the fold):
 *
 *     rows/statement   ms/statement   rows/s
 *              1,000             63   15,800
 *              2,500            152   16,400
 *              5,000            282   17,700
 *             10,000            635   15,700
 *             20,000          3,731    5,400
 *
 * Throughput is flat from 1k to 10k and collapses above it, so a bigger batch
 * buys nothing and only lengthens the transaction. The batch size is therefore
 * chosen for lock-hold time, and throughput comes from the run budget and the
 * cadence instead. */
export const PRUNE_BATCH = 1_000;
/** Hard ceiling on statements per run, whatever the budget says. A run that
 *  somehow issues this many statements is malfunctioning, not busy. */
const MAX_BATCHES = 10_000;
/** Never shrink the adaptive batch below this: a batch small enough to make no
 *  progress is worse than a slow one. */
const MIN_BATCH = 100;
/** A statement slower than this is contending with live traffic. Halve the
 *  batch rather than keep holding locks for that long on a table the
 *  settlement path inserts into. */
const SLOW_BATCH_MS = 750;

/** How a run is bounded. Every field limits cost; none of them can widen what
 *  is eligible -- that is the cutoff's job, and the cutoff has its own floors. */
export type PruneLimits = {
  /** Rows per statement, i.e. how long one delete transaction holds its locks. */
  batch: number;
  /** Wall-clock budget for the whole run. Reached => the run is not drained and
   *  the caller should come back sooner, not delete more per statement. */
  budgetMs: number;
  /** Pause between statements. This, not the batch size, is what keeps a
   *  catch-up run from owning a connection out of a pool of PT_DB_POOL_MAX=8. */
  paceMs: number;
};

/** The shipped limits, from config so an operator can slow a run that is
 *  costing too much without a deploy. */
export function pruneLimits(): PruneLimits {
  return {
    batch: clamp(Math.round(cfgNumber(K.USAGE_EXPORT_RETENTION_BATCH_ROWS)), MIN_BATCH, 10_000),
    budgetMs: clamp(Math.round(cfgNumber(K.USAGE_EXPORT_RETENTION_RUN_BUDGET_MS)), 250, 60_000),
    paceMs: clamp(Math.round(cfgNumber(K.USAGE_EXPORT_RETENTION_PACE_MS)), 0, 1_000),
  };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : lo));

/** The retention window actually in force: the configured one, raised to every
 *  floor. Exported because the alert that pages when retention falls behind has
 *  to measure against the SAME window the pruner uses -- two copies of this
 *  arithmetic is how a page starts describing a cutoff nothing enforces.
 *
 * Returns null when retention is disabled, which is the shipped default. */
export function effectiveRetentionMs(o: {
  days: number; dedupWindowMs: number; reconcileLookbackMs: number;
}): number | null {
  const days = Math.max(0, Math.round(o.days));
  if (days <= 0) return null;
  // The floor, not a suggestion. A row younger than the deduplication window
  // can still be resent, and a period the reconciler still re-checks still
  // needs its rows even though the rollup would cover the sum -- an id-level
  // investigation cannot be done against a rollup.
  return Math.max(days * 24 * 3600_000, o.dedupWindowMs + DEDUP_MARGIN_MS, o.reconcileLookbackMs);
}

/** The cutoff a run may prune behind, honouring every floor.
 *
 * Returns null when retention is disabled, which is the shipped default: the
 * integration must not start deleting anything because it was deployed. */
export function retentionCutoffMs(deps: RetentionDeps, reconcileLookbackMs: number): number | null {
  const window = effectiveRetentionMs({
    days: cfgNumber(K.USAGE_EXPORT_RETENTION_DAYS),
    dedupWindowMs: deps.dedupWindowMs(),
    reconcileLookbackMs,
  });
  return window === null ? null : deps.now() - window;
}

export type PruneResult = {
  pruned: number; rolled: number; batches: number; cutoff: string | null;
  /** True when the run stopped because nothing eligible was left. FALSE means
   *  the run stopped on its budget with work still to do -- the single signal
   *  that retention is not keeping up, and what the cadence reacts to. */
  drained: boolean;
  /** Wall-clock the run spent, and the batch size it ended on. A batch size
   *  below the configured one means statements were slow enough that the run
   *  backed off rather than keep holding locks. */
  runMs: number; batchAtEnd: number; slowBatches: number;
};

/** Fold and remove one bounded slice of delivered history.
 *
 * BOTH timestamps are tested. `delivered_at` is when the row stopped being
 * needed for delivery; `usage_ts` is the period it belongs to, and a period is
 * what reconciliation asks about. A late settlement delivers an old period's
 * row today, and pruning it on `delivered_at` alone would leave a period whose
 * rows were removed at three different ages. */
export async function pruneDelivered(
  deps: RetentionDeps,
  reconcileLookbackMs: number,
  limits: PruneLimits = pruneLimits(),
): Promise<PruneResult> {
  const cutoffMs = retentionCutoffMs(deps, reconcileLookbackMs);
  const elapsed = deps.elapsedMs ?? (() => performance.now());
  const nap = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const startedAt = elapsed();
  if (cutoffMs === null) {
    return { pruned: 0, rolled: 0, batches: 0, cutoff: null, drained: true,
      runMs: 0, batchAtEnd: limits.batch, slowBatches: 0 };
  }
  const cutoff = new Date(cutoffMs).toISOString();
  let pruned = 0, rolled = 0, batches = 0, slowBatches = 0;
  // Adaptive, downward only. The configured batch is the ceiling; contention
  // lowers it and quiet lowers it back. Throughput is not what the batch size
  // buys (it is flat from 1k to 10k rows -- see PRUNE_BATCH), so shrinking it
  // under load costs almost nothing and keeps the lock hold short.
  let batch = limits.batch;
  // A run ends drained only when a statement came back short, i.e. the cutoff
  // has nothing left behind it. Stopping on the budget is NOT drained, and that
  // distinction is the whole point: it is what tells the cadence to come back
  // in seconds rather than in an hour.
  let drained = false;

  for (let i = 0; i < MAX_BATCHES; i++) {
    if (elapsed() - startedAt >= limits.budgetMs) break;
    const batchStart = elapsed();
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
         LIMIT ${batch}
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
    const took = elapsed() - batchStart;
    const r = (rows as any[])[0] ?? {};
    const n = Number(r.pruned ?? 0);
    rolled += Number(r.rolled ?? 0);
    pruned += n;
    batches++;
    if (n < batch) { drained = true; break; }
    // The floor is MIN_BATCH or the configured batch, whichever is SMALLER: a
    // floor above the configured size would make a slow statement respond by
    // deleting more rows at a time, which is the opposite of backing off.
    if (took > SLOW_BATCH_MS) {
      batch = Math.max(Math.min(MIN_BATCH, limits.batch), Math.floor(batch / 2));
      slowBatches++;
    }
    else if (took * 4 < SLOW_BATCH_MS) { batch = Math.min(limits.batch, batch * 2); }
    // Between statements, not inside one. The connection is returned to the
    // pool for the duration, so a catch-up run that has minutes of work to do
    // still leaves the pool (PT_DB_POOL_MAX=8 in production) a duty cycle it
    // can plan around instead of a continuously busy slot.
    if (limits.paceMs > 0) await nap(limits.paceMs);
  }
  return { pruned, rolled, batches, cutoff, drained,
    runMs: Math.round(elapsed() - startedAt), batchAtEnd: batch, slowBatches };
}

export type RetentionLag = {
  /** Seconds of history older than the cutoff that the pruner has not removed.
   *  0 means retention is keeping up. */
  lagSec: number;
  /** Age of the oldest delivered row, whether or not retention is enabled.
   *  With retention off this is the age of the whole table and the only
   *  number that shows an append-only table growing without a policy. */
  oldestDeliveredAgeSec: number;
  /** False when retention is disabled: nothing is being deleted at all. */
  enabled: boolean;
};

/** How far behind the cutoff the oldest unpruned row is.
 *
 * One index probe: `min(delivered_at)` over
 * billing_usage_outbox_retention_idx, which is exactly the partial index
 * (delivered_at) WHERE state = 'delivered'. It stays O(log n) on a table with
 * hundreds of millions of rows, which a count of eligible rows would not -- and
 * a probe that gets more expensive as the backlog grows is a probe that stops
 * being taken on the day it matters.
 *
 * `usage_ts` is not probed because it cannot change the answer: a row is
 * stamped with the usage hour it belongs to and delivered afterwards, so
 * usage_ts <= delivered_at always. The delete still tests both. */
export async function retentionLag(deps: RetentionDeps, reconcileLookbackMs: number): Promise<RetentionLag> {
  const cutoffMs = retentionCutoffMs(deps, reconcileLookbackMs);
  const rows: any = await deps.db.execute(sql`
    SELECT extract(epoch FROM min(delivered_at))::bigint AS oldest
      FROM billing_usage_outbox
     WHERE state = 'delivered' AND delivered_at IS NOT NULL`);
  const oldest = (rows as any[])[0]?.oldest;
  if (oldest === null || oldest === undefined) {
    return { lagSec: 0, oldestDeliveredAgeSec: 0, enabled: cutoffMs !== null };
  }
  const oldestMs = Number(oldest) * 1000;
  return {
    lagSec: cutoffMs === null ? 0 : Math.max(0, Math.round((cutoffMs - oldestMs) / 1000)),
    oldestDeliveredAgeSec: Math.max(0, Math.round((deps.now() - oldestMs) / 1000)),
    enabled: cutoffMs !== null,
  };
}
