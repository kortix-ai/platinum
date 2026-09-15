import { expect, test } from 'bun:test';

const migration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const bootstrapCarrierMigration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const tenantResourceMigration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const identityBindingMigration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const storageIdentityAuditMigration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const incidentAckMigration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const postDrainRecoveryMigration = await Bun.file(new URL('../drizzle/migrations/0066_juicefs_shared_volumes.sql', import.meta.url)).text();
const operationKinds = await Bun.file(new URL('./juicefsVolumeOperations.ts', import.meta.url)).text();
const journal = await Bun.file(new URL('../drizzle/migrations/meta/_journal.json', import.meta.url)).text();
const driverValidate = await Bun.file(new URL('../migrations/2026-08-30-juicefs-driver-validate.sql', import.meta.url)).text();
const transportClosureMigration = await Bun.file(new URL('../drizzle/migrations/0089_juicefs_transport_closures.sql', import.meta.url)).text();

test('JuiceFS migration preserves legacy one-RW fence while scoping it away from the new driver', () => {
  expect(migration).toContain('UPDATE "volumes" SET "driver" = CASE WHEN "type" = \'local\' THEN \'local\' ELSE \'object_fuse\' END');
  expect(migration).toContain('DROP INDEX IF EXISTS "volume_attachments_one_live_rw_per_volume_uq"');
  expect(migration).toContain('CREATE UNIQUE INDEX "volume_attachments_one_live_rw_per_legacy_volume_uq"');
  expect(migration).toContain('"driver" IN (\'local\', \'object_fuse\') AND "mode" = \'rw\'');
  expect(migration).toContain('"driver" IN (\'local\', \'object_fuse\', \'juicefs\')');
  expect(migration).toContain('DROP INDEX IF EXISTS "shared_volume_rw_capabilities_one_open_volume_uq"');
  expect(migration).toContain('CREATE UNIQUE INDEX "shared_volume_rw_capabilities_one_open_object_fuse_volume_uq"');
  expect(migration).toContain('"driver" = \'object_fuse\' AND "state" IN (\'opening\', \'open\', \'closing\')');
});

test('supplementary transport closure is a separate Development-only immutable journal', () => {
  expect(transportClosureMigration).toContain('CREATE TABLE "juicefs_transport_closures"');
  expect(transportClosureMigration).toContain('"namespace" = \'development\'');
  expect(transportClosureMigration).toContain('"transport_closure_id"');
  expect(transportClosureMigration).toContain('"juicefs_transport_closure_v" integer NOT NULL DEFAULT 0');
  expect(transportClosureMigration).not.toContain('UPDATE "juicefs_filesystem_recovery_epochs" SET "root_transport_recovery_manifest_complete"');
});

test('driver invariants reject mismatch and mutation while preserving the existing Local|Shared type', () => {
  expect(migration).toContain('CREATE TRIGGER volumes_driver_default BEFORE INSERT OR UPDATE OF "driver", "type" ON "volumes"');
  expect(migration).toContain("RAISE EXCEPTION 'volume driver is immutable'");
  expect(migration).toContain("RAISE EXCEPTION 'volume driver does not match volume type'");
  expect(migration).toContain('CREATE TRIGGER volume_attachments_driver_default BEFORE INSERT OR UPDATE OF "driver", "volume_id" ON "volume_attachments"');
  expect(migration).toContain("RAISE EXCEPTION 'volume attachment driver is immutable'");
  expect(migration).toContain("RAISE EXCEPTION 'volume attachment driver does not match parent volume'");
  expect(migration).toContain('CREATE TRIGGER volume_snapshots_driver_default BEFORE INSERT OR UPDATE OF "driver", "volume_id", "type" ON "volume_snapshots"');
  expect(migration).toContain("RAISE EXCEPTION 'volume snapshot driver is immutable'");
  expect(migration).toContain("RAISE EXCEPTION 'volume snapshot driver does not match parent volume'");
  // The NOT NULL conversion itself lives in the hand-applied lane; see the
  // lock-profile test below.
  expect(driverValidate).toContain("ALTER TABLE public.%I ALTER COLUMN %I SET NOT NULL");
  expect(driverValidate).toContain("'volume_attachments',            'driver', 'volume_attachments_driver_present_ck'");
  expect(driverValidate).toContain("'volume_snapshots',              'driver', 'volume_snapshots_driver_present_ck'");
  expect(migration).toContain('CHECK ("type" IN (\'local\', \'shared\'))');
  expect(migration).not.toContain("'shared', 'juicefs'");
});

