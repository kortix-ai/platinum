// Who gets the lean launch (image.ts LEAN_ENV, LEAN_DISABLED_FEATURES): flags.browser_lean_launch, off by default,
// and limits.org_overrides[org].browserLeanLaunch, true or false for one org either way. The operator writes the
// override through PATCH /internal/admin/org-overrides/:orgId, which only takes fields in ORG_OVERRIDE_PATCH_FIELDS
// and validates booleans. The create carries it to the guest as LEAN_ENV, and the warm pool's key holds it, so a
// pooled browser filled without it is never handed to a create that has it (nor the other way round).
//
// Run: cd apps/api && bun test src/browsers/leanLaunchFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, browserLeanLaunchEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { LEAN_ENV } from './image';
import { poolClass, type PoolBucket } from './warmPool';

afterEach(() => {
  __setConfigValueForTest(K.BROWSER_LEAN_LAUNCH, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.BROWSER_LEAN_LAUNCH]?.default).toBe(false);
  expect(browserLeanLaunchEnabled('org_a')).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserLeanLaunch: true }, org_b: { browserLeanLaunch: false } });
  expect(browserLeanLaunchEnabled('org_a')).toBe(true);
  expect(browserLeanLaunchEnabled('org_b')).toBe(false);
  expect(browserLeanLaunchEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.BROWSER_LEAN_LAUNCH, true);
  expect(browserLeanLaunchEnabled('org_a')).toBe(true);
  expect(browserLeanLaunchEnabled('org_b')).toBe(false);
  expect(browserLeanLaunchEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserLeanLaunch')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { browserLeanLaunch: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { browserLeanLaunch: 1 } })).toContain('browserLeanLaunch must be a boolean');
});

test('the create puts the env name the supervisor reads, only for an org that has it', () => {
  expect(LEAN_ENV).toBe('PT_BROWSER_LEAN');
  const service = readFileSync(join(import.meta.dir, 'service.ts'), 'utf8');
  expect(service).toContain('...(browserLeanLaunchEnabled(auth.orgId) ? { [LEAN_ENV]: \'1\' } : {}),');
});

test('the warm pool key changes with the grant, and stays what it was without it', () => {
  const bucket: PoolBucket = { kind: 'headless', country: null };
  const off = poolClass('org_a', bucket, 'tpl_x', 'eu-west');
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserLeanLaunch: true } });
  expect(poolClass('org_a', bucket, 'tpl_x', 'eu-west')).not.toBe(off);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserLeanLaunch: false } });
  expect(poolClass('org_a', bucket, 'tpl_x', 'eu-west')).toBe(off);
});
