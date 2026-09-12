-- Per-attempt ownership for long-running object-store snapshot operations.
-- A stale worker must not publish success or keep mutating data after an exact
-- retry takes over the durable operation identity.
ALTER TABLE "volumes" ADD COLUMN "snapshot_operation_run_id" text;
