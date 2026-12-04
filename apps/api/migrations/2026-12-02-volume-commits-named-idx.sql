-- A partial index for the retention pass's named-commit read (vol/gc.ts
-- namedCommitIds): the ids of a volume's unpurged commits that carry
-- on_behalf_of or message (0220) and whose kind is thinned. computeRetained
-- never thins those, as it never thins kind api.
--
-- The pass's main read is an index-only scan of volume_commits_retention_idx
-- (2026-10-29-volume-retention-indexes.sql), which does not carry the two
-- columns: read from the heap instead, the pass would fetch every unpurged
-- row of a volume each time it reads it (145,497 rows for the largest on prod
-- 2026-11-03). This index holds only the rows the read wants: today only
-- merge commits of a named write that lost the race to the head.
--
-- The predicate is the literal text of NAMED_THINNABLE_SQL in vol/gc.ts, so
-- the planner can use the index for that statement. Until this is applied
-- the read is correct and slower, never wrong.
--
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction;
-- infra/scripts/apply-hand-migrations.sh lifts the role's 30 s
-- statement_timeout for the session and refuses to swap over an INVALID
-- index. The build first drops an INVALID copy of its own index (what an
-- interrupted concurrent build leaves, and what IF NOT EXISTS would otherwise
-- skip for ever). IDEMPOTENT + expand-only; a valid index makes it a no-op.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_commits_named_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commits_named_idx
    ON volume_commits (volume_id) INCLUDE (id)
 WHERE purged_at IS NULL AND (on_behalf_of IS NOT NULL OR message IS NOT NULL) AND kind NOT IN ('api', 'restore', 'fork');
