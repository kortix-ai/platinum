-- Development-only JuiceFS Shared Volumes are an additive storage driver.
--
-- LOCKS. This whole file runs inside ONE transaction (the drizzle migrator
-- wraps the pending batch), on every deploy, in every environment -- the
-- runtime feature is Development-only but the schema change is not gated. So
-- every CHECK below on `volumes`, `volume_attachments`, `volume_snapshots` and
-- `shared_volume_rw_capabilities` is added `NOT VALID`, and none of them sets
-- a column NOT NULL. `NOT VALID` still enforces the constraint for every new
-- and updated row; it only skips the validating scan of the existing table,
-- which would otherwise hold ACCESS EXCLUSIVE on a sandbox attach/create path
-- for the length of that scan. The scans are moved to
-- apps/api/migrations/2026-08-30-juicefs-driver-validate.sql, which the deploy
-- applies with psql immediately after this file and outside any transaction,
-- so each `VALIDATE CONSTRAINT` takes only SHARE UPDATE EXCLUSIVE. This is the
-- same routing the repo already uses to keep a non-concurrent index build out
-- of the transactional migrator.
--
-- `type = shared` already means object-FUSE; recording that fact is an
-- explicit preservation of existing semantics, never a migration to JuiceFS.
-- A DB trigger also fills the value for a rolling old writer that does not yet
-- send the column, so it cannot accidentally bypass the legacy RW fence.
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "driver" text;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "inode_quota" bigint;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "usage_inodes" bigint NOT NULL DEFAULT 0;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "usage_drift_bytes" bigint NOT NULL DEFAULT 0;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "usage_drift_inodes" bigint NOT NULL DEFAULT 0;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "usage_reconciled_at" timestamp with time zone;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "generation" integer NOT NULL DEFAULT 1;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "write_locked" boolean NOT NULL DEFAULT false;
ALTER TABLE "volumes" DROP CONSTRAINT IF EXISTS "volumes_driver_ck";
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_driver_ck"
  CHECK (
    "driver" IS NULL OR
    ("type" = 'local' AND "driver" = 'local') OR
    ("type" = 'shared' AND "driver" IN ('object_fuse', 'juicefs'))
  ) NOT VALID;
ALTER TABLE "volumes" DROP CONSTRAINT IF EXISTS "volumes_inode_quota_ck";
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_inode_quota_ck"
  CHECK ("inode_quota" IS NULL OR "inode_quota" > 0) NOT VALID;
ALTER TABLE "volumes" DROP CONSTRAINT IF EXISTS "volumes_usage_inodes_ck";
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_usage_inodes_ck"
  CHECK ("usage_inodes" >= 0 AND "generation" > 0) NOT VALID;
UPDATE "volumes" SET "driver" = CASE WHEN "type" = 'local' THEN 'local' ELSE 'object_fuse' END
 WHERE "driver" IS NULL;
CREATE OR REPLACE FUNCTION volume_driver_default()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.driver IS NULL THEN
    NEW.driver := CASE WHEN NEW.type = 'local' THEN 'local' ELSE 'object_fuse' END;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.driver IS DISTINCT FROM OLD.driver THEN
    RAISE EXCEPTION 'volume driver is immutable' USING ERRCODE = '23514';
  END IF;
  IF (NEW.type = 'local' AND NEW.driver <> 'local')
     OR (NEW.type = 'shared' AND NEW.driver NOT IN ('object_fuse', 'juicefs')) THEN
    RAISE EXCEPTION 'volume driver does not match volume type' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS volumes_driver_default ON "volumes";
CREATE TRIGGER volumes_driver_default BEFORE INSERT OR UPDATE OF "driver", "type" ON "volumes"
  FOR EACH ROW EXECUTE FUNCTION volume_driver_default();
ALTER TABLE "volumes" DROP CONSTRAINT IF EXISTS "volumes_driver_present_ck";
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_driver_present_ck"
  CHECK ("driver" IS NOT NULL) NOT VALID;
CREATE INDEX IF NOT EXISTS "volumes_juicefs_org_live_idx"
  ON "volumes" ("org_id", "created_at")
  WHERE "driver" = 'juicefs' AND "deleted_at" IS NULL;

-- 0065 deliberately installed a global one-RW index while object-FUSE used a
-- one-writer gateway. JuiceFS is a distinct POSIX multi-client driver, so the
-- old fence must be scoped to legacy drivers rather than weakened or removed.
ALTER TABLE "volume_attachments" ADD COLUMN IF NOT EXISTS "driver" text;
UPDATE "volume_attachments" a
   SET "driver" = v."driver"
  FROM "volumes" v
 WHERE a."volume_id" = v."id" AND a."driver" IS NULL;
ALTER TABLE "volume_attachments" DROP CONSTRAINT IF EXISTS "volume_attachments_driver_ck";
ALTER TABLE "volume_attachments" ADD CONSTRAINT "volume_attachments_driver_ck"
  CHECK ("driver" IN ('local', 'object_fuse', 'juicefs')) NOT VALID;
CREATE OR REPLACE FUNCTION volume_attachment_driver_default()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_driver text;
BEGIN
  SELECT driver INTO parent_driver FROM volumes WHERE id = NEW.volume_id;
  IF parent_driver IS NULL THEN
    RAISE EXCEPTION 'volume attachment parent driver missing for %', NEW.volume_id USING ERRCODE = '23514';
  END IF;
  IF NEW.driver IS NULL THEN
    NEW.driver := parent_driver;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.driver IS DISTINCT FROM OLD.driver THEN
    RAISE EXCEPTION 'volume attachment driver is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.driver <> parent_driver THEN
    RAISE EXCEPTION 'volume attachment driver does not match parent volume' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS volume_attachments_driver_default ON "volume_attachments";
CREATE TRIGGER volume_attachments_driver_default BEFORE INSERT OR UPDATE OF "driver", "volume_id" ON "volume_attachments"
  FOR EACH ROW EXECUTE FUNCTION volume_attachment_driver_default();
ALTER TABLE "volume_attachments" DROP CONSTRAINT IF EXISTS "volume_attachments_driver_present_ck";
ALTER TABLE "volume_attachments" ADD CONSTRAINT "volume_attachments_driver_present_ck"
  CHECK ("driver" IS NOT NULL) NOT VALID;
-- Do not let the legacy one-RW index scope change choose a winner if an
-- operator previously removed its old global predecessor.  A migration retry
-- must stop with a stable, actionable error before it could admit two live
-- Local/object-FUSE writers for one volume.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "volume_attachments"
     WHERE "driver" IN ('local', 'object_fuse')
       AND "mode" = 'rw' AND "detached_at" IS NULL
       AND "state" IN ('pending', 'attached', 'detaching')
     GROUP BY "volume_id" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'shared_volume_rw_duplicate_live_attachments'
      USING ERRCODE = '55000',
            HINT = 'Query duplicate live RW volume_attachments, detach or fence every legacy duplicate, then rerun migrations.';
  END IF;
END $$;
DROP INDEX IF EXISTS "volume_attachments_one_live_rw_per_volume_uq";
CREATE UNIQUE INDEX "volume_attachments_one_live_rw_per_legacy_volume_uq"
  ON "volume_attachments" ("volume_id")
  WHERE "driver" IN ('local', 'object_fuse') AND "mode" = 'rw'
    AND "detached_at" IS NULL AND "state" IN ('pending', 'attached', 'detaching');

-- The v1 object-FUSE write gateway has an independent one-open-capability
-- fence.  Give it the same derived immutable driver so a JuiceFS attachment
-- can never accidentally claim object-gateway authority, and so its old index
-- cannot limit POSIX multi-RW JuiceFS attachments.
ALTER TABLE "shared_volume_rw_capabilities" ADD COLUMN IF NOT EXISTS "driver" text;
UPDATE "shared_volume_rw_capabilities" c
   SET "driver" = v."driver"
  FROM "volumes" v
 WHERE c."volume_id" = v."id" AND c."driver" IS NULL;
ALTER TABLE "shared_volume_rw_capabilities" DROP CONSTRAINT IF EXISTS "shared_volume_rw_capabilities_driver_ck";
ALTER TABLE "shared_volume_rw_capabilities" ADD CONSTRAINT "shared_volume_rw_capabilities_driver_ck"
  CHECK ("driver" IS NULL OR "driver" = 'object_fuse') NOT VALID;
CREATE OR REPLACE FUNCTION shared_volume_gateway_driver_default()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_driver text;
BEGIN
  SELECT driver INTO parent_driver FROM volumes WHERE id = NEW.volume_id;
  IF parent_driver <> 'object_fuse' THEN
    RAISE EXCEPTION 'shared volume gateway requires an object_fuse volume' USING ERRCODE = '23514';
  END IF;
  IF NEW.driver IS NULL THEN NEW.driver := parent_driver; END IF;
  IF TG_OP = 'UPDATE' AND NEW.driver IS DISTINCT FROM OLD.driver THEN
    RAISE EXCEPTION 'shared volume gateway driver is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.driver <> parent_driver THEN
    RAISE EXCEPTION 'shared volume gateway driver does not match parent volume' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS shared_volume_gateway_driver_default ON "shared_volume_rw_capabilities";
CREATE TRIGGER shared_volume_gateway_driver_default BEFORE INSERT OR UPDATE OF "driver", "volume_id" ON "shared_volume_rw_capabilities"
  FOR EACH ROW EXECUTE FUNCTION shared_volume_gateway_driver_default();
ALTER TABLE "shared_volume_rw_capabilities" DROP CONSTRAINT IF EXISTS "shared_volume_rw_capabilities_driver_present_ck";
ALTER TABLE "shared_volume_rw_capabilities" ADD CONSTRAINT "shared_volume_rw_capabilities_driver_present_ck"
  CHECK ("driver" IS NOT NULL) NOT VALID;
DROP INDEX IF EXISTS "shared_volume_rw_capabilities_one_open_volume_uq";
CREATE UNIQUE INDEX "shared_volume_rw_capabilities_one_open_object_fuse_volume_uq"
  ON "shared_volume_rw_capabilities" ("volume_id")
  WHERE "driver" = 'object_fuse' AND "state" IN ('opening', 'open', 'closing');

-- Scalar replace-on-heartbeat capability fields. Metadata is merge-only and
-- would let a rolled-back agent retain a stale claim. Values are non-secret
-- versions/fingerprints only; credentials and raw metadata URLs never enter
-- this database.
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_volume_v" integer NOT NULL DEFAULT 0;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_config_fingerprint" text;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_git_v" integer NOT NULL DEFAULT 0;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_snapshot_v" integer NOT NULL DEFAULT 0;
ALTER TABLE "hosts" DROP CONSTRAINT IF EXISTS "hosts_juicefs_config_fingerprint_ck";
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_juicefs_config_fingerprint_ck" CHECK (
  ("juicefs_volume_v" = 0 AND "juicefs_config_fingerprint" IS NULL)
  OR ("juicefs_volume_v" > 0 AND "juicefs_config_fingerprint" ~ '^[0-9a-f]{64}$')
);
ALTER TABLE "hosts" DROP CONSTRAINT IF EXISTS "hosts_juicefs_versions_ck";
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_juicefs_versions_ck"
  CHECK ("juicefs_volume_v" >= 0 AND "juicefs_git_v" >= 0 AND "juicefs_snapshot_v" >= 0);

