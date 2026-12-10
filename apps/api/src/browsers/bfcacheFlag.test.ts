// Who gets Chromium's back/forward cache (image.ts BFCACHE_ENV, its list step): flags.browser_bfcache, off by default,
// and limits.org_overrides[org].browserBackForwardCache, true or false for one org either way. The operator writes the
// override through PATCH /internal/admin/org-overrides/:orgId, which only takes fields in ORG_OVERRIDE_PATCH_FIELDS and
// validates booleans. The create carries it to the guest as BFCACHE_ENV and keeps such a browser off a live image (whose
// Chromium was started from the shipped list: image.ts LIST_STEP_ENVS), and the warm pool's key holds it, so a pooled browser filled without it
// is never handed to a create that has it (nor the other way round).
//
// Run: cd apps/api && bun test src/browsers/bfcacheFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, browserBackForwardCacheEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { BFCACHE_ENV, LIST_STEP_ENVS } from './image';
import { poolClass, type PoolBucket } from './warmPool';

afterEach(() => {
  __setConfigValueForTest(K.BROWSER_BFCACHE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.BROWSER_BFCACHE]?.default).toBe(false);
  expect(browserBackForwardCacheEnabled('org_a')).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserBackForwardCache: true }, org_b: { browserBackForwardCache: false } });
  expect(['org_a', 'org_b', 'org_c'].map(browserBackForwardCacheEnabled)).toEqual([true, false, false]);
  __setConfigValueForTest(K.BROWSER_BFCACHE, true);
  expect(['org_a', 'org_b', 'org_c'].map(browserBackForwardCacheEnabled)).toEqual([true, false, true]);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserBackForwardCache')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { browserBackForwardCache: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { browserBackForwardCache: 1 } })).toContain('browserBackForwardCache must be a boolean');
});

test('the create puts the env name the supervisor reads, only for an org that has it, and never takes a live image with it', () => {
  expect(BFCACHE_ENV).toBe('PT_BROWSER_BFCACHE');
  const service = readFileSync(join(import.meta.dir, 'service.ts'), 'utf8');
  expect(service).toContain('...(browserBackForwardCacheEnabled(auth.orgId) ? { [BFCACHE_ENV]: \'1\' } : {}),');
  // A list step's env keeps a create off a live image (image.ts LIST_STEP_ENVS), and this env is one.
  expect(LIST_STEP_ENVS.has(BFCACHE_ENV)).toBe(true);
  expect(service).toMatch(/guestSteps: [^\n]*\|\| \[\.\.\.LIST_STEP_ENVS\]\.some\(\(k\) => baseEnv\[k\] === '1'\),/);
});

test('the warm pool key changes with the grant, and stays what it was without it', () => {
  const bucket: PoolBucket = { kind: 'headless', country: null };
  const off = poolClass('org_a', bucket, 'tpl_x', 'eu-west');
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserBackForwardCache: true } });
  expect(poolClass('org_a', bucket, 'tpl_x', 'eu-west')).not.toBe(off);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserBackForwardCache: false } });
  expect(poolClass('org_a', bucket, 'tpl_x', 'eu-west')).toBe(off);
});
