-- The partial index the schema declares as sbx_cell_peers_idx (see the comment on
-- sandboxes.cellPeersIdx in src/db/schema.ts). Hand-written: drizzle's snapshots
-- end at 0050 while this journal is at 0067, so `db:gen` cannot produce a clean
-- migration for anything until that lineage is repaired.
--
-- IF NOT EXISTS, like sbx_template_id_idx in the baseline: on a database where
-- an operator already built it CONCURRENTLY (apps/api/migrations/2026-08-29-
-- cell-peer-group-index.sql — the only safe way on a hot table) this is a no-op;
-- a fresh database gets it here.
CREATE INDEX IF NOT EXISTS sbx_cell_peers_idx
    ON sandboxes (host_id, org_id, id)
 WHERE deleted_at IS NULL AND state = 'running' AND runtime = 'cell';
