// Regression guards for the Shared Volume blockers found before the feature
// reached a host. These are source-level because the route imports the live CP
// server; they pin the safety-critical transitions that are easy to regress.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OP_TAP_CLASS, policyFor } from './hostCommandPolicy';
import { validateGuestMountPath } from './api/volumes';

const src = (name: string) => readFileSync(join(import.meta.dir, name), 'utf8');
const volumesRoute = src('api/volumes.ts');
const sandboxesRoute = src('api/sandboxes.ts');
const migration52 = readFileSync(join(import.meta.dir, '../drizzle/migrations/0052_shared_volumes.sql'), 'utf8');
const migration53 = readFileSync(join(import.meta.dir, '../drizzle/migrations/0053_volume_name_not_null.sql'), 'utf8');
const migration56 = readFileSync(join(import.meta.dir, '../drizzle/migrations/0056_volume_snapshot_operations.sql'), 'utf8');
const migration57 = readFileSync(join(import.meta.dir, '../drizzle/migrations/0057_volume_name_default_cleanup.sql'), 'utf8');
const migration58 = readFileSync(join(import.meta.dir, '../drizzle/migrations/0058_volume_snapshot_run_fencing.sql'), 'utf8');
const migration59 = readFileSync(join(import.meta.dir, '../drizzle/migrations/0059_volume_attachment_command_fencing.sql'), 'utf8');
const attachmentDispatch = src('sharedVolumeAttachmentDispatch.ts');
const installer = src('server.ts');
const hostInstaller = readFileSync(join(import.meta.dir, '../../../infra/scripts/host-install.sh'), 'utf8');
const fusermountAppArmor = readFileSync(join(import.meta.dir, '../../../infra/scripts/configure-fusermount-apparmor.sh'), 'utf8');
const hostRuntime = readFileSync(join(import.meta.dir, '../../../infra/scripts/reconcile-shared-volume-runtime.sh'), 'utf8');
const reconciler = src('reconciler.ts');

test('shared host commands have interactive policies and an explicit no-TAP class', () => {
  const expectedVisibility = new Map([
    ['volume.shared_attach', 600],
    ['volume.shared_detach', 240],
  ]);
  for (const [op, visibilityTimeoutS] of expectedVisibility) {
    expect(policyFor(op).visibilityTimeoutS).toBe(visibilityTimeoutS);
    expect(policyFor(op).maxAttempts).toBe(1);
    expect(OP_TAP_CLASS[op]).toBe('no-tap');
  }
});

test('offline Local Volume snapshot commands have bounded policies and no TAP', () => {
  for (const op of ['volume.local_snapshot', 'volume.local_restore', 'volume.local_snapshot_delete']) {
    expect(policyFor(op).visibilityTimeoutS).toBeGreaterThanOrEqual(120);
    expect(OP_TAP_CLASS[op]).toBe('no-tap');
  }
});

test('the name migration preserves the old writer during the expand window', () => {
  expect(migration52).toContain("CREATE TRIGGER volumes_legacy_name_default");
  expect(migration52).not.toContain('__legacy_volume_name__');
  expect(migration52).not.toContain('ALTER COLUMN "name" SET NOT NULL');
  expect(migration53).toContain('ALTER COLUMN "name" SET NOT NULL');
  expect(migration57).toContain('ALTER COLUMN "name" DROP DEFAULT');
  expect(migration57).toContain('IF NEW.name IS NULL THEN');
});

test('only a definitive shared attach failure releases the mount-path uniqueness reservation', () => {
  expect(volumesRoute).toMatch(/state:\s*'failed'[\s\S]*detachedAt:\s*new Date\(\)/);
  expect(volumesRoute).toContain("state: 'pending' }, 202");
  expect(volumesRoute).toContain('SHARED_ATTACHMENT_INLINE_WAIT_MS');
  expect(reconciler).toContain('reconcileSharedVolumeAttachments');
  expect(reconciler).toContain("c.status = 'failed'");
  expect(reconciler).toContain("c.status = 'done'");
  expect(migration59).toContain('operation_command_id');
  expect(attachmentDispatch).toContain('operationCommandId: commandId');
  expect(reconciler).toContain('a.operation_command_id = c.id');
});

