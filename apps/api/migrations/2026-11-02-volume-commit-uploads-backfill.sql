-- Copies the uploads of the commits that predate volume_commit_uploads
-- (drizzle 0166), once. 0166's triggers are live before this runs, so every
-- commit made since has its row already and ON CONFLICT skips it.
--
-- Only commits after their volume's swept_at are copied: the measure sums
-- nothing older, and swept_at only moves forward (vol/service.ts recordSweep).
-- A volume never swept has all its commits copied. Commits purged more than
-- 29 days ago are left out: the row reaper (vol/gc.ts, ROW_EOL_DAYS) may
-- delete one while this runs, and its row here would then fail the foreign key.
--
-- Outside a transaction, as this lane runs: the copy reads volume_commits
-- under ACCESS SHARE and writes only the new table, so no commit waits on it.
-- The table comment marks it done; every later deploy skips the copy.
SELECT COALESCE(obj_description('volume_commit_uploads'::regclass, 'pg_class'), '') <> 'backfilled: commits since sweep' AS vcu_backfill \gset
\if :vcu_backfill
INSERT INTO volume_commit_uploads (commit_id, volume_id, created_at, uploaded_bytes)
SELECT c.id, c.volume_id, c.created_at, c.u
  FROM volumes v
  CROSS JOIN LATERAL (
    SELECT id, volume_id, created_at, vol_commit_uploaded(stats) AS u FROM volume_commits
     WHERE volume_id = v.id AND created_at > COALESCE(v.swept_at, '-infinity'::timestamptz)
       AND NOT (purged_at IS NOT NULL AND purged_at < now() - interval '29 days')
  ) c
 WHERE v.driver = 'vold' AND c.u <> 0
ON CONFLICT (commit_id) DO NOTHING;
COMMENT ON TABLE volume_commit_uploads IS 'backfilled: commits since sweep';
\endif
