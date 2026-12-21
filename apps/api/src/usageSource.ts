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
 * WHAT ONE PRICED UNIT IS, per size_class. A usage row's µ$ is
 * quantity * unit_price_micros / divisor: storage rows hold GiB-seconds against
 * a per-GiB-HOUR price, egress rows bytes against a per-GiB price, build rows
 * seconds against a per-MINUTE price. Every other class is priced per unit.
 * The meters that write these rows compute their settlement micros from the
 * same table, so what a reader reports and what was accrued cannot disagree.
 */
export const USAGE_DIVISORS: Readonly<Record<string, number>> = {
  storage: 3600,
  egress_bytes: 1024 * 1024 * 1024,
  // Bytes through the residential proxy, both directions (residentialProxy.ts).
  residential_bytes: 1024 * 1024 * 1024,
  // Worker object-storage bytes a PUT stores, priced per GiB (workerStorage.ts).
  worker_storage_bytes: 1024 * 1024 * 1024,
  build_seconds: 60,
  // Named-model inference (inferenceModels.ts): tokens against a per-1M-token price.
  input_mtok: 1_000_000,
  cached_input_mtok: 1_000_000,
  output_mtok: 1_000_000,
  // Audio inference (inferenceModels.ts AUDIO_MODELS): seconds of transcribed
  // audio against a per-HOUR price, and spoken characters against a per-1M price.
  audio_seconds: 3600,
  tts_mchars: 1_000_000,
};

/**
 * The µ$ of a usage row, as SQL. THE ONE expression every reader sums, so a
 * new priced class is right everywhere the day its divisor is added above.
 * `alias` qualifies the columns (`be` for `be.quantity`).
 */
export function usageMicros(alias = ''): SQL {
  if (!/^[a-z_]*$/.test(alias)) throw new Error(`usageMicros: bad alias ${alias}`);
  const p = alias ? `${alias}.` : '';
  const arms = Object.entries(USAGE_DIVISORS)
    .map(([cls, d]) => `WHEN '${cls}' THEN ${p}quantity * ${p}unit_price_micros / ${d}.0`).join(' ');
  return sql.raw(`(CASE ${p}size_class ${arms} ELSE ${p}quantity * ${p}unit_price_micros END)`);
}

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

/**
 * OVERLAP IS TESTED ON `ended_at`, NOT ON THE COALESCE.
 *
 * `COALESCE(ended_at, settled_through) >= from` is not sargable, so the
 * (org_id, ended_at) and (ended_at) indexes were never chosen and the
 * cluster-wide admin and /metrics reads sequentially scanned the whole table.
 * Split into two arms — `ended_at >= from` for closed rows, which is an index
 * range scan, OR `ended_at IS NULL AND settled_through >= from` for open ones,
 * which are bounded by twice the live sandbox count — and both are cheap.
 *
 * `settled_through` can NEVER be indexed to help here: every settlement rewrites
 * it, and indexing it would make all of those updates non-HOT, which is the one
 * thing this table cannot afford. See billingSegmentSchema.test.ts.
 *
 * The COALESCE stays in the ARITHMETIC, where it is about correctness rather
 * than access path.
 */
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

/** Raw rows, bounded above by the coverage boundary (uptime only).
 *
 * ONE ORG'S WINDOW IS A RANGE OF (org_id, ts), when the reader is org-scoped.
 * With the org only in the caller's outer WHERE, the planner chose between
 * bill_org_ts_idx and billing_ts_idx on its row estimate. That estimate comes
 * from the whole table, where one org can be 16% of the rows (prod 2026-10-31,
 * pg_stats n_distinct 13), so it expected ~156k rows for a month in which that
 * org had 9,747. It picked billing_ts_idx and walked EVERY org's month, 1.31M
 * rows cold: the spend-local month-to-date read and GET /v1/billing/usage hit
 * the 30 s statement_timeout every hour (25 s for one user request). A row
 * comparison is a range only bill_org_ts_idx can serve, so the read touches the
 * org's own rows whatever the estimate says: 359 ms cold for that month. */
