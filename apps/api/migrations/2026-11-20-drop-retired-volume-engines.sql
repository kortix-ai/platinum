-- Contract: drop what the retired volume engines (local disk images,
-- object-FUSE shared volumes, JuiceFS, storage nodes) and the retired block
-- node share (volume_node_replicas) left in the database.
--
-- Migration 0206 stopped declaring these 41 tables and 53 columns. This file
-- must not run while a control plane from before 0206 is still serving,
-- because that build still selects these columns. Merge it one release after
-- 0206 is live in every region.
--
-- Guard: a region that still holds a live legacy volume (one that was neither
-- deleted nor retired) keeps everything and logs a WARNING. Every later deploy
-- re-runs this file and drops once the region is clear.
--
-- Idempotent: every DROP is IF EXISTS. A fresh install creates these objects
-- through the drizzle lane and drops them here. One DO block, so a region
-- either drops all of it or none of it. Dropping a column takes ACCESS
-- EXCLUSIVE only for the catalog update, and the deploy's lock_timeout bounds
-- the wait.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM volumes
              WHERE driver IS DISTINCT FROM 'vold'
                AND deleted_at IS NULL
                AND state <> 'retired') THEN
    RAISE WARNING 'drop-retired-volume-engines: live legacy volumes remain in this database (volumes.driver other than vold); nothing dropped.';
    RETURN;
  END IF;

  -- One statement, so the foreign keys between these tables need no CASCADE.
  -- No live table references any of them.
  DROP TABLE IF EXISTS
    juicefs_filesystem_bootstraps,
    juicefs_filesystem_recovery_epochs,
    juicefs_filesystem_recovery_evidence_attempts,
    juicefs_filesystem_recovery_evidence_submissions,
    juicefs_filesystem_recovery_maintenance_members,
    juicefs_filesystem_recovery_participants,
    juicefs_filesystem_recovery_resource_obligations,
    juicefs_filesystem_recovery_round_observations,
    juicefs_filesystem_recovery_rounds,
    juicefs_git_checkpoints,
    juicefs_git_merges,
    juicefs_git_projects,
    juicefs_git_usage_evidence_outbox,
    juicefs_git_usage_evidence_samples,
    juicefs_git_usage_evidence_watermarks,
    juicefs_git_workspaces,
    juicefs_host_enrollments,
    juicefs_recovery_handoffs,
    juicefs_transport_closures,
    juicefs_usage_evidence_outbox,
    juicefs_usage_evidence_samples,
    juicefs_usage_evidence_watermarks,
    juicefs_volume_operations,
    juicefs_volume_rate_events,
    local_volume_quota_reservations,
    local_volume_rate_events,
    shared_volume_quota_reservations,
    shared_volume_rate_events,
    shared_volume_rw_capabilities,
    shared_volume_rw_multipart_parts,
    shared_volume_rw_multipart_uploads,
    shared_volume_rw_operations,
    shared_volume_rw_targets,
    shared_volume_usage_reconciliation,
    storage_node_bootstrap_tokens,
    storage_nodes,
    volume_barriers,
    volume_snapshots,
    volume_write_leases,
    volume_attachments,
    volume_node_replicas;

  -- The trigger functions of the tables above. volume_billing_capture_resource
  -- and volume_attachment_parent_org_immutable stay: triggers on volumes and
  -- sandboxes still use them.
  DROP FUNCTION IF EXISTS volume_attachment_driver_default();
  DROP FUNCTION IF EXISTS volume_snapshot_driver_default();
  DROP FUNCTION IF EXISTS volume_attachment_tenant_fence();

  ALTER TABLE hosts
    DROP COLUMN IF EXISTS local_volume_allocated_gb,
    DROP COLUMN IF EXISTS shared_volume_v,
    DROP COLUMN IF EXISTS shared_volume_config_fingerprint,
    DROP COLUMN IF EXISTS shared_volume_write_gateway_v,
    DROP COLUMN IF EXISTS shared_volume_write_gateway_fingerprint,
    DROP COLUMN IF EXISTS juicefs_volume_v,
    DROP COLUMN IF EXISTS juicefs_config_fingerprint,
    DROP COLUMN IF EXISTS juicefs_git_v,
    DROP COLUMN IF EXISTS juicefs_snapshot_v,
    DROP COLUMN IF EXISTS juicefs_transport_closure_v,
    DROP COLUMN IF EXISTS juicefs_usage_batch_v,
    DROP COLUMN IF EXISTS juicefs_transport_closure_boot_id,
    DROP COLUMN IF EXISTS juicefs_transport_closure_agent_id,
    DROP COLUMN IF EXISTS juicefs_transport_closure_root_host_id,
    DROP COLUMN IF EXISTS juicefs_transport_closure_previous_root_generation,
    DROP COLUMN IF EXISTS juicefs_transport_closure_root_generation,
    DROP COLUMN IF EXISTS juicefs_transport_closure_id,
    DROP COLUMN IF EXISTS juicefs_transport_closure_fleet_digest,
    DROP COLUMN IF EXISTS juicefs_transport_closure_state,
    DROP COLUMN IF EXISTS juicefs_transport_closure_local_mount_generation,
    DROP COLUMN IF EXISTS juicefs_transport_closure_filesystem_uuid,
    DROP COLUMN IF EXISTS juicefs_transport_closure_active_fence,
    DROP COLUMN IF EXISTS juicefs_bootstrap_v,
    DROP COLUMN IF EXISTS juicefs_bootstrap_config_fingerprint,
    DROP COLUMN IF EXISTS juicefs_storage_identity_hash;

  ALTER TABLE volumes
    DROP COLUMN IF EXISTS backing_path,
    DROP COLUMN IF EXISTS attached_device_path,
    DROP COLUMN IF EXISTS attached_at,
    DROP COLUMN IF EXISTS usage_bytes,
    DROP COLUMN IF EXISTS usage_updated_at,
    DROP COLUMN IF EXISTS inode_quota,
    DROP COLUMN IF EXISTS usage_inodes,
    DROP COLUMN IF EXISTS usage_drift_bytes,
    DROP COLUMN IF EXISTS usage_drift_inodes,
    DROP COLUMN IF EXISTS quota_drift_bytes,
    DROP COLUMN IF EXISTS quota_drift_inodes,
    DROP COLUMN IF EXISTS usage_reconciled_at,
    DROP COLUMN IF EXISTS write_locked,
    DROP COLUMN IF EXISTS snapshotting_at,
    DROP COLUMN IF EXISTS snapshot_operation,
    DROP COLUMN IF EXISTS snapshot_operation_id,
    DROP COLUMN IF EXISTS snapshot_operation_run_id,
    DROP COLUMN IF EXISTS snapshot_operation_error,
    DROP COLUMN IF EXISTS juicefs_resize_operation_id,
    DROP COLUMN IF EXISTS juicefs_usage_operation_id,
    DROP COLUMN IF EXISTS juicefs_quota_recovery_incident_id,
    DROP COLUMN IF EXISTS juicefs_quota_recovery_host_id,
    DROP COLUMN IF EXISTS juicefs_quota_recovery_lease_id,
    DROP COLUMN IF EXISTS juicefs_quota_recovery_operation_id,
    DROP COLUMN IF EXISTS juicefs_quota_recovery_state,
    DROP COLUMN IF EXISTS juicefs_quota_recovery_started_at;

  ALTER TABLE sandboxes DROP COLUMN IF EXISTS backup_volume_attachment_manifest;
  ALTER TABLE snapshots DROP COLUMN IF EXISTS volume_attachment_manifest;
END $$;
