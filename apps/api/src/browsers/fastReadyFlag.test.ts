// Who gets fast ready (guest/cdp-proxy.cjs part 12): flags.browser_fast_ready, off by default, and
// limits.org_overrides[org].browserFastReady, true or false for one org either way. The operator writes the
// override through PATCH /internal/admin/org-overrides/:orgId, which only takes fields in
// ORG_OVERRIDE_PATCH_FIELDS and validates booleans. The create carries it to the guest as FAST_READY_ENV.
//
// Run: cd apps/api && bun test src/browsers/fastReadyFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __setConfigValueForTest, browserFastReadyEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';
import { FAST_READY_ENV } from './image';
import { poolClass } from './warmPool';

afterEach(() => {
  __setConfigValueForTest(K.BROWSER_FAST_READY, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.BROWSER_FAST_READY]?.default).toBe(false);
  expect(browserFastReadyEnabled('org_a')).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserFastReady: true }, org_b: { browserFastReady: false } });
  expect(browserFastReadyEnabled('org_a')).toBe(true);
  expect(browserFastReadyEnabled('org_b')).toBe(false);
  expect(browserFastReadyEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.BROWSER_FAST_READY, true);
  expect(browserFastReadyEnabled('org_a')).toBe(true);
  expect(browserFastReadyEnabled('org_b')).toBe(false);
  expect(browserFastReadyEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserFastReady')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { browserFastReady: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { browserFastReady: 1 } })).toContain('browserFastReady must be a boolean');
});

test('the create writes the env the guest reads', () => {
  expect(FAST_READY_ENV).toBe('PT_BROWSER_FAST_READY');
  const proxy = readFileSync(join(import.meta.dir, 'guest/cdp-proxy.cjs'), 'utf8');
  expect(proxy).toContain(`process.env.${FAST_READY_ENV} === '1'`);
  const service = readFileSync(join(import.meta.dir, 'service.ts'), 'utf8');
  expect(service).toContain('browserFastReadyEnabled(auth.orgId) ? { [FAST_READY_ENV]: \'1\' } : {}');
});

test('a pooled browser of an org with it has another key; every other org\'s key is as before', () => {
  const b = { kind: 'headless', country: null, restricted: false } as Parameters<typeof poolClass>[1];
  const off = poolClass('org_a', b, 'tpl_x', 'eu-west');
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserFastReady: true } });
  expect(poolClass('org_a', b, 'tpl_x', 'eu-west')).not.toBe(off);
  expect(poolClass('org_b', b, 'tpl_x', 'eu-west')).toBe(off);
});
