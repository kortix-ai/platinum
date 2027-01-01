-- volume_commits: a volume's live head commits by seq.
--
-- subimageInRange (vol/mounts.ts) finds the newest derived sub_path image at a
-- head commit from a given seq on, on every sub_path mount prepare and drive
-- sync. The commits it may take are the volume's live head commits (on_head,
-- not expired, not purged) with seq >= minSeq: usually the last few. No index
-- held them by seq, so with random_page_cost 1.1 the planner walked
-- volume_commits_retention_idx, keyed by volume_id alone, over every unpurged
-- commit of the volume and filtered seq there. Read-only EXPLAIN ANALYZE on
-- prod 2026-11-03, vol_01M60V80…'s paper-to-video folder: 24,474 rows read to
-- keep 4, 2,717 heap fetches, 2,438 buffers from disk, 1,423 ms; [db-blockers]
-- caught the same read waiting 9-10 s at 12:28 and 13:35.
--
-- Live head commits only (the prod planner estimates ~72k of the table's 1.5M
-- rows, a few MB of index), with id included so the join to volume_subimages
-- needs no heap visit: the range is an index-only read of a few entries.
-- on_head and expired_at are already indexed (volume_commits_retention_idx,
-- volume_commits_expired_idx), so no update that was HOT-eligible stops being.
--
-- volume_commits is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_commits_live_head_seq_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commits_live_head_seq_idx
    ON volume_commits (volume_id, seq) INCLUDE (id)
 WHERE on_head AND expired_at IS NULL AND purged_at IS NULL;
