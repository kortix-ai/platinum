// Who applies a host's batch of reservations set-wise (scheduler.ts reservationSetwise): an org that batches its create
// gates (createGateBatchEnabled) AND opted in, by flags.create_reserve_setwise (off by default) or
// limits.org_overrides[org].createReserveSetwise. An org that does not batch its gates never does, whatever the flag.
//
// Run: cd apps/api && bun test ./src/createReserveSetwiseFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, configValidationError, createReserveSetwiseEnabled, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';

afterEach(() => {
  __setConfigValueForTest(K.CREATE_GATE_BATCH, undefined);
  __setConfigValueForTest(K.CREATE_RESERVE_SETWISE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org, gate batching or not', () => {
  expect(REGISTRY[K.CREATE_RESERVE_SETWISE]?.default).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_gb: { createGateBatch: true } });
  expect(createReserveSetwiseEnabled('org_gb')).toBe(false);
  expect(createReserveSetwiseEnabled('org_x')).toBe(false);
  expect(createReserveSetwiseEnabled(null)).toBe(false);
});

test('the flag on reaches only the orgs that batch their create gates', () => {
  // Today's prod shape: flags.create_gate_batch off globally, two orgs batching by override.
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_gb: { createGateBatch: true }, org_gb2: { createGateBatch: true } });
  __setConfigValueForTest(K.CREATE_RESERVE_SETWISE, true);
  expect(createReserveSetwiseEnabled('org_gb')).toBe(true);
  expect(createReserveSetwiseEnabled('org_gb2')).toBe(true);
  expect(createReserveSetwiseEnabled('org_other')).toBe(false);
  expect(createReserveSetwiseEnabled(null)).toBe(false);
});

test('the org override opts one batching org in while the flag is off, and one out while it is on; never a non-batching org', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, {
    org_in: { createGateBatch: true, createReserveSetwise: true },
    org_out: { createGateBatch: true, createReserveSetwise: false },
    org_nogb: { createReserveSetwise: true },
    org_gb: { createGateBatch: true },
  });
  expect(createReserveSetwiseEnabled('org_in')).toBe(true);
  expect(createReserveSetwiseEnabled('org_out')).toBe(false);
  expect(createReserveSetwiseEnabled('org_nogb')).toBe(false);
  expect(createReserveSetwiseEnabled('org_gb')).toBe(false);
  __setConfigValueForTest(K.CREATE_RESERVE_SETWISE, true);
  expect(createReserveSetwiseEnabled('org_in')).toBe(true);
  expect(createReserveSetwiseEnabled('org_out')).toBe(false);
  expect(createReserveSetwiseEnabled('org_nogb')).toBe(false);
  expect(createReserveSetwiseEnabled('org_gb')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('createReserveSetwise')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { createReserveSetwise: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { createReserveSetwise: 'yes' } })).toContain('createReserveSetwise must be a boolean');
});
