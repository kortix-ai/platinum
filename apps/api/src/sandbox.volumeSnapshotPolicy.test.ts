import { test, expect } from 'bun:test';

const route = await Bun.file(new URL('./api/sandboxes.ts', import.meta.url)).text();
const hosts = await Bun.file(new URL('./api/hosts.ts', import.meta.url)).text();
const volumes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();
const attachmentDispatch = await Bun.file(new URL('./sharedVolumeAttachmentDispatch.ts', import.meta.url)).text();
const schema = await Bun.file(new URL('./db/schema.ts', import.meta.url)).text();

test('snapshot and backup persist attachment metadata but never volume bytes', () => {
  expect(route).toContain('volumeAttachmentManifest');
  expect(route).toContain('backupVolumeAttachmentManifest');
  expect(schema).toContain("driver?: 'local' | 'object_fuse' | 'juicefs'");
  expect(hosts).toContain('backupVolumeAttachmentManifest');
  expect(volumes).toContain("'volume.local_snapshot'");
  expect(volumes).toContain("'volume.local_restore'");
  expect(volumes).toContain("'volume.local_snapshot_delete'");
  expect(reconciler).toContain('reconcileLocalVolumeSnapshotOperations');
});

test('clone and fork reattach by default, may omit, and never clone mutable storage', () => {
  expect(route).toContain("const policy = body.volumes ?? body.volume_policy ?? 'reattach';");
  expect(route).toContain("volume_policy_invalid");
  expect(route).toContain("local_volume_reattach_unsupported");
  expect(route).toContain("Shared Volume writes are shared");
  expect(route).toContain('writeWithVsockCid(sbx.hostId!, (cid) => db.transaction(async (tx) => {');
  expect(route).toContain("op: 'sandbox.clone'");
  expect(route).toContain('}, tx);');
});

test('clone, fork, and backup restore revalidate Shared Volumes at commit time', () => {
  const helper = route.slice(route.indexOf('async function lockedSharedReattachPlans'), route.indexOf('function manifestsConflict'));
  expect(helper).toContain("eq(volumes.orgId, orgId)");
  expect(helper).toContain("eq(volumes.type, 'shared')");
  expect(helper).toContain('isNull(volumes.deletedAt)');
  expect(helper).toContain(".for('update')");

  const cloneAndFork = route.slice(route.indexOf(".post('/:id/clone'"), route.indexOf(".post('/:id/run-code'"));
  expect(cloneAndFork.match(/lockedCloneOrForkReattachPlans\(tx, sbx\.orgId/g)).toHaveLength(2);
  expect(cloneAndFork).not.toContain('orgId: auth.orgId');
  expect(cloneAndFork.match(/orgId: sbx\.orgId/g)).toHaveLength(2);

  const backupRestore = route.slice(route.indexOf(".post('/:id/restore-from-backup'"), route.indexOf('// ── migration (cross-host)'));
  expect(backupRestore).toContain('db.transaction(async (tx) =>');
  expect(backupRestore).toContain('const supersededAttachmentIds = await preAdmitSharedRestoreAttachments(tx, locked.orgId, id, sched.hostId, lockedBackupManifest)');
  expect(backupRestore).toContain('volumeAttachmentsPreAdmitted: true');
  expect(backupRestore).toContain('supersededAttachmentIds');
  expect(backupRestore).toContain("op: 'sandbox.restore_from_backup'");
  expect(backupRestore).toContain('}, tx);');
  expect(backupRestore).toContain('releaseCapacity(sched.hostId');
});

test('Shared reattach admission is denied before placement when the rollout is disabled', () => {
  const helper = route.slice(route.indexOf('async function sharedReattachPlans'), route.indexOf('function manifestsConflict'));
  // `shared` is a legacy public type. Reattach planning splits it explicitly
  // by driver so a JuiceFS manifest cannot accidentally use the object-FUSE
  // beta or namespace gate.
  expect(helper).toContain('if (objectFuse.length && !sharedVolumesEnabled(orgId, false))');
  expect(helper).toContain('if (juicefs.length && !juicefsVolumesEnabled(orgId, false))');
  expect(helper).toContain("new VolumePolicyError('shared_volumes_disabled'");
  expect(helper).toContain("new VolumePolicyError('juicefs_volumes_disabled'");
  // The locked recheck means a grant revoked between preflight and the child
  // transaction rolls back the sandbox row and pending attachment rows.
  expect(helper.match(/objectFuse\.length && !sharedVolumesEnabled\(orgId, false\)/g)).toHaveLength(2);
  expect(helper.match(/juicefs\.length && !juicefsVolumesEnabled\(orgId, false\)/g)).toHaveLength(2);
});

test('Shared attachment recovery runs from control-plane command completion', () => {
  expect(hosts).toContain('replaySharedAttachmentsFromManifest');
  expect(hosts).toContain("'sandbox.restore_from_backup'");
  expect(hosts).toContain('enqueueCreateTimeSharedAttachments');
  expect(attachmentDispatch).toContain('AND finished_at IS NULL');
  expect(hosts).toContain('volumeAttachmentsPreAdmitted !== true');
});

test('capture admission serializes attachment metadata without holding a transaction across host work', () => {
  expect(route).toContain('async function lockedVolumeAttachmentManifest');
  expect(route).toContain("'volume.attach', 'volume.detach', 'volume.shared_attach', 'volume.shared_detach'");
  expect(route).toContain("'volume.juicefs_attach', 'volume.juicefs_detach', 'volume.juicefs_quiesce'");
  expect(route).toContain("throw new VolumePolicyError('attachment_busy'");
  expect(volumes).toContain("op IN ('sandbox.snapshot', 'sandbox.backup')");
  expect(volumes).toContain('attachment_capture_busy');
  expect(reconciler).toContain("state <> 'attached'");
  expect(reconciler).toContain('backupState: null');
});

test('historical attachment manifests fail closed instead of dropping malformed mounts', () => {
  const parser = route.slice(route.indexOf('function parseVolumeAttachmentManifest'), route.indexOf('async function currentVolumeAttachmentManifest'));
  expect(parser).toContain("throw new VolumePolicyError('volume_attachment_manifest_corrupt'");
  expect(parser).toContain('findVolumeMountPathCollision(seenMounts, mountPath)');
  expect(parser).not.toContain('if (!raw || typeof raw !== \'object\') continue');
});
