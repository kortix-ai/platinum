-- volume_mounts: a volume's live writers, for the departing-writer check.
--
-- Every new mount asks which writers of its volume are leaving with data not
-- yet on the head (vol/mounts.ts departingColumns: a mount being detached or
-- unflushed, or open on a sandbox that was just deleted or whose stop, delete
-- or archive is still running). Only a live read/write mount that is not
-- node-shared and not held (retry_at) can be one, and the check says so in
-- its own predicate. It walked every live mount of the volume through
-- volume_mounts_live_volume_idx and joined each to its sandbox, twice (the
-- departing and the stuck lists): one volume with 10,000 live read mounts
-- and 20 writers, 20,000 rows and 9.6 ms per new mount (local, warm).
--
-- This index holds only the rows that predicate can accept, and the check
-- reads them first (vol/mounts.ts departingColumns, a MATERIALIZED CTE), so
-- the walk is the volume's live writers: 40 rows and 0.3 ms there. Read-only
-- and node-shared mounts, however many, are not in it. The check's answer is
-- unchanged, with or without this index.
--
-- `volume_mounts` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_mounts_live_writer_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_mounts_live_writer_idx
    ON volume_mounts (volume_id)
 WHERE unmounted_at IS NULL AND read_only = false AND share_effective IS DISTINCT FROM 'node' AND retry_at IS NULL;