function rawSide(from: SQL, to: SQL | null, org?: string): SQL {
  const C = compactReadFrom();
  // A create row is never superseded by a segment, so it is never cut off at C.
  const cut = C ? sql` AND (event_type <> 'sandbox.uptime' OR ts < ${tsLit(C)})` : sql``;
  if (org !== undefined) {
    return sql`
    SELECT org_id, sandbox_id, user_id, event_type, size_class,
           quantity::numeric AS quantity, unit_price_micros, ts, storage_tier
      FROM billing_events
     WHERE (org_id, ts) >= (${org}::text, ${from})
       AND (org_id, ts) < (${org}::text, ${to ?? sql`'infinity'::timestamptz`})${cut}`;
  }
  const upper = to ? sql` AND ts < ${to}` : sql``;
  return sql`
    SELECT org_id, sandbox_id, user_id, event_type, size_class,
           quantity::numeric AS quantity, unit_price_micros, ts, storage_tier
      FROM billing_events
     WHERE ts >= ${from}${upper}${cut}`;
}

/** Request receipts captured while the raw-row sink was off. Unchanged by C. */
function requestSide(from: SQL, to: SQL | null): SQL {
  const upper = to ? sql` AND ts < ${to}` : sql``;
  return sql`
    SELECT org_id, sandbox_id, user_id, 'sandbox.requests' AS event_type,
           'requests' AS size_class, quantity::numeric AS quantity, unit_price_micros, ts,
           NULL::text AS storage_tier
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
           ${tsExpr} AS ts, NULL::text AS storage_tier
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
export function usagePeriod(periodStart: Date | number | string, org?: string): SQL {
  const C = compactReadFrom();
  // NORMALISED TO THE CONTAINING UTC MONTH, rather than trusted.
  //
  // The predicate below is an equality on period_start, which is what makes this
  // read exact. A caller passing a non-aligned instant would otherwise get an
  // answer assembled from two different definitions of "period": the raw side
  // counting from that instant and the segment side matching no segment at all.
  // Measured before this: usagePeriod('2026-09-15') returned 0 for a month with
  // usage in it, and usagePeriod('2026-08-01') counted September's segment as
  // August's. Every current caller is month-aligned, so normalising is a no-op
  // for them and turns a silent wrong number into a merely coarse one for anyone
  // who drifts.
  const raw = typeof periodStart === 'string' ? Date.parse(periodStart)
            : periodStart instanceof Date ? periodStart.getTime() : periodStart;
  const d = new Date(raw);
  const startMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const endMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  const from = tsLit(startMs);
  const to = tsLit(endMs);
  const segs = C
    ? sql` UNION ALL ${segmentSide(
        sql`g.period_start = ${from} AND g.settled_through >= ${tsLit(C)}`,
        sql`1`,
        sql`COALESCE(g.ended_at, g.settled_through)`)}`
    : sql``;
  // The raw side is bounded to the SAME month, so the two halves answer the same
  // question. Without the upper bound a closed month would have counted every
  // later month's rows as well.
  return sql`(${rawSide(from, to, org)} UNION ALL ${requestSide(from, to)}${segs})`;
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
export function usageWindow(fromMs: Date | number, toMs?: Date | number | null, org?: string): SQL {
  const C = compactReadFrom();
  const from = tsLit(fromMs);
  // OMIT `to` FOR AN "UP TO NOW" READ. These readers had no upper bound at all
  // before, and giving them one from Date.now() introduced a clock split: `ts` is
  // stamped by the DATABASE clock and the bound came from the APPLICATION clock,
  // which live on different hosts. Measured with two rows a couple of seconds
  // either side of the instant, two readers on the same org disagreed by 2x --
  // exactly the "two readers disagreeing about one customer's spend" this module
  // exists to prevent. A window with a real end still passes one.
  const to = toMs == null ? null : tsLit(toMs);
  if (!C) return sql`(${rawSide(from, to, org)} UNION ALL ${requestSide(from, to)})`;
  const { where, share } = windowSegments(C, from, to);
  return sql`(${rawSide(from, to, org)} UNION ALL ${requestSide(from, to)}
    UNION ALL ${segmentSide(where, share, sql`COALESCE(g.ended_at, g.settled_through)`)})`;
}

/** The segments (alias `g`) a window reads, and the share of each that falls in it (usageWindow's rule). */
function windowSegments(C: string, from: SQL, to: SQL | null): { where: SQL; share: SQL } {
  const hi = to ? sql`LEAST(COALESCE(g.ended_at, g.settled_through), ${to})`
                : sql`COALESCE(g.ended_at, g.settled_through)`;
  const upperOk = to ? sql` AND COALESCE(g.ended_at, g.settled_through) < ${to}` : sql``;
  const share = sql`
    CASE WHEN ${UNIFORM} THEN
           GREATEST(0, EXTRACT(EPOCH FROM (${hi} - GREATEST(g.started_at, ${from}))))::numeric / ${SPAN}
         WHEN COALESCE(g.ended_at, g.settled_through) >= ${from}${upperOk} THEN 1
         ELSE 0 END`;
  const where = sql`g.settled_through >= ${tsLit(C)}${to ? sql` AND g.started_at < ${to}` : sql``}
      AND (g.ended_at >= ${from} OR (g.ended_at IS NULL AND g.settled_through >= ${from}))`;
  return { where, share };
}

/**
 * GPU-seconds from `fromMs` to now, by sandbox: { sandbox_id, secs }. Apart from the priced classes, so no sum of
 * cost can meet them: a cpu row's gpu_secs below the coverage boundary, a segment's billed_secs * gpus above it.
 * It starts from the org's GPU sandboxes, so an org without any reads neither table.
 */
export function gpuUsage(org: string, fromMs: Date | number, sandboxId?: string): SQL {
  const C = compactReadFrom();
  const from = tsLit(fromMs);
  const segs = C ? windowSegments(C, from, null) : null;
  return sql`
    WITH gpu AS MATERIALIZED (
      SELECT id FROM sandboxes WHERE org_id = ${org} AND gpus > 0${sandboxId ? sql` AND id = ${sandboxId}` : sql``}
    )
    SELECT sandbox_id, SUM(secs)::float8 AS secs FROM (
      SELECT e.sandbox_id, e.gpu_secs::numeric AS secs
        FROM gpu JOIN billing_events e ON e.sandbox_id = gpu.id
       WHERE e.ts >= ${from} AND e.gpu_secs > 0${C ? sql` AND e.ts < ${tsLit(C)}` : sql``}
      ${segs ? sql`UNION ALL
      SELECT g.sandbox_id, (g.billed_secs * g.gpus)::numeric * (${segs.share})
        FROM gpu JOIN billing_usage_segments g ON g.sandbox_id = gpu.id
       WHERE g.gpus > 0 AND ${segs.where}` : sql``}
    ) u GROUP BY sandbox_id`;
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
  // BUCKETS ARE BUILT IN UTC, EXPLICITLY.
  //
  // date_trunc truncates in the SESSION timezone, and adding an interval to a
  // timestamptz is DST-aware in that zone. The raw side of the series reader
  // buckets with `ts AT TIME ZONE 'UTC'`, so a session on any non-UTC zone put
  // the two sides on DIFFERENT GRIDS: measured at +05:30, hour buckets landed at
  // :30 past each UTC hour and a whole day's spend was reported against the
  // previous calendar day -- a day on which the sandbox did not exist.
  //
  // So the walk happens in plain UTC `timestamp` and is converted back only at
  // the edges. That also makes a 'day' bucket exactly 24 hours in a DST zone
  // rather than 23 or 25.
  const bstart = sql`(b.bucket_utc AT TIME ZONE 'UTC')`;
  const bend = sql`((b.bucket_utc + ${iv}) AT TIME ZONE 'UTC')`;
  // EVERY EDGE IS CLAMPED TO THE WINDOW AS WELL AS THE BUCKET.
  //
  // Clamping to the bucket alone lets a segment contribute time from outside the
  // requested window: the first bucket starts at or before `from`, the last can
  // extend past `to`, and both were being measured from the bucket edge.
  // Measured on a uniform segment: a 10:00-14:00 segment over a 12:20-23:00
  // window reported 7200 seconds where the window contains 6000, and summing the
  // buckets of two adjacent aligned day-windows returned 10800 seconds for a
  // 7200-second segment.
  const lo = sql`GREATEST(g.started_at, ${bstart}, ${from})`;
  const hi = sql`LEAST(COALESCE(g.ended_at, g.settled_through), ${bend}, ${to})`;
  const share = sql`
    CASE WHEN ${UNIFORM} THEN
           GREATEST(0, EXTRACT(EPOCH FROM (${hi} - ${lo})))::numeric / ${SPAN}
         -- The wholesale branch is bounded by the WINDOW too, not just the
         -- bucket: a capped segment ending after the window was landing in the last
         -- bucket in full even though the window excludes it entirely.
         WHEN COALESCE(g.ended_at, g.settled_through) >= GREATEST(${bstart}, ${from})
          AND COALESCE(g.ended_at, g.settled_through) <  LEAST(${bend}, ${to}) THEN 1
         ELSE 0 END`;
  // The class explosion happens AFTER the bucket join and after `share` has been
  // filtered, so a segment that contributes nothing to a bucket costs one row
  // rather than three. On a fleet of long-lived segments -- which is the whole
  // point of the table -- that cross product is the dominant cost of this query.
  const exploded = sql`
    SELECT s.org_id, s.sandbox_id, s.user_id,
           'sandbox.uptime' AS event_type, q.size_class,
           (q.qty::numeric * s.share) AS quantity,
           q.price AS unit_price_micros,
           s.bucket_start AS ts, NULL::text AS storage_tier
      FROM (
        SELECT g.org_id, g.sandbox_id, g.user_id,
               g.cpu_secs, g.ram_gib_secs, g.storage_gib_secs,
               g.cpu_price_micros, g.ram_price_micros, g.storage_price_micros,
               ${bstart} AS bucket_start,
               (${share}) AS share
          FROM billing_usage_segments g
          CROSS JOIN LATERAL generate_series(
                 date_trunc(${step}, GREATEST(g.started_at, ${from}) AT TIME ZONE 'UTC'),
                 LEAST(COALESCE(g.ended_at, g.settled_through), ${to}) AT TIME ZONE 'UTC',
                 ${iv}) AS b(bucket_utc)
         WHERE g.settled_through >= ${tsLit(C)}
           AND g.started_at < ${to}
           AND (g.ended_at >= ${from} OR (g.ended_at IS NULL AND g.settled_through >= ${from}))
           -- generate_series is INCLUSIVE of its stop value, so a segment whose
           -- effective end lands exactly on a bucket boundary produced one bucket
           -- past the end of the window and was given a full share there.
           AND ${bstart} < ${to}
      ) s
      CROSS JOIN LATERAL (VALUES
              ('cpu',     s.cpu_secs,         s.cpu_price_micros),
              ('ram_gib', s.ram_gib_secs,     s.ram_price_micros),
              ('storage', s.storage_gib_secs, s.storage_price_micros)
            ) AS q(size_class, qty, price)
     WHERE s.share > 0 AND q.qty > 0 AND q.price IS NOT NULL`;
  return sql`(${raw} UNION ALL ${exploded})`;
}
