-- Backfill sandboxes.region from the placed host's region for legacy rows.
--
-- sandboxes.region is denormalized from the chosen host on placement
-- (api/sandboxes.ts: region = host.region) and holds a DC code (e.g. 'nl-ams'),
-- mapped up to the public region only for API display. Rows created before the
-- column existed carry region = NULL. Two gaps once regions go live:
--   * /restore-from-backup + the reconciler restore/cold-boot retries pass
--     sbx.region to schedule() to stay in-region; NULL => "anywhere" (fail-open),
--     which on a multi-region fleet could re-place a sandbox onto a host that
--     can't reach its region-local S3 snapshot.
--   * the dashboard shows the sandbox's region.
--
-- Fill it from the current host. Idempotent -- only touches NULLs, so re-running
-- on every deploy is a no-op. The region-scoped reconciler/probe queries filter
-- by HOST region (always set), so correctness there does NOT depend on this
-- backfill; it's for restore placement + display.
UPDATE "sandboxes" s
   SET "region" = h."region"
  FROM "hosts" h
 WHERE s."host_id" = h."id"
   AND s."region" IS NULL
   AND h."region" IS NOT NULL;