-- Formatting is a one-owner operation, not an emergent race among hosts. The
-- control plane records only a UUID/name plus a UUID-optional non-secret
-- bootstrap fingerprint; no metadata URL, database password or object-store
-- credential belongs here. Hosts remain v0/null until this row is `ready` and
-- their verified bootstrap state has the same discovered UUID.
CREATE TABLE IF NOT EXISTS "juicefs_filesystem_bootstraps" (
  "namespace" text PRIMARY KEY NOT NULL,
  "bootstrap_config_fingerprint" text NOT NULL,
  "filesystem_name" text NOT NULL,
  "filesystem_uuid" text,
  "state" text NOT NULL DEFAULT 'uninitialized',
  "bootstrap_owner_host_id" text REFERENCES "hosts"("id") ON DELETE SET NULL,
  "lease_id" text,
  "lease_expires_at" timestamp with time zone,
  "error" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "completed_at" timestamp with time zone,
  CONSTRAINT "juicefs_filesystem_bootstraps_namespace_ck" CHECK ("namespace" = 'development'),
  CONSTRAINT "juicefs_filesystem_bootstraps_fingerprint_ck" CHECK ("bootstrap_config_fingerprint" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "juicefs_filesystem_bootstraps_state_ck" CHECK ("state" IN ('uninitialized', 'formatting', 'ready', 'failed')),
  CONSTRAINT "juicefs_filesystem_bootstraps_ready_identity_ck" CHECK (
    "state" <> 'ready' OR ("filesystem_uuid" IS NOT NULL AND length("filesystem_uuid") BETWEEN 8 AND 128)
  ),
  CONSTRAINT "juicefs_filesystem_bootstraps_lease_ck" CHECK (
    ("state" = 'formatting') = ("lease_id" IS NOT NULL AND "lease_expires_at" IS NOT NULL)
  )
);

-- A lifecycle request gets a durable identity before a host command is made
-- visible. `request_hash` stops an Idempotency-Key replay from silently
-- changing the operation it names. The payload/result are deliberately small,
-- public-safe control-plane facts; no filesystem paths, URLs or credentials.
CREATE TABLE IF NOT EXISTS "juicefs_volume_operations" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "volume_id" text REFERENCES "volumes"("id") ON DELETE RESTRICT,
  "target_volume_id" text REFERENCES "volumes"("id") ON DELETE RESTRICT,
  "attachment_id" text REFERENCES "volume_attachments"("id") ON DELETE RESTRICT,
  "snapshot_id" text REFERENCES "volume_snapshots"("id") ON DELETE RESTRICT,
  "host_id" text REFERENCES "hosts"("id") ON DELETE SET NULL,
  "kind" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "request_hash" text NOT NULL,
  "state" text NOT NULL DEFAULT 'pending',
  "command_id" text,
  "attempt" integer NOT NULL DEFAULT 0,
  "error" text,
  "result" jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "completed_at" timestamp with time zone,
  CONSTRAINT "juicefs_volume_operations_kind_ck" CHECK ("kind" IN (
    'bootstrap', 'create', 'resize', 'attach', 'detach', 'delete', 'usage', 'checkpoint', 'snapshot_delete', 'restore',
    'git_workspace_create', 'git_checkpoint', 'git_merge'
  )),
  CONSTRAINT "juicefs_volume_operations_state_ck" CHECK ("state" IN (
    'pending', 'dispatched', 'succeeded', 'failed', 'uncertain', 'cancelled'
  )),
  CONSTRAINT "juicefs_volume_operations_hash_ck" CHECK ("request_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "juicefs_volume_operations_idempotency_uq" UNIQUE ("org_id", "kind", "idempotency_key")
);
CREATE INDEX IF NOT EXISTS "juicefs_volume_operations_reconcile_idx"
  ON "juicefs_volume_operations" ("state", "updated_at")
  WHERE "state" IN ('pending', 'dispatched', 'uncertain');
CREATE INDEX IF NOT EXISTS "juicefs_volume_operations_volume_idx"
  ON "juicefs_volume_operations" ("volume_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "juicefs_volume_rate_events" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE CASCADE,
  "action" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "juicefs_volume_rate_events_action_ck" CHECK ("action" IN ('volume_create', 'snapshot_create'))
);
CREATE INDEX IF NOT EXISTS "juicefs_volume_rate_events_org_action_time_idx"
  ON "juicefs_volume_rate_events" ("org_id", "action", "created_at" DESC);

-- User-visible JuiceFS checkpoints are metadata clones. They are distinct from
-- object-FUSE manifests and preserve the generation they were cloned from.
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "driver" text;
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "source_generation" integer;
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "restore_volume_id" text REFERENCES "volumes"("id") ON DELETE SET NULL;
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "retention_until" timestamp with time zone;
ALTER TABLE "volume_snapshots" DROP CONSTRAINT IF EXISTS "volume_snapshots_state_ck";
ALTER TABLE "volume_snapshots" ADD CONSTRAINT "volume_snapshots_state_ck"
  CHECK ("state" IN ('creating', 'ready', 'deleting', 'failed', 'deleted')) NOT VALID;
ALTER TABLE "volume_snapshots" DROP CONSTRAINT IF EXISTS "volume_snapshots_driver_ck";
ALTER TABLE "volume_snapshots" ADD CONSTRAINT "volume_snapshots_driver_ck"
  CHECK ("driver" IS NULL OR "driver" IN ('local', 'object_fuse', 'juicefs')) NOT VALID;
UPDATE "volume_snapshots" SET "driver" = CASE WHEN "type" = 'local' THEN 'local' ELSE 'object_fuse' END
 WHERE "driver" IS NULL;
ALTER TABLE "volume_snapshots" DROP CONSTRAINT IF EXISTS "volume_snapshots_type_ck";
ALTER TABLE "volume_snapshots" ADD CONSTRAINT "volume_snapshots_type_ck"
  CHECK ("type" IN ('local', 'shared')) NOT VALID;
CREATE OR REPLACE FUNCTION volume_snapshot_driver_default()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_driver text;
BEGIN
  SELECT driver INTO parent_driver FROM volumes WHERE id = NEW.volume_id;
  IF parent_driver IS NULL THEN
    RAISE EXCEPTION 'volume snapshot parent driver missing for %', NEW.volume_id USING ERRCODE = '23514';
  END IF;
  IF NEW.driver IS NULL THEN NEW.driver := parent_driver; END IF;
  IF TG_OP = 'UPDATE' AND NEW.driver IS DISTINCT FROM OLD.driver THEN
    RAISE EXCEPTION 'volume snapshot driver is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.driver <> parent_driver THEN
    RAISE EXCEPTION 'volume snapshot driver does not match parent volume' USING ERRCODE = '23514';
  END IF;
  IF (NEW.type = 'local' AND NEW.driver <> 'local')
     OR (NEW.type = 'shared' AND NEW.driver NOT IN ('object_fuse', 'juicefs')) THEN
    RAISE EXCEPTION 'volume snapshot driver does not match snapshot type' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS volume_snapshots_driver_default ON "volume_snapshots";
CREATE TRIGGER volume_snapshots_driver_default BEFORE INSERT OR UPDATE OF "driver", "volume_id", "type" ON "volume_snapshots"
  FOR EACH ROW EXECUTE FUNCTION volume_snapshot_driver_default();
ALTER TABLE "volume_snapshots" DROP CONSTRAINT IF EXISTS "volume_snapshots_driver_present_ck";
ALTER TABLE "volume_snapshots" ADD CONSTRAINT "volume_snapshots_driver_present_ck"
  CHECK ("driver" IS NOT NULL) NOT VALID;

-- The canonical bare repository itself stays in JuiceFS' hidden system
-- namespace. This table carries only stable IDs/branch/commit metadata; never
-- a filesystem path or remote credential. One sandbox gets one independent
-- normal clone/repository and branch mapping, which prevents concurrent writers
-- from sharing .git/index or leaking a host/JuiceFS root through a worktree file.
CREATE TABLE IF NOT EXISTS "juicefs_git_workspaces" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "project_id" text NOT NULL,
  "sandbox_id" text NOT NULL REFERENCES "sandboxes"("id") ON DELETE RESTRICT,
  "volume_id" text NOT NULL REFERENCES "volumes"("id") ON DELETE RESTRICT,
  "branch" text NOT NULL,
  "base_commit" text,
  "head_commit" text,
  "state" text NOT NULL DEFAULT 'creating',
  "last_checkpoint_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "deleted_at" timestamp with time zone,
  CONSTRAINT "juicefs_git_workspaces_state_ck" CHECK ("state" IN ('creating', 'ready', 'checkpointing', 'conflicted', 'failed', 'deleted')),
  CONSTRAINT "juicefs_git_workspaces_branch_nonempty_ck" CHECK (length("branch") BETWEEN 1 AND 255)
);
CREATE UNIQUE INDEX IF NOT EXISTS "juicefs_git_workspaces_sandbox_live_uq"
  ON "juicefs_git_workspaces" ("sandbox_id") WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "juicefs_git_workspaces_project_branch_live_uq"
  ON "juicefs_git_workspaces" ("project_id", "branch") WHERE "deleted_at" IS NULL;
-- A status receipt is needed after a lost host response. Keep the tiny,
-- canonical desired operation facts separately from untrusted host results so
-- CP can validate the receipt without replaying a destructive command.
ALTER TABLE "juicefs_volume_operations" ADD COLUMN IF NOT EXISTS "expected" jsonb;

-- Usage sample drift (current logical bytes/inodes versus prior sample) is not
-- quota drift (the actual host-enforced boundary versus the declared policy).
-- Keep those dimensions independent for reconciliation and operator review.
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "quota_drift_bytes" bigint NOT NULL DEFAULT 0;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "quota_drift_inodes" bigint NOT NULL DEFAULT 0;
-- Formatting a filesystem is deliberately a one-owner command, but every
-- fresh/upgraded Development host still needs a durable, non-formatting join
-- before it can advertise or receive JuiceFS work.  This table is separate
-- from tenant lifecycle operations: enrollment has no tenant path or storage
-- credentials and is keyed once per namespace/host.
CREATE TABLE IF NOT EXISTS "juicefs_host_enrollments" (
  "namespace" text NOT NULL DEFAULT 'development',
  "host_id" text NOT NULL REFERENCES "hosts"("id") ON DELETE CASCADE,
  "operation_id" text NOT NULL UNIQUE,
  "state" text NOT NULL DEFAULT 'pending',
  "command_id" text,
  "attempt" integer NOT NULL DEFAULT 0,
  "error" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "completed_at" timestamp with time zone,
  PRIMARY KEY ("namespace", "host_id"),
  CONSTRAINT "juicefs_host_enrollments_namespace_ck" CHECK ("namespace" = 'development'),
  CONSTRAINT "juicefs_host_enrollments_state_ck" CHECK ("state" IN ('pending', 'dispatched', 'succeeded', 'failed', 'uncertain')),
  CONSTRAINT "juicefs_host_enrollments_attempt_ck" CHECK ("attempt" >= 0)
);
CREATE INDEX IF NOT EXISTS "juicefs_host_enrollments_reconcile_idx"
  ON "juicefs_host_enrollments" ("state", "updated_at")
  WHERE "state" IN ('pending', 'dispatched', 'failed', 'uncertain');
-- Metadata clones live under the hidden versions namespace, outside a live
-- directory quota. Account their logical dimensions and pessimistic admission
-- reservation separately; neither object allocation nor host cache size is a
-- tenant usage substitute.
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "logical_bytes" bigint NOT NULL DEFAULT 0;
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "inode_count" bigint NOT NULL DEFAULT 0;
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "reserved_bytes" bigint NOT NULL DEFAULT 0;
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "reserved_inodes" bigint NOT NULL DEFAULT 0;
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "staging_cleanup_after" timestamp with time zone;
ALTER TABLE "volume_snapshots" ADD CONSTRAINT "volume_snapshots_juicefs_logical_ck"
  CHECK ("logical_bytes" >= 0 AND "inode_count" >= 0 AND "reserved_bytes" >= 0 AND "reserved_inodes" >= 0) NOT VALID;
CREATE INDEX IF NOT EXISTS "volume_snapshots_juicefs_retention_idx"
  ON "volume_snapshots" ("retention_until")
  WHERE "driver" = 'juicefs' AND "state" = 'ready' AND "deleted_at" IS NULL;
-- Development-only Git workspaces are deliberately separate from the legacy
-- Shared Volume rows. These records contain stable IDs, commits and actor
-- attribution only: no JuiceFS path, bare-repository location, remote URL,
-- credential or user file name is persisted in the control plane.

CREATE TABLE IF NOT EXISTS "juicefs_git_projects" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "default_branch" text NOT NULL DEFAULT 'main',
  "default_commit" text,
  "quota_bytes" bigint NOT NULL,
  "inode_quota" bigint NOT NULL,
  "logical_bytes" bigint,
  "logical_inodes" bigint,
  "usage_reconciled_at" timestamp with time zone,
  "state" text NOT NULL DEFAULT 'creating',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "deleted_at" timestamp with time zone,
  CONSTRAINT "juicefs_git_projects_state_ck" CHECK ("state" IN ('creating', 'ready', 'conflicted', 'failed', 'deleted')),
  CONSTRAINT "juicefs_git_projects_branch_nonempty_ck" CHECK (length("default_branch") BETWEEN 1 AND 255),
  CONSTRAINT "juicefs_git_projects_quota_ck" CHECK ("quota_bytes" > 0 AND "inode_quota" > 0 AND ("logical_bytes" IS NULL OR "logical_bytes" >= 0) AND ("logical_inodes" IS NULL OR "logical_inodes" >= 0))
);
CREATE INDEX IF NOT EXISTS "juicefs_git_projects_org_idx" ON "juicefs_git_projects" ("org_id", "updated_at" DESC);

-- The initial Dev implementation was dark, but preserve any pre-existing
-- records instead of deleting or silently reassigning them.
INSERT INTO "juicefs_git_projects" ("id", "org_id", "default_branch", "quota_bytes", "inode_quota", "state")
-- A sandbox-owned branch must never become the canonical project baseline.
-- Older dark records did not have a project row, so give every recovered
-- project the explicit product default and require an intentional merge to
-- advance it.
SELECT "project_id", min("org_id"), 'main', 1073741824, 100000, 'ready'
  FROM "juicefs_git_workspaces"
 GROUP BY "project_id"
ON CONFLICT ("id") DO NOTHING;

ALTER TABLE "juicefs_volume_operations" ADD COLUMN IF NOT EXISTS "git_workspace_id" text;
ALTER TABLE "juicefs_volume_operations" ADD COLUMN IF NOT EXISTS "git_project_id" text;
ALTER TABLE "juicefs_volume_operations" DROP CONSTRAINT IF EXISTS "juicefs_volume_operations_kind_ck";
ALTER TABLE "juicefs_volume_operations" ADD CONSTRAINT "juicefs_volume_operations_kind_ck" CHECK ("kind" IN (
  'bootstrap', 'create', 'resize', 'attach', 'detach', 'delete', 'usage', 'checkpoint', 'snapshot_delete', 'restore',
  'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge'
));
ALTER TABLE "juicefs_volume_operations" ADD CONSTRAINT "juicefs_volume_operations_git_workspace_fk"
  FOREIGN KEY ("git_workspace_id") REFERENCES "juicefs_git_workspaces"("id") ON DELETE RESTRICT;
ALTER TABLE "juicefs_volume_operations" ADD CONSTRAINT "juicefs_volume_operations_git_project_fk"
  FOREIGN KEY ("git_project_id") REFERENCES "juicefs_git_projects"("id") ON DELETE RESTRICT;
CREATE INDEX IF NOT EXISTS "juicefs_volume_operations_git_workspace_idx" ON "juicefs_volume_operations" ("git_workspace_id", "created_at" DESC) WHERE "git_workspace_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "juicefs_volume_operations_git_project_idx" ON "juicefs_volume_operations" ("git_project_id", "created_at" DESC) WHERE "git_project_id" IS NOT NULL;