test('JuiceFS lifecycle state cannot be represented without a durable operation key', () => {
  expect(migration).toContain('CREATE TABLE IF NOT EXISTS "juicefs_volume_operations"');
  expect(migration).toContain('UNIQUE ("org_id", "kind", "idempotency_key")');
  expect(migration).not.toMatch(/meta_url|s3_secret|access_key/i);
});

test('initial filesystem formatting has one durable Development owner and cannot create a schedulable pre-UUID host', () => {
  expect(migration).toContain('CREATE TABLE IF NOT EXISTS "juicefs_filesystem_bootstraps"');
  expect(migration).toContain('CHECK ("namespace" = \'development\')');
  expect(migration).toContain('"state" IN (\'uninitialized\', \'formatting\', \'ready\', \'failed\')');
  expect(migration).toContain('"state" <> \'ready\' OR ("filesystem_uuid" IS NOT NULL');
  expect(migration).toContain('("state" = \'formatting\') = ("lease_id" IS NOT NULL AND "lease_expires_at" IS NOT NULL)');
});

test('bootstrap carrier is a separate exact v0/v1 host capability before the first mount', () => {
  expect(bootstrapCarrierMigration).toContain('"juicefs_bootstrap_v" integer NOT NULL DEFAULT 0');
  expect(bootstrapCarrierMigration).toContain('"juicefs_bootstrap_config_fingerprint" text');
  expect(bootstrapCarrierMigration).toContain('"juicefs_bootstrap_v" = 0 AND "juicefs_bootstrap_config_fingerprint" IS NULL');
  expect(bootstrapCarrierMigration).toContain('"juicefs_bootstrap_v" = 1 AND "juicefs_bootstrap_config_fingerprint" ~');
});

test('JuiceFS operation and snapshot graphs are tenant-fenced at the database boundary', () => {
  // Historical rows are checked before triggers so a rolling deployment cannot
  // silently retain an old cross-organization operation/snapshot edge.
  expect(tenantResourceMigration).toContain('existing JuiceFS volume operation or snapshot tenant graph is inconsistent; migration refused');
  expect(tenantResourceMigration).toContain('LEFT JOIN volumes v ON v.id = o.volume_id');
  expect(tenantResourceMigration).toContain('LEFT JOIN volumes t ON t.id = o.target_volume_id');
  expect(tenantResourceMigration).toContain('LEFT JOIN volume_attachments a ON a.id = o.attachment_id');
  expect(tenantResourceMigration).toContain('LEFT JOIN volume_snapshots s ON s.id = o.snapshot_id');
  expect(tenantResourceMigration).toContain('juicefs operation attachment parent mismatch');
  expect(tenantResourceMigration).toContain('juicefs operation snapshot parent mismatch');
  expect(tenantResourceMigration).toContain('juicefs snapshot restore volume tenant identity mismatch');
  expect(tenantResourceMigration).toContain('BEFORE INSERT OR UPDATE OF org_id, volume_id, target_volume_id, attachment_id, snapshot_id');
  expect(tenantResourceMigration).toContain('BEFORE INSERT OR UPDATE OF org_id, volume_id, restore_volume_id');
});

