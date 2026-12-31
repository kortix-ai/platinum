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
-- Paced: 200 cost points per 10 ms (this server runs cost_limit 600, delay
-- 2 ms). A dirtied page costs 20 plus its hit (1) or miss (2), so the vacuum
-- dirties at most ~950 pages a second: ~8 MB of full-page WAL, below the
-- rates measured as harmless above (visibility-map and index records come on
-- top, uncharged). The 03:27 vacuum takes ~3 min instead of ~1 min. Headroom:
-- ~2.5 GiB/h of new bodies is ~320k TOAST pages an hour; with each pruned page
-- dirtied twice plus index and all-visible work that is ~0.7-1M pages an
-- hour against ~3.4M an hour paced. An anti-wraparound pass over all 3.47M
-- pages would take ~1 h at this pace (the failsafe age lifts the delay).
-- The heap gets the same pace: its vacuum at 03:23 wrote ~420 MB in ~30 s.
-- The trigger thresholds stay at their defaults.
--
-- Hand lane, like 2026-11-14-volume-commit-uploads-autovacuum.sql: a
-- catalogue change under SHARE UPDATE EXCLUSIVE on the table and its TOAST
-- relation, not a rewrite. Reads and writes go on beside it, and they do not
-- queue behind it while it waits (ROW EXCLUSIVE does not conflict with it).
-- What it does wait for is an autovacuum of this table. PostgreSQL cancels a
-- (non-wraparound) autovacuum that blocks a lock request only after
-- deadlock_timeout (1 s), and the runner's 1 s lock_timeout fires first: on
-- PG16 and PG18 the ALTER then failed on every try while the vacuum went on
-- (reproduced locally). So this file waits up to 5 s, long enough for the
-- cancel. An anti-wraparound vacuum never yields: then all of the runner's
-- tries fail and the deploy stops before the swap, as for any held lock.
-- IDEMPOTENT. Revert: ALTER TABLE volume_commit_meta RESET (...) with the
-- same four names.
SET lock_timeout = '5s';
ALTER TABLE volume_commit_meta SET (
  autovacuum_vacuum_cost_delay = 10,
  autovacuum_vacuum_cost_limit = 200,
  toast.autovacuum_vacuum_cost_delay = 10,
  toast.autovacuum_vacuum_cost_limit = 200
);