ALTER TABLE "juicefs_git_workspaces" ADD COLUMN IF NOT EXISTS "head_tree" text;
ALTER TABLE "juicefs_git_workspaces" ADD COLUMN IF NOT EXISTS "attachment_id" text REFERENCES "volume_attachments"("id") ON DELETE RESTRICT;
ALTER TABLE "juicefs_git_workspaces" ADD COLUMN IF NOT EXISTS "host_id" text REFERENCES "hosts"("id") ON DELETE SET NULL;
ALTER TABLE "juicefs_git_workspaces" ADD COLUMN IF NOT EXISTS "generation" integer NOT NULL DEFAULT 1;
ALTER TABLE "juicefs_git_workspaces" ADD COLUMN IF NOT EXISTS "retention_until" timestamp with time zone;
ALTER TABLE "juicefs_git_workspaces" ADD COLUMN IF NOT EXISTS "last_operation_id" text;
ALTER TABLE "juicefs_git_workspaces" ADD COLUMN IF NOT EXISTS "last_error" text;
ALTER TABLE "juicefs_git_workspaces" ADD COLUMN IF NOT EXISTS "conflict_at" timestamp with time zone;
ALTER TABLE "juicefs_git_workspaces" DROP CONSTRAINT IF EXISTS "juicefs_git_workspaces_state_ck";
ALTER TABLE "juicefs_git_workspaces" ADD CONSTRAINT "juicefs_git_workspaces_state_ck"
  CHECK ("state" IN ('creating', 'ready', 'checkpointing', 'restoring', 'deleting', 'retained', 'conflicted', 'failed', 'deleted'));
ALTER TABLE "juicefs_git_workspaces" ADD CONSTRAINT "juicefs_git_workspaces_project_fk"
  FOREIGN KEY ("project_id") REFERENCES "juicefs_git_projects"("id") ON DELETE RESTRICT;
ALTER TABLE "juicefs_git_workspaces" ADD CONSTRAINT "juicefs_git_workspaces_generation_ck" CHECK ("generation" >= 1);

CREATE TABLE IF NOT EXISTS "juicefs_git_checkpoints" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "project_id" text NOT NULL REFERENCES "juicefs_git_projects"("id") ON DELETE RESTRICT,
  "workspace_id" text NOT NULL REFERENCES "juicefs_git_workspaces"("id") ON DELETE RESTRICT,
  "operation_id" text NOT NULL UNIQUE,
  "branch" text NOT NULL,
  "commit" text,
  "tree" text,
  "message" text NOT NULL DEFAULT '',
  "actor_user_id" text REFERENCES "bauth_user"("id") ON DELETE SET NULL,
  "actor_type" text NOT NULL,
  "state" text NOT NULL DEFAULT 'creating',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "completed_at" timestamp with time zone,
  "restored_at" timestamp with time zone,
  "deleted_at" timestamp with time zone,
  CONSTRAINT "juicefs_git_checkpoints_state_ck" CHECK ("state" IN ('creating', 'ready', 'failed', 'deleted')),
  CONSTRAINT "juicefs_git_checkpoints_actor_ck" CHECK ("actor_type" IN ('user', 'api_key', 'admin_token', 'system')),
  CONSTRAINT "juicefs_git_checkpoints_branch_nonempty_ck" CHECK (length("branch") BETWEEN 1 AND 255)
);
CREATE INDEX IF NOT EXISTS "juicefs_git_checkpoints_workspace_idx" ON "juicefs_git_checkpoints" ("workspace_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "juicefs_git_checkpoints_project_idx" ON "juicefs_git_checkpoints" ("project_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "juicefs_git_merges" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "project_id" text NOT NULL REFERENCES "juicefs_git_projects"("id") ON DELETE RESTRICT,
  "operation_id" text NOT NULL UNIQUE,
  "source_branch" text NOT NULL,
  "target_branch" text NOT NULL,
  "expected_target_commit" text,
  "commit" text,
  "tree" text,
  "actor_user_id" text REFERENCES "bauth_user"("id") ON DELETE SET NULL,
  "actor_type" text NOT NULL,
  "state" text NOT NULL DEFAULT 'creating',
  "conflict_code" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "completed_at" timestamp with time zone,
  CONSTRAINT "juicefs_git_merges_state_ck" CHECK ("state" IN ('creating', 'ready', 'conflicted', 'failed')),
  CONSTRAINT "juicefs_git_merges_actor_ck" CHECK ("actor_type" IN ('user', 'api_key', 'admin_token', 'system'))
);
CREATE INDEX IF NOT EXISTS "juicefs_git_merges_project_idx" ON "juicefs_git_merges" ("project_id", "created_at" DESC);
-- Development-only JuiceFS logical-usage evidence.  This is deliberately not
-- billing_events, credit_ledger, an object-store allocation ledger, or a
-- sandbox-rootfs watermark.  It records only quota/status/clone facts that
-- have crossed the strict JuiceFS host completion fence.

CREATE TABLE IF NOT EXISTS "juicefs_usage_evidence_samples" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "volume_id" text NOT NULL REFERENCES "volumes"("id") ON DELETE RESTRICT,
  "source_operation_id" text NOT NULL UNIQUE REFERENCES "juicefs_volume_operations"("id") ON DELETE RESTRICT,
  "volume_generation" integer NOT NULL,
  "reconciliation_generation" integer NOT NULL,
  -- CP receipt time for a verified host completion. It is not object-store
  -- mtime, cache time, or a tenant-supplied clock.
  "observed_at" timestamp with time zone NOT NULL,
  "live_logical_bytes" bigint NOT NULL,
  "live_logical_inodes" bigint NOT NULL,
  "snapshot_logical_bytes" bigint NOT NULL,
  "snapshot_logical_inodes" bigint NOT NULL,
  -- Nullable until the Git project lifecycle proves canonical bare-repository
  -- quota/status facts. NULL means unavailable, never zero/inferred.
  "git_logical_bytes" bigint,
  "git_logical_inodes" bigint,
  "declared_quota_bytes" bigint NOT NULL,
  "declared_quota_inodes" bigint NOT NULL,
  "usage_drift_bytes" bigint NOT NULL,
  "usage_drift_inodes" bigint NOT NULL,
  "quota_drift_bytes" bigint NOT NULL,
  "quota_drift_inodes" bigint NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "juicefs_usage_evidence_samples_generation_ck" CHECK ("volume_generation" >= 1 AND "reconciliation_generation" >= 1),
  CONSTRAINT "juicefs_usage_evidence_samples_nonnegative_ck" CHECK (
    "live_logical_bytes" >= 0 AND "live_logical_inodes" >= 0
    AND "snapshot_logical_bytes" >= 0 AND "snapshot_logical_inodes" >= 0
    AND ("git_logical_bytes" IS NULL OR "git_logical_bytes" >= 0)
    AND ("git_logical_inodes" IS NULL OR "git_logical_inodes" >= 0)
    AND "declared_quota_bytes" >= 0 AND "declared_quota_inodes" >= 0
  ),
  CONSTRAINT "juicefs_usage_evidence_samples_volume_org_generation_observed_uq"
    UNIQUE ("volume_id", "org_id", "reconciliation_generation", "observed_at")
);
CREATE INDEX IF NOT EXISTS "juicefs_usage_evidence_samples_org_observed_idx"
  ON "juicefs_usage_evidence_samples" ("org_id", "observed_at" DESC);
CREATE INDEX IF NOT EXISTS "juicefs_usage_evidence_samples_volume_observed_idx"
  ON "juicefs_usage_evidence_samples" ("volume_id", "observed_at" DESC);

-- One monotonic fence per volume. A terminal receipt that is processed late
-- cannot move the read model backwards or emit a second observation.
CREATE TABLE IF NOT EXISTS "juicefs_usage_evidence_watermarks" (
  "volume_id" text PRIMARY KEY NOT NULL REFERENCES "volumes"("id") ON DELETE RESTRICT,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "reconciliation_generation" integer NOT NULL DEFAULT 0,
  "last_observed_at" timestamp with time zone,
  "last_source_operation_id" text REFERENCES "juicefs_volume_operations"("id") ON DELETE RESTRICT,
  "last_sample_id" text,
  "cleanup_confirmed_at" timestamp with time zone,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "juicefs_usage_evidence_watermarks_generation_ck" CHECK ("reconciliation_generation" >= 0)
);
CREATE INDEX IF NOT EXISTS "juicefs_usage_evidence_watermarks_org_updated_idx"
  ON "juicefs_usage_evidence_watermarks" ("org_id", "updated_at" DESC);

-- An additive internal outbox for a future reviewed observer/exporter. It has
-- no price, quantity-in-money, credit, object key, cache, bucket, or sandbox
-- rootfs field. Delivery is exactly once per durable sample, retryable without
-- ever creating another sample.
CREATE TABLE IF NOT EXISTS "juicefs_usage_evidence_outbox" (
  "id" text PRIMARY KEY NOT NULL,
  "sample_id" text NOT NULL UNIQUE REFERENCES "juicefs_usage_evidence_samples"("id") ON DELETE RESTRICT,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "volume_id" text NOT NULL REFERENCES "volumes"("id") ON DELETE RESTRICT,
  "state" text NOT NULL DEFAULT 'pending',
  "attempt" integer NOT NULL DEFAULT 0,
  "last_error" text,
  "available_at" timestamp with time zone NOT NULL DEFAULT now(),
  "delivered_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "juicefs_usage_evidence_outbox_state_ck" CHECK ("state" IN ('pending', 'delivering', 'delivered')),
  CONSTRAINT "juicefs_usage_evidence_outbox_attempt_ck" CHECK ("attempt" >= 0)
);
CREATE INDEX IF NOT EXISTS "juicefs_usage_evidence_outbox_delivery_idx"
  ON "juicefs_usage_evidence_outbox" ("state", "available_at", "created_at");

-- Foreign keys establish existence, not tenant equality. Enforce the opaque
-- org/volume/source-operation chain in the database as well as in the API so
-- a worker bug, manual query, or future exporter cannot cross tenants.
CREATE OR REPLACE FUNCTION "juicefs_usage_evidence_tenant_fence"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  parent_org text;
  operation_org text;
  operation_volume text;
  sample_org text;
  sample_volume text;
BEGIN
  IF TG_TABLE_NAME = 'juicefs_usage_evidence_samples' THEN
    SELECT org_id INTO parent_org FROM volumes WHERE id = NEW.volume_id;
    SELECT org_id, volume_id INTO operation_org, operation_volume
      FROM juicefs_volume_operations WHERE id = NEW.source_operation_id;
    IF parent_org IS DISTINCT FROM NEW.org_id
       OR operation_org IS DISTINCT FROM NEW.org_id
       OR operation_volume IS DISTINCT FROM NEW.volume_id THEN
      RAISE EXCEPTION 'JuiceFS evidence sample tenant/source fence mismatch';
    END IF;
  ELSIF TG_TABLE_NAME = 'juicefs_usage_evidence_watermarks' THEN
    SELECT org_id INTO parent_org FROM volumes WHERE id = NEW.volume_id;
    IF parent_org IS DISTINCT FROM NEW.org_id THEN
      RAISE EXCEPTION 'JuiceFS evidence watermark tenant fence mismatch';
    END IF;
  ELSIF TG_TABLE_NAME = 'juicefs_usage_evidence_outbox' THEN
    SELECT org_id, volume_id INTO sample_org, sample_volume
      FROM juicefs_usage_evidence_samples WHERE id = NEW.sample_id;
    IF sample_org IS DISTINCT FROM NEW.org_id OR sample_volume IS DISTINCT FROM NEW.volume_id THEN
      RAISE EXCEPTION 'JuiceFS evidence outbox tenant fence mismatch';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "juicefs_usage_evidence_samples_tenant_fence" ON "juicefs_usage_evidence_samples";
CREATE TRIGGER "juicefs_usage_evidence_samples_tenant_fence"
BEFORE INSERT OR UPDATE OF "org_id", "volume_id", "source_operation_id"
ON "juicefs_usage_evidence_samples"
FOR EACH ROW EXECUTE FUNCTION "juicefs_usage_evidence_tenant_fence"();
DROP TRIGGER IF EXISTS "juicefs_usage_evidence_watermarks_tenant_fence" ON "juicefs_usage_evidence_watermarks";
CREATE TRIGGER "juicefs_usage_evidence_watermarks_tenant_fence"
BEFORE INSERT OR UPDATE OF "org_id", "volume_id"
ON "juicefs_usage_evidence_watermarks"
FOR EACH ROW EXECUTE FUNCTION "juicefs_usage_evidence_tenant_fence"();
DROP TRIGGER IF EXISTS "juicefs_usage_evidence_outbox_tenant_fence" ON "juicefs_usage_evidence_outbox";
CREATE TRIGGER "juicefs_usage_evidence_outbox_tenant_fence"
BEFORE INSERT OR UPDATE OF "org_id", "volume_id", "sample_id"
ON "juicefs_usage_evidence_outbox"
FOR EACH ROW EXECUTE FUNCTION "juicefs_usage_evidence_tenant_fence"();
-- Development-only JuiceFS quota-mutation fence.
--
-- A host resize is a hard metadata mutation. Keep exactly one durable parent
-- operation per live volume until its strict host receipt is applied or
-- explicitly failed; otherwise two different Idempotency-Keys can execute
-- out-of-order and make the control-plane declaration disagree with JuiceFS.
-- This is intentionally not a foreign key because juicefs_volume_operations
-- already references volumes and the operation is historical after clearing.

ALTER TABLE "volumes"
  ADD COLUMN IF NOT EXISTS "juicefs_resize_operation_id" text;

ALTER TABLE "volumes"
  ADD COLUMN IF NOT EXISTS "juicefs_usage_operation_id" text;

CREATE UNIQUE INDEX IF NOT EXISTS "volumes_juicefs_resize_operation_uq"
  ON "volumes" ("juicefs_resize_operation_id")
  WHERE "juicefs_resize_operation_id" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "volumes_juicefs_usage_operation_uq"
  ON "volumes" ("juicefs_usage_operation_id")
  WHERE "juicefs_usage_operation_id" IS NOT NULL;
