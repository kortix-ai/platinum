// One org's own guest NIC cap (vmNetMbps in limits.org_overrides), in place of
// each host's PT_VM_NET_MBPS. Prod us-east caps every guest NIC (the OVH host
// at 850 Mb/s, 2026-12-27), and a benchmark's `bun install` of ~800 MB from
// the npm registry ran flat at that cap. Off unless the org's own entry sets it.
import { expect, test } from 'bun:test';
import {
  __setConfigValueForTest, anyOrgVmLimits, orgNetMbps, patchOrgOverride, validateOrgOverrides,
  ORG_OVERRIDE_PATCH_FIELDS, ORG_VM_NET_MBPS_MAX, ORG_VM_NET_MBPS_MIN,
} from './config';

test('unset is undefined; the org\'s own whole number comes back, clamped into range', () => {
  __setConfigValueForTest('limits.org_overrides', {
    fast: { vmNetMbps: 2000 }, low: { vmNetMbps: 5 }, huge: { vmNetMbps: 10_000_000 },
    zero: { vmNetMbps: 0 }, other: { inflight: 5 },
  });
  expect(orgNetMbps('fast')).toBe(2000);
  expect(orgNetMbps('low')).toBe(ORG_VM_NET_MBPS_MIN);
  expect(orgNetMbps('huge')).toBe(ORG_VM_NET_MBPS_MAX);
  for (const org of ['zero', 'other', 'missing']) expect(orgNetMbps(org)).toBeUndefined();
  expect(orgNetMbps(null)).toBeUndefined();
  expect(anyOrgVmLimits()).toBe(true);
  __setConfigValueForTest('limits.org_overrides', { zero: { vmNetMbps: 0 }, other: { inflight: 5 } });
  expect(anyOrgVmLimits()).toBe(false);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('a tier never carries it', () => {
  __setConfigValueForTest('limits.tiers', { big: { vmNetMbps: 4000 } });
  __setConfigValueForTest('limits.org_overrides', { tiered: { tier: 'big' } });
  expect(orgNetMbps('tiered')).toBeUndefined();
  expect(anyOrgVmLimits()).toBe(false);
  __setConfigValueForTest('limits.org_overrides', {});
  __setConfigValueForTest('limits.tiers', undefined);
});

test('the stored map types it; the admin PATCH allows it and refuses outside 100..10000, fractions and strings', async () => {
  expect(validateOrgOverrides({ o: { vmNetMbps: 2000 } })).toBeNull();
  expect(validateOrgOverrides({ o: { vmNetMbps: 2.5 } })).toContain('vmNetMbps');
  expect(validateOrgOverrides({ o: { vmNetMbps: -1 } })).toContain('vmNetMbps');
  expect(validateOrgOverrides({ o: { vmNetMbps: '2000' } })).toContain('vmNetMbps');
  for (const v of [0, ORG_VM_NET_MBPS_MIN - 1, ORG_VM_NET_MBPS_MAX + 1, 1500.5, '2000']) {
    await expect(patchOrgOverride('org_x', { set: { vmNetMbps: v } } as any, 'test')).rejects.toThrow('set.vmNetMbps must be a whole number');
  }
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('vmNetMbps')).toBe(true);
});
