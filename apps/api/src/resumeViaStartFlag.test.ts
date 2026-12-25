// flags.resume_via_start (api/sandboxes.ts servedAsResume): an API key's POST /v1/sandboxes/:id/resume is served
// by /start's handler. Off by default; limits.org_overrides[org].resumeViaStart turns it on or off for one org,
// written through PATCH /internal/admin/org-overrides/:orgId, which takes only ORG_OVERRIDE_PATCH_FIELDS.
//
// Run: cd apps/api && bun test ./src/resumeViaStartFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, resumeViaStartEnabled } from './config';

afterEach(() => {
  __setConfigValueForTest(K.RESUME_VIA_START, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org and for no org', () => {
  expect(REGISTRY[K.RESUME_VIA_START]?.default).toBe(false);
  expect(resumeViaStartEnabled('org_a')).toBe(false);
  __setConfigValueForTest(K.RESUME_VIA_START, true);
  expect(resumeViaStartEnabled(undefined)).toBe(false);
  expect(resumeViaStartEnabled('')).toBe(false);
});

test('an org override wins over the flag either way', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { resumeViaStart: true }, org_b: { resumeViaStart: false } });
  expect([resumeViaStartEnabled('org_a'), resumeViaStartEnabled('org_b'), resumeViaStartEnabled('org_c')]).toEqual([true, false, false]);
  __setConfigValueForTest(K.RESUME_VIA_START, true);
  expect([resumeViaStartEnabled('org_a'), resumeViaStartEnabled('org_b'), resumeViaStartEnabled('org_c')]).toEqual([true, false, true]);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('resumeViaStart')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { resumeViaStart: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { resumeViaStart: 'yes' } })).toContain('resumeViaStart must be a boolean');
});