-- A formatter must have a validated Development carrier before a filesystem
-- exists. This remains separate from the mounted JuiceFS capability, which is
-- intentionally v0/null until the discovered UUID has been verified.
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_bootstrap_v" integer NOT NULL DEFAULT 0;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_bootstrap_config_fingerprint" text;
ALTER TABLE "hosts" DROP CONSTRAINT IF EXISTS "hosts_juicefs_bootstrap_capability_ck";
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_juicefs_bootstrap_capability_ck" CHECK (
  ("juicefs_bootstrap_v" = 0 AND "juicefs_bootstrap_config_fingerprint" IS NULL)
  OR ("juicefs_bootstrap_v" = 1 AND "juicefs_bootstrap_config_fingerprint" ~ '^[0-9a-f]{64}$')
);
-- Emergency lock quiesce is a durable lifecycle receipt, distinct from a
-- user-requested detach so ambiguous host state cannot be presented as RO.
ALTER TABLE "juicefs_volume_operations" DROP CONSTRAINT IF EXISTS "juicefs_volume_operations_kind_ck";
ALTER TABLE "juicefs_volume_operations" ADD CONSTRAINT "juicefs_volume_operations_kind_ck" CHECK ("kind" IN (
  'bootstrap', 'create', 'resize', 'attach', 'detach', 'quiesce', 'delete', 'usage', 'checkpoint', 'snapshot_delete', 'restore',
  'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge'
));
-- Development-only, replay-fenced logical usage evidence for the hidden
-- canonical Git bare repositories.  Project repositories are not volume
-- worktrees, so their verified quota facts deliberately live in a separate
-- evidence stream and cannot be double counted in volume usage samples.

ALTER TABLE "juicefs_git_projects"
  ADD COLUMN IF NOT EXISTS "usage_operation_id" text,
  ADD COLUMN IF NOT EXISTS "usage_drift_bytes" bigint,
  ADD COLUMN IF NOT EXISTS "usage_drift_inodes" bigint;
ALTER TABLE "juicefs_git_projects"
  ADD CONSTRAINT "juicefs_git_projects_usage_operation_fk"
  FOREIGN KEY ("usage_operation_id") REFERENCES "juicefs_volume_operations"("id") ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "juicefs_git_projects_usage_operation_uq"
  ON "juicefs_git_projects" ("usage_operation_id") WHERE "usage_operation_id" IS NOT NULL;

ALTER TABLE "juicefs_volume_operations" DROP CONSTRAINT IF EXISTS "juicefs_volume_operations_kind_ck";
ALTER TABLE "juicefs_volume_operations" ADD CONSTRAINT "juicefs_volume_operations_kind_ck" CHECK ("kind" IN (
  'bootstrap', 'create', 'resize', 'attach', 'detach', 'quiesce', 'delete', 'usage', 'checkpoint', 'snapshot_delete', 'restore',
  'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge', 'git_project_usage'
));

CREATE TABLE IF NOT EXISTS "juicefs_git_usage_evidence_samples" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "project_id" text NOT NULL REFERENCES "juicefs_git_projects"("id") ON DELETE RESTRICT,
  "source_operation_id" text NOT NULL UNIQUE REFERENCES "juicefs_volume_operations"("id") ON DELETE RESTRICT,
  "reconciliation_generation" integer NOT NULL,
  -- The CP receipt time for a verified canonical-bare-repository quota/status
  -- result; never object allocation, cache, a host path, or a tenant clock.
  "observed_at" timestamp with time zone NOT NULL,
  "logical_bytes" bigint NOT NULL,
  "logical_inodes" bigint NOT NULL,
  "declared_quota_bytes" bigint NOT NULL,
  "declared_quota_inodes" bigint NOT NULL,
  "usage_drift_bytes" bigint NOT NULL,
  "usage_drift_inodes" bigint NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "juicefs_git_usage_evidence_samples_generation_ck" CHECK ("reconciliation_generation" >= 1),
  CONSTRAINT "juicefs_git_usage_evidence_samples_nonnegative_ck" CHECK (
    "logical_bytes" >= 0 AND "logical_inodes" >= 0
    AND "declared_quota_bytes" > 0 AND "declared_quota_inodes" > 0
  ),
  CONSTRAINT "juicefs_git_usage_evidence_samples_project_org_generation_uq"
    UNIQUE ("project_id", "org_id", "reconciliation_generation")
);
CREATE INDEX IF NOT EXISTS "juicefs_git_usage_evidence_samples_org_observed_idx"
  ON "juicefs_git_usage_evidence_samples" ("org_id", "observed_at" DESC);
CREATE INDEX IF NOT EXISTS "juicefs_git_usage_evidence_samples_project_observed_idx"
  ON "juicefs_git_usage_evidence_samples" ("project_id", "observed_at" DESC);

CREATE TABLE IF NOT EXISTS "juicefs_git_usage_evidence_watermarks" (
  "project_id" text PRIMARY KEY NOT NULL REFERENCES "juicefs_git_projects"("id") ON DELETE RESTRICT,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "reconciliation_generation" integer NOT NULL DEFAULT 0,
  "last_observed_at" timestamp with time zone,
  "last_source_operation_id" text REFERENCES "juicefs_volume_operations"("id") ON DELETE RESTRICT,
  "last_sample_id" text,
  -- A future verified host project-delete receipt may set this.  Retention
  -- never claims cleanup until that explicit proof exists.
  "cleanup_confirmed_at" timestamp with time zone,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "juicefs_git_usage_evidence_watermarks_generation_ck" CHECK ("reconciliation_generation" >= 0)
);
CREATE INDEX IF NOT EXISTS "juicefs_git_usage_evidence_watermarks_org_updated_idx"
  ON "juicefs_git_usage_evidence_watermarks" ("org_id", "updated_at" DESC);

CREATE TABLE IF NOT EXISTS "juicefs_git_usage_evidence_outbox" (
  "id" text PRIMARY KEY NOT NULL,
  "sample_id" text NOT NULL UNIQUE REFERENCES "juicefs_git_usage_evidence_samples"("id") ON DELETE RESTRICT,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "project_id" text NOT NULL REFERENCES "juicefs_git_projects"("id") ON DELETE RESTRICT,
  "state" text NOT NULL DEFAULT 'pending',
  "attempt" integer NOT NULL DEFAULT 0,
  "last_error" text,
  "available_at" timestamp with time zone NOT NULL DEFAULT now(),
  "delivered_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "juicefs_git_usage_evidence_outbox_state_ck" CHECK ("state" IN ('pending', 'delivering', 'delivered')),
  CONSTRAINT "juicefs_git_usage_evidence_outbox_attempt_ck" CHECK ("attempt" >= 0)
);
CREATE INDEX IF NOT EXISTS "juicefs_git_usage_evidence_outbox_delivery_idx"
  ON "juicefs_git_usage_evidence_outbox" ("state", "available_at", "created_at");

-- Enforce the opaque project/org/operation chain independently of route
-- authorization.  This is deliberately a distinct function from the volume
-- evidence fence: a Git bare repository has no volume ownership.
CREATE OR REPLACE FUNCTION "juicefs_git_usage_evidence_tenant_fence"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  project_org text;
  operation_org text;
  operation_project text;
  sample_org text;
  sample_project text;
BEGIN
  IF TG_TABLE_NAME = 'juicefs_git_usage_evidence_samples' THEN
    SELECT org_id INTO project_org FROM juicefs_git_projects WHERE id = NEW.project_id;
    SELECT org_id, git_project_id INTO operation_org, operation_project
      FROM juicefs_volume_operations WHERE id = NEW.source_operation_id;
    IF project_org IS DISTINCT FROM NEW.org_id
       OR operation_org IS DISTINCT FROM NEW.org_id
       OR operation_project IS DISTINCT FROM NEW.project_id THEN
      RAISE EXCEPTION 'JuiceFS Git evidence sample tenant/source fence mismatch';
    END IF;
  ELSIF TG_TABLE_NAME = 'juicefs_git_usage_evidence_watermarks' THEN
    SELECT org_id INTO project_org FROM juicefs_git_projects WHERE id = NEW.project_id;
    IF project_org IS DISTINCT FROM NEW.org_id THEN
      RAISE EXCEPTION 'JuiceFS Git evidence watermark tenant fence mismatch';
    END IF;
  ELSIF TG_TABLE_NAME = 'juicefs_git_usage_evidence_outbox' THEN
    SELECT org_id, project_id INTO sample_org, sample_project
      FROM juicefs_git_usage_evidence_samples WHERE id = NEW.sample_id;
    IF sample_org IS DISTINCT FROM NEW.org_id OR sample_project IS DISTINCT FROM NEW.project_id THEN
      RAISE EXCEPTION 'JuiceFS Git evidence outbox tenant fence mismatch';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "juicefs_git_usage_evidence_samples_tenant_fence" ON "juicefs_git_usage_evidence_samples";
CREATE TRIGGER "juicefs_git_usage_evidence_samples_tenant_fence"
BEFORE INSERT OR UPDATE OF "org_id", "project_id", "source_operation_id"
ON "juicefs_git_usage_evidence_samples"
FOR EACH ROW EXECUTE FUNCTION "juicefs_git_usage_evidence_tenant_fence"();
DROP TRIGGER IF EXISTS "juicefs_git_usage_evidence_watermarks_tenant_fence" ON "juicefs_git_usage_evidence_watermarks";
CREATE TRIGGER "juicefs_git_usage_evidence_watermarks_tenant_fence"
BEFORE INSERT OR UPDATE OF "org_id", "project_id"
ON "juicefs_git_usage_evidence_watermarks"
FOR EACH ROW EXECUTE FUNCTION "juicefs_git_usage_evidence_tenant_fence"();
DROP TRIGGER IF EXISTS "juicefs_git_usage_evidence_outbox_tenant_fence" ON "juicefs_git_usage_evidence_outbox";
CREATE TRIGGER "juicefs_git_usage_evidence_outbox_tenant_fence"
BEFORE INSERT OR UPDATE OF "org_id", "project_id", "sample_id"
ON "juicefs_git_usage_evidence_outbox"
FOR EACH ROW EXECUTE FUNCTION "juicefs_git_usage_evidence_tenant_fence"();
-- A checkpoint may temporarily quiesce existing RW guest exports. This opaque
-- lease is a durable desired-state fence: only the owning checkpoint may
-- requeue a successfully detached export after its clone reaches a verified
-- terminal state. It is never a guest-visible path or host filesystem value.
ALTER TABLE "volume_attachments" ADD COLUMN IF NOT EXISTS "checkpoint_lease_id" text;
CREATE INDEX IF NOT EXISTS "volume_attachments_checkpoint_lease_idx"
  ON "volume_attachments" ("checkpoint_lease_id", "state")
  WHERE "checkpoint_lease_id" IS NOT NULL;
-- A desired JuiceFS attachment can be deliberately quiesced for a checkpoint
-- and later re-exported.  Its immutable attachment ID and volume generation
-- are insufficient for that second host command: a late receipt from the old
-- export could otherwise be mistaken for the reattach.  This monotonically
-- increasing CP fence is host-safe metadata only; it is never a guest path.
ALTER TABLE "volume_attachments"
  ADD COLUMN IF NOT EXISTS "attach_epoch" integer NOT NULL DEFAULT 1;

ALTER TABLE "volume_attachments"
  DROP CONSTRAINT IF EXISTS "volume_attachments_attach_epoch_ck";
ALTER TABLE "volume_attachments"
  ADD CONSTRAINT "volume_attachments_attach_epoch_ck" CHECK ("attach_epoch" > 0);
-- `juicefs_git_projects.id` is the opaque host namespace identity used for
-- `/system/git/<internal-id>.git`.  It must never be caller chosen globally:
-- two organizations are allowed to use the same public project key without
-- reserving or discovering the other tenant's hidden repository.
ALTER TABLE "juicefs_git_projects" ADD COLUMN IF NOT EXISTS "project_key" text;
UPDATE "juicefs_git_projects" SET "project_key" = "id" WHERE "project_key" IS NULL;
ALTER TABLE "juicefs_git_projects" ALTER COLUMN "project_key" SET NOT NULL;

ALTER TABLE "juicefs_git_projects"
  DROP CONSTRAINT IF EXISTS "juicefs_git_projects_project_key_nonempty_ck";
ALTER TABLE "juicefs_git_projects"
  ADD CONSTRAINT "juicefs_git_projects_project_key_nonempty_ck"
  CHECK (length("project_key") between 1 and 128);

CREATE UNIQUE INDEX IF NOT EXISTS "juicefs_git_projects_org_project_key_uq"
  ON "juicefs_git_projects" ("org_id", "project_key");
-- The CP stores only verified SHA-256 identities. The full mount fingerprint
-- is discovered by the one host-only bootstrap receipt; it is never rebuilt
-- from a metadata URL, object-store coordinate, mount path, or credential in
-- the control-plane process.
ALTER TABLE "juicefs_filesystem_bootstraps"
  ADD COLUMN IF NOT EXISTS "config_fingerprint" text;

-- A rolling CP cannot safely reconstruct the missing full identity. Keep the
-- row as durable diagnostic evidence but force a new verified bootstrap/lease
-- rather than scheduling hosts from a partial legacy record.
UPDATE "juicefs_filesystem_bootstraps"
   SET "state" = 'failed', "error" = 'full config fingerprint required after upgrade', "updated_at" = NOW()
 WHERE "state" = 'ready' AND "config_fingerprint" IS NULL;

ALTER TABLE "juicefs_filesystem_bootstraps"
  DROP CONSTRAINT IF EXISTS "juicefs_filesystem_bootstraps_ready_config_fingerprint_ck";
ALTER TABLE "juicefs_filesystem_bootstraps"
  ADD CONSTRAINT "juicefs_filesystem_bootstraps_ready_config_fingerprint_ck"
  CHECK (
    "state" <> 'ready'
    OR ("config_fingerprint" ~ '^[0-9a-f]{64}$')
  );
-- A terminally failed emergency quiesce proves only that this host command did
-- not complete; it must not permanently consume the attachment's desired-state
-- key.  Keep an attachment-local monotonic retry fence so every later attempt
-- has a new durable operation/host receipt identity while stale detach receipts
-- remain fenced by attach_epoch.
ALTER TABLE "volume_attachments"
  ADD COLUMN IF NOT EXISTS "emergency_quiesce_epoch" integer NOT NULL DEFAULT 0;

ALTER TABLE "volume_attachments"
  DROP CONSTRAINT IF EXISTS "volume_attachments_emergency_quiesce_epoch_ck";
ALTER TABLE "volume_attachments"
  ADD CONSTRAINT "volume_attachments_emergency_quiesce_epoch_ck"
  CHECK ("emergency_quiesce_epoch" >= 0);
