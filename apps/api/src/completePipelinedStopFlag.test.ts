// Who gets the two-trip stop completion (api/hosts.ts completeStopInTwoTrips): hosts.complete_pipelined_stop,
// off by default, and limits.org_overrides[org].completePipelinedStop, true or false for one org either way. The
// operator writes the override through PATCH /internal/admin/org-overrides/:orgId, which only takes fields in
// ORG_OVERRIDE_PATCH_FIELDS and validates booleans.
//
// Run: cd apps/api && bun test ./src/completePipelinedStopFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, completePipelinedStopEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';

afterEach(() => {
  __setConfigValueForTest(K.COMPLETE_PIPELINED_STOP, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.COMPLETE_PIPELINED_STOP]?.default).toBe(false);
  expect(completePipelinedStopEnabled('org_a')).toBe(false);
  expect(completePipelinedStopEnabled(null)).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { completePipelinedStop: true }, org_b: { completePipelinedStop: false } });
  expect(completePipelinedStopEnabled('org_a')).toBe(true);
  expect(completePipelinedStopEnabled('org_b')).toBe(false);
  expect(completePipelinedStopEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.COMPLETE_PIPELINED_STOP, true);
  expect(completePipelinedStopEnabled('org_a')).toBe(true);
  expect(completePipelinedStopEnabled('org_b')).toBe(false);
  expect(completePipelinedStopEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('completePipelinedStop')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { completePipelinedStop: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { completePipelinedStop: 1 } })).toContain('completePipelinedStop must be a boolean');
});
