// One org's /exec output cap (config.ts orgExecOutputMaxBytes): execOutputMaxMiB
// in limits.org_overrides, 17..256 MiB. Every org without it gets 16 MiB, the
// cap /exec has always had.
import { expect, test } from 'bun:test';
import {
  __setConfigValueForTest, EXEC_OUTPUT_MAX_MIB, EXEC_OUTPUT_MIN_MIB, orgExecOutputMaxBytes, patchOrgOverride, validateOrgOverrides,
} from './config';

const MiB = 1024 * 1024;

test('unset, at most 16, or not a number: 16 MiB; set: that many MiB, clamped to 256', () => {
  __setConfigValueForTest('limits.org_overrides', {
    big: { execOutputMaxMiB: 192 }, mid: { execOutputMaxMiB: 64 }, low: { execOutputMaxMiB: 16 }, zero: { execOutputMaxMiB: 0 },
    huge: { execOutputMaxMiB: 4096 }, other: { mutBurst: 200 },
  });
  expect(orgExecOutputMaxBytes('nobody')).toBe(16 * MiB);
  expect(orgExecOutputMaxBytes(null)).toBe(16 * MiB);
  expect(orgExecOutputMaxBytes('other')).toBe(16 * MiB);
  expect(orgExecOutputMaxBytes('big')).toBe(192 * MiB);
  expect(orgExecOutputMaxBytes('mid')).toBe(64 * MiB);
  expect(orgExecOutputMaxBytes('low')).toBe(16 * MiB);
  expect(orgExecOutputMaxBytes('zero')).toBe(16 * MiB);
  expect(orgExecOutputMaxBytes('huge')).toBe(256 * MiB);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('a tier never carries it', () => {
  __setConfigValueForTest('limits.tiers', { big: { execOutputMaxMiB: 128 } });
  __setConfigValueForTest('limits.org_overrides', { tiered: { tier: 'big' } });
  expect(orgExecOutputMaxBytes('tiered')).toBe(16 * MiB);
  __setConfigValueForTest('limits.org_overrides', {});
  __setConfigValueForTest('limits.tiers', undefined);
});

test('the stored map types it, and the admin PATCH takes only an integer from 17 to 256', async () => {
  expect([EXEC_OUTPUT_MIN_MIB, EXEC_OUTPUT_MAX_MIB]).toEqual([17, 256]);
  expect(validateOrgOverrides({ o: { execOutputMaxMiB: 192 } })).toBeNull();
  expect(validateOrgOverrides({ o: { execOutputMaxMiB: 'lots' } })).toContain('execOutputMaxMiB');
  expect(validateOrgOverrides({ o: { execOutputMaxMiB: 20.5 } })).toContain('execOutputMaxMiB');
  for (const v of [16, 257, 20.5, 0, -1, '64', true, null]) {
    await expect(patchOrgOverride('org_x', { set: { execOutputMaxMiB: v } }, 'test')).rejects.toThrow('set.execOutputMaxMiB must be an integer from 17 to 256');
  }
});