-- Foreign keys prove that referenced Git rows exist, but they do not prove
-- that their org_id agrees.  These database-side tenant fences make a bad
-- caller, rolling binary, or future bulk writer fail closed instead of
-- constructing a cross-organization workspace/checkpoint/merge graph.

-- Triggers protect future writes only. Prove the complete historical graph
-- before installing them: an existing cross-tenant workspace edge otherwise
-- survives indefinitely and can be made observable by a later benign update.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM juicefs_git_workspaces w
      LEFT JOIN juicefs_git_projects p ON p.id = w.project_id
      LEFT JOIN volumes v ON v.id = w.volume_id
      LEFT JOIN sandboxes s ON s.id = w.sandbox_id
      LEFT JOIN volume_attachments a ON a.id = w.attachment_id
     WHERE p.org_id IS NULL OR v.org_id IS NULL OR s.org_id IS NULL
        OR p.org_id IS DISTINCT FROM w.org_id
        OR v.org_id IS DISTINCT FROM w.org_id
        OR s.org_id IS DISTINCT FROM w.org_id
        OR (w.attachment_id IS NOT NULL AND (
          a.id IS NULL OR a.driver IS DISTINCT FROM 'juicefs'
          OR a.volume_id IS DISTINCT FROM w.volume_id
          OR a.sandbox_id IS DISTINCT FROM w.sandbox_id
        ))
  ) OR EXISTS (
    SELECT 1 FROM juicefs_git_checkpoints c
      LEFT JOIN juicefs_git_projects p ON p.id = c.project_id
      LEFT JOIN juicefs_git_workspaces w ON w.id = c.workspace_id
     WHERE p.org_id IS NULL OR w.org_id IS NULL
        OR p.org_id IS DISTINCT FROM c.org_id
        OR w.org_id IS DISTINCT FROM c.org_id
        OR w.project_id IS DISTINCT FROM c.project_id
  ) OR EXISTS (
    SELECT 1 FROM juicefs_git_merges g
      LEFT JOIN juicefs_git_projects p ON p.id = g.project_id
     WHERE p.org_id IS NULL OR p.org_id IS DISTINCT FROM g.org_id
  ) OR EXISTS (
    SELECT 1 FROM juicefs_volume_operations o
      LEFT JOIN juicefs_git_projects p ON p.id = o.git_project_id
      LEFT JOIN juicefs_git_workspaces w ON w.id = o.git_workspace_id
     WHERE (o.git_project_id IS NOT NULL AND (p.org_id IS NULL OR p.org_id IS DISTINCT FROM o.org_id))
        OR (o.git_workspace_id IS NOT NULL AND (
          w.org_id IS NULL OR w.org_id IS DISTINCT FROM o.org_id
          OR (o.git_project_id IS NOT NULL AND w.project_id IS DISTINCT FROM o.git_project_id)
          OR (o.volume_id IS NOT NULL AND w.volume_id IS DISTINCT FROM o.volume_id)
        ))
  ) THEN
    RAISE EXCEPTION 'existing JuiceFS Git tenant graph is inconsistent; migration refused' USING ERRCODE = '23514';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION juicefs_assert_git_workspace_tenant()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  project_org text;
  volume_org text;
  sandbox_org text;
  attachment_volume text;
  attachment_sandbox text;
  attachment_driver text;
BEGIN
  SELECT org_id INTO project_org FROM juicefs_git_projects WHERE id = NEW.project_id;
  SELECT org_id INTO volume_org FROM volumes WHERE id = NEW.volume_id;
  SELECT org_id INTO sandbox_org FROM sandboxes WHERE id = NEW.sandbox_id;
  IF project_org IS NULL OR volume_org IS NULL OR sandbox_org IS NULL
     OR project_org <> NEW.org_id OR volume_org <> NEW.org_id OR sandbox_org <> NEW.org_id THEN
    RAISE EXCEPTION 'juicefs Git workspace tenant identity mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW.attachment_id IS NOT NULL THEN
    SELECT volume_id, sandbox_id, driver INTO attachment_volume, attachment_sandbox, attachment_driver
      FROM volume_attachments WHERE id = NEW.attachment_id;
    IF attachment_volume IS NULL OR attachment_sandbox IS NULL OR attachment_driver IS DISTINCT FROM 'juicefs'
       OR attachment_volume <> NEW.volume_id OR attachment_sandbox <> NEW.sandbox_id THEN
      RAISE EXCEPTION 'juicefs Git workspace attachment identity mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_git_workspace_tenant_fence ON juicefs_git_workspaces;
CREATE TRIGGER juicefs_git_workspace_tenant_fence
  BEFORE INSERT OR UPDATE OF org_id, project_id, volume_id, sandbox_id, attachment_id
  ON juicefs_git_workspaces FOR EACH ROW EXECUTE FUNCTION juicefs_assert_git_workspace_tenant();

-- Project namespace identity is tenant-scoped and immutable. Without this
-- guard, an UPDATE of the parent org_id could bypass every child-row trigger.
CREATE OR REPLACE FUNCTION juicefs_git_project_org_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'juicefs Git project organization is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_git_project_org_immutable ON juicefs_git_projects;
CREATE TRIGGER juicefs_git_project_org_immutable
  BEFORE UPDATE OF org_id ON juicefs_git_projects
  FOR EACH ROW EXECUTE FUNCTION juicefs_git_project_org_immutable();

CREATE OR REPLACE FUNCTION juicefs_assert_git_checkpoint_tenant()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE project_org text; workspace_org text; workspace_project text;
BEGIN
  SELECT org_id INTO project_org FROM juicefs_git_projects WHERE id = NEW.project_id;
  SELECT org_id, project_id INTO workspace_org, workspace_project FROM juicefs_git_workspaces WHERE id = NEW.workspace_id;
  IF project_org IS NULL OR workspace_org IS NULL OR project_org <> NEW.org_id
     OR workspace_org <> NEW.org_id OR workspace_project <> NEW.project_id THEN
    RAISE EXCEPTION 'juicefs Git checkpoint tenant identity mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_git_checkpoint_tenant_fence ON juicefs_git_checkpoints;
CREATE TRIGGER juicefs_git_checkpoint_tenant_fence
  BEFORE INSERT OR UPDATE OF org_id, project_id, workspace_id
  ON juicefs_git_checkpoints FOR EACH ROW EXECUTE FUNCTION juicefs_assert_git_checkpoint_tenant();

CREATE OR REPLACE FUNCTION juicefs_assert_git_merge_tenant()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE project_org text;
BEGIN
  SELECT org_id INTO project_org FROM juicefs_git_projects WHERE id = NEW.project_id;
  IF project_org IS NULL OR project_org <> NEW.org_id THEN
    RAISE EXCEPTION 'juicefs Git merge tenant identity mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_git_merge_tenant_fence ON juicefs_git_merges;
CREATE TRIGGER juicefs_git_merge_tenant_fence
  BEFORE INSERT OR UPDATE OF org_id, project_id
  ON juicefs_git_merges FOR EACH ROW EXECUTE FUNCTION juicefs_assert_git_merge_tenant();

CREATE OR REPLACE FUNCTION juicefs_assert_git_operation_tenant()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE project_org text; workspace_org text; workspace_project text; workspace_volume text;
BEGIN
  IF NEW.git_project_id IS NOT NULL THEN
    SELECT org_id INTO project_org FROM juicefs_git_projects WHERE id = NEW.git_project_id;
    IF project_org IS NULL OR project_org <> NEW.org_id THEN
      RAISE EXCEPTION 'juicefs Git operation project tenant mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.git_workspace_id IS NOT NULL THEN
    SELECT org_id, project_id, volume_id INTO workspace_org, workspace_project, workspace_volume
      FROM juicefs_git_workspaces WHERE id = NEW.git_workspace_id;
    IF workspace_org IS NULL OR workspace_org <> NEW.org_id
       OR (NEW.git_project_id IS NOT NULL AND workspace_project <> NEW.git_project_id)
       OR (NEW.volume_id IS NOT NULL AND workspace_volume <> NEW.volume_id) THEN
      RAISE EXCEPTION 'juicefs Git operation workspace tenant mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_git_operation_tenant_fence ON juicefs_volume_operations;
CREATE TRIGGER juicefs_git_operation_tenant_fence
  BEFORE INSERT OR UPDATE OF org_id, volume_id, git_project_id, git_workspace_id
  ON juicefs_volume_operations FOR EACH ROW EXECUTE FUNCTION juicefs_assert_git_operation_tenant();
-- Repair the dark 0070 project bootstrap before Git is enabled anywhere.
--
-- 0070 grouped caller-supplied project IDs across organizations and selected
-- min(org_id). That was never a valid tenant identity: a hidden bare-repo
-- namespace is keyed by the immutable internal project ID, while the public
-- project key is scoped by organization. This migration only rekeys dormant
-- legacy rows. A ready/creating/conflicted legacy project may already have a
-- bare repository at the old hidden path, which the control plane cannot move
-- or prove safely; fail closed and require an explicit host-side migration
-- instead of silently pointing it at an empty new namespace.

LOCK TABLE "juicefs_git_projects", "juicefs_git_workspaces", "juicefs_git_checkpoints",
  "juicefs_git_merges", "juicefs_volume_operations" IN ACCESS EXCLUSIVE MODE;

CREATE TEMP TABLE "_juicefs_git_project_backfill" ON COMMIT DROP AS
WITH candidate_orgs AS (
  SELECT p.id AS old_project_id, p.org_id AS org_id, p.project_key
    FROM "juicefs_git_projects" p
   WHERE p.id !~ '^jfgp_[0-9a-f]{40}$'
  UNION
  SELECT w.project_id, w.org_id, p.project_key
    FROM "juicefs_git_workspaces" w
    JOIN "juicefs_git_projects" p ON p.id = w.project_id
   WHERE p.id !~ '^jfgp_[0-9a-f]{40}$'
  UNION
  SELECT c.project_id, c.org_id, p.project_key
    FROM "juicefs_git_checkpoints" c
    JOIN "juicefs_git_projects" p ON p.id = c.project_id
   WHERE p.id !~ '^jfgp_[0-9a-f]{40}$'
  UNION
  SELECT m.project_id, m.org_id, p.project_key
    FROM "juicefs_git_merges" m
    JOIN "juicefs_git_projects" p ON p.id = m.project_id
   WHERE p.id !~ '^jfgp_[0-9a-f]{40}$'
  UNION
  SELECT o.git_project_id, o.org_id, p.project_key
    FROM "juicefs_volume_operations" o
    JOIN "juicefs_git_projects" p ON p.id = o.git_project_id
   WHERE o.git_project_id IS NOT NULL
     AND p.id !~ '^jfgp_[0-9a-f]{40}$'
)
SELECT DISTINCT old_project_id, org_id, project_key,
  -- PostgreSQL core md5 is available in every supported control-plane DB.
  -- Concatenating two independently framed digests yields the same 40-hex
  -- opaque shape as newly generated internal IDs without requiring pgcrypto.
  -- PostgreSQL text cannot contain the NUL delimiter; use the ASCII unit
  -- separator as an explicit valid-text frame delimiter. This migration only
  -- rekeys dormant legacy rows; current API IDs remain opaque and are looked
  -- up through the org-scoped public project key.
  ('jfgp_' || md5('juicefs-git-project-v1' || chr(31) || org_id || chr(31) || project_key)
   || substr(md5('juicefs-git-project-v1-extra' || chr(31) || org_id || chr(31) || project_key), 1, 8)) AS new_project_id
FROM candidate_orgs;

DO $$
BEGIN
  -- One legacy repository referenced by more than one organization cannot be
  -- split by a SQL-only migration: its hidden worktree history has no trusted
  -- per-tenant provenance. Do not repeat 0070's arbitrary min(org_id) choice.
  IF EXISTS (
    SELECT old_project_id
      FROM "_juicefs_git_project_backfill"
     GROUP BY old_project_id
    HAVING count(DISTINCT org_id) > 1
  ) THEN
    RAISE EXCEPTION 'ambiguous legacy JuiceFS Git project spans organizations; explicit host-side export is required'
      USING ERRCODE = '23514';
  END IF;

  -- A live legacy project can have a bare repository at the old namespace.
  -- The host owns that directory, so do not claim an empty rekey is recovery.
  IF EXISTS (
    SELECT 1
      FROM "_juicefs_git_project_backfill" m
      JOIN "juicefs_git_projects" p ON p.id = m.old_project_id
     -- `failed` does not prove that bootstrap had no side effect. A partial
     -- canonical bare repository may still own bytes/quota under the legacy
     -- hidden namespace, and a SQL-only rekey would orphan that evidence.
     -- Only an explicit host-side absence/migration proof may make it safe.
     WHERE p.state IN ('creating', 'ready', 'conflicted', 'failed')
  ) THEN
    RAISE EXCEPTION 'active legacy JuiceFS Git project requires explicit host-side namespace migration'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT new_project_id
      FROM "_juicefs_git_project_backfill"
     GROUP BY new_project_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'deterministic JuiceFS Git project backfill identity collision'
      USING ERRCODE = '23505';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM "_juicefs_git_project_backfill" m
      JOIN "juicefs_git_projects" p ON p.id = m.new_project_id
     WHERE p.id <> m.old_project_id
  ) THEN
    RAISE EXCEPTION 'JuiceFS Git project backfill identity is already occupied'
      USING ERRCODE = '23505';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM "_juicefs_git_project_backfill" m
      JOIN "juicefs_git_projects" p ON p.org_id = m.org_id AND p.project_key = m.project_key
     WHERE p.id <> m.old_project_id
  ) THEN
    RAISE EXCEPTION 'JuiceFS Git project public key has an ambiguous legacy mapping'
      USING ERRCODE = '23505';
  END IF;
END $$;

-- Free the org-scoped public key while the legacy parent still exists. The
-- temporary key is never observable because all work happens in one tx.
UPDATE "juicefs_git_projects" p
   SET "project_key" = '__legacy_' || md5(p.id)
  FROM "_juicefs_git_project_backfill" m
 WHERE p.id = m.old_project_id;

