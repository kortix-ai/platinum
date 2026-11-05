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
-- In batches of 200 volumes, each committed on its own, so the FOR KEY SHARE
-- locks each batch's foreign-key checks take on volume_commits are short. The
-- table comment carries the progress: "backfill through <volume id>" after each
-- batch, "backfilled: commits since sweep" when done. A run that stops (a lock
-- timeout, a killed deploy) resumes after the last committed batch; once done,
-- every later deploy skips it. Needs psql's autocommit (this lane runs so): a
-- DO block may COMMIT only outside a transaction block.
DO $$
DECLARE
  done CONSTANT text := 'backfilled: commits since sweep';
  mark text := COALESCE(obj_description('public.volume_commit_uploads'::regclass, 'pg_class'), '');
  last text := '';
  ids text[];
BEGIN
  IF mark = done THEN RETURN; END IF;
  IF mark LIKE 'backfill through %' THEN last := substr(mark, length('backfill through ') + 1); END IF;
  LOOP
    SELECT array_agg(id ORDER BY id) INTO ids
      FROM (SELECT id FROM volumes WHERE id > last AND driver = 'vold' ORDER BY id LIMIT 200) s;
    EXIT WHEN ids IS NULL;
    INSERT INTO volume_commit_uploads (commit_id, volume_id, created_at, uploaded_bytes)
    SELECT c.id, c.volume_id, c.created_at, c.u
      FROM volumes v
      CROSS JOIN LATERAL (
        SELECT id, volume_id, created_at, vol_commit_uploaded(stats) AS u FROM volume_commits
         WHERE volume_id = v.id AND created_at > COALESCE(v.swept_at, '-infinity'::timestamptz)
           AND NOT (purged_at IS NOT NULL AND purged_at < now() - interval '29 days')
      ) c
     WHERE v.id = ANY (ids) AND c.u <> 0
    ON CONFLICT (commit_id) DO NOTHING;
    last := ids[array_length(ids, 1)];
    EXECUTE format('COMMENT ON TABLE volume_commit_uploads IS %L', 'backfill through ' || last);
    COMMIT;
  END LOOP;
  EXECUTE format('COMMENT ON TABLE volume_commit_uploads IS %L', done);
END $$;
