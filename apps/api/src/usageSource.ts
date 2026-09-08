import { sql, type SQL } from 'drizzle-orm';
import { cfgString, K } from './config';

// THE ONE SOURCE OF METERED USAGE, for every reader that reports it.
//
// It lives in its own module rather than in billing.ts because billing.ts is
// mock.module'd wholesale by several route suites; a partial stub there does not
// carry these exports, and importing them from billing.ts breaks those files at
// load with "Export named 'usageEvents' not found". Readers are spread across
// billing.ts, userSpendLimits.ts, api/admin.ts and server.ts, and a reader left
// on raw `billing_events` reports zero once the raw-row sink is off — two
// readers disagreeing about one customer's spend is worse than either number
// alone. So the seam must be importable without dragging billing.ts in.
//
// ── WHY THERE ARE NOW THREE BUILDERS AND NOT ONE FRAGMENT ─────────────────
//
// The old `usageEvents` was a fragment with no window: every reader appended its
// own `WHERE ts >= ...`. That works while every row is a point in time. A
// segment is not a point — it is a SPAN carrying the total of many settlements —
// so "which rows are in this window" and "how much of this row is in this
// window" become the same question, and it can only be answered where the window
// is known. Hence a builder per window shape:
//
//   usagePeriod(periodStart)   EXACT. Sums whole segments by period_start.
//   usageWindow(from, to)      Apportioned across an arbitrary window.
//   usageSeries(from,to,step)  Apportioned per bucket.
//
// All three emit the SAME columns the readers already consume — org_id,
// sandbox_id, user_id, event_type, size_class, quantity, unit_price_micros, ts —
// so a caller changes its FROM and drops its own `ts` predicate, and nothing
// else. Money is deliberately NOT emitted: every reader already multiplies
// quantity by unit_price_micros (with the /3600 for storage), a segment is
// single-priced by construction, and `qty * share * price` equals
// `accrued_micros * share` exactly. Emitting money would create a second way to
// compute the same number, which is how the two representations start to
// disagree.
//
// ── ENFORCEMENT MUST NEVER APPORTION ──────────────────────────────────────
//
// Apportionment is exact only to within one settlement at each window edge. That
// is fine for a usage chart and for an admin P&L that already says "approx". It
// is NOT fine for a spend limit, which is a decision, not a report: a limit that
// fires on an estimate fires on the wrong number. Every enforcement caller uses
// usagePeriod, whose answer is a SUM over an equality on period_start with no
// arithmetic at all.

/**
 * THE COVERAGE BOUNDARY.
 *
 * Before it, the per-minute rows are the record; from it, the segments are. It
 * is ONE instant, and the split is on the SETTLEMENT instant, which both
 * representations record identically: the raw row's `ts` and the segment's
 * `settled_through` after that same fold are the same value, written by the same
 * transaction.
 *
 *   raw uptime rows count iff  ts < C
 *   segments count iff         settled_through >= C
 *
 * so every settlement is counted exactly once, by exactly one side.
 *
 * Unset (the default, and the state on every deploy of this change) means the
 * segments are read by nobody and every builder degenerates to what the readers
 * did before — which is what makes shipping this a no-op until an operator
 * deliberately cuts over.
 *
 * `sandbox.create` rows are ALWAYS raw and never bounded by C: nothing folds
 * them into a segment, they are activity-driven rather than time-driven, and
 * they are why `billing_events` keeps growing (slowly) even under 'accumulators'.
 *
 * Request receipts are also unaffected. `billing_request_watermarks` is already
 * compact — one row per sandbox per hour — and its `rows_enabled` flag is frozen
 * at reservation, so a receipt either has a raw twin or it does not. That rule
 * already never double-counts and needs no boundary.
 */
export function compactReadFrom(): string | null {
  const raw = cfgString(K.COMPACT_READ_FROM);
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s.length > 0 ? s : null;
}

/** Effective span in seconds. COALESCE, never now(): a frozen segment (metering
 * disabled, a stopped disk under a flag flip) must read as frozen, not as still
 * accruing right up to the moment somebody looked. */
const SPAN = sql`EXTRACT(EPOCH FROM (COALESCE(g.ended_at, g.settled_through) - g.started_at))::numeric`;

