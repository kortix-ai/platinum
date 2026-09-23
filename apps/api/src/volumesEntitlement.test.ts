// The volume entitlement resolver: with nothing configured for an
// organization, it resolves to the free tier's complete, working bundle.
import { expect, test } from 'bun:test';
import { resolveVolumesEntitlement, VOLUME_TIER_DEFAULTS } from './volumesEntitlement';

test('no override and no tier resolves to the free defaults, enabled', () => {
  const ent = resolveVolumesEntitlement({ globallyEnabled: true });
  expect(ent).toEqual({ ...VOLUME_TIER_DEFAULTS.free!, tier: 'free', enabled: true, emergency_write_lock: false });
  for (const [key, value] of Object.entries(VOLUME_TIER_DEFAULTS.free!)) expect(value, key).toBeGreaterThan(0);
});

// Organizations configured before the volumes API carry their limits in the
// older juicefsVolume* keys; ignoring them silently put those organizations
// back on their tier's defaults.
test('the older per-org keys still hold, below the volumes object', () => {
  const ent = resolveVolumesEntitlement({
    globallyEnabled: true,
    override: { max_count: 20 },
    overrideEntry: { juicefsVolumeMaxCount: 7, juicefsVolumeMaxSizeGiB: 50, juicefsVolumeMaxInodes: 500_000, volumes: { max_count: 20 } },
  });
  expect(ent.max_count).toBe(20);
  expect(ent.max_size_gib).toBe(50);
  expect(ent.max_inodes).toBe(500_000);
  expect(resolveVolumesEntitlement({ globallyEnabled: true, overrideEntry: { juicefsVolumes: false } }).enabled).toBe(false);
});
