-- Durable identity for long-running Shared Volume generation operations.
-- snapshotting_at doubles as the operation heartbeat. An interrupted restore
-- retains its barrier until the same snapshot is explicitly retried because a
-- multi-object restore may already have replaced only part of the live prefix.
ALTER TABLE "volumes" ADD COLUMN "snapshot_operation" text;
ALTER TABLE "volumes" ADD COLUMN "snapshot_operation_id" text;
ALTER TABLE "volumes" ADD COLUMN "snapshot_operation_error" text;

ALTER TABLE "volumes" ADD CONSTRAINT "volumes_snapshot_operation_ck"
  CHECK (
    ("snapshot_operation" IS NULL AND "snapshot_operation_id" IS NULL AND "snapshot_operation_error" IS NULL)
    OR
    ("snapshot_operation" IN ('create', 'restore', 'delete') AND "snapshot_operation_id" IS NOT NULL AND "snapshotting_at" IS NOT NULL)
  );
