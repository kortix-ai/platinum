// The billing-health numbers behind /metrics, in one place and behind a TTL.
//
// WHY THIS IS NOT INLINE IN THE SCRAPE HANDLER ANY MORE. /metrics is pulled on
// whatever interval the scraper chooses, and every pull ran this query. It reads
// catalogue estimates and one indexed MIN, which is cheap — but "cheap" times an
// unbounded scrape rate against the accounting tables is a cost nobody chose,
// and the numbers here move on the order of minutes, not milliseconds. A 30s
// cache makes the monitoring load independent of how many scrapers point at the
// control plane.
//
// WHAT WAS REMOVED, AND WHY IT IS NOT CACHED INSTEAD. This used to also compute
// `SELECT MIN(ts) FROM billing_request_watermarks` for a
// platinum_billing_oldest_request_receipt_s gauge. The only index on that table
// is (org_id, ts), which cannot serve a global MIN, so it was a sequential scan
// of the receipt table on every scrape — cost that grows with the table for as
// long as the fleet runs. Caching it would only have made the scan less
// frequent. It is gone because the gauge no longer measures anything
// actionable: receipts are never deleted now that they are export-only, so the
// age of the oldest one is just how long the table has existed. Its HELP text
// described no condition an operator could respond to. Settlement lag is
// already covered by platinum_billing_oldest_unsettled_compute_s and by the
// in-memory request-meter backlog gauges, both of which do fall back to zero
// when the system is healthy.
//
// FAILURE IS NOT CACHED. If the query throws, the last good row is served (stale
// numbers beat a dashboard that drops to zero and pages someone), and the cache
// timestamp is left alone so the next scrape retries instead of serving the
// error for a full TTL.

import { sql } from 'drizzle-orm';
import { ARCHIVED_SETTLE_SECS } from './billingMeter';

export type Executor = { execute: (q: any) => Promise<any> };

/** Whatever the health query returned, untyped on purpose: the caller formats
 *  each column into a gauge and defaults a missing one to 0. */
export type BillingHealthRow = Record<string, unknown>;

let cache: { at: number; row: BillingHealthRow } | null = null;

/** Test seam only — the module-level cache would otherwise leak between cases. */
export function resetBillingHealthCache(): void { cache = null; }

