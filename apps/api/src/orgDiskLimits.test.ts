// One org's own guest disk limits (vmDiskMBps / vmDiskIOPS in
// limits.org_overrides), in place of each host's PT_VM_DISK_MBPS /
// PT_VM_DISK_IOPS. Prod hosts cap every guest disk at 200 MB/s and 10000 IOPS,
// so a benchmark client's 256 MB write + sync in a rootfs measured 345-386 MB/s
// on NVMe (2026-12-05). Off unless the org's own entry sets a field.
import { expect, test } from 'bun:test';
import {
  __setConfigValueForTest, anyOrgDiskLimits, orgDiskLimits, patchOrgOverride, validateOrgOverrides,
  ORG_OVERRIDE_PATCH_FIELDS, ORG_VM_DISK_IOPS_MAX, ORG_VM_DISK_MBPS_MAX,
} from './config';

test('unset is undefined; the org\'s own fields come back, each alone too', () => {
  __setConfigValueForTest('limits.org_overrides', {
    both: { vmDiskMBps: 2000, vmDiskIOPS: 50000 }, mbpsOnly: { vmDiskMBps: 800 }, iopsOnly: { vmDiskIOPS: 30000 }, other: { inflight: 5 },
  });
  expect(orgDiskLimits('both')).toEqual({ mbps: 2000, iops: 50000 });
  expect(orgDiskLimits('mbpsOnly')).toEqual({ mbps: 800 });
  expect(orgDiskLimits('iopsOnly')).toEqual({ iops: 30000 });
  expect(orgDiskLimits('other')).toBeUndefined();
  expect(orgDiskLimits('missing')).toBeUndefined();
  expect(orgDiskLimits(null)).toBeUndefined();
  expect(anyOrgDiskLimits()).toBe(true);
  __setConfigValueForTest('limits.org_overrides', {});
  expect(anyOrgDiskLimits()).toBe(false);
});

test('a tier never carries it; values clamp; a stored 0 is the host\'s value', () => {
  __setConfigValueForTest('limits.tiers', { big: { vmDiskMBps: 4000, vmDiskIOPS: 90000 } });
  __setConfigValueForTest('limits.org_overrides', {
    tiered: { tier: 'big' }, huge: { vmDiskMBps: 10_000_000, vmDiskIOPS: 10_000_000 }, zero: { vmDiskMBps: 0, vmDiskIOPS: 0 },
  });
  expect(orgDiskLimits('tiered')).toBeUndefined();
  expect(orgDiskLimits('huge')).toEqual({ mbps: ORG_VM_DISK_MBPS_MAX, iops: ORG_VM_DISK_IOPS_MAX });
  expect(orgDiskLimits('zero')).toBeUndefined();
  expect(anyOrgDiskLimits()).toBe(true);
  __setConfigValueForTest('limits.org_overrides', { tiered: { tier: 'big' }, zero: { vmDiskMBps: 0 } });
  expect(anyOrgDiskLimits()).toBe(false);
  __setConfigValueForTest('limits.org_overrides', {});
  __setConfigValueForTest('limits.tiers', undefined);
});

test('the stored map types the fields; the admin PATCH allows them and refuses 0, fractions and past the clamp', async () => {
  expect(validateOrgOverrides({ o: { vmDiskMBps: 2000, vmDiskIOPS: 0 } })).toBeNull();
  expect(validateOrgOverrides({ o: { vmDiskMBps: 2.5 } })).toContain('vmDiskMBps');
  expect(validateOrgOverrides({ o: { vmDiskIOPS: -1 } })).toContain('vmDiskIOPS');
  expect(validateOrgOverrides({ o: { vmDiskMBps: '2000' } })).toContain('vmDiskMBps');
  for (const set of [
    { vmDiskMBps: 0 }, { vmDiskMBps: ORG_VM_DISK_MBPS_MAX + 1 }, { vmDiskMBps: 2.5 }, { vmDiskMBps: '2000' },
    { vmDiskIOPS: 0 }, { vmDiskIOPS: ORG_VM_DISK_IOPS_MAX + 1 },
  ]) {
    await expect(patchOrgOverride('org_x', { set } as any, 'test')).rejects.toThrow(`set.${Object.keys(set)[0]} must be a whole number`);
  }
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('vmDiskMBps') && ORG_OVERRIDE_PATCH_FIELDS.has('vmDiskIOPS')).toBe(true);
});
