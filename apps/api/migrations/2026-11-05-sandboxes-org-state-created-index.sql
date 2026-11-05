-- sandboxes: an org's live sandboxes of one state in list order, for
-- GET /v1/sandboxes?state=… (api/sandboxes.ts sandboxPage).
--
-- The list walks ids in (created_at DESC, id DESC) order and reads the wide
-- columns for one page. With a state filter no index holds that order: the
-- planner bitmapped the org's rows of that state and sorted all of them to cut
-- one page. Prod 2026-11-05 (read-only EXPLAIN ANALYZE, org …ETZ3FV: 52,569
-- live sandboxes, 51,736 archived), state=archived LIMIT 200 OFFSET 10000:
-- Bitmap Heap Scan of 28,094 heap blocks (27,404 read from disk), top-N sort
-- of 10,200 rows, 1,806 ms; the same page unfiltered is an index-only scan of
-- sandboxes_org_created_idx, 4-206 ms. That org's list came in bursts that
-- night (23:28-23:31, 00:31-00:33 UTC: 21 requests over 4 s, two 503s at the
-- 30 s statement timeout) while its list rate rose from 12-19 to 189 an hour.
--
-- With the state in the key, a filtered page is a range of this index in
-- list order: the OFFSET walks index entries and stops at offset + limit.
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping
-- an INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_org_state_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_org_state_created_idx
    ON sandboxes (org_id, state, created_at DESC, id DESC)
 WHERE deleted_at IS NULL;
