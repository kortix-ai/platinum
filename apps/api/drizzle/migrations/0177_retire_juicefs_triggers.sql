-- RETIRE THE LEGACY JUICEFS / SHARED-VOLUME TRIGGERS. Schema objects only: no
-- table, column, constraint or row is dropped.
--
-- #1268 (c548a7db7, 2026-09-25) moved every volume onto one type and deleted
-- every writer of the juicefs_* and shared_volume_* tables, but their triggers
-- stayed live. Nothing in apps/api, hosts/ or infra/ writes or reads those
-- tables any more except the sandbox purge, which now clears a tombstoned
-- sandbox's legacy rows instead of keeping the sandbox forever. What the
-- triggers still did:
--   - block DELETE: the 0098 evidence immutability triggers, the 0088 handoff
--     and 0089 transport-closure immutability triggers and the 0065
--     reservation delete fence raise on any row-level cleanup;
--   - fire the 0066 JuiceFS identity and tenant fences on volume_attachments
--     and volume_snapshots, and SET NULL updates into juicefs_git_projects.
-- The generic invariants on live tables stay: volumes_driver_default, the
-- tenant fence and driver default on volume_attachments, the driver default and
-- billing capture on volume_snapshots, and org immutability on volumes and
-- sandboxes. Each dropped object can be recreated from 0065/0066/0088/0089/0098;
-- the tables themselves go in a later contract migration.
DROP TRIGGER IF EXISTS juicefs_recovery_evidence_attempt_first_submission_trg ON juicefs_filesystem_recovery_evidence_attempts;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_recovery_evidence_attempt_immutable_trg ON juicefs_filesystem_recovery_evidence_attempts;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_recovery_evidence_submission_first_attempt_trg ON juicefs_filesystem_recovery_evidence_submissions;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_recovery_evidence_submission_immutable_trg ON juicefs_filesystem_recovery_evidence_submissions;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_checkpoint_identity_immutable_fence ON juicefs_git_checkpoints;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_checkpoint_tenant_fence ON juicefs_git_checkpoints;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_merge_identity_immutable_fence ON juicefs_git_merges;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_merge_tenant_fence ON juicefs_git_merges;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_project_identity_immutable_fence ON juicefs_git_projects;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_project_org_immutable ON juicefs_git_projects;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_usage_evidence_outbox_tenant_fence ON juicefs_git_usage_evidence_outbox;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_usage_evidence_samples_tenant_fence ON juicefs_git_usage_evidence_samples;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_usage_evidence_watermarks_tenant_fence ON juicefs_git_usage_evidence_watermarks;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_workspace_identity_immutable_fence ON juicefs_git_workspaces;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_workspace_tenant_fence ON juicefs_git_workspaces;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_recovery_handoff_immutable ON juicefs_recovery_handoffs;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_transport_closure_immutable ON juicefs_transport_closures;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_usage_evidence_outbox_tenant_fence ON juicefs_usage_evidence_outbox;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_usage_evidence_samples_tenant_fence ON juicefs_usage_evidence_samples;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_usage_evidence_watermarks_tenant_fence ON juicefs_usage_evidence_watermarks;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_git_operation_tenant_fence ON juicefs_volume_operations;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_operation_identity_binding_immutable_fence ON juicefs_volume_operations;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_volume_operation_resource_tenant_fence ON juicefs_volume_operations;--> statement-breakpoint
DROP TRIGGER IF EXISTS shared_volume_gateway_reservation_delete_fence ON shared_volume_quota_reservations;--> statement-breakpoint
DROP TRIGGER IF EXISTS shared_volume_gateway_driver_default ON shared_volume_rw_capabilities;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_volume_attachment_identity_immutable_fence ON volume_attachments;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_snapshot_identity_immutable_fence ON volume_snapshots;--> statement-breakpoint
DROP TRIGGER IF EXISTS juicefs_snapshot_resource_tenant_fence ON volume_snapshots;--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_assert_git_checkpoint_tenant();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_assert_git_merge_tenant();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_assert_git_operation_tenant();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_assert_git_workspace_tenant();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_assert_snapshot_resource_tenant();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_assert_volume_operation_resource_tenant();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_git_checkpoint_identity_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_git_merge_identity_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_git_project_identity_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_git_project_org_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_git_usage_evidence_tenant_fence();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_git_workspace_identity_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_operation_identity_binding_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_recovery_evidence_attempt_first_submission_matches();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_recovery_evidence_attempt_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_recovery_evidence_submission_first_attempt_matches();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_recovery_evidence_submission_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_recovery_handoff_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_snapshot_identity_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_transport_closure_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_usage_evidence_tenant_fence();--> statement-breakpoint
DROP FUNCTION IF EXISTS juicefs_volume_attachment_identity_immutable();--> statement-breakpoint
DROP FUNCTION IF EXISTS shared_volume_gateway_driver_default();--> statement-breakpoint
DROP FUNCTION IF EXISTS shared_volume_gateway_reservation_delete_fence();
