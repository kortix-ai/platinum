-- runner_vms (org_id, runner_name): the runner controller's lookups of a VM by
-- its runner name, scoped to its org.
--
--   runners/controller.ts sweepOrphans (orphanSandboxesQuery), every pass of
--     every org with runners (a pass every 10 s, and one per webhook wake):
--     EXISTS (SELECT 1 FROM runner_vms v WHERE v.org_id = $org
--                AND v.runner_name = sandboxes.metadata->>'runner_name')
--   runners/jobs.ts recordJob, per workflow_job webhook: the VM a job landed on
--   runners/webhooks.ts ranOnOurRunner, runners/sticky.ts settleSticky,
--   runners/controller.ts the spawn-failure re-read
--
-- runner_vms keeps one row per VM ever spawned (never pruned) and its indexes
-- lead with org_id, so for an org that has run many jobs `org_id = $org` is
-- most of the table, and a runner name was found by reading all of it. Prod
-- EU 2026-12-10 ~14:50 UTC: 78.7k rows, all of one org (5 live), 103 seq
-- scans and 7.9 M rows read a minute; sweepOrphans alone hashed all 78,772
-- rows each pass (EXPLAIN ANALYZE: 3,021 buffers, 73 ms) to check 3 sandboxes.
--
-- Runner names are unique (controller.ts: the label prefix and 8 random
-- bytes), so a probe is one index entry. Neither column changes after the row
-- is written, so the controller's state UPDATEs stay HOT.
--
-- runner_vms exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives
-- here, applied by infra/scripts/apply-hand-migrations.sh outside any
-- transaction, after dropping an INVALID copy an interrupted build would
-- leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('runner_vms_org_runner_name_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS runner_vms_org_runner_name_idx
    ON runner_vms (org_id, runner_name);
