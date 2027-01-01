-- The v1 volume list pages by id within an org (src/vol/service.ts). Without
-- an (org_id, id) index each page sorted the org's live volumes or walked the
-- primary key across every org's rows.
--
-- Lives here rather than in drizzle/migrations/ because a plain CREATE INDEX
-- holds a write-blocking lock on `volumes` for the whole build, and
-- CONCURRENTLY is illegal inside the transactional drizzle migrator (25001).
-- This dir is applied by psql outside any transaction. IDEMPOTENT +
-- expand-only; safe to re-run. drizzle/migrations/0123 carries only the
-- snapshot entry for the schema.ts declaration, no SQL.
--
-- OPERATIONAL NOTE: an interrupted CREATE INDEX CONCURRENTLY can leave an
-- INVALID index that a later IF NOT EXISTS silently skips. Check and recover:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
--   -- if volumes_vold_org_live_id_idx is listed:
--   DROP INDEX CONCURRENTLY IF EXISTS volumes_vold_org_live_id_idx;
--   -- then re-run this file.
--
-- Apply with psql -f before or after the deploy: until it exists the list
-- returns the same rows, only slower.
CREATE INDEX CONCURRENTLY IF NOT EXISTS volumes_vold_org_live_id_idx
    ON volumes (org_id, id)
 WHERE driver = 'vold' AND deleted_at IS NULL;
