-- volume_commits: a range of saves by time, for the admin Metrics > volumes
-- read (src/adminVolumesPerf.ts: save time per day over the last 7 days).
--
-- No index leads with created_at for the 'fast' and 'side' commits a mount's
-- writer makes: volume_commits_volume_created_idx leads with volume_id, and
-- the others are partial on states a commit leaves quickly. Without it the
-- 7-day read walks the whole table. This is a partial btree on the two kinds,
-- so a day's range is an index range and the table's other commits (merge,
-- fork, restore, init, import) are not in it.
--
-- `volume_commits` is an existing, write-hot table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only. Until it exists the read is slower (its own
-- statement_timeout bounds it); nothing else changes.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_commits_saves_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commits_saves_created_idx
    ON volume_commits (created_at)
 WHERE kind IN ('fast', 'side');
