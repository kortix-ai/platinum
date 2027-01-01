-- Archived sandboxes are billed for storage from this release on. Their
-- storage watermarks froze when they were archived, so without a floor the
-- first settlement would bill the whole archived span back to that instant
-- (up to billing.max_arrears_secs). billable_since is that floor: settlement
-- never bills before it. Stamping it here makes archived storage accrue from
-- the moment this migration runs, never retroactively. A box archived after
-- this point is stamped by trg_sandbox_billable_since on 'archiving' -> 'archived'.
UPDATE "sandboxes"
   SET "billable_since" = now()
 WHERE "state" = 'archived'
   AND "deleted_at" IS NULL;
