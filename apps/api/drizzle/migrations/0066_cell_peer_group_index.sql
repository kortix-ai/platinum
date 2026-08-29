-- The peer-group read runs FLEET-WIDE every 10 seconds (src/peerGroups.ts), and
-- until this index it had nothing to stand on:
--
--   WHERE deleted_at IS NULL AND state='running' AND runtime='cell' AND host_id IS NOT NULL
--
-- Measured on 200k sandboxes with 20k live and ZERO cells — which is every
-- fleet today — Postgres fell back to sandboxes_created_idx, walked all 20,000
-- live rows, filtered every one of them out, and returned nothing:
--
--   before   2855 buffers   8.419 ms
--   after       1 buffer    0.011 ms      (index-only scan, 765x)
--
-- With 400 real cells across 40 hosts it is still 0.114 ms / 293 buffers, and
-- the index is 40 kB against a 21 MB table.
--
-- For scale: sbx_template_id_idx exists because a comparable query at 2405
-- buffers / 7.96 ms was 54% of all DB time in production. This one was worse
-- and returned no rows at all.
--
-- Partial on all three predicates, so it indexes only live running cells: it is
-- EMPTY on a fleet with no cell sandboxes and costs nothing to maintain there.
-- host_id leads because peerGroupsForHost buckets by host; org_id and id follow
-- so the scan is index-only and never touches the heap.
CREATE INDEX IF NOT EXISTS "sbx_cell_peers_idx"
  ON "sandboxes" ("host_id", "org_id", "id")
  WHERE "deleted_at" IS NULL AND "state" = 'running' AND "runtime" = 'cell';