test('identity-binding migration refuses inconsistent upgrade graphs and installs immutable fresh-write edges', () => {
  // The preflight runs inside the migration transaction before any trigger is
  // added, so an upgrade with a retargetable historical graph fails as one
  // atomic migration rather than leaving a partial fence behind.
  expect(identityBindingMigration).toContain('existing JuiceFS identity graph is inconsistent; migration refused');
  expect(identityBindingMigration).toContain('FROM volume_attachments a');
  expect(identityBindingMigration).toContain('FROM volume_snapshots s');
  expect(identityBindingMigration).toContain('FROM juicefs_git_workspaces w');
  expect(identityBindingMigration).toContain('FROM juicefs_volume_operations o');

  // Fresh writes cannot retarget the attachment/source/Git graph. A snapshot
  // keeps an immutable source; its scalar latest-restore pointer is not a
  // one-to-one history edge because one checkpoint can fork multiple targets.
  expect(identityBindingMigration).toContain('volume attachment identity is immutable');
  expect(identityBindingMigration).toContain('juicefs snapshot source identity is immutable');
  expect(identityBindingMigration).toContain('one checkpoint may create several independent fork volumes');
  expect(identityBindingMigration).not.toContain('juicefs snapshot restore target is immutable');
  expect(identityBindingMigration).toContain('juicefs Git workspace identity is immutable');
  expect(identityBindingMigration).toContain('juicefs Git checkpoint identity is immutable');
  expect(identityBindingMigration).toContain('juicefs Git merge identity is immutable');
  expect(identityBindingMigration).toContain('actor_user_id has ON DELETE SET NULL');
  expect(identityBindingMigration).toContain('OLD.actor_user_id IS NOT NULL AND NEW.actor_user_id IS NULL');
  expect(identityBindingMigration).toContain('juicefs operation restore target binding is only allowed for restore');
  expect(identityBindingMigration).toContain("NEW.kind NOT IN ('checkpoint', 'restore')");
  expect(identityBindingMigration).toContain('BEFORE UPDATE OF org_id, kind, idempotency_key, request_hash, expected,');
  expect(journal).toContain('"tag": "0066_juicefs_shared_volumes"');
});

test('storage audit persists only a validated redacted identity hash', () => {
  expect(storageIdentityAuditMigration).toContain('juicefs_storage_identity_hash');
  expect(storageIdentityAuditMigration).toContain('storage_identity_hash');
  expect(storageIdentityAuditMigration).toContain("'^[0-9a-f]{64}$'");
  expect(storageIdentityAuditMigration).not.toMatch(/meta_url|s3_secret|access_key|secret_key/i);
  expect(storageIdentityAuditMigration).toContain("SET \"state\" = 'failed'");
  expect(storageIdentityAuditMigration).toContain('storage identity hash required after upgrade');
  expect(storageIdentityAuditMigration).toContain('juicefs_filesystem_bootstraps_ready_storage_identity_hash_ck');
  expect(journal).toContain('"tag": "0066_juicefs_shared_volumes"');
});

test('root-loss recovery records a post-drain canonical-root fence before it may ACK', () => {
  expect(postDrainRecoveryMigration).toContain('ADD COLUMN IF NOT EXISTS "roots_fenced_at"');
  expect(journal).toContain('"tag": "0066_juicefs_shared_volumes"');
});

test('the global root incident acknowledgement is a host command, not a phantom operation kind', () => {
  // CP records the command id on the singleton epoch and never creates a
  // juicefs_volume_operations row for this host-only acknowledgement. Keep
  // the SQL CHECK and the TypeScript operation union aligned.
  expect(incidentAckMigration).not.toContain("'root_recovery_incident_ack'");
  expect(operationKinds).not.toContain("| 'root_recovery_incident_ack'");
});

// The drizzle migrator wraps the whole pending batch in ONE transaction and is
// not environment-gated, so a plain ADD CONSTRAINT or SET NOT NULL on the
// sandbox attach/create tables would hold ACCESS EXCLUSIVE for a full
// validating scan in production. Every one of those must be NOT VALID here and
// validated in the psql lane, where the scan takes SHARE UPDATE EXCLUSIVE.
test('0066 never scans a hot volume table under ACCESS EXCLUSIVE', () => {
  const hot = ['volumes', 'volume_attachments', 'volume_snapshots', 'shared_volume_rw_capabilities'];
  for (const table of hot) {
    const scanning = new RegExp(`ALTER TABLE "${table}" ALTER COLUMN "\\w+" SET NOT NULL`);
    expect(migration).not.toMatch(scanning);
  }
  const added = [...migration.matchAll(/ALTER TABLE "(\w+)" ADD CONSTRAINT "(\w+)"\s*\n?\s*CHECK[\s\S]*?;/g)];
  const unguarded = added.filter(([stmt, table]) => hot.includes(table) && !stmt.includes('NOT VALID'));
  expect(unguarded.map(([, , name]) => name)).toEqual([]);
  // Each of those constraints has to actually be validated somewhere, or the
  // existing rows are never checked at all.
  for (const [, , name] of added.filter(([, table]) => hot.includes(table))) {
    expect(driverValidate).toContain(`'${name}'`);
  }
  expect(driverValidate).toContain('VALIDATE CONSTRAINT');
});
