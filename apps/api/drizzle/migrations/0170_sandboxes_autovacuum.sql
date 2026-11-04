-- SANDBOXES: VACUUM BEFORE THE ADMISSION SCAN WADES THROUGH DEAD INDEX ENTRIES.
--
-- sandbox_spawn_admit_pool (0169) sums an org's live sandboxes on every create,
-- under that org's admission lock (prod runs limits.spawn_skip_lock_unlimited_orgs,
-- so every create takes it). It reads them through sandboxes_live_disk_org_idx,
-- a partial index over state. A state change is never a HOT update (state is an
-- indexed column), so every start, stop and archive leaves a dead entry in that
-- index until vacuum. At the default 20 % threshold that is ~47k dead rows on this
-- table: one or two vacuums an hour.
--
-- Prod 2026-11-04 14:3x UTC, read-only EXPLAIN of the admission's scan for an org
-- with 99 live sandboxes: 1692 heap fetches, 289-349 pages read from disk,
-- 338-1054 ms, on every create of that org, serialized behind its lock. The
-- create's `pre` phase ([create-timing]) for that org: p90 270 ms, 8 of 133
-- creates in 3 h at 336-1627 ms.
--
-- 183 autovacuums of this table took 375 s in all (~2 s each), so ten times as
-- many is cheap. 2 % + 1000 rows is ~5.7k dead rows at today's size: one vacuum
-- every ~10 min at today's churn (~540 dead rows a minute).
--
-- vacuum_index_cleanup = on: a small, frequent vacuum would otherwise take the
-- index-vacuum bypass (fewer than 2 % of heap pages with dead items) and leave
-- exactly these index entries in place.
--
-- Storage parameters are not expressible in schema.ts (drizzle does not model
-- them), so db:gen cannot see this; the migration-chain tripwire asserts it.
ALTER TABLE "sandboxes" SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 1000,
  vacuum_index_cleanup = on
);
