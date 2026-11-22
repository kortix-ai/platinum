-- volume_chunks: vacuum it in small, frequent passes instead of one huge one.
--
-- volume_chunks carries every chunk reference of every volume; the CAS sweep
-- and the catalogue claim/release path update and delete its rows all day.
-- It had no autovacuum settings of its own, so the default
-- autovacuum_vacuum_scale_factor (0.2) waited for ~34M dead tuples on this
-- ~170M-row table: one pass every few days, over an 89 GB heap.
--
-- PROD 2026-11-22, read-only:
--   pg_stat_user_tables: n_live_tup 170,648,303, n_dead_tup 37,784,294,
--     last autovacuum 2026-11-19 03:49 (33 in its life), total 89 GB;
--     ~485k dead tuples an hour since that run.
--   10:00:52 UTC an autovacuum of volume_chunks started; 10:01-10:06 the
--     request pool stalled (background UPDATEs 13-45 s, statement timeouts,
--     db-slow log lines 136 in the hour against a 40-60 baseline), and the CP
--     answered 503 to volume and host calls (Kortix "Drive storage is
--     unavailable", the other region's /health peer check).
--
-- Dead tuples at 1% (~1.7M rows, a few hours of churn) plus a 100k floor:
-- each pass then has a few hours of dead rows to clean and the visibility map
-- stays mostly all-visible, so passes stay short. Inserted tuples at 1% keep
-- the new pages' visibility map set by the cheap insert-triggered vacuum.
--
-- Hand lane, like 2026-11-03-volume-commits-autovacuum.sql: the table is hot
-- and the ALTER is a catalogue change under a brief SHARE UPDATE EXCLUSIVE
-- lock, not a rewrite. A running autovacuum on the table holds the same lock,
-- so the bounded lock_timeout makes the ALTER fail fast instead of queueing;
-- run it again once that vacuum ends. IDEMPOTENT.
SET lock_timeout = '5s';
ALTER TABLE volume_chunks SET (
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold = 100000,
  autovacuum_vacuum_insert_scale_factor = 0.01,
  autovacuum_vacuum_insert_threshold = 100000,
  autovacuum_analyze_scale_factor = 0.01
);
RESET lock_timeout;
