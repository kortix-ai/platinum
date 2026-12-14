// One org's RAM overcommit factor (ramOvercommit in limits.org_overrides,
// config.ts orgRamOvercommit). A benchmark org creates 100 sandboxes at once of
// a 16 GB shape that touch a few hundred MB each; the scheduler books the full
// 16 GB, so about 65 fit in the general pool's sellable RAM (2026-12-06). The
// factor lets one opted-in org place past a host's sellable line; unset, or
// anything but a number in [1, 2], it is 1 and placement is exactly as before.
import { afterEach, expect, test } from 'bun:test';
import {
  __setConfigValueForTest, orgRamOvercommit, patchOrgOverride, validateOrgOverrides,
  ORG_OVERRIDE_PATCH_FIELDS, ORG_RAM_OVERCOMMIT_MAX, REGISTRY, K,
} from './config';

afterEach(() => {
  __setConfigValueForTest('limits.org_overrides', undefined);
  __setConfigValueForTest('limits.tiers', undefined);
  __setConfigValueForTest('flags.org_ram_overcommit', undefined);
});

test('unset is 1 for every org, a missing org and no org', () => {
  __setConfigValueForTest('limits.org_overrides', { other: { inflight: 5 } });
  expect(orgRamOvercommit('other')).toBe(1);
  expect(orgRamOvercommit('missing')).toBe(1);
  expect(orgRamOvercommit(null)).toBe(1);
  expect(orgRamOvercommit(undefined)).toBe(1);
  expect(orgRamOvercommit('')).toBe(1);
});

test('the org\'s own factor in [1, 2] is read as is, bounds included', () => {
  expect(ORG_RAM_OVERCOMMIT_MAX).toBe(2);
  __setConfigValueForTest('limits.org_overrides', {
    one: { ramOvercommit: 1 }, half: { ramOvercommit: 1.5 }, two: { ramOvercommit: 2 }, other: { inflight: 5 },
  });
  expect(orgRamOvercommit('one')).toBe(1);
  expect(orgRamOvercommit('half')).toBe(1.5);
  expect(orgRamOvercommit('two')).toBe(2);
  expect(orgRamOvercommit('other')).toBe(1);
});

test('out of bounds or junk is 1, never a smaller or larger factor', () => {
  // The stored-map validator accepts any finite number (a bad value must not
  // drop every org's overrides); the resolver is what keeps it in bounds.
  __setConfigValueForTest('limits.org_overrides', {
    below: { ramOvercommit: 0.5 }, zero: { ramOvercommit: 0 }, negative: { ramOvercommit: -2 },
    above: { ramOvercommit: 2.0001 }, huge: { ramOvercommit: 1e9 },
  });
  for (const org of ['below', 'zero', 'negative', 'above', 'huge']) expect(orgRamOvercommit(org)).toBe(1);
  // Junk of another type never reaches the resolver: the stored-map validator
  // refuses it (on load that drops the key, so every org reads 1).
  const junk: Record<string, unknown> = {
    str: { ramOvercommit: '2' }, bool: { ramOvercommit: true }, nul: { ramOvercommit: null }, arr: { ramOvercommit: [2] },
    obj: { ramOvercommit: { f: 2 } }, nan: { ramOvercommit: NaN }, inf: { ramOvercommit: Infinity },
  };
  for (const [org, entry] of Object.entries(junk)) {
    expect(validateOrgOverrides({ [org]: entry })).toContain('ramOvercommit');
    expect(() => __setConfigValueForTest('limits.org_overrides', { [org]: entry })).toThrow('ramOvercommit');
    expect(orgRamOvercommit(org)).toBe(1);
  }
});

test('a tier never carries it: only the org\'s own entry counts', () => {
  __setConfigValueForTest('limits.tiers', { bench: { ramOvercommit: 2 } as any });
  __setConfigValueForTest('limits.org_overrides', { tiered: { tier: 'bench' } });
  expect(orgRamOvercommit('tiered')).toBe(1);
});

test('the kill switch flags.org_ram_overcommit (default on) puts every org back at 1', () => {
  expect(REGISTRY[K.ORG_RAM_OVERCOMMIT]!.default).toBe(true);
  __setConfigValueForTest('limits.org_overrides', { two: { ramOvercommit: 2 } });
  expect(orgRamOvercommit('two')).toBe(2);
  __setConfigValueForTest('flags.org_ram_overcommit', false);
  expect(orgRamOvercommit('two')).toBe(1);
  __setConfigValueForTest('flags.org_ram_overcommit', true);
  expect(orgRamOvercommit('two')).toBe(2);
});

test('the stored map types the field; the admin PATCH takes 1..2 and refuses the rest', async () => {
  expect(validateOrgOverrides({ o: { ramOvercommit: 1.5 } })).toBeNull();
  expect(validateOrgOverrides({ o: { ramOvercommit: 7 } })).toBeNull();   // stored, read as 1
  expect(validateOrgOverrides({ o: { ramOvercommit: '1.5' } })).toContain('ramOvercommit');
  expect(validateOrgOverrides({ o: { ramOvercommit: true } })).toContain('ramOvercommit');
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('ramOvercommit')).toBe(true);
  for (const v of [0.99, 0, -1, 2.01, 3, '1.5', true, null, NaN]) {
    await expect(patchOrgOverride('org_x', { set: { ramOvercommit: v } }, 'test')).rejects.toThrow('set.ramOvercommit must be a number from 1 to 2');
  }
});