/** The uniformity test, two-sided, with capped segments excluded outright. */
const UNIFORM = sql`(${SPAN} > 0
       AND g.close_reason IS DISTINCT FROM 'cap'
       AND ${SPAN} - g.billed_secs >= 0
       AND ${SPAN} - g.billed_secs <= g.settle_count)`;

const tsLit = (v: Date | number | string): SQL =>
  sql`${typeof v === 'string' ? v : new Date(v).toISOString()}::timestamptz`;

/** Raw rows, bounded above by the coverage boundary (uptime only). */
function rawSide(from: SQL, to: SQL | null): SQL {
  const C = compactReadFrom();
  // A create row is never superseded by a segment, so it is never cut off at C.
  const cut = C ? sql` AND (event_type <> 'sandbox.uptime' OR ts < ${tsLit(C)})` : sql``;
  const upper = to ? sql` AND ts < ${to}` : sql``;
  return sql`
    SELECT org_id, sandbox_id, user_id, event_type, size_class,
           quantity::numeric AS quantity, unit_price_micros, ts
      FROM billing_events
     WHERE ts >= ${from}${upper}${cut}`;
}

/** Request receipts captured while the raw-row sink was off. Unchanged by C. */
function requestSide(from: SQL, to: SQL | null): SQL {
  const upper = to ? sql` AND ts < ${to}` : sql``;
  return sql`
    SELECT org_id, sandbox_id, user_id, 'sandbox.requests' AS event_type,
           'requests' AS size_class, quantity::numeric AS quantity, unit_price_micros, ts
      FROM billing_request_watermarks
     WHERE NOT rows_enabled AND ts >= ${from}${upper}`;
}

/**
 * One segment exploded into the per-class rows the readers expect.
 *
 * `share` is supplied by the caller because it is the only part that depends on
 * the window shape. It must be 0 for a segment that does not belong in this
 * bucket at all, and the WHERE below drops those rather than summing zeros.
 */
function segmentSide(where: SQL, share: SQL, tsExpr: SQL): SQL {
  return sql`
    SELECT g.org_id, g.sandbox_id, g.user_id,
           'sandbox.uptime' AS event_type,
           q.size_class,
           (q.qty::numeric * (${share})) AS quantity,
           q.price AS unit_price_micros,
           ${tsExpr} AS ts
      FROM billing_usage_segments g
      CROSS JOIN LATERAL (VALUES
              ('cpu',     g.cpu_secs,         g.cpu_price_micros),
              ('ram_gib', g.ram_gib_secs,     g.ram_price_micros),
              ('storage', g.storage_gib_secs, g.storage_price_micros)
            ) AS q(size_class, qty, price)
     WHERE ${where} AND q.qty > 0 AND q.price IS NOT NULL AND (${share}) > 0`;
}

/**
 * EXACT month-to-date (or any period-aligned) usage. No apportionment.
 *
 * This is the enforcement path and the invoice path. It works because the writer
 * closes a segment when the UTC month rolls, so every segment belongs to exactly
 * one period and the read is a SUM over an equality — the same predicate
 * billing_usage_period_org is keyed by, so the two agree by construction.
 */
export function usagePeriod(periodStart: Date | number | string): SQL {
  const C = compactReadFrom();
  const from = tsLit(periodStart);
  const segs = C
    ? sql` UNION ALL ${segmentSide(
        sql`g.period_start >= ${from} AND g.settled_through >= ${tsLit(C)}`,
        sql`1`,
        sql`COALESCE(g.ended_at, g.settled_through)`)}`
    : sql``;
  return sql`(${rawSide(from, null)} UNION ALL ${requestSide(from, null)}${segs})`;
}

/**
 * Usage over an arbitrary window, apportioned.
 *
 * A uniform segment contributes `overlap / span` of its totals. A NON-uniform
 * one — a capped interval, or anything that fails the bound — is attributed
 * WHOLESALE to the window containing its effective end, exactly the way a raw
 * row is attributed wholesale to the window containing its `ts`. It is never
 * apportioned, because its accrual demonstrably was not spread across its span.
 *
 * The bound is two-sided on purpose. `span - billed_secs > settle_count` means
 * wall-clock passed that nobody billed for. `span - billed_secs < 0` means a
 * close was misaligned and the segment billed more than it spans — which a
 * one-sided test would pass while apportioning at several times the true rate.
 */