INSERT INTO "juicefs_git_projects" (
  "id", "org_id", "project_key", "default_branch", "default_commit",
  "quota_bytes", "inode_quota", "logical_bytes", "logical_inodes",
  "usage_reconciled_at", "state", "created_at", "updated_at", "deleted_at"
)
SELECT m.new_project_id, m.org_id, m.project_key, p.default_branch, p.default_commit,
  p.quota_bytes, p.inode_quota, p.logical_bytes, p.logical_inodes,
  p.usage_reconciled_at, p.state, p.created_at, p.updated_at, p.deleted_at
  FROM "_juicefs_git_project_backfill" m
  JOIN "juicefs_git_projects" p ON p.id = m.old_project_id;

-- Update the graph from its closest trusted owner outward. The 0081 tenant
-- triggers validate each edge as it changes, so a bad historical graph fails
-- the transaction rather than being silently cross-linked.
UPDATE "juicefs_git_workspaces" w
   SET "project_id" = m.new_project_id
  FROM "_juicefs_git_project_backfill" m
 WHERE w.project_id = m.old_project_id AND w.org_id = m.org_id;

UPDATE "juicefs_git_checkpoints" c
   SET "project_id" = w.project_id
  FROM "juicefs_git_workspaces" w
 WHERE c.workspace_id = w.id AND c.project_id <> w.project_id;

UPDATE "juicefs_git_merges" g
   SET "project_id" = m.new_project_id
  FROM "_juicefs_git_project_backfill" m
 WHERE g.project_id = m.old_project_id AND g.org_id = m.org_id;

UPDATE "juicefs_volume_operations" o
   SET "git_project_id" = m.new_project_id
  FROM "_juicefs_git_project_backfill" m
 WHERE o.git_project_id = m.old_project_id AND o.org_id = m.org_id;

DO $$
BEGIN
  -- No child row may still reference a legacy project after the graph rewrite.
  IF EXISTS (
    SELECT 1 FROM "juicefs_git_workspaces" w JOIN "_juicefs_git_project_backfill" m ON m.old_project_id = w.project_id
    UNION ALL
    SELECT 1 FROM "juicefs_git_checkpoints" c JOIN "_juicefs_git_project_backfill" m ON m.old_project_id = c.project_id
    UNION ALL
    SELECT 1 FROM "juicefs_git_merges" g JOIN "_juicefs_git_project_backfill" m ON m.old_project_id = g.project_id
    UNION ALL
    SELECT 1 FROM "juicefs_volume_operations" o JOIN "_juicefs_git_project_backfill" m ON m.old_project_id = o.git_project_id
  ) THEN
    RAISE EXCEPTION 'JuiceFS Git project backfill left a legacy child reference'
      USING ERRCODE = '23514';
  END IF;

  -- Re-run the material org invariant for historical rows; 0081 only fenced
  -- future writes. This validates that project/workspace/checkpoint/merge/op
  -- identities all agree before the legacy parent is removed.
  IF EXISTS (
    SELECT 1 FROM "juicefs_git_workspaces" w JOIN "juicefs_git_projects" p ON p.id = w.project_id WHERE p.org_id <> w.org_id
    UNION ALL
    SELECT 1 FROM "juicefs_git_checkpoints" c JOIN "juicefs_git_workspaces" w ON w.id = c.workspace_id WHERE c.org_id <> w.org_id OR c.project_id <> w.project_id
    UNION ALL
    SELECT 1 FROM "juicefs_git_merges" g JOIN "juicefs_git_projects" p ON p.id = g.project_id WHERE g.org_id <> p.org_id
    UNION ALL
    SELECT 1 FROM "juicefs_volume_operations" o JOIN "juicefs_git_projects" p ON p.id = o.git_project_id WHERE o.git_project_id IS NOT NULL AND o.org_id <> p.org_id
  ) THEN
    RAISE EXCEPTION 'JuiceFS Git tenant backfill validation failed'
      USING ERRCODE = '23514';
  END IF;
END $$;

DELETE FROM "juicefs_git_projects" p
 USING "_juicefs_git_project_backfill" m
 WHERE p.id = m.old_project_id;

-- A DB-enforced per-project/target ref lease. Terminal rows remain history;
-- only an in-flight merge blocks a competing force-with-lease host command.
CREATE UNIQUE INDEX IF NOT EXISTS "juicefs_git_merges_active_target_uq"
  ON "juicefs_git_merges" ("project_id", "target_branch")
  WHERE "state" = 'creating';

-- Drizzle applies the migration journal in its own transaction. Do not start
-- or commit a nested transaction here: an inner COMMIT would make this graph
-- rewrite durable before a later migration/ledger failure could roll it back.
-- A host may prove that a post-side-effect operation needs operator recovery
-- without fabricating a completion. Keep that fact separate from the generic
-- operation error: it is a bounded safe taxonomy, never host stderr.
ALTER TABLE "juicefs_volume_operations"
  ADD COLUMN IF NOT EXISTS "manual_required_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "manual_resolution" text;

ALTER TABLE "juicefs_volume_operations"
  DROP CONSTRAINT IF EXISTS "juicefs_volume_operations_manual_resolution_ck";
ALTER TABLE "juicefs_volume_operations"
  ADD CONSTRAINT "juicefs_volume_operations_manual_resolution_ck"
  CHECK (
    "manual_resolution" IS NULL OR "manual_resolution" IN (
      'bootstrap_identity', 'attachment_transport', 'namespace_mutation',
      'git_workspace', 'usage_evidence'
    )
  );

CREATE INDEX IF NOT EXISTS "juicefs_volume_operations_manual_required_idx"
  ON "juicefs_volume_operations" ("manual_required_at")
  WHERE "state" = 'uncertain' AND "manual_required_at" IS NOT NULL;
-- Attachments bridge a volume and a sandbox. An ID-only sandbox lookup would
-- let one organization target a guessed foreign sandbox ID, so enforce this
-- tenancy invariant below every API/reconciler writer as a final DB boundary.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM "volume_attachments" a
      JOIN "volumes" v ON v.id = a.volume_id
      JOIN "sandboxes" s ON s.id = a.sandbox_id
     WHERE v.org_id IS DISTINCT FROM s.org_id
  ) THEN
    RAISE EXCEPTION 'volume attachment tenant backfill found cross-organization rows' USING ERRCODE = '23514';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION volume_attachment_tenant_fence()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  volume_org text;
  sandbox_org text;
BEGIN
  SELECT org_id INTO volume_org FROM "volumes" WHERE id = NEW.volume_id;
  SELECT org_id INTO sandbox_org FROM "sandboxes" WHERE id = NEW.sandbox_id;
  IF volume_org IS NULL OR sandbox_org IS NULL OR volume_org IS DISTINCT FROM sandbox_org THEN
    RAISE EXCEPTION 'volume attachment tenant identity mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS volume_attachment_tenant_fence ON "volume_attachments";
CREATE TRIGGER volume_attachment_tenant_fence
  BEFORE INSERT OR UPDATE OF "volume_id", "sandbox_id" ON "volume_attachments"
  FOR EACH ROW EXECUTE FUNCTION volume_attachment_tenant_fence();

-- An attachment edge trigger alone is not sufficient if either parent can be
-- reassigned to another organization afterwards. Organization transfer is not
-- a supported lifecycle (the immutable ID/path/quota namespace is tenant
-- scoped), so reject it at the database boundary rather than rely on every
-- writer to remember to revalidate all child edges.
CREATE OR REPLACE FUNCTION volume_attachment_parent_org_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION '% organization is immutable once created', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS volumes_org_immutable_for_volume_attachments ON "volumes";
CREATE TRIGGER volumes_org_immutable_for_volume_attachments
  BEFORE UPDATE OF "org_id" ON "volumes"
  FOR EACH ROW EXECUTE FUNCTION volume_attachment_parent_org_immutable();

DROP TRIGGER IF EXISTS sandboxes_org_immutable_for_volume_attachments ON "sandboxes";
CREATE TRIGGER sandboxes_org_immutable_for_volume_attachments
  BEFORE UPDATE OF "org_id" ON "sandboxes"
  FOR EACH ROW EXECUTE FUNCTION volume_attachment_parent_org_immutable();
-- A canonical bare Git repository is outside every volume's /live quota.
-- Its reservation can therefore be released only after the host proves the
-- confined repository is absent and its explicit directory quota is gone.
-- `deleting` fences new workspace/merge/usage commands while that proof is
-- pending; `deleted_at` remains the admission-release tombstone.

ALTER TABLE "juicefs_git_projects" DROP CONSTRAINT IF EXISTS "juicefs_git_projects_state_ck";
ALTER TABLE "juicefs_git_projects" ADD CONSTRAINT "juicefs_git_projects_state_ck"
  CHECK ("state" IN ('creating', 'ready', 'conflicted', 'failed', 'deleting', 'deleted'));

ALTER TABLE "juicefs_volume_operations" DROP CONSTRAINT IF EXISTS "juicefs_volume_operations_kind_ck";
ALTER TABLE "juicefs_volume_operations" ADD CONSTRAINT "juicefs_volume_operations_kind_ck" CHECK ("kind" IN (
  'bootstrap', 'create', 'resize', 'attach', 'detach', 'quiesce', 'delete', 'usage', 'checkpoint', 'snapshot_delete', 'restore',
  'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge', 'git_project_usage', 'git_project_delete'
));
-- Resource foreign keys establish existence but not tenant identity.  JuiceFS
-- operations address volume/snapshot/attachment graphs asynchronously, so an
-- ID-only reference would otherwise let a rolling binary or direct writer
-- graft an operation from one organization onto another tenant's resource.
-- Prove all historical edges before enabling the write fence.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM juicefs_volume_operations o
      LEFT JOIN volumes v ON v.id = o.volume_id
      LEFT JOIN volumes t ON t.id = o.target_volume_id
      LEFT JOIN volume_attachments a ON a.id = o.attachment_id
      LEFT JOIN volume_snapshots s ON s.id = o.snapshot_id
     WHERE (o.volume_id IS NOT NULL AND (v.org_id IS NULL OR v.org_id IS DISTINCT FROM o.org_id))
        OR (o.target_volume_id IS NOT NULL AND (t.org_id IS NULL OR t.org_id IS DISTINCT FROM o.org_id))
        OR (o.attachment_id IS NOT NULL AND (
          a.id IS NULL OR o.volume_id IS NULL OR a.volume_id IS DISTINCT FROM o.volume_id
        ))
        OR (o.snapshot_id IS NOT NULL AND (
          s.org_id IS NULL OR s.org_id IS DISTINCT FROM o.org_id
          OR o.volume_id IS NULL OR s.volume_id IS DISTINCT FROM o.volume_id
        ))
  ) OR EXISTS (
    SELECT 1
      FROM volume_snapshots s
      LEFT JOIN volumes v ON v.id = s.volume_id
      LEFT JOIN volumes r ON r.id = s.restore_volume_id
     WHERE v.org_id IS NULL OR v.org_id IS DISTINCT FROM s.org_id
        OR (s.restore_volume_id IS NOT NULL AND (
          r.org_id IS NULL OR r.org_id IS DISTINCT FROM s.org_id OR r.driver IS DISTINCT FROM 'juicefs'
        ))
  ) THEN
    RAISE EXCEPTION 'existing JuiceFS volume operation or snapshot tenant graph is inconsistent; migration refused' USING ERRCODE = '23514';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION juicefs_assert_volume_operation_resource_tenant()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  volume_org text;
  target_org text;
  attachment_volume text;
  snapshot_org text;
  snapshot_volume text;
BEGIN
  IF NEW.volume_id IS NOT NULL THEN
    SELECT org_id INTO volume_org FROM volumes WHERE id = NEW.volume_id;
    IF volume_org IS NULL OR volume_org IS DISTINCT FROM NEW.org_id THEN
      RAISE EXCEPTION 'juicefs operation volume tenant identity mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.target_volume_id IS NOT NULL THEN
    SELECT org_id INTO target_org FROM volumes WHERE id = NEW.target_volume_id;
    IF target_org IS NULL OR target_org IS DISTINCT FROM NEW.org_id THEN
      RAISE EXCEPTION 'juicefs operation target volume tenant identity mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.attachment_id IS NOT NULL THEN
    SELECT volume_id INTO attachment_volume FROM volume_attachments WHERE id = NEW.attachment_id;
    IF attachment_volume IS NULL OR NEW.volume_id IS NULL OR attachment_volume IS DISTINCT FROM NEW.volume_id THEN
      RAISE EXCEPTION 'juicefs operation attachment parent mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.snapshot_id IS NOT NULL THEN
    SELECT org_id, volume_id INTO snapshot_org, snapshot_volume FROM volume_snapshots WHERE id = NEW.snapshot_id;
    IF snapshot_org IS NULL OR snapshot_org IS DISTINCT FROM NEW.org_id
       OR NEW.volume_id IS NULL OR snapshot_volume IS DISTINCT FROM NEW.volume_id THEN
      RAISE EXCEPTION 'juicefs operation snapshot parent mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_volume_operation_resource_tenant_fence ON juicefs_volume_operations;
CREATE TRIGGER juicefs_volume_operation_resource_tenant_fence
  BEFORE INSERT OR UPDATE OF org_id, volume_id, target_volume_id, attachment_id, snapshot_id
  ON juicefs_volume_operations
  FOR EACH ROW EXECUTE FUNCTION juicefs_assert_volume_operation_resource_tenant();

CREATE OR REPLACE FUNCTION juicefs_assert_snapshot_resource_tenant()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  volume_org text;
  restore_org text;
  restore_driver text;
BEGIN
  SELECT org_id INTO volume_org FROM volumes WHERE id = NEW.volume_id;
  IF volume_org IS NULL OR volume_org IS DISTINCT FROM NEW.org_id THEN
    RAISE EXCEPTION 'juicefs snapshot volume tenant identity mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW.restore_volume_id IS NOT NULL THEN
    SELECT org_id, driver INTO restore_org, restore_driver FROM volumes WHERE id = NEW.restore_volume_id;
    IF restore_org IS NULL OR restore_org IS DISTINCT FROM NEW.org_id OR restore_driver IS DISTINCT FROM 'juicefs' THEN
      RAISE EXCEPTION 'juicefs snapshot restore volume tenant identity mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_snapshot_resource_tenant_fence ON volume_snapshots;
