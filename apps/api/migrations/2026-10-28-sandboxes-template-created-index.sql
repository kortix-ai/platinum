-- sandboxes (template_id, created_at DESC): "was this template spawned recently?"
--
-- templatePrewarm's `hot` set asks it of every ready template (852 on prod) on
-- every pass: EXISTS (SELECT 1 FROM sandboxes s WHERE s.template_id = t.id AND
-- s.created_at > NOW() - INTERVAL '24 hours'). The only index was
-- sbx_template_id_idx (template_id), so each probe fetched from the heap EVERY
-- sandbox ever made from that template -- deleted ones included, tens of
-- thousands for a CI runner image -- to test created_at, on a table that is
-- 2.4 GB for 158k rows. Prod 2026-10-28 (read-only): that EXISTS alone did not
-- finish in 25 s, and the prewarm pass was cancelled at the 30 s
-- statement_timeout on every cycle ("[prewarm] pass failed"), so no host was
-- warmed while the pass held a pool connection. With created_at in the index
-- each probe is one btree descent.
--
-- The same shape serves probation.ts's probe-template ordering (7-day window)
-- and the dedicated-pool check in the same prewarm query.
--
-- `sandboxes` is a HOT table (src/db/lint-migrations.ts): CONCURRENTLY, so it
-- lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_template_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_template_created_idx
    ON sandboxes (template_id, created_at DESC);