export function usageWindow(fromMs: Date | number, toMs: Date | number): SQL {
  const C = compactReadFrom();
  const from = tsLit(fromMs);
  const to = tsLit(toMs);
  if (!C) return sql`(${rawSide(from, to)} UNION ALL ${requestSide(from, to)})`;
  const share = sql`
    CASE WHEN ${UNIFORM} THEN
           GREATEST(0, EXTRACT(EPOCH FROM (
             LEAST(COALESCE(g.ended_at, g.settled_through), ${to})
             - GREATEST(g.started_at, ${from}))))::numeric / ${SPAN}
         WHEN COALESCE(g.ended_at, g.settled_through) >= ${from}
          AND COALESCE(g.ended_at, g.settled_through) <  ${to} THEN 1
         ELSE 0 END`;
  const where = sql`g.settled_through >= ${tsLit(C)}
      AND g.started_at < ${to}
      AND COALESCE(g.ended_at, g.settled_through) >= ${from}`;
  return sql`(${rawSide(from, to)} UNION ALL ${requestSide(from, to)}
    UNION ALL ${segmentSide(where, share, sql`COALESCE(g.ended_at, g.settled_through)`)})`;
}

/**
 * Usage bucketed into a time series, apportioned PER BUCKET.
 *
 * A segment is joined against every bucket it overlaps and contributes its share
 * of each. Emitting one row per segment at its effective end (which is what
 * usageWindow does) would drop a month-long span into a single hour, so this
 * cannot reuse that builder — the caller's `date_trunc(ts)` would be summing a
 * lie. `ts` is emitted as the bucket start, so a caller that still groups by
 * date_trunc gets the same answer.
 */
export function usageSeries(fromMs: Date | number, toMs: Date | number, step: 'hour' | 'day'): SQL {
  const C = compactReadFrom();
  const from = tsLit(fromMs);
  const to = tsLit(toMs);
  const raw = sql`(${rawSide(from, to)} UNION ALL ${requestSide(from, to)})`;
  if (!C) return raw;
  const iv = sql.raw(`interval '1 ${step}'`);
  const bstart = sql`b.bucket_start`;
  const bend = sql`(b.bucket_start + ${iv})`;
  const share = sql`
    CASE WHEN ${UNIFORM} THEN
           GREATEST(0, EXTRACT(EPOCH FROM (
             LEAST(COALESCE(g.ended_at, g.settled_through), ${bend})
             - GREATEST(g.started_at, ${bstart}))))::numeric / ${SPAN}
         WHEN COALESCE(g.ended_at, g.settled_through) >= ${bstart}
          AND COALESCE(g.ended_at, g.settled_through) <  ${bend} THEN 1
         ELSE 0 END`;
  const where = sql`g.settled_through >= ${tsLit(C)}
      AND g.started_at < ${to}
      AND COALESCE(g.ended_at, g.settled_through) >= ${from}`;
  // generate_series is CROSS JOINed inside segmentSide's FROM via a LATERAL on
  // the segment, so each segment only visits the buckets it can overlap.
  const exploded = sql`
    SELECT g.org_id, g.sandbox_id, g.user_id,
           'sandbox.uptime' AS event_type, q.size_class,
           (q.qty::numeric * (${share})) AS quantity,
           q.price AS unit_price_micros,
           b.bucket_start AS ts
      FROM billing_usage_segments g
      CROSS JOIN LATERAL generate_series(
             date_trunc(${step}, GREATEST(g.started_at, ${from})),
             LEAST(COALESCE(g.ended_at, g.settled_through), ${to}),
             ${iv}) AS b(bucket_start)
      CROSS JOIN LATERAL (VALUES
              ('cpu',     g.cpu_secs,         g.cpu_price_micros),
              ('ram_gib', g.ram_gib_secs,     g.ram_price_micros),
              ('storage', g.storage_gib_secs, g.storage_price_micros)
            ) AS q(size_class, qty, price)
     WHERE ${where} AND q.qty > 0 AND q.price IS NOT NULL AND (${share}) > 0`;
  return sql`(${raw} UNION ALL ${exploded})`;
}
