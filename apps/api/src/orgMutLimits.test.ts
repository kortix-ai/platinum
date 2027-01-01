// One org's write bucket (orgMutationLimit.ts) from limits.org_overrides:
// mutRatePerS / mutBurst. Every POST, PUT, PATCH and DELETE an org sends counts
// against one bucket of 20/s with a burst of 60, so a client that runs many
// commands at once (each /exec is a POST) is throttled long before any
// sandbox is busy: a benchmark client's file writes, 48 KiB of base64 per
// /exec, drew 21 refusals in one run. An org with no entry is limited exactly
// as before.
import { expect, test } from 'bun:test';
import { __setConfigValueForTest, orgMutLimits, patchOrgOverride, validateOrgOverrides, ORG_MUT_RATE_MAX, ORG_MUT_BURST_MAX } from './config';
import { orgMutationCheck, __resetOrgMutationForTest } from './orgMutationLimit';

const burst = (org: string, n: number, now: number) => {
  let refused = 0;
  for (let i = 0; i < n; i++) if (!orgMutationCheck(org, now).ok) refused++;
  return refused;
};

test('an org with no entry keeps the platform bucket; its own numbers replace it', () => {
  __setConfigValueForTest('limits.org_overrides', { mine: { mutRatePerS: 500, mutBurst: 2000 }, rateOnly: { mutRatePerS: 100 } });
  expect(orgMutLimits('plain', 20, 60)).toEqual({ ratePerS: 20, burst: 60 });
  expect(orgMutLimits('mine', 20, 60)).toEqual({ ratePerS: 500, burst: 2000 });
  expect(orgMutLimits('rateOnly', 20, 60)).toEqual({ ratePerS: 100, burst: 60 });
  __setConfigValueForTest('limits.org_overrides', {});
});

test('a tier never carries it; values clamp; a platform 0 (limiter off) stays 0; a stored 0 inherits', () => {
  __setConfigValueForTest('limits.tiers', { big: { mutRatePerS: 900, mutBurst: 900 } });
  __setConfigValueForTest('limits.org_overrides', { tiered: { tier: 'big' }, huge: { mutRatePerS: 1e9, mutBurst: 1e9 }, zero: { mutRatePerS: 0, mutBurst: 0 } });
  expect(orgMutLimits('tiered', 20, 60)).toEqual({ ratePerS: 20, burst: 60 });
  expect(orgMutLimits('huge', 20, 60)).toEqual({ ratePerS: ORG_MUT_RATE_MAX, burst: ORG_MUT_BURST_MAX });
  expect(orgMutLimits('huge', 0, 60)).toEqual({ ratePerS: 0, burst: 60 });
  expect(orgMutLimits('zero', 20, 60)).toEqual({ ratePerS: 20, burst: 60 });
  __setConfigValueForTest('limits.org_overrides', {});
  __setConfigValueForTest('limits.tiers', undefined);
});

test('the bucket the request path checks: 100 writes at once, 40 refused by default, none with mutBurst 200', () => {
  __resetOrgMutationForTest();
  __setConfigValueForTest('limits.org_overrides', { granted: { mutBurst: 200, mutRatePerS: 100 } });
  const now = 5_000_000;
  expect(burst('plainOrg', 100, now)).toBe(40);
  expect(burst('granted', 100, now)).toBe(0);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('the stored map and the admin PATCH type the fields', async () => {
  expect(validateOrgOverrides({ o: { mutRatePerS: 0.5, mutBurst: 100 } })).toBeNull();
  expect(validateOrgOverrides({ o: { mutBurst: 2.5 } })).toContain('mutBurst');
  expect(validateOrgOverrides({ o: { mutRatePerS: -1 } })).toContain('mutRatePerS');
  for (const set of [{ mutBurst: 0 }, { mutBurst: ORG_MUT_BURST_MAX + 1 }, { mutRatePerS: ORG_MUT_RATE_MAX + 1 }, { mutBurst: 2.5 }]) {
    await expect(patchOrgOverride('org_x', { set }, 'test')).rejects.toThrow(`set.${Object.keys(set)[0]} must be`);
  }
});

test('the S3 object write bucket reads its own fields, under the same rules and maxima', async () => {
  __setConfigValueForTest('limits.org_overrides', { s3: { s3MutRatePerS: 500, s3MutBurst: 2000 }, mut: { mutRatePerS: 500, mutBurst: 2000 }, huge: { s3MutRatePerS: 1e9, s3MutBurst: 1e9 } });
  expect(orgMutLimits('s3', 200, 400, 's3Mut')).toEqual({ ratePerS: 500, burst: 2000 });
  expect(orgMutLimits('s3', 20, 60)).toEqual({ ratePerS: 20, burst: 60 });
  expect(orgMutLimits('mut', 200, 400, 's3Mut')).toEqual({ ratePerS: 200, burst: 400 });
  expect(orgMutLimits('huge', 200, 400, 's3Mut')).toEqual({ ratePerS: ORG_MUT_RATE_MAX, burst: ORG_MUT_BURST_MAX });
  expect(orgMutLimits('s3', 0, 400, 's3Mut')).toEqual({ ratePerS: 0, burst: 400 });
  __setConfigValueForTest('limits.org_overrides', {});
  expect(validateOrgOverrides({ o: { s3MutRatePerS: 0.5, s3MutBurst: 100 } })).toBeNull();
  expect(validateOrgOverrides({ o: { s3MutBurst: 2.5 } })).toContain('s3MutBurst');
  for (const set of [{ s3MutBurst: 0 }, { s3MutBurst: ORG_MUT_BURST_MAX + 1 }, { s3MutRatePerS: ORG_MUT_RATE_MAX + 1 }]) {
    await expect(patchOrgOverride('org_x', { set }, 'test')).rejects.toThrow(`set.${Object.keys(set)[0]} must be`);
  }
});
