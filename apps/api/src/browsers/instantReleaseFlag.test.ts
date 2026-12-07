// Who gets instant release (service.ts deleteBrowser): flags.browser_instant_release, off by
// default, and limits.org_overrides[org].browserInstantRelease, true or false for one org either
// way. The operator writes the override through PATCH /internal/admin/org-overrides/:orgId, which
// only takes fields in ORG_OVERRIDE_PATCH_FIELDS and validates booleans.
//
// Run: cd apps/api && bun test src/browsers/instantReleaseFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, browserInstantReleaseEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from '../config';

afterEach(() => {
  __setConfigValueForTest(K.BROWSER_INSTANT_RELEASE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.BROWSER_INSTANT_RELEASE]?.default).toBe(false);
  expect(browserInstantReleaseEnabled('org_a')).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserInstantRelease: true }, org_b: { browserInstantRelease: false } });
  expect(browserInstantReleaseEnabled('org_a')).toBe(true);
  expect(browserInstantReleaseEnabled('org_b')).toBe(false);
  expect(browserInstantReleaseEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.BROWSER_INSTANT_RELEASE, true);
  expect(browserInstantReleaseEnabled('org_a')).toBe(true);
  expect(browserInstantReleaseEnabled('org_b')).toBe(false);
  expect(browserInstantReleaseEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('browserInstantRelease')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { browserInstantRelease: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { browserInstantRelease: 1 } })).toContain('browserInstantRelease must be a boolean');
});