CREATE TRIGGER juicefs_snapshot_resource_tenant_fence
  BEFORE INSERT OR UPDATE OF org_id, volume_id, restore_volume_id
  ON volume_snapshots
  FOR EACH ROW EXECUTE FUNCTION juicefs_assert_snapshot_resource_tenant();
-- Tenant fences prove a referenced row belongs to the same organization, but
-- they still permit an UPDATE to retarget a valid edge to a different valid
-- row.  JuiceFS commands are asynchronous, so retargeting an attachment,
-- checkpoint, workspace, or operation after a host receipt was queued would
-- invalidate its durable identity fence.  Refuse historical bad graphs before
-- adding the one-way identity guards below.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM volume_attachments a
      LEFT JOIN volumes v ON v.id = a.volume_id
      LEFT JOIN sandboxes b ON b.id = a.sandbox_id
     WHERE v.id IS NULL OR b.id IS NULL OR v.org_id IS DISTINCT FROM b.org_id
  ) OR EXISTS (
    SELECT 1
      FROM volume_snapshots s
      LEFT JOIN volumes v ON v.id = s.volume_id
      LEFT JOIN volumes r ON r.id = s.restore_volume_id
     WHERE v.id IS NULL OR v.org_id IS DISTINCT FROM s.org_id
        OR (s.restore_volume_id IS NOT NULL AND (
          r.id IS NULL OR r.org_id IS DISTINCT FROM s.org_id OR r.driver IS DISTINCT FROM 'juicefs'
        ))
  ) OR EXISTS (
    SELECT 1
      FROM juicefs_git_workspaces w
      LEFT JOIN juicefs_git_projects p ON p.id = w.project_id
      LEFT JOIN volumes v ON v.id = w.volume_id
      LEFT JOIN sandboxes b ON b.id = w.sandbox_id
      LEFT JOIN volume_attachments a ON a.id = w.attachment_id
     WHERE p.id IS NULL OR v.id IS NULL OR b.id IS NULL
        OR p.org_id IS DISTINCT FROM w.org_id
        OR v.org_id IS DISTINCT FROM w.org_id
        OR b.org_id IS DISTINCT FROM w.org_id
        OR (w.attachment_id IS NOT NULL AND (
          a.id IS NULL OR a.driver IS DISTINCT FROM 'juicefs'
          OR a.volume_id IS DISTINCT FROM w.volume_id OR a.sandbox_id IS DISTINCT FROM w.sandbox_id
        ))
  ) OR EXISTS (
    SELECT 1
      FROM juicefs_git_checkpoints c
      LEFT JOIN juicefs_git_projects p ON p.id = c.project_id
      LEFT JOIN juicefs_git_workspaces w ON w.id = c.workspace_id
     WHERE p.id IS NULL OR w.id IS NULL OR p.org_id IS DISTINCT FROM c.org_id
        OR w.org_id IS DISTINCT FROM c.org_id OR w.project_id IS DISTINCT FROM c.project_id
  ) OR EXISTS (
    SELECT 1
      FROM juicefs_git_merges m
      LEFT JOIN juicefs_git_projects p ON p.id = m.project_id
     WHERE p.id IS NULL OR p.org_id IS DISTINCT FROM m.org_id
  ) OR EXISTS (
    SELECT 1
      FROM juicefs_volume_operations o
      LEFT JOIN volumes v ON v.id = o.volume_id
      LEFT JOIN volumes t ON t.id = o.target_volume_id
      LEFT JOIN volume_attachments a ON a.id = o.attachment_id
      LEFT JOIN volume_snapshots s ON s.id = o.snapshot_id
      LEFT JOIN juicefs_git_projects p ON p.id = o.git_project_id
      LEFT JOIN juicefs_git_workspaces w ON w.id = o.git_workspace_id
     WHERE (o.volume_id IS NOT NULL AND (v.id IS NULL OR v.org_id IS DISTINCT FROM o.org_id))
        OR (o.target_volume_id IS NOT NULL AND (t.id IS NULL OR t.org_id IS DISTINCT FROM o.org_id))
        OR (o.attachment_id IS NOT NULL AND (
          a.id IS NULL OR o.volume_id IS NULL OR a.volume_id IS DISTINCT FROM o.volume_id
        ))
        OR (o.snapshot_id IS NOT NULL AND (
          s.id IS NULL OR o.volume_id IS NULL OR s.org_id IS DISTINCT FROM o.org_id
          OR s.volume_id IS DISTINCT FROM o.volume_id
        ))
        OR (o.git_project_id IS NOT NULL AND (p.id IS NULL OR p.org_id IS DISTINCT FROM o.org_id))
        OR (o.git_workspace_id IS NOT NULL AND (
          w.id IS NULL OR w.org_id IS DISTINCT FROM o.org_id
          OR (o.git_project_id IS NOT NULL AND w.project_id IS DISTINCT FROM o.git_project_id)
          OR (o.volume_id IS NOT NULL AND w.volume_id IS DISTINCT FROM o.volume_id)
        ))
  ) THEN
    RAISE EXCEPTION 'existing JuiceFS identity graph is inconsistent; migration refused' USING ERRCODE = '23514';
  END IF;
END $$;

-- `volume_attachments` has no direct org_id.  Its organization identity is
-- the immutable volume/sandbox pair; 0084 already prevents moving either
-- parent organization while it has attachments.
CREATE OR REPLACE FUNCTION juicefs_volume_attachment_identity_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.volume_id IS DISTINCT FROM OLD.volume_id
     OR NEW.sandbox_id IS DISTINCT FROM OLD.sandbox_id THEN
    RAISE EXCEPTION 'volume attachment identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_volume_attachment_identity_immutable_fence ON volume_attachments;
CREATE TRIGGER juicefs_volume_attachment_identity_immutable_fence
  BEFORE UPDATE OF volume_id, sandbox_id ON volume_attachments
  FOR EACH ROW EXECUTE FUNCTION juicefs_volume_attachment_identity_immutable();

-- A snapshot permanently belongs to its source volume. `restore_volume_id` is
-- deliberately only a same-org JuiceFS convenience pointer to the most recent
-- fork; one checkpoint may create several independent fork volumes. The
-- immutable per-fork identity is `juicefs_volume_operations.target_volume_id`,
-- not this scalar projection.
CREATE OR REPLACE FUNCTION juicefs_snapshot_identity_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.volume_id IS DISTINCT FROM OLD.volume_id THEN
    RAISE EXCEPTION 'juicefs snapshot source identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_snapshot_identity_immutable_fence ON volume_snapshots;
CREATE TRIGGER juicefs_snapshot_identity_immutable_fence
  BEFORE UPDATE OF org_id, volume_id, restore_volume_id ON volume_snapshots
  FOR EACH ROW EXECUTE FUNCTION juicefs_snapshot_identity_immutable();

-- Git metadata is an immutable ownership graph. Mutable lifecycle state,
-- commit/tree results, retention, and host placement intentionally remain
-- outside these predicates so relocation and reconciliation keep working.
CREATE OR REPLACE FUNCTION juicefs_git_project_identity_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.project_key IS DISTINCT FROM OLD.project_key THEN
    RAISE EXCEPTION 'juicefs Git project identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_git_project_identity_immutable_fence ON juicefs_git_projects;
CREATE TRIGGER juicefs_git_project_identity_immutable_fence
  BEFORE UPDATE OF org_id, project_key ON juicefs_git_projects
  FOR EACH ROW EXECUTE FUNCTION juicefs_git_project_identity_immutable();

CREATE OR REPLACE FUNCTION juicefs_git_workspace_identity_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.volume_id IS DISTINCT FROM OLD.volume_id
     OR NEW.sandbox_id IS DISTINCT FROM OLD.sandbox_id
     OR NEW.attachment_id IS DISTINCT FROM OLD.attachment_id
     OR NEW.branch IS DISTINCT FROM OLD.branch THEN
    RAISE EXCEPTION 'juicefs Git workspace identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_git_workspace_identity_immutable_fence ON juicefs_git_workspaces;
CREATE TRIGGER juicefs_git_workspace_identity_immutable_fence
  BEFORE UPDATE OF org_id, project_id, volume_id, sandbox_id, attachment_id, branch ON juicefs_git_workspaces
  FOR EACH ROW EXECUTE FUNCTION juicefs_git_workspace_identity_immutable();

CREATE OR REPLACE FUNCTION juicefs_git_checkpoint_identity_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.operation_id IS DISTINCT FROM OLD.operation_id
     OR NEW.branch IS DISTINCT FROM OLD.branch
     -- User deletion is the one referentially-owned anonymization path:
     -- actor_user_id has ON DELETE SET NULL, while actor_type stays immutable.
     OR (NEW.actor_user_id IS DISTINCT FROM OLD.actor_user_id
         AND NOT (OLD.actor_user_id IS NOT NULL AND NEW.actor_user_id IS NULL))
     OR NEW.actor_type IS DISTINCT FROM OLD.actor_type THEN
    RAISE EXCEPTION 'juicefs Git checkpoint identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_git_checkpoint_identity_immutable_fence ON juicefs_git_checkpoints;
CREATE TRIGGER juicefs_git_checkpoint_identity_immutable_fence
  BEFORE UPDATE OF org_id, project_id, workspace_id, operation_id, branch, actor_user_id, actor_type ON juicefs_git_checkpoints
  FOR EACH ROW EXECUTE FUNCTION juicefs_git_checkpoint_identity_immutable();

CREATE OR REPLACE FUNCTION juicefs_git_merge_identity_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.operation_id IS DISTINCT FROM OLD.operation_id
     OR NEW.source_branch IS DISTINCT FROM OLD.source_branch
     OR NEW.target_branch IS DISTINCT FROM OLD.target_branch
     OR NEW.expected_target_commit IS DISTINCT FROM OLD.expected_target_commit
     OR (NEW.actor_user_id IS DISTINCT FROM OLD.actor_user_id
         AND NOT (OLD.actor_user_id IS NOT NULL AND NEW.actor_user_id IS NULL))
     OR NEW.actor_type IS DISTINCT FROM OLD.actor_type THEN
    RAISE EXCEPTION 'juicefs Git merge identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_git_merge_identity_immutable_fence ON juicefs_git_merges;
CREATE TRIGGER juicefs_git_merge_identity_immutable_fence
  BEFORE UPDATE OF org_id, project_id, operation_id, source_branch, target_branch, expected_target_commit, actor_user_id, actor_type ON juicefs_git_merges
  FOR EACH ROW EXECUTE FUNCTION juicefs_git_merge_identity_immutable();

-- Operations may advance their state, command receipt, attempts, and host
-- placement, but their caller request and resource graph cannot be retargeted.
-- The named NULL -> value transitions are the existing transactional initial
-- binds: create-volume, attach, checkpoint, and restore-fork.  In particular,
-- restore is the sole transition that can bind a target volume, and only while
-- its source volume remains the original immutable source.
CREATE OR REPLACE FUNCTION juicefs_operation_identity_binding_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.request_hash IS DISTINCT FROM OLD.request_hash
     OR NEW.expected IS DISTINCT FROM OLD.expected THEN
    RAISE EXCEPTION 'juicefs operation request identity is immutable' USING ERRCODE = '23514';
  END IF;

  IF OLD.volume_id IS NOT NULL THEN
    IF NEW.volume_id IS DISTINCT FROM OLD.volume_id THEN
      RAISE EXCEPTION 'juicefs operation volume binding is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.volume_id IS NOT NULL AND NEW.kind <> 'create' THEN
    RAISE EXCEPTION 'juicefs operation volume binding is only allowed for create' USING ERRCODE = '23514';
  END IF;

  IF OLD.attachment_id IS NOT NULL THEN
    IF NEW.attachment_id IS DISTINCT FROM OLD.attachment_id THEN
      RAISE EXCEPTION 'juicefs operation attachment binding is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.attachment_id IS NOT NULL AND NEW.kind <> 'attach' THEN
    RAISE EXCEPTION 'juicefs operation attachment binding is only allowed for attach' USING ERRCODE = '23514';
  END IF;

  IF OLD.snapshot_id IS NOT NULL THEN
    IF NEW.snapshot_id IS DISTINCT FROM OLD.snapshot_id THEN
      RAISE EXCEPTION 'juicefs operation snapshot binding is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.snapshot_id IS NOT NULL AND NEW.kind NOT IN ('checkpoint', 'restore') THEN
    RAISE EXCEPTION 'juicefs operation snapshot binding is only allowed for checkpoint or restore' USING ERRCODE = '23514';
  END IF;

  IF OLD.target_volume_id IS NOT NULL THEN
    IF NEW.target_volume_id IS DISTINCT FROM OLD.target_volume_id THEN
      RAISE EXCEPTION 'juicefs operation restore target binding is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.target_volume_id IS NOT NULL AND (NEW.kind <> 'restore' OR OLD.volume_id IS NULL) THEN
    RAISE EXCEPTION 'juicefs operation restore target binding is only allowed for restore' USING ERRCODE = '23514';
  END IF;

  -- Git operation rows are fully bound at INSERT.  A later NULL -> ID would
  -- let a replayed operation be grafted onto another project/workspace.
  IF NEW.git_project_id IS DISTINCT FROM OLD.git_project_id
     OR NEW.git_workspace_id IS DISTINCT FROM OLD.git_workspace_id THEN
    RAISE EXCEPTION 'juicefs Git operation binding is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS juicefs_operation_identity_binding_immutable_fence ON juicefs_volume_operations;
CREATE TRIGGER juicefs_operation_identity_binding_immutable_fence
  BEFORE UPDATE OF org_id, kind, idempotency_key, request_hash, expected,
    volume_id, target_volume_id, attachment_id, snapshot_id, git_workspace_id, git_project_id
  ON juicefs_volume_operations
  FOR EACH ROW EXECUTE FUNCTION juicefs_operation_identity_binding_immutable();