test('admin access retains the volume owner namespace on both CP-to-host and direct-file paths', () => {
  expect(volumesRoute).toContain('organizationId: v.orgId');
  expect(volumesRoute).toContain('openSharedVolumeStorage(volume.orgId, volume.id)');
});

test('shared delete tombstones only after checking attachment rows, never queues a null host', () => {
  const start = volumesRoute.indexOf("if (v.type === 'shared')", volumesRoute.indexOf(".delete('/:id'"));
  const sharedDelete = volumesRoute.slice(start, volumesRoute.indexOf('const localDelete', start));
  expect(sharedDelete).toContain('volumeAttachments');
  expect(sharedDelete).toContain('deletion_started_at = NOW()');
  expect(sharedDelete).toContain("state: 'deleting'");
  expect(sharedDelete).not.toContain("op: 'volume.delete'");
});

test('shared attach admission and delete tombstoning share a volume-row lock', () => {
  const attach = volumesRoute.slice(volumesRoute.indexOf("if (v.type === 'shared')", volumesRoute.indexOf(".post('/:id/attach'")), volumesRoute.indexOf("if (v.state !== 'available')"));
  const deleteStart = volumesRoute.indexOf("if (v.type === 'shared')", volumesRoute.indexOf(".delete('/:id'"));
  const remove = volumesRoute.slice(deleteStart, volumesRoute.indexOf('if (v.attachedTo)', deleteStart));
  expect(attach).toContain('FOR UPDATE');
  expect(remove).toContain('FOR UPDATE');
  expect(attach).toContain("if (!locked[0] || locked[0].deleted_at)");
  expect(remove).toContain('detached_at IS NULL');
  expect(remove).toContain('volumeWriteLeases');
  expect(reconciler).toContain('volume_write_leases');
});

test('mount validation protects boot and root in both control and host planes', () => {
  expect(() => validateGuestMountPath('/boot/kernel')).toThrow('protected guest directory');
  expect(() => validateGuestMountPath('/root/.ssh')).toThrow('protected guest directory');
});

test('legacy sandbox volume_ids rejects shared rows before building a virtio-blk payload', () => {
  const createVolumes = sandboxesRoute.slice(sandboxesRoute.indexOf('// Cold-boot path: resolve volumes'));
  expect(createVolumes).toContain("if (v.type !== 'local')");
  expect(createVolumes).toContain('shared_volume_legacy_attach_unsupported');
});

test('the generated host env carries the dedicated credentials but gate checks both secrets', () => {
  for (const key of ['PT_VOLUME_S3_ENDPOINT', 'PT_VOLUME_S3_REGION', 'PT_VOLUME_S3_BUCKET', 'PT_VOLUME_S3_ACCESS_KEY', 'PT_VOLUME_S3_SECRET_KEY', 'PT_VOLUME_S3_PREFIX']) {
    expect(installer).toContain(key);
  }
  expect(installer).toContain('configuredVolumeHostValues.length !== volumeHostKeys.length');
  expect(installer).toContain('complete isolated Shared Volume storage configuration is required');
  expect(installer).toContain(".replaceAll('$', '\\\\$')");
  expect(installer).toContain('PT_SHARED_VOLUME_WRITE_GATEWAY_ADVERTISE_V1=0');
});

test('host provisioning permits only the Shared Volume FUSE mount boundary through AppArmor', () => {
  expect(hostInstaller).toContain('reconcile-shared-volume-runtime.sh');
  expect(hostRuntime).toContain('/etc/apparmor.d/local/fusermount3');
  expect(hostRuntime).toContain('${DATA_ROOT}/shared-volumes/attachments/**/mount/');
  expect(hostRuntime).toContain('mount fstype=@{fuse_types} options=(nosuid,nodev)');
  expect(hostRuntime).toContain('umount ${DATA_ROOT}/shared-volumes/attachments/**/mount/');
  expect(hostRuntime).toContain('apparmor_parser -r /etc/apparmor.d/fusermount3');
});

