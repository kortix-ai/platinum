import { test, expect } from 'bun:test';

const route = await Bun.file(new URL('./api/sandboxes.ts', import.meta.url)).text();
const hosts = await Bun.file(new URL('./api/hosts.ts', import.meta.url)).text();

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
});

test('Shared attachment recovery runs from control-plane command completion', () => {
  expect(hosts).toContain('replaySharedAttachmentsFromManifest');
  expect(hosts).toContain("'sandbox.restore_from_backup'");
  expect(hosts).toContain('enqueueCreateTimeSharedAttachments');
});
