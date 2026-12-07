// The two /metrics billing gauges that are too expensive to compute per scrape,
// computed by the uptime sampler once per cycle and kept in this process.
//
//   aec_billing_micros_last_hour                 SUM of the last hour's usage µ$
//   platinum_billing_oldest_unsettled_storage_s  age of the oldest storage watermark
//
// On prod each took ~9-10 s per scrape (the first apportions every open usage
// segment, the second walks every archived sandbox's watermark), and the scrape
// ran them for every scraper, every interval. Both only move when settlement
// writes, and settlement is the sampler, so the sampler reads them right after
// each cycle and /metrics reads the result from memory. No new table, no index.
//
// THE SQL IS THE OLD SQL, VERBATIM. Same usageWindow/usageMicros builders (and so
// the same /3600 storage divisor), same filters: finalized_at IS NULL, not
// deleted, the four storage states, disk_gb > 0, warm-pool rows excluded, the
// billable_since floor and the ARCHIVED_SETTLE_SECS credit for archived boxes.
// billingCycleGauges.int.test.ts runs this module and the old statements in one
// transaction (one now()) over seeded rows and requires equal answers.
//
// THE STORAGE AGE STAYS LIVE BETWEEN CYCLES. What is kept is the age the database
// computed (unclamped) and the app-clock instant it was read; the scrape adds the
// app-clock time elapsed since. Between cycles no settlement moves the oldest
// watermark forward, so the age really does grow with wall-clock, and only the
// app clock is used for the elapsed part (no app/DB clock split). The clamp at 0
// and the integer rounding are applied at scrape time, as GREATEST(..,0)::int did.
//
// WHERE THE VALUES EXIST. The sampler runs on the region leader only, so only
// that process has them:
//   - in the sampler process before its first read: both report 0, which is what
//     the old code reported for a missing value;
//   - in any other process: billingCycleGauges() returns null and /metrics omits
//     the two sample lines (HELP/TYPE stay). A 0 there would read as "no revenue"
//     and "fully settled" from a process that never looked, and re-running the
//     slow reads there would put the cost straight back on the scrape path.
// A failed read keeps the previous values (the storage age keeps growing from
// the last good read) and is retried on the next cycle.

import { sql } from 'drizzle-orm';
import { ARCHIVED_SETTLE_SECS } from './billingMeter';
import { usageMicros, usageWindow } from './usageSource';
import { noteMetricsQueryDuration } from './metricsQueries';

type Executor = { execute: (q: any) => Promise<any> };

export type BillingCycleRead = {
  /** The bigint as Postgres rendered it, so /metrics prints exactly what it used to. */
  microsLastHour: string;
  /** now() - MIN(effective storage watermark) in seconds, NOT clamped; null when no row qualifies. */
  storageAgeRawS: number | null;
};

/** The two statements. `nowMs` is the app-clock instant the hour window ends at, as before. */
export async function readBillingCycleGauges(ex: Executor, nowMs: number = Date.now()): Promise<BillingCycleRead> {
  const rows = (await ex.execute(sql`
    SELECT
      (SELECT COALESCE(SUM(${usageMicros()}), 0)::bigint
         FROM ${usageWindow(nowMs - 3600_000)} usage_events) AS billing_micros_last_hour,
      -- The half the compute gauge cannot see: with flags.bill_storage on a
      -- STOPPED sandbox's rootfs still accrues against storage_billed_through.
      -- Reported whatever the flag says (with it off this is simply how long
      -- storage has not been billed). Archived boxes settle only every
      -- ARCHIVED_SETTLE_SECS, so their watermark is credited that cadence.
      (SELECT EXTRACT(EPOCH FROM (now() - MIN(GREATEST(COALESCE(w.storage_billed_through, w.billed_through),
                                                       COALESCE(s.billable_since, w.storage_billed_through, w.billed_through))
                                              + CASE WHEN s.state = 'archived'
                                                     THEN ${sql.raw(`interval '${ARCHIVED_SETTLE_SECS} seconds'`)}
                                                     ELSE interval '0' END)))::float8
         FROM sandbox_billing_watermark w
         JOIN sandboxes s ON s.id = w.sandbox_id
        WHERE w.finalized_at IS NULL AND s.deleted_at IS NULL
          AND s.state IN ('running', 'stopping', 'stopped', 'archived')
          AND COALESCE(s.disk_gb, 0) > 0
          -- Root-volume sandboxes stay in: the sampler settles their storage
          -- at zero (billing.ts rootVolumeSbx), so their watermark moves too.
          AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true'
          AND w.held IS NOT TRUE) AS storage_age_raw_s
  `)) as any[];
  const r = rows?.[0] ?? {};
  const raw = r.storage_age_raw_s;
  return {
    microsLastHour: String(r.billing_micros_last_hour ?? 0),
    storageAgeRawS: raw == null ? null : Number(raw),
  };
}

let samplerHere = false;
let last: { read: BillingCycleRead; atMs: number } | null = null;
let refreshing: Promise<void> | null = null;

/** Called once by startBillingSampler: this process is the one that keeps these values. */
export function noteBillingSamplerHere(): void { samplerHere = true; }

/**
 * Re-read both values. One at a time: a read still running when the next cycle
 * asks is joined, not doubled.
 */
export function refreshBillingCycleGauges(ex: Executor, now: () => number = Date.now): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const t = now();
    const p0 = performance.now();
    try {
      last = { read: await readBillingCycleGauges(ex, t), atMs: t };
    } catch (e: any) {
      console.warn(`[billing] cycle gauges read failed; keeping the previous values: ${e?.message ?? e}`);
    } finally {
      noteMetricsQueryDuration('billing_cycle_gauges', performance.now() - p0);
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

/**
 * How often the sampler re-reads the gauges. Prod 2026-12-07 ~16:00 UTC: the read took ~22 s
 * (pg_stat_activity, 15 of 15 samples over 45 s) and ran after every 60 s cycle on a request connection,
 * so one request connection held it about a third of the time. A slow scan there holds up the requests
 * queued behind it (billingReadDb.ts). Neither gauge needs a minute's freshness: the storage age keeps
 * growing with wall-clock between reads (billingCycleGauges below), and the other is a one-hour sum.
 */
export const GAUGES_REFRESH_MS = 5 * 60_000;
let lastStartedAt = -Infinity;

/** refreshBillingCycleGauges, at most once per GAUGES_REFRESH_MS (the first call always reads). */
export function refreshBillingCycleGaugesIfDue(ex: Executor, now: () => number = Date.now): Promise<void> | null {
  const t = now();
  if (t - lastStartedAt < GAUGES_REFRESH_MS) return null;
  lastStartedAt = t;
  return refreshBillingCycleGauges(ex, now);
}

export type BillingCycleGauges = { microsLastHour: string; oldestUnsettledStorageS: number };

/** The values /metrics prints, or null in a process that does not run the sampler. */
export function billingCycleGauges(now: () => number = Date.now): BillingCycleGauges | null {
  if (!samplerHere) return null;
  if (!last) return { microsLastHour: '0', oldestUnsettledStorageS: 0 };
  const raw = last.read.storageAgeRawS;
  return {
    microsLastHour: last.read.microsLastHour,
    oldestUnsettledStorageS: raw == null ? 0 : Math.round(Math.max(0, raw + (now() - last.atMs) / 1000)),
  };
}

/** Test seam only. */
export function __resetBillingCycleGauges(opts: { samplerHere?: boolean } = {}): void {
  samplerHere = opts.samplerHere ?? false;
  last = null;
  refreshing = null;
  lastStartedAt = -Infinity;
}
