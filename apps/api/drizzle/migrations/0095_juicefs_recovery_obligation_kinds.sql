ALTER TABLE "juicefs_filesystem_recovery_resource_obligations"
  DROP CONSTRAINT IF EXISTS "juicefs_filesystem_recovery_resource_obligations_kind_ck";
-- 0076's foundation did not dispatch or emit these declarations, but retain
-- any early journal rows if a development rollout recorded them before this
-- refinement gave quota and RO transport their distinct identities.
UPDATE "juicefs_filesystem_recovery_resource_obligations"
  SET "resource_kind" = CASE "resource_kind"
    WHEN 'volume' THEN 'volume_quota'
    WHEN 'git_project' THEN 'git_project_quota'
    ELSE "resource_kind"
  END
  WHERE "resource_kind" IN ('volume', 'git_project');
ALTER TABLE "juicefs_filesystem_recovery_resource_obligations"
  ADD CONSTRAINT "juicefs_filesystem_recovery_resource_obligations_kind_ck"
  CHECK ("resource_kind" IN ('volume_quota','root_transport','git_project_quota'));