test('host provisioning delegates the narrowly scoped FUSE AppArmor boundary to its verified helper', () => {
  // Fresh installation and rolling host deploys both call the same helper;
  // assert that delegation here and keep the exact policy assertions on the
  // helper, rather than letting a refactor silently stop reconciling it.
  expect(hostInstaller).toContain('configure-fusermount-apparmor.sh');
  expect(hostInstaller).toContain('PT_JUICEFS_VOLUMES_ENABLED="$JUICEFS_DEVELOPMENT_ENABLED"');
  expect(fusermountAppArmor).toContain('${DATA_ROOT}/shared-volumes/attachments/**/mount/');
  expect(fusermountAppArmor).toContain('mount fstype=@{fuse_types} options=(nosuid,nodev)');
  expect(fusermountAppArmor).toContain('umount ${DATA_ROOT}/shared-volumes/attachments/**/mount/');
  expect(fusermountAppArmor).toContain('"$APPARMOR_PARSER" -r "$APPARMOR_ROOT/fusermount3"');
  expect(fusermountAppArmor).toContain('if [ "$JUICEFS_ENABLED" = 1 ] && ! [[ "${PT_JUICEFS_ENVIRONMENT:-}" =~ ^(development|staging|production)$ ]]; then');
});

test('snapshot generations carry durable operation identity and crash recovery', () => {
  expect(migration56).toContain('snapshot_operation_id');
  expect(migration56).toContain('snapshot_operation_error');
  expect(migration58).toContain('snapshot_operation_run_id');
  expect(volumesRoute).toContain('withSharedSnapshotHeartbeat');
  expect(volumesRoute).toContain('assertSharedSnapshotOwnership');
  expect(volumesRoute).toContain('snapshotOperationRunId');
  expect(volumesRoute).toContain('retry this exact snapshot before writing');
  expect(reconciler).toContain('reconcileSharedVolumeSnapshotOperations');
  expect(reconciler).toContain("snapshot_operation === 'create'");
  expect(reconciler).toContain('snapshotOperationError');
});

test('gated-off object-FUSE volumes are hidden from reads while JuiceFS rows retain cleanup visibility', () => {
  const list = volumesRoute.slice(volumesRoute.indexOf(".get('/',"), volumesRoute.indexOf(".get('/:id/attachments'"));
  const detail = volumesRoute.slice(volumesRoute.indexOf(".get('/:id',"), volumesRoute.indexOf(".patch('/:id'"));
  const readable = volumesRoute.slice(volumesRoute.indexOf('function volumeReadableForOrg'), volumesRoute.indexOf('const CreateBody'));
  // Visibility is centralized so every read surface shares the driver-specific
  // gate: legacy object-FUSE is rollout-gated, while an existing JuiceFS row
  // stays discoverable for detach/delete/recovery after new admission closes.
  expect(list).toContain(".filter((row) => volumeReadableForOrg(row, auth.role === 'admin'))");
  expect(detail).toContain("!volumeReadableForOrg(v, auth.role === 'admin')");
  expect(readable).toContain("if (driver === 'juicefs') return true");
  expect(readable).toContain("return driver !== 'object_fuse' || sharedVolumesEnabled(row.orgId, isAdmin)");
});

test('failed Shared snapshot generations are run-fenced and cleanable', () => {
  const remove = volumesRoute.slice(volumesRoute.indexOf(".delete('/:id/snapshots/:snapshotId'"), volumesRoute.indexOf('// Direct Shared Volume file operations'));
  const admission = volumesRoute.slice(volumesRoute.indexOf('async function beginSharedSnapshot'), volumesRoute.indexOf('async function failSharedSnapshot'));
  expect(remove).toContain("inArray(volumeSnapshots.state, ['ready', 'failed'])");
  expect(remove).toContain('assertSharedSnapshotOwnership');
  expect(admission).toContain("operation === 'delete'");
  expect(admission).toContain("inArray(volumeSnapshots.state, ['ready', 'failed'])");
});

test('direct Shared uploads reject the transport ceiling before streaming to S3', () => {
  const upload = volumesRoute.slice(
    volumesRoute.indexOf(".put('/:id/files'"),
    volumesRoute.indexOf(".get('/:id/files/download'"),
  );
  expect(upload).toContain('contentLength > MAX_REQUEST_BODY_BYTES');
  expect(upload).toContain("code: 'payload_too_large'");
  expect(upload.indexOf('contentLength > MAX_REQUEST_BODY_BYTES')).toBeLessThan(upload.indexOf('shared.store.putStaged'));
});
