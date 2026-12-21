// Who batches their create gates (gateBatch.ts): flags.create_gate_batch, off by default, and
// limits.org_overrides[org].createGateBatch, true or false for one org either way. The operator writes the
// override through PATCH /internal/admin/org-overrides/:orgId, which only takes fields in
// ORG_OVERRIDE_PATCH_FIELDS and validates booleans.
//
// Run: cd apps/api && bun test ./src/createGateBatchFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, configValidationError, createGateBatchEnabled, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';

afterEach(() => {
  __setConfigValueForTest(K.CREATE_GATE_BATCH, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.CREATE_GATE_BATCH]?.default).toBe(false);
  expect(createGateBatchEnabled('org_a')).toBe(false);
  expect(createGateBatchEnabled(null)).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { createGateBatch: true }, org_b: { createGateBatch: false } });
  expect(createGateBatchEnabled('org_a')).toBe(true);
  expect(createGateBatchEnabled('org_b')).toBe(false);
  expect(createGateBatchEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.CREATE_GATE_BATCH, true);
  expect(createGateBatchEnabled('org_a')).toBe(true);
  expect(createGateBatchEnabled('org_b')).toBe(false);
  expect(createGateBatchEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('createGateBatch')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { createGateBatch: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { createGateBatch: 'yes' } })).toContain('createGateBatch must be a boolean');
});
