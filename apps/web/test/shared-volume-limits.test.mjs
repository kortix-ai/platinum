import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');

test('Admin Shared Volumes renders every effective limit and master switch', () => {
  for (const field of [
    'sharedVolumeMaxCount', 'sharedVolumeMaxTotalGiB', 'sharedVolumeMaxSizeGiB',
    'sharedVolumeMaxSnapshotsPerVolume', 'sharedVolumeMaxMountedPerSandbox',
    'sharedVolumeMaxRwAttachments', 'sharedVolumeCreatePerMinute',
    'sharedVolumeCreatePerHour', 'sharedVolumeSnapshotPerTenMinutes',
    'sharedVolumeSnapshotPerDay',
  ]) assert.match(source, new RegExp(field));
  for (const key of [
    'flags.shared_volume_creation_enabled', 'flags.shared_volume_rw_mounts_enabled',
    'flags.shared_volume_snapshots_enabled', 'flags.shared_volume_emergency_write_lock',
  ]) assert.match(source, new RegExp(key.replaceAll('.', '\\.')));
});

test('Admin Shared Volumes validates before save and leaves failed saves visible', () => {
  assert.match(source, /const invalid = validateDraft\(\)/);
  assert.match(source, /finite non-negative integer/);
  assert.match(source, /hard safety maximum/);
  assert.match(source, /maximum GiB per volume cannot exceed aggregate GiB/);
  assert.match(source, /setMsg\(\{ ok: false, text: `\$\{label\}: \$\{e\.message\}` \}\)/);
  assert.match(source, /if \(await putKey\('limits\.org_overrides'/);
  assert.match(source, /reset to tier defaults/);
});