-- Development audit correlation needs to prove that the canonical host-only
-- carrier and the control-plane bootstrap row refer to the same designated
-- object-storage namespace without ever storing or returning its endpoint,
-- bucket, prefix, project ID, database URL, or credentials.  This is a
-- SHA-256 value computed by the host over a documented byte-length-framed
-- non-secret identity; it is not an S3 credential, path, or mount authority.
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_storage_identity_hash" text;
ALTER TABLE "hosts" DROP CONSTRAINT IF EXISTS "hosts_juicefs_storage_identity_hash_ck";
ALTER TABLE "hosts" ADD CONSTRAINT "hosts_juicefs_storage_identity_hash_ck"
  CHECK ("juicefs_storage_identity_hash" IS NULL OR "juicefs_storage_identity_hash" ~ '^[0-9a-f]{64}$');

ALTER TABLE "juicefs_filesystem_bootstraps" ADD COLUMN IF NOT EXISTS "storage_identity_hash" text;
ALTER TABLE "juicefs_filesystem_bootstraps" DROP CONSTRAINT IF EXISTS "juicefs_filesystem_bootstraps_storage_identity_hash_ck";
ALTER TABLE "juicefs_filesystem_bootstraps" ADD CONSTRAINT "juicefs_filesystem_bootstraps_storage_identity_hash_ck"
  CHECK ("storage_identity_hash" IS NULL OR "storage_identity_hash" ~ '^[0-9a-f]{64}$');

-- A legacy ready row cannot bind its discovered filesystem to the audited
-- storage namespace.  Preserve its UUID/owner as diagnostic/adoption input,
-- but make it fail closed until the host proves the new hash through the
-- same bootstrap receipt—never schedule or report it as ready meanwhile.
UPDATE "juicefs_filesystem_bootstraps"
   SET "state" = 'failed', "bootstrap_owner_host_id" = NULL,
       "lease_id" = NULL, "lease_expires_at" = NULL,
       "error" = 'storage identity hash required after upgrade', "updated_at" = NOW()
 WHERE "state" = 'ready' AND "storage_identity_hash" IS NULL;

ALTER TABLE "juicefs_filesystem_bootstraps"
  DROP CONSTRAINT IF EXISTS "juicefs_filesystem_bootstraps_ready_storage_identity_hash_ck";
ALTER TABLE "juicefs_filesystem_bootstraps"
  ADD CONSTRAINT "juicefs_filesystem_bootstraps_ready_storage_identity_hash_ck"
  CHECK (
    "state" <> 'ready'
    OR ("storage_identity_hash" ~ '^[0-9a-f]{64}$')
  );
-- A root JuiceFS client crash can leave directory-quota accounting stale. A
-- host reports only an opaque incident and existing durable IDs; the control
-- plane owns the cross-host writer barrier until strict repair and reattach
-- complete. No path, coordinate, credential, or host error is persisted.
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "juicefs_quota_recovery_incident_id" text;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "juicefs_quota_recovery_host_id" text REFERENCES "hosts"("id") ON DELETE SET NULL;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "juicefs_quota_recovery_lease_id" text;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "juicefs_quota_recovery_operation_id" text;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "juicefs_quota_recovery_state" text;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "juicefs_quota_recovery_started_at" timestamptz;

ALTER TABLE "volumes" DROP CONSTRAINT IF EXISTS "volumes_juicefs_quota_recovery_ck";
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_juicefs_quota_recovery_ck" CHECK (
  ("juicefs_quota_recovery_state" IS NULL
   AND "juicefs_quota_recovery_incident_id" IS NULL
   AND "juicefs_quota_recovery_lease_id" IS NULL
   AND "juicefs_quota_recovery_operation_id" IS NULL)
  OR ("driver" = 'juicefs'
      AND "juicefs_quota_recovery_state" IN ('quiescing', 'repairing', 'reattaching', 'manual_required')
      AND "juicefs_quota_recovery_incident_id" IS NOT NULL
      AND "juicefs_quota_recovery_lease_id" IS NOT NULL
      AND "juicefs_quota_recovery_operation_id" IS NOT NULL
      AND "juicefs_quota_recovery_started_at" IS NOT NULL)
) NOT VALID;
CREATE INDEX IF NOT EXISTS "volumes_juicefs_quota_recovery_idx"
  ON "volumes" ("juicefs_quota_recovery_state", "juicefs_quota_recovery_started_at")
  WHERE "juicefs_quota_recovery_state" IS NOT NULL;

ALTER TABLE "volume_attachments" ADD COLUMN IF NOT EXISTS "quota_repair_lease_id" text;
CREATE INDEX IF NOT EXISTS "volume_attachments_quota_repair_lease_idx"
  ON "volume_attachments" ("quota_repair_lease_id", "state")
  WHERE "quota_repair_lease_id" IS NOT NULL;

ALTER TABLE "juicefs_volume_operations" DROP CONSTRAINT IF EXISTS "juicefs_volume_operations_kind_ck";
ALTER TABLE "juicefs_volume_operations" ADD CONSTRAINT "juicefs_volume_operations_kind_ck" CHECK ("kind" IN (
  'bootstrap', 'create', 'resize', 'attach', 'detach', 'quiesce', 'quota_repair', 'delete', 'usage', 'checkpoint', 'snapshot_delete', 'restore',
  'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge', 'git_project_usage', 'git_project_delete'
));
-- A root-client restart also tears down RO transports.  The control plane
-- first advances the durable desired attachment epoch, then acknowledges that
-- exact old->new transition back to the reporting v0 host.  A normal attach
-- must never be used as an acknowledgement because normal capability is
-- deliberately withdrawn until the host drops its recovery inventory.
ALTER TABLE "juicefs_volume_operations" DROP CONSTRAINT IF EXISTS "juicefs_volume_operations_kind_ck";
ALTER TABLE "juicefs_volume_operations" ADD CONSTRAINT "juicefs_volume_operations_kind_ck" CHECK ("kind" IN (
  'bootstrap', 'create', 'resize', 'attach', 'detach', 'quiesce', 'quota_repair', 'root_recovery_ack', 'delete', 'usage', 'checkpoint', 'snapshot_delete', 'restore',
  'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge', 'git_project_usage', 'git_project_delete'
));

CREATE INDEX IF NOT EXISTS "juicefs_root_recovery_ack_pending_idx"
  ON "juicefs_volume_operations" ("state", "host_id", "created_at")
  WHERE "kind" = 'root_recovery_ack' AND "state" IN ('pending', 'dispatched', 'uncertain');
-- A root-client generation loss is filesystem-wide, not a local remount.
-- This one Development row blocks fresh JuiceFS/Git mutations until every
-- reported live volume and every nondeleted hidden Git project has an exact
-- strict-repair acknowledgement. It stores opaque IDs only.
CREATE TABLE IF NOT EXISTS "juicefs_filesystem_recovery_epochs" (
  "namespace" text PRIMARY KEY,
  "incident_id" text NOT NULL,
  "source_host_id" text NOT NULL REFERENCES "hosts"("id") ON DELETE RESTRICT,
  "lease_id" text NOT NULL,
  "state" text NOT NULL,
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "manual_required_at" timestamptz,
  "manual_resolution" text,
  "completed_at" timestamptz,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "juicefs_filesystem_recovery_epochs_namespace_ck" CHECK ("namespace" = 'development'),
  CONSTRAINT "juicefs_filesystem_recovery_epochs_state_ck" CHECK ("state" IN ('quiescing', 'repairing', 'reattaching', 'manual_required', 'completed')),
  CONSTRAINT "juicefs_filesystem_recovery_epochs_manual_ck" CHECK (("state" = 'manual_required' AND "manual_required_at" IS NOT NULL) OR ("state" <> 'manual_required'))
);

ALTER TABLE "juicefs_git_projects" ADD COLUMN IF NOT EXISTS "quota_repair_incident_id" text;
ALTER TABLE "juicefs_git_projects" ADD COLUMN IF NOT EXISTS "quota_repair_host_id" text REFERENCES "hosts"("id") ON DELETE SET NULL;
ALTER TABLE "juicefs_git_projects" ADD COLUMN IF NOT EXISTS "quota_repair_lease_id" text;
ALTER TABLE "juicefs_git_projects" ADD COLUMN IF NOT EXISTS "quota_repair_operation_id" text;
ALTER TABLE "juicefs_git_projects" ADD COLUMN IF NOT EXISTS "quota_repair_state" text;
ALTER TABLE "juicefs_git_projects" ADD COLUMN IF NOT EXISTS "quota_repair_started_at" timestamptz;
ALTER TABLE "juicefs_git_projects" DROP CONSTRAINT IF EXISTS "juicefs_git_projects_quota_recovery_ck";
ALTER TABLE "juicefs_git_projects" ADD CONSTRAINT "juicefs_git_projects_quota_recovery_ck" CHECK (
  ("quota_repair_state" IS NULL AND "quota_repair_incident_id" IS NULL AND "quota_repair_lease_id" IS NULL AND "quota_repair_operation_id" IS NULL)
  OR ("quota_repair_state" IN ('repairing', 'acknowledged', 'reattaching', 'manual_required')
      AND "quota_repair_incident_id" IS NOT NULL AND "quota_repair_lease_id" IS NOT NULL
      AND "quota_repair_operation_id" IS NOT NULL AND "quota_repair_started_at" IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS "juicefs_git_projects_quota_recovery_idx"
  ON "juicefs_git_projects" ("quota_repair_state", "quota_repair_started_at")
  WHERE "quota_repair_state" IS NOT NULL;

ALTER TABLE "volumes" DROP CONSTRAINT IF EXISTS "volumes_juicefs_quota_recovery_ck";
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_juicefs_quota_recovery_ck" CHECK (
  ("juicefs_quota_recovery_state" IS NULL
   AND "juicefs_quota_recovery_incident_id" IS NULL
   AND "juicefs_quota_recovery_lease_id" IS NULL
   AND "juicefs_quota_recovery_operation_id" IS NULL)
  OR ("driver" = 'juicefs'
      AND "juicefs_quota_recovery_state" IN ('quiescing', 'repairing', 'acknowledged', 'reattaching', 'manual_required')
      AND "juicefs_quota_recovery_incident_id" IS NOT NULL
      AND "juicefs_quota_recovery_lease_id" IS NOT NULL
      AND "juicefs_quota_recovery_operation_id" IS NOT NULL
      AND "juicefs_quota_recovery_started_at" IS NOT NULL)
) NOT VALID;

ALTER TABLE "juicefs_volume_operations" DROP CONSTRAINT IF EXISTS "juicefs_volume_operations_kind_ck";
ALTER TABLE "juicefs_volume_operations" ADD CONSTRAINT "juicefs_volume_operations_kind_ck" CHECK ("kind" IN (
  'bootstrap', 'create', 'resize', 'attach', 'detach', 'quiesce', 'quota_repair', 'root_recovery_ack', 'delete', 'usage', 'checkpoint', 'snapshot_delete', 'restore',
  'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge', 'git_project_usage', 'git_project_delete', 'git_project_quota_repair'
));
-- The source host remains capability-v0 until CP proves that its complete
-- recovery set converged. This distinct acknowledgement cannot be confused
-- with an attachment transport acknowledgement or a single quota-root repair.
ALTER TABLE "juicefs_filesystem_recovery_epochs"
  ADD COLUMN IF NOT EXISTS "incident_ack_command_id" text REFERENCES "host_commands"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "incident_acknowledged_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "previous_root_generation" text,
  ADD COLUMN IF NOT EXISTS "root_generation" text,
  ADD COLUMN IF NOT EXISTS "agent_generation" text,
  ADD COLUMN IF NOT EXISTS "attachment_manifest_complete" boolean,
  ADD COLUMN IF NOT EXISTS "git_manifest_complete" boolean;
ALTER TABLE "juicefs_volume_operations" DROP CONSTRAINT IF EXISTS "juicefs_volume_operations_kind_ck";
ALTER TABLE "juicefs_volume_operations" ADD CONSTRAINT "juicefs_volume_operations_kind_ck" CHECK ("kind" IN (
  'bootstrap', 'create', 'resize', 'attach', 'detach', 'quiesce', 'quota_repair',
  'root_recovery_ack', 'delete', 'usage', 'checkpoint', 'snapshot_delete', 'restore',
  'git_workspace_create', 'git_checkpoint', 'git_restore', 'git_workspace_delete', 'git_merge',
  'git_project_usage', 'git_project_delete', 'git_project_quota_repair'
));
-- Bind the final source-host ACK to the same bounded manifest identity which
-- opened the recovery epoch. Counts/digests are opaque safety facts only.
ALTER TABLE "juicefs_filesystem_recovery_epochs"
  ADD COLUMN IF NOT EXISTS "quota_recovery_count" bigint,
  ADD COLUMN IF NOT EXISTS "root_transport_recovery_count" bigint,
  ADD COLUMN IF NOT EXISTS "git_quota_recovery_count" bigint,
  ADD COLUMN IF NOT EXISTS "quota_recovery_digest" text,
  ADD COLUMN IF NOT EXISTS "root_transport_recovery_digest" text,
  ADD COLUMN IF NOT EXISTS "git_quota_recovery_digest" text,
  ADD COLUMN IF NOT EXISTS "quota_recovery_manifest_complete" boolean,
  ADD COLUMN IF NOT EXISTS "root_transport_recovery_manifest_complete" boolean,
  ADD COLUMN IF NOT EXISTS "git_quota_recovery_manifest_complete" boolean;
-- A root incident first closes global admission, then lets already-admitted
-- lifecycle work settle before snapshotting the canonical quota roots. The
-- marker prevents an acknowledgement pass from treating an empty pre-drain
-- child set as a completed recovery.
ALTER TABLE "juicefs_filesystem_recovery_epochs"
  ADD COLUMN IF NOT EXISTS "roots_fenced_at" timestamp with time zone;
