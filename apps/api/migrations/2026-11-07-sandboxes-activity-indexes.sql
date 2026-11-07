-- sandboxes: the two reads top-orgs.json still took from the heap.
--
-- Prod read-only EXPLAIN ANALYZE 2026-11-07, 14:17 UTC, disk reads ~2.7 ms each:
--
--   created_24h counts deleted rows too, so the partial sandboxes_created_idx
--   cannot answer it. The planner walked sandboxes_template_created_pool_idx
--   and fetched org_id from the heap: 10,276 rows, 4,334 disk reads, 11,961 ms.
--   sandboxes_created_org_idx makes it an index-only range, and capacity.json's
--   24-hour histogram reads the same two columns.
--
--   A template's "no live sandbox uses it" walked sbx_template_id_idx through
--   every deleted child on the heap, twice per template, for 700 templates.
--   VULCAN's 99,331 deleted rows sit on 109 templates. This is what took the
--   query past the 30 s statement timeout. sandboxes_live_template_idx holds
--   only the 70k live rows.
--
-- Neither column changes after insert, so neither index costs a HOT update.
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_created_org_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_created_org_idx
    ON sandboxes (created_at) INCLUDE (org_id);

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_live_template_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_live_template_idx
    ON sandboxes (template_id)
 WHERE deleted_at IS NULL;
