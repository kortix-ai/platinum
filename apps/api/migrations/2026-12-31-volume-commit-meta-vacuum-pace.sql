-- volume_commit_meta: pace its autovacuum, so cleaning up after the
-- held-metadata prune no longer stalls the global database.
--
-- The held commit bodies (vol/meta.ts) live in this table's TOAST relation:
-- ~3.47M pages (~27 GB), ~2.5 GiB of new bodies an hour. Every ~20-40 min the
-- prune removes the oldest 20,000 rows (~350k TOAST chunks). Since #5631 +
-- #5642 it deletes them 500 at a time and paces itself, so the DELETE no longer
-- stalls anything. The autovacuum that follows does not pace itself: at the
-- server defaults here (autovacuum_vacuum_cost_delay 2 ms, cost_limit 600) it
-- runs as fast as the disk allows. With checkpoint_timeout 300 s and
-- full_page_writes on, every page it dirties after a checkpoint goes to the WAL
-- whole, and synchronous_commit waits for a standby, so every commit in the
-- database queues behind that WAL.
--
-- PROD 2026-12-31, read-only (pg_stat_all_tables and pg_current_wal_lsn every
-- 30 s; EU control-plane request log):
--   02:37 the old one-statement prune: 804 MB of WAL in one sample.
--         EU: 97 requests over 5 s in that minute.
--   03:05 the paced prune (release 20): the same 20,000 rows, 871 MB over 60 s
--         (~14.5 MB/s). EU: 0 requests over 2 s.
--   02:38 TOAST autovacuum 1 min after a prune: ~600 MB over ~60 s
--         (~10 MB/s). EU: 1 request over 2 s.
--   03:27 TOAST autovacuum 22 min after the 03:05 prune, with no DELETE
--         running: 1.26 GB over ~60 s (~21 MB/s), 2 sessions waiting on
--         IPC/SyncRep. EU: 258 of 582 requests over 5 s, a 13.4 s wait for a
--         pool connection. Checkpoints had passed since the prune, so each page
--         went to the WAL whole a second time.
--
-- Paced: 200 cost points per 10 ms. Each page the vacuum dirties costs 20, so
-- it dirties at most ~1,000 pages (~8 MB of full-page WAL) a second. That is
-- below the rates measured as harmless above. The 03:27 vacuum takes ~3 min
-- instead of ~1 min, and the table still has plenty of headroom: it dirties
-- ~320k new TOAST pages an hour, and paced vacuum can handle ~3.6M an hour.
-- The heap gets the same pace: its vacuum at 03:23 wrote ~420 MB in ~30 s.
-- The trigger thresholds stay at their defaults.
--
-- Hand lane, like 2026-11-14-volume-commit-uploads-autovacuum.sql: a
-- catalogue change under a brief SHARE UPDATE EXCLUSIVE lock (an autovacuum
-- worker on the table yields to it), not a rewrite. Reads and writes go on.
-- IDEMPOTENT. Revert: ALTER TABLE volume_commit_meta RESET (...) with the
-- same four names.
ALTER TABLE volume_commit_meta SET (
  autovacuum_vacuum_cost_delay = 10,
  autovacuum_vacuum_cost_limit = 200,
  toast.autovacuum_vacuum_cost_delay = 10,
  toast.autovacuum_vacuum_cost_limit = 200
);
