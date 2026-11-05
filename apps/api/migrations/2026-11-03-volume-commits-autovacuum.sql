-- volume_commits: vacuum it often enough that the retention read stays
-- index-only.
--
-- vol/gc.ts retainVolume reads every unpurged commit of a volume through
-- volume_commits_retention_idx (volume_id) INCLUDE (id, seq, on_head, kind,
-- created_at, expired_at), once per volume per hourly pass, eight volumes at
-- a time on the request pool. An index-only scan still visits the heap for
-- every page the visibility map does not mark all-visible, and that map was
-- half stale: the default autovacuum_vacuum_scale_factor (0.2) waits for
-- ~283k dead tuples on this 1.4M-row table, while retention itself expires
-- (UPDATE expired_at, non-HOT: the column is in the index) and purges rows
-- every hour.
--
-- PROD 2026-11-03, read-only:
--   pg_class: 1,413,365 rows, 1084 MB; relallvisible 69,699 of 134,278 pages
--     (51.9%); n_dead_tup 225,084; last autovacuum 2026-11-02 23:57.
--   EXPLAIN ANALYZE of the retention read for a 36,009-commit volume:
--     Index Only Scan, Heap Fetches 27,150, 19,724 buffers read, 8,447 ms.
--   Every retention pass ended with 1-3 volumes cancelled at the 30 s
--   statement_timeout, and each pass's end (04:15:29, 05:17:54, 06:22:52,
--   07:27:54) is when the request pool stalled (GETs to 20-41 s).
--
-- Dead tuples at 2% (~28k rows, the scale 2026-09-09 set for the billing
-- tables): prod accumulated 225k in the 7.5 h since the last run, ~30k an
-- hour, so this vacuums about hourly, after each retention pass. Inserted
-- tuples at 1% (~14k): an insert-triggered vacuum sets the visibility map of
-- the new pages and skips index cleanup, so it is the cheap one. Vacuum
-- visits only the pages that are not all-visible.
--
-- Hand lane, like 2026-09-09-watermark-hot-updates.sql: the table is hot and
-- the ALTER is a catalogue change under a brief SHARE UPDATE EXCLUSIVE lock
-- (an autovacuum worker on the table yields to it), not a rewrite. IDEMPOTENT.
ALTER TABLE volume_commits SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 1000,
  autovacuum_vacuum_insert_scale_factor = 0.01,
  autovacuum_vacuum_insert_threshold = 1000
);
