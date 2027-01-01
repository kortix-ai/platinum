-- The late-index reaper's read (vol/lateIndex.ts pendingIndexSql, run by the
-- sweep every minute): each volume's newest live commit without an index,
--   WHERE index_sha IS NULL AND expired_at IS NULL AND purged_at IS NULL
--     AND sub_path = ''  ORDER BY volume_id, created_at DESC  (DISTINCT ON).
--
-- Prod 2026-12-09 ~20:00 UTC, EXPLAIN (ANALYZE, BUFFERS): 8,330 ms for 0 rows.
-- The planner ANDs volume_commits_index_pending_idx (4,232 entries) with
-- volume_commits_kept_roots_idx, which it reads whole: 582,355 entries, 4,776
-- blocks from disk, under a 10 s statement deadline (gc.ts
-- VOL_LOOP_STATEMENT_DEADLINE_MS). It was 1.7-2.0 s on 2026-11-05 and grows with
-- every live commit. Sampled during a create burst the same evening, this read
-- held the sweep's connections in IO:DataFileRead for most of the window.
--
-- Partial on the read's own predicate and in its order, so it is an index
-- range over only the rows it can return (none today, a few while a host
-- builds an index), read newest first per volume.
--
-- volume_commits exists (src/db/lint-migrations.ts): CONCURRENTLY, so this
-- lives here, applied by infra/scripts/apply-hand-migrations.sh outside any
-- transaction, after dropping an INVALID copy an interrupted build would
-- leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_commits_late_index_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commits_late_index_idx
    ON volume_commits (volume_id, created_at DESC)
 WHERE index_sha IS NULL
   AND expired_at IS NULL
   AND purged_at IS NULL
   AND sub_path = '';
