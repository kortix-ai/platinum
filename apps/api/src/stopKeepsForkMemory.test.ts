// Who gets a stop that keeps a warm fork's memory when the fork is not a browser
// (flags.sandbox_fork_stop_keeps_memory, off by default; limits.org_overrides[org].stopKeepsForkMemory,
// true or false for one org either way). What the stop claim sends the host with the setting on and
// off is pinned against a real database in api/sandboxes.stop-claim.int.test.ts.
//
// Run: cd apps/api && bun test ./src/stopKeepsForkMemory.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, stopKeepsForkMemoryEnabled, stopKeepsForkMemoryOrgs } from './config';

afterEach(() => {
  __setConfigValueForTest(K.SANDBOX_FORK_STOP_KEEPS_MEMORY, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org, and never for a caller with no org', () => {
  expect(REGISTRY[K.SANDBOX_FORK_STOP_KEEPS_MEMORY]?.default).toBe(false);
  expect(stopKeepsForkMemoryEnabled('org_a')).toBe(false);
  expect(stopKeepsForkMemoryOrgs()).toEqual({ all: false, on: [], off: [] });
  __setConfigValueForTest(K.SANDBOX_FORK_STOP_KEEPS_MEMORY, true);
  expect(stopKeepsForkMemoryEnabled(null)).toBe(false);
  expect(stopKeepsForkMemoryEnabled(undefined)).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { stopKeepsForkMemory: true }, org_b: { stopKeepsForkMemory: false }, org_c: { tier: 'pro' } });
  expect(stopKeepsForkMemoryEnabled('org_a')).toBe(true);
  expect(stopKeepsForkMemoryEnabled('org_b')).toBe(false);
  expect(stopKeepsForkMemoryEnabled('org_c')).toBe(false);
  expect(stopKeepsForkMemoryOrgs()).toEqual({ all: false, on: ['org_a'], off: ['org_b'] });
  __setConfigValueForTest(K.SANDBOX_FORK_STOP_KEEPS_MEMORY, true);
  expect(stopKeepsForkMemoryEnabled('org_a')).toBe(true);
  expect(stopKeepsForkMemoryEnabled('org_b')).toBe(false);
  expect(stopKeepsForkMemoryEnabled('org_c')).toBe(true);
  expect(stopKeepsForkMemoryOrgs()).toEqual({ all: true, on: ['org_a'], off: ['org_b'] });
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('stopKeepsForkMemory')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { stopKeepsForkMemory: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { stopKeepsForkMemory: 'yes' } })).toContain('stopKeepsForkMemory must be a boolean');
});
