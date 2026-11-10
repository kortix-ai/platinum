-- sandbox_deletions: vacuum it often enough that the watermark close-out's
-- candidate scan stays index-only.
--
-- reconciler.ts DELETED_OPEN_WATERMARKS reads the open-watermark partial index
-- and sbx_del_sandbox_idx in a Merge Semi Join of two Index Only Scans, every
-- 5 minutes on the billing loops' client. An index-only scan still visits the
-- heap for every page the visibility map does not mark all-visible, and this
-- table is append-only: it has no dead tuples, so only the insert trigger can
-- vacuum it, and the default insert scale factor (0.2) waits for ~56k new rows
-- on a 278k-row table.
--
-- PROD 2026-11-10, read-only:
--   pg_stat_user_tables: 277,967 rows, 325 MB, last autovacuum 2026-11-05
--     17:26 (2 in its life), 17,649 rows inserted since; pg_class relallvisible
--     31,664 of 38,155 pages (83%): ~6,500 pages (~52 MB) the scan must fetch.
--   The scan answered in 6-9 s at 13:00 and 18.9 s / 32.6 s at 14:56 / 15:01
--     ([db.hedge] lines: "the re-sent read answered after 32589ms"), all in
--     IO/DataFileRead, while every DB phase of a create grew (Kortix CP create
--     ~200 -> 320-424 ms).
--   sandbox_billing_watermark (tuned 2026-09-09) is 99% all-visible.
--
-- Insert-triggered vacuum at 1,000 new rows (insert scale factor 0): about every
-- 7 hours at today's ~3.5k deletes a day. It sets the visibility map of the new
-- pages and skips index cleanup, so it is the cheap one; vacuum visits only the
-- pages that are not all-visible.
--
-- Hand lane, like 2026-11-03-volume-commits-autovacuum.sql: a catalogue change
-- under a brief SHARE UPDATE EXCLUSIVE lock (an autovacuum worker on the table
-- yields to it), not a rewrite. IDEMPOTENT.
ALTER TABLE sandbox_deletions SET (
  autovacuum_vacuum_insert_scale_factor = 0,
  autovacuum_vacuum_insert_threshold = 1000
);
