-- volume_commit_uploads: vacuum it often enough that the stored-bytes growth
-- read stays index-only.
--
-- vol/service.ts growthSinceSweep sums volume_commit_uploads per counted
-- volume over (volume_id, created_at > swept_at) through
-- volume_commit_uploads_volume_created_idx, which INCLUDEs uploaded_bytes. It
-- runs in the org growth snapshot (orgStoredBound, every 10 minutes per org),
-- in GET /v1/volumes/limits and in every write's stored-budget check of an org
-- with volMaxStoredGiB set, under the per-org volbudget advisory lock. An
-- index-only scan still visits the heap for every page the visibility map does
-- not mark all-visible, and the rows it reads are exactly the newest ones.
--
-- The table had no autovacuum settings of its own (0166 created it after
-- 2026-11-03-volume-commits-autovacuum.sql tuned volume_commits). At the
-- default insert scale factor (0.2) autovacuum waits for ~570k new rows, about
-- two days of commits. Retention purges delete rows, so new rows land in the
-- free space all over the table and each one clears its page's all-visible
-- bit: half the table was stale after ~35 hours.
--
-- PROD 2026-11-14, read-only, then one hand VACUUM:
--   pg_stat_user_tables: last autovacuum 2026-11-12 14:52 (16 in its life);
--     pg_class relallvisible 32,586 of 45,623 pages (stale estimate).
--   One Kortix volume's growth read (180,076 rows since its sweep):
--     Heap Fetches 411,793, ~297k buffers, 2.0 s.
--   Kortix's org-wide read (12,848 counted volumes): over the 30 s
--     statement_timeout, so every growth snapshot failed and GET
--     /v1/volumes/limits and POST .../files/upload answered 503 (57014),
--     30-58 s each, queued on the volbudget lock (01:47-02:05).
--   02:17:35 VACUUM (INDEX_CLEANUP OFF) volume_commit_uploads: 3.3 s,
--     29,953 pages set all-visible (62,539 of 62,753), 46 MB WAL.
--   After: the same volume's read made 1,819 heap fetches (~3k buffers);
--     the org-wide read answered in 7.3 s with 3,565 heap fetches.
--
-- Insert-triggered vacuum at 5,000 new rows (insert scale factor 0): about
-- every 25 minutes at today's ~12k commits an hour, so at most ~5k pages are
-- ever stale. It sets the visibility map of the new pages and skips index
-- cleanup, so it is the cheap one; vacuum visits only the pages that are not
-- all-visible (3.3 s for 30k of them). Dead tuples at 2%, as volume_commits.
--
-- Hand lane, like 2026-11-03-volume-commits-autovacuum.sql: a catalogue change
-- under a brief SHARE UPDATE EXCLUSIVE lock (an autovacuum worker on the table
-- yields to it), not a rewrite. IDEMPOTENT.
ALTER TABLE volume_commit_uploads SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 1000,
  autovacuum_vacuum_insert_scale_factor = 0,
  autovacuum_vacuum_insert_threshold = 5000
);
