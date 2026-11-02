-- Every REGIONAL table must carry a replica identity, so logical replication
-- can publish its UPDATEs and DELETEs. That is what an EU regional database
-- seeded from the home database needs (research_notes/autoeng-loop/
-- eu-regional-db-plan.md on bench/autoeng; docs/multi-region-db.md).
-- sandbox_idempotency_keys is the only regional table without a primary key
-- (prod, 2026-10-16). Its unique index (org_id, actor_key, key) covers three
-- NOT NULL columns, so it can be the identity. That is cheaper than FULL: an
-- UPDATE or DELETE ships three keys, not the whole row with its jsonb response.
--
-- A catalogue change, no rewrite, but ALTER TABLE ... REPLICA IDENTITY takes
-- ACCESS EXCLUSIVE, and this table sits on the create path (2,201 rows,
-- 24h-ephemeral). The lock timeout bounds the wait: a lock it cannot get in
-- 3 s fails this file instead of queueing every create behind it, and the next
-- deploy retries. Idempotent: setting the same identity again is a no-op.
SET lock_timeout = '3s';
ALTER TABLE "sandbox_idempotency_keys" REPLICA IDENTITY USING INDEX "sbx_idem_org_actor_key_uniq";
RESET lock_timeout;
