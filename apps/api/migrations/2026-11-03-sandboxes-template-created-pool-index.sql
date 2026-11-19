-- sandboxes (template_id, created_at DESC, placed_pool): "did this dedicated
-- pool spawn this template recently?"
--
-- templatePrewarm's candidate query asks it once per (dedicated host, hot
-- template): EXISTS (SELECT 1 FROM sandboxes ps WHERE ps.template_id = hot.id
-- AND ps.placed_pool = rh.pool AND ps.created_at > NOW() - INTERVAL '24 hours').
-- sandboxes_template_created_idx (template_id, created_at DESC) finds the
-- template's recent sandboxes, but placed_pool is not in it, so every one of
-- them was fetched from the heap to test the pool. PROD 2026-11-03 (read-only
-- EXPLAIN ANALYZE): 57 probes for the one `fast` host, 126 rows each removed by
-- that filter, 2,119 of the pass's 2,199 buffer reads; the pass ran 1.44 s
-- cached and 5.3-6.7 s in pg_stat_activity samples (05:36:00, 05:45:58) on a
-- request-pool connection.
--
-- placed_pool is the THIRD key: btree checks it on the index tuple, so a probe
-- reads index pages only. The column order keeps sandboxes_template_created_idx's
-- prefix, so a later contract step can drop that index in favour of this one.
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_template_created_pool_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_template_created_pool_idx
    ON sandboxes (template_id, created_at DESC, placed_pool);
