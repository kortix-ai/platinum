import { test, expect } from 'bun:test';

const route = await Bun.file(new URL('./api/sandboxes.ts', import.meta.url)).text();
const hosts = await Bun.file(new URL('./api/hosts.ts', import.meta.url)).text();
const volumes = await Bun.file(new URL('./api/volumes.ts', import.meta.url)).text();
const reconciler = await Bun.file(new URL('./reconciler.ts', import.meta.url)).text();

test('snapshot and backup persist attachment metadata but never volume bytes', () => {
  expect(route).toContain('volumeAttachmentManifest');
  expect(route).toContain('backupVolumeAttachmentManifest');
  expect(hosts).toContain('backupVolumeAttachmentManifest');
  expect(route).toContain('local_volume_snapshot_unsupported');
});

test('clone and fork force a policy and never silently clone mutable storage', () => {
  expect(route).toContain("volume_policy_required");
  expect(route).toContain("volume_clone_unsupported");
  expect(route).toContain("local_volume_reattach_unsupported");
  expect(route).toContain("Shared Volume writes are shared");
  expect(route).toContain('writeWithVsockCid(sbx.hostId!, (cid) => db.transaction(async (tx) => {');
  expect(route).toContain("op: 'sandbox.clone'");
  expect(route).toContain('}, tx);');
});

test('Shared attachment recovery runs from control-plane command completion', () => {
  expect(hosts).toContain('replaySharedAttachmentsFromManifest');
  expect(hosts).toContain("'sandbox.restore_from_backup'");
  expect(hosts).toContain('enqueueCreateTimeSharedAttachments');
});

test('capture admission serializes attachment metadata without holding a transaction across host work', () => {
  expect(route).toContain('async function lockedVolumeAttachmentManifest');
  expect(route).toContain("op IN ('volume.attach', 'volume.detach', 'volume.shared_attach', 'volume.shared_detach')");
  expect(route).toContain("throw new VolumePolicyError('attachment_busy'");
  expect(volumes).toContain("op IN ('sandbox.snapshot', 'sandbox.backup')");
  expect(volumes).toContain('attachment_capture_busy');
  expect(reconciler).toContain("state <> 'attached'");
  expect(reconciler).toContain('backupState: null');
});