export async function readBillingHealth(
  ex: Executor, opts: { now?: () => number; ttlMs?: number } = {},
): Promise<BillingHealthRow> {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? 30_000;
  const t = now();
  if (cache && t - cache.at < ttlMs) return cache.row;
  try {
    const rows = (await ex.execute(sql`
      SELECT
        -- GREATEST with billable_since: a sandbox that just left a parked state
        -- is billed from that instant (billing.ts), so its frozen watermark is
        -- not a backlog. Same for storage below.
        (SELECT COALESCE(EXTRACT(EPOCH FROM (now() - MIN(GREATEST(w.billed_through, COALESCE(s.billable_since, w.billed_through)))))::int, 0)
           FROM sandbox_billing_watermark w
           JOIN sandboxes s ON s.id = w.sandbox_id
          WHERE w.finalized_at IS NULL AND s.deleted_at IS NULL
            AND s.state IN ('running', 'stopping')
            -- A shape that meters nothing can never advance its compute
            -- watermark, so it would sit at the head of this MIN for ever and
            -- pin the gauge at the age of the oldest such row — an alert that
            -- fires permanently on a fleet that is perfectly healthy. The
            -- sampler skips these rows for the same reason (they consume a
            -- batch slot and bill nothing), so the gauge must skip them too or
            -- it contradicts the code it is watching.
            AND (COALESCE(s.cpu, 0) > 0 OR COALESCE(s.ram_mb, 0) > 0)
            -- Warm-pool VMs are platform inventory the sampler never bills
            -- (billing.ts candidate query), so their watermark stays at
            -- creation; counting them reports the pool's age, not a backlog.
            AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true') AS oldest_unsettled_compute_s,
        -- THE HALF THE COMPUTE GAUGE CANNOT SEE.
        --
        -- oldest_unsettled_compute_s scopes to running/stopping, which is right
        -- for compute: a stopped sandbox burns no vCPU. But with
        -- flags.bill_storage on, a STOPPED sandbox's rootfs still accrues GB-hours
        -- against storage_billed_through, and that watermark is invisible to
        -- every gauge here. A sandbox stranded in 'stopped' — beyond the
        -- sampler's scan budget, or skipped by a wedged cycle — accumulates
        -- unbilled storage with nothing watching, which is exactly the failure
        -- the compute gauge's own HELP text claims to cover.
        --
        -- Reported unconditionally rather than behind the flag: this module has
        -- no config, the number is meaningful either way (with the flag off it
        -- simply measures how long storage has not been billed, which is true),
        -- and a gauge that silently disappears when a flag flips is worse than
        -- one an operator has to interpret.
        --
        -- Archived boxes are settled only every ARCHIVED_SETTLE_SECS (billing.ts),
        -- so their watermark is credited with that cadence: a healthy archived
        -- box reads as current, not as ten minutes behind.
        (SELECT COALESCE(GREATEST(EXTRACT(EPOCH FROM (now() - MIN(GREATEST(COALESCE(w.storage_billed_through, w.billed_through),
                                                                 COALESCE(s.billable_since, w.storage_billed_through, w.billed_through))
                                                        + CASE WHEN s.state = 'archived'
                                                               THEN ${sql.raw(`interval '${ARCHIVED_SETTLE_SECS} seconds'`)}
                                                               ELSE interval '0' END))), 0)::int, 0)
           FROM sandbox_billing_watermark w
           JOIN sandboxes s ON s.id = w.sandbox_id
          WHERE w.finalized_at IS NULL AND s.deleted_at IS NULL
            AND s.state IN ('running', 'stopping', 'stopped', 'archived')
            AND COALESCE(s.disk_gb, 0) > 0
            -- A root-volume sandbox's disk is billed by the volume meter, so the
            -- sampler never settles its storage (billing.ts rootVolumeSbx).
            AND NOT EXISTS (SELECT 1 FROM volume_mounts m
                             WHERE m.sandbox_id = s.id AND m.mount_path = '/' AND m.unmounted_at IS NULL)
            AND (s.metadata->>'pool')::text IS DISTINCT FROM 'true') AS oldest_unsettled_storage_s,
        -- GREATEST(...,0): since PG14 reltuples is -1 on a relation that has never
        -- been analysed, and a gauge that reports -1 rows reads as a bug in the
        -- exporter rather than as "not yet known".
        (SELECT COALESCE(GREATEST(MAX(c.reltuples), 0), 0)::bigint FROM pg_class c
          WHERE c.relname = 'billing_events' AND c.relkind = 'r') AS billing_events_rows_est,
        (SELECT COALESCE(GREATEST(MAX(c.reltuples), 0), 0)::bigint FROM pg_class c
          WHERE c.relname = 'billing_request_watermarks' AND c.relkind = 'r') AS request_receipt_rows_est,
        (SELECT COALESCE(GREATEST(MAX(c.reltuples), 0), 0)::bigint FROM pg_class c
          WHERE c.relname = 'credit_ledger' AND c.relkind = 'r') AS credit_ledger_rows_est,
        -- THE TWO TABLES THE COMPACT REPRESENTATION IS JUDGED ON, and they were
        -- both missing. The whole argument for segments is that they replace a
        -- per-minute row with one row per (sandbox, resource, period) — a claim
        -- about SIZE — and nothing here measured either side of it. Without
        -- billing_usage_segments there is no way to see the compaction working,
        -- or failing; without sandbox_billing_watermark there is no way to see
        -- the row the settlement path rewrites on every cycle, which is the one
        -- most exposed to bloat (see the HOT fillfactor change) and the one
        -- whose growth is a function of sandboxes ever created, not of activity.
        (SELECT COALESCE(GREATEST(MAX(c.reltuples), 0), 0)::bigint FROM pg_class c
          WHERE c.relname = 'billing_usage_segments' AND c.relkind = 'r') AS usage_segment_rows_est,
        (SELECT COALESCE(GREATEST(MAX(c.reltuples), 0), 0)::bigint FROM pg_class c
          WHERE c.relname = 'sandbox_billing_watermark' AND c.relkind = 'r') AS watermark_rows_est,
        COALESCE(pg_total_relation_size('billing_events'), 0)::bigint             AS billing_events_bytes,
        COALESCE(pg_total_relation_size('billing_request_watermarks'), 0)::bigint AS request_receipt_bytes,
        COALESCE(pg_total_relation_size('credit_ledger'), 0)::bigint              AS credit_ledger_bytes,
        -- to_regclass, not a bare name: pg_total_relation_size('missing') raises
        -- and the whole health row would then be served from a stale cache (or
        -- empty on a fresh process), taking the SIX gauges above down with it.
        -- These two tables exist in every migrated database, but a metrics query
        -- that fails closed on one absent relation is a cost nobody would choose.
        COALESCE(pg_total_relation_size(to_regclass('billing_usage_segments')), 0)::bigint    AS usage_segment_bytes,
        COALESCE(pg_total_relation_size(to_regclass('sandbox_billing_watermark')), 0)::bigint AS watermark_bytes
    `)) as any[];
    const row = (rows?.[0] ?? {}) as BillingHealthRow;
    cache = { at: t, row };
    return row;
  } catch {
    // Serve the last good numbers if we have them; never cache the failure, so
    // the next scrape re-probes rather than repeating the error for a full TTL.
    return cache?.row ?? {};
  }
}
