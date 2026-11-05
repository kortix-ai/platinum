-- audit_events: rows of one action in a time window.
--
-- Three readers count or list one action over the last hour:
-- capacitySampler.ts loadCapacityPlans (sandbox.create.pool_exceeded, every
-- 5 minutes on the leader and on admin capacity-plan.json), admin.ts
-- capacity.json (sandbox.create.no_capacity) and billing.ts
-- (billing.grant_delayed). With only (org_id, created_at) and (created_at)
-- indexed, each one reads the heap row of every audit event of the hour
-- (13,780 at 2026-11-03 16:10) to test its action: 10,530 buffers, 10 ms
-- warm, and on prod at 15:59:23 still running after 5.3 s on cold pages
-- (IO/DataFileRead) on a request-pool connection, with 14 GETs of two orgs
-- queued behind it for 5-8 s. Keyed on (action, created_at) the read touches
-- only its own action's rows. audit_events is insert-mostly (~4 rows/s), so
-- the index costs one entry per insert.
--
-- `audit_events` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('audit_events_action_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_action_created_idx
    ON audit_events (action, created_at);
