/**
 * The three statements a batch of segment plans becomes.
 *
 * Set-based on purpose: a 1,000-sandbox cycle adds THREE statements to the
 * settlement transaction, not 3,000. The period accumulators already work this
 * way and for the same reason — the transaction that holds the watermark claim
 * is the one every other biller is serialized behind, so its statement count is
 * the fleet's metering latency.
 *
 * ── WHY THERE IS NO `ON CONFLICT DO NOTHING` HERE ─────────────────────────
 *
 * The table's own comment used to require one. It is the wrong primitive, and
 * the reason is worth stating because it looks like a safety measure.
 *
 * A segment is only ever written by the transaction that WON the watermark
 * compare-and-swap. Exactly-once is therefore inherited from a fence that
 * already exists: a settlement that lost the claim writes no rows, no accrual
 * and no segment, and a retry after an unknown COMMIT re-reads the watermark,
 * finds it moved, matches zero rows and writes nothing. Under that fence a
 * duplicate segment CANNOT happen.
 *
 * So if one does, it is a fence bug — and ON CONFLICT DO NOTHING would respond
 * to a fence bug by keeping the watermark advance and silently discarding the
 * evidence, leaving the watermark past seconds recorded in no segment. Letting
 * it raise rolls the whole batch back, which the sampler already handles as
 * "deferred, billed next cycle". The two unique indexes exist to convert a fence
 * bug into a rollback instead of a corruption, and the count assertions below do
 * the same for the UPDATEs, which have no unique index to raise for them.
 */

import { sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { lit, numLit } from './billingAccumulator';
import type { SegmentPlan, OpenOp } from './billingSegments';

type Executor = { execute: (q: any) => Promise<any> };

/** ISO text for a timestamptz literal. */
const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * A statement wrote a different number of rows than the plan said it would.
 *
 * Thrown, never logged-and-continued: the caller is inside the settlement
 * transaction, so throwing rolls back the watermark claim along with the rows,
 * and the interval is simply retried. Swallowing it would advance the watermark
 * past usage no segment recorded — the one failure mode that is both silent and
 * permanent.
 */
export class SegmentPlanMismatch extends Error {
  constructor(readonly op: string, readonly expected: number, readonly actual: number) {
    super(`billing: segment ${op} touched ${actual} row(s), expected ${expected} — ` +
          `the watermark fence did not hold; rolling this batch back`);
    this.name = 'SegmentPlanMismatch';
  }
}

function rowsFor(op: OpenOp): string {
  const n = (v: number | null, what: string) => (v == null ? 'NULL' : numLit(v, what));
  return '(' + [
    lit(`seg_${ulid()}`),
    lit(op.sandboxId),
    lit(op.orgId),
    op.userId == null ? 'NULL::text' : lit(op.userId),
    `${lit(iso(op.startedAtMs))}::timestamptz`,
    op.endedAtMs == null ? 'NULL::timestamptz' : `${lit(iso(op.endedAtMs))}::timestamptz`,
    `${lit(iso(op.periodStartMs))}::timestamptz`,
    lit(op.kind),
    n(op.cpu, 'cpu'), n(op.ramMb, 'ram_mb'), n(op.diskGb, 'disk_gb'),
    n(op.cpuPriceMicros, 'cpu_price_micros'),
    n(op.ramPriceMicros, 'ram_price_micros'),
    n(op.storagePriceMicros, 'storage_price_micros'),
    numLit(op.cpuSecs, 'cpu_secs'),
    numLit(op.ramGibSecs, 'ram_gib_secs'),
    numLit(op.storageGibSecs, 'storage_gib_secs'),
    numLit(op.micros, 'accrued_micros'),
    numLit(op.billedSecs, 'billed_secs'),
    // 1, NOT the column default of 0. The settlement that OPENS a segment is a
    // settlement, and settle_count is the slack term in the uniformity bound
    // (span - billed_secs <= settle_count) -- one sub-second remainder per
    // settlement. Starting at 0 makes the bound one second too tight and would
    // report a perfectly uniform segment as non-apportionable.
    '1',
    `${lit(iso(op.settledThroughMs))}::timestamptz`,
    op.closeReason == null ? 'NULL::text' : lit(op.closeReason),
    numLit(op.segmentVersion, 'segment_version'),
    // Its GPU-seconds are billed_secs * gpus (usageSource.ts).
    numLit(op.gpus ?? 0, 'gpus'),
    op.gpuModel == null ? 'NULL::text' : lit(op.gpuModel),
    op.gpuPriceMicros == null ? 'NULL::bigint' : numLit(op.gpuPriceMicros, 'gpu_price_micros'),
  ].join(',') + ')';
}

/**
 * Apply a batch of plans inside the caller's settlement transaction.
 *
 * MUST be called only for sandboxes whose compare-and-swap WON, and only after
 * it won — the plans were built against the pre-claim view of the open segments,
 * and the claim is what makes that view still true.
 */
function segmentStatements(plans: readonly SegmentPlan[]): { query: SQL; op: string; expected: number }[] {
  const statements: { query: SQL; op: string; expected: number }[] = [];
  const accumulate = plans.flatMap((p) => p.accumulate);
  const close = plans.flatMap((p) => p.close);
  const open = plans.flatMap((p) => p.open);

  if (accumulate.length > 0) {
    const values = accumulate.map((a) => '(' + [
      lit(a.id),
      numLit(a.cpuSecs, 'cpu_secs'),
      numLit(a.ramGibSecs, 'ram_gib_secs'),
      numLit(a.storageGibSecs, 'storage_gib_secs'),
      numLit(a.micros, 'accrued_micros'),
      numLit(a.secs, 'billed_secs'),
      `${lit(iso(a.settledThroughMs))}::timestamptz`,
    ].join(',') + ')').join(',');
    // Note which columns this touches: cpu_secs, ram_gib_secs, storage_gib_secs,
    // accrued_micros, billed_secs, settled_through, settle_count. NONE of them is
    // indexed, and that is enforced by billingSegmentSchema.test.ts rather than
    // by hope — it is what keeps this update HOT, and a HOT update is the whole
    // reason an open segment can absorb 1,440 settlements a day without the heap
    // growing by 1,440 tuples.
    const query = sql`
      UPDATE billing_usage_segments seg
         SET cpu_secs         = seg.cpu_secs         + v.cpu_secs::bigint,
             ram_gib_secs     = seg.ram_gib_secs     + v.ram_gib_secs::bigint,
             storage_gib_secs = seg.storage_gib_secs + v.storage_gib_secs::bigint,
             accrued_micros   = seg.accrued_micros   + v.micros::numeric,
             billed_secs      = seg.billed_secs      + v.secs::bigint,
             settled_through  = v.settled_through,
             settle_count     = seg.settle_count     + 1
        FROM (VALUES ${sql.raw(values)})
          AS v(id, cpu_secs, ram_gib_secs, storage_gib_secs, micros, secs, settled_through)
       WHERE seg.id = v.id AND seg.ended_at IS NULL
      RETURNING seg.id`;
    statements.push({ query, op: 'accumulate', expected: accumulate.length });
  }

  if (close.length > 0) {
    const values = close.map((c) => `(${lit(c.id)},${lit(c.reason)})`).join(',');
    // ended_at is taken from the row's OWN settled_through rather than from a
    // JS-derived instant. Two reasons, both load-bearing: Postgres keeps
    // microsecond precision that a JS Date truncates, so a round-tripped value
    // would leave ended_at a few hundred microseconds below settled_through and
    // trip the CHECK; and the segment must end where it last BILLED, not where
    // the settlement that noticed the discontinuity happens to start.
    const query = sql`
      UPDATE billing_usage_segments seg
         SET ended_at = seg.settled_through, close_reason = v.reason
        FROM (VALUES ${sql.raw(values)}) AS v(id, reason)
       WHERE seg.id = v.id AND seg.ended_at IS NULL
      RETURNING seg.id`;
    statements.push({ query, op: 'close', expected: close.length });
  }

  if (open.length > 0) {
    const values = open.map(rowsFor).join(',');
    const query = sql`
      INSERT INTO billing_usage_segments
        (id, sandbox_id, org_id, user_id, started_at, ended_at, period_start, bill_state,
         cpu, ram_mb, disk_gb, cpu_price_micros, ram_price_micros, storage_price_micros,
         cpu_secs, ram_gib_secs, storage_gib_secs, accrued_micros, billed_secs,
         settle_count, settled_through, close_reason, segment_version, gpus, gpu_model, gpu_price_micros)
      VALUES ${sql.raw(values)}
      RETURNING id`;
    statements.push({ query, op: 'open', expected: open.length });
  }
  return statements;
}

export async function applySegmentPlans(ex: Executor, plans: readonly SegmentPlan[]): Promise<void> {
  for (const { query, op, expected } of segmentStatements(plans)) {
    const res = await ex.execute(query) as any[];
    if (res.length !== expected) throw new SegmentPlanMismatch(op, expected, res.length);
  }
}

/** Ordered plan SQL with count assertions enforced BEFORE a following COMMIT.
 * A mismatch raises division_by_zero and aborts the transaction. The denominator
 * depends on the aggregate (never a constant-foldable 1/0 in a dead CASE arm).
 * Keep the mutations as separate statements: closes must precede opens, and
 * each following statement must see the previous one's writes.
 * Only for a settlement owner that has already won its locked watermark claim.
 */
export function guardedSegmentPlanQueries(plans: readonly SegmentPlan[]): SQL[] {
  return segmentStatements(plans).map(({ query, expected }) => sql`
    WITH changed AS (${query})
    SELECT 1 / CASE WHEN count(*) = ${expected} THEN 1 ELSE 0 END AS checked
      FROM changed`);
}

/**
 * Close every open segment for a set of sandboxes, out of band.
 *
 * For the three watermark writers that are NOT settlements and therefore have no
 * plan: the re-anchor after metering resumes, the reconciler's stale close-out,
 * and the read-side cutover. Each of them moves or invalidates an anchor without
 * billing anything, and a segment left open across that would later be extended
 * by a settlement whose base has nothing to do with where it stopped.
 *
 * Callers MUST also bump `open_ver` in the same transaction, so an in-flight
 * settlement that read these segments loses its claim rather than accumulating
 * into a row this just closed.
 */
export function closeOpenSegmentsQuery(
  reason: string,
  where: { sandboxIds?: readonly string[]; all?: boolean; kinds?: readonly string[] },
): SQL | null {
  if (!where.all && (!where.sandboxIds || where.sandboxIds.length === 0)) return null;
  const scope = where.all
    ? sql``
    : sql` AND sandbox_id IN (${sql.raw(where.sandboxIds!.map(lit).join(','))})`;
  const kinds = where.kinds && where.kinds.length > 0
    ? sql` AND bill_state IN (${sql.raw(where.kinds.map(lit).join(','))})`
    : sql``;
  return sql`
    UPDATE billing_usage_segments
       SET ended_at = settled_through, close_reason = ${reason}
     WHERE ended_at IS NULL${scope}${kinds}
    RETURNING id`;
}

export async function closeOpenSegments(
  ex: Executor,
  reason: string,
  where: { sandboxIds?: readonly string[]; all?: boolean; kinds?: readonly string[] },
): Promise<number> {
  const query = closeOpenSegmentsQuery(reason, where);
  if (!query) return 0;
  const res = await ex.execute(query) as any[];
  return res.length;
}
