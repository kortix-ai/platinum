// Granting JuiceFS to one organization, and moving its limits, through a
// supported API.
//
// `juicefsVolumes: true` is mandatory — juicefsVolumesEnabled() reads it and
// the feature is off for every organization without it — but not one `juicefs*`
// field was in ORG_OVERRIDE_PATCH_FIELDS, so the scoped patch endpoint answered
// `field "juicefsVolumeMaxRwAttachments" is not patchable` for all of them
// while the whole-map PUT is 409-refused by design. That left direct SQL as the
// only way to move a JuiceFS limit on one organization.
//
// Run: `bun test src/config.juicefsOrgOverride.test.ts`
import { test, expect, describe } from 'bun:test';
import { ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, K, configValidationError } from './config';

const check = (v: unknown) => configValidationError(REGISTRY[K.ORG_OVERRIDES], v);

describe('JuiceFS organization overrides are patchable', () => {
  test('the grant itself is patchable', () => {
    expect(ORG_OVERRIDE_PATCH_FIELDS.has('juicefsVolumes')).toBe(true);
  });

  test('every JuiceFS limit the code reads is patchable', () => {
    // Exactly the fields juicefsVolumeLimits() resolves.
    const fields = [
      'juicefsVolumeMaxCount', 'juicefsVolumeMaxSizeGiB', 'juicefsVolumeMaxTotalGiB',
      'juicefsVolumeMaxInodes', 'juicefsVolumeMaxSnapshotsPerVolume',
      'juicefsSnapshotMaxTotalGiB', 'juicefsSnapshotMaxTotalInodes', 'juicefsSnapshotRetentionDays',
      'juicefsVolumeMaxMountedPerSandbox', 'juicefsVolumeMaxRwAttachments',
      'juicefsVolumeAllowRwMount',
      'juicefsVolumeCreatePerMinute', 'juicefsVolumeCreatePerHour',
      'juicefsVolumeSnapshotPerTenMinutes', 'juicefsVolumeSnapshotPerDay',
      'juicefsGitProjectMaxCount', 'juicefsGitProjectMaxSizeGiB',
      'juicefsGitProjectMaxTotalGiB', 'juicefsGitProjectMaxInodes',
    ];
    const missing = fields.filter((f) => !ORG_OVERRIDE_PATCH_FIELDS.has(f));
    expect(missing).toEqual([]);
  });

  test('patchable does not mean unvalidated', () => {
    expect(check({ org_x: { juicefsVolumes: true, juicefsVolumeMaxCount: 4 } })).toBeNull();
    // A boolean grant is a boolean.
    expect(check({ org_x: { juicefsVolumes: 'yes' } })).not.toBeNull();
    expect(check({ org_x: { juicefsVolumeAllowRwMount: 1 } })).not.toBeNull();
    // A cap is a non-negative number, and the hard safety maximum still holds.
    expect(check({ org_x: { juicefsVolumeMaxCount: -1 } })).not.toBeNull();
    expect(check({ org_x: { juicefsVolumeMaxCount: 'lots' } })).not.toBeNull();
    expect(check({ org_x: { juicefsVolumeMaxSizeGiB: 999_999 } })).not.toBeNull();
    // And the bundle rules that ARE about two related fields still hold.
    expect(check({ org_x: { juicefsVolumeMaxSizeGiB: 100, juicefsVolumeMaxTotalGiB: 10 } })).not.toBeNull();
    expect(check({ org_x: { juicefsVolumeCreatePerMinute: 100, juicefsVolumeCreatePerHour: 10 } })).not.toBeNull();
  });
});

describe('the RW-attachment cap is not bounded by the per-sandbox mount count', () => {
  // juicefsVolumeMaxRwAttachments is how many read-write attachments ONE VOLUME
  // may carry across every sandbox and host. juicefsVolumeMaxMountedPerSandbox
  // is how many volumes ONE SANDBOX may mount. Comparing them capped the
  // headline capability — many sandboxes writing one volume — with a number
  // about something else entirely: an organization that mounts one volume per
  // sandbox could never have more than one writer for it.
  test('many writers on one volume, one mount per sandbox', () => {
    expect(check({ org_x: { juicefsVolumeMaxRwAttachments: 16, juicefsVolumeMaxMountedPerSandbox: 1 } })).toBeNull();
  });

  test('each is still bounded on its own', () => {
    expect(check({ org_x: { juicefsVolumeMaxRwAttachments: 33 } })).not.toBeNull();
    expect(check({ org_x: { juicefsVolumeMaxMountedPerSandbox: 33 } })).not.toBeNull();
  });

  test('the same freedom applies to a tier bundle', () => {
    const tiers = configValidationError(REGISTRY[K.TIERS], {
      t2: { juicefsVolumeMaxRwAttachments: 8, juicefsVolumeMaxMountedPerSandbox: 2 },
    });
    expect(tiers).toBeNull();
  });
});
