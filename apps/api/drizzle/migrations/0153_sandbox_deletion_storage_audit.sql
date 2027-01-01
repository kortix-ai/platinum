ALTER TABLE "sandbox_deletions" ADD COLUMN "archive_s3_bucket" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN "backup_s3_bucket" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN "snap_refs_bucket" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN "snap_refs_descriptor_key" text;
--> statement-breakpoint

-- Preserve exact object ownership when asynchronous disposal fails. Do not
-- backfill historical buckets from today's configuration: unknown stays NULL.
-- Existing UPDATE-edge and DELETE triggers keep their original firing rules.
CREATE OR REPLACE FUNCTION record_sandbox_deletion() RETURNS trigger AS $$
DECLARE
  r "sandboxes"%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  INSERT INTO sandbox_deletions (
    sandbox_id, org_id, deleted_at, prev_state, new_state, error_message,
    had_backup, last_backup_at, hard_deleted,
    archive_s3_key, backup_s3_key,
    snap_refs_rootfs_key, snap_refs_mem_key, snap_refs_sidecar_key,
    archive_s3_bucket, backup_s3_bucket, snap_refs_bucket, snap_refs_descriptor_key,
    db_user, application, client_addr, backend_pid, txid, statement_start, query
  ) VALUES (
    r.id, r.org_id,
    COALESCE(r.deleted_at, statement_timestamp()),
    OLD.state,
    CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE r.state END,
    r.error_message,
    (r.backup_s3_key IS NOT NULL AND r.backup_state = 'completed'),
    r.last_backup_at,
    (TG_OP = 'DELETE'),
    r.archive_s3_key, r.backup_s3_key,
    r.snap_refs_rootfs_key, r.snap_refs_mem_key, r.snap_refs_sidecar_key,
    r.archive_s3_bucket, r.backup_s3_bucket, r.snap_refs_bucket, r.snap_refs_descriptor_key,
    current_user,
    current_setting('application_name', true),
    inet_client_addr()::text,
    pg_backend_pid(),
    txid_current(),
    statement_timestamp(),
    left(current_query(), 2000)
  );
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;