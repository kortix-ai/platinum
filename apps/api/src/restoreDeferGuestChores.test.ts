// Deferred guest chores after a restore (flags.restore_defer_guest_chores, off by default;
// limits.org_overrides[org].restoreDeferGuestChores, true or false for one org either way): what the restore_clone
// payload carries for an org's create. The host side (the /tmp migration and the baseline started a second after
// the restore, dropped at teardown) is hosts/host-agent guest_chores_test.go's.
//
// Run: cd apps/api && bun test ./src/restoreDeferGuestChores.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, restoreDeferGuestChoresEnabled,
  restoreDeferGuestChoresPayload,
} from './config';

afterEach(() => {
  __setConfigValueForTest(K.RESTORE_DEFER_GUEST_CHORES, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default: no org sends deferChores', () => {
  expect(REGISTRY[K.RESTORE_DEFER_GUEST_CHORES]?.default).toBe(false);
  expect(restoreDeferGuestChoresEnabled('org_a')).toBe(false);
  expect(restoreDeferGuestChoresPayload('org_a')).toEqual({});
  expect(restoreDeferGuestChoresPayload(null)).toEqual({});
});

test('the flag turns it on for every org, an override wins for one org either way', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_on: { restoreDeferGuestChores: true }, org_off: { restoreDeferGuestChores: false } });
  expect(restoreDeferGuestChoresPayload('org_on')).toEqual({ deferChores: true });
  expect(restoreDeferGuestChoresPayload('org_x')).toEqual({});
  __setConfigValueForTest(K.RESTORE_DEFER_GUEST_CHORES, true);
  expect(restoreDeferGuestChoresPayload('org_x')).toEqual({ deferChores: true });
  expect(restoreDeferGuestChoresPayload('org_off')).toEqual({});
  expect(restoreDeferGuestChoresPayload(undefined)).toEqual({});
});

test('the override is a patchable boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('restoreDeferGuestChores')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { restoreDeferGuestChores: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { restoreDeferGuestChores: 'yes' } })).toContain('restoreDeferGuestChores must be a boolean');
});

test('the create sends it on the restore_clone payload, beside holesNative', () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const at = src.indexOf("op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create'");
  expect(at).toBeGreaterThan(0);
  const restorePayload = src.slice(at, src.indexOf('[COLD_FALLBACK_KEY]', at));
  expect(restorePayload).toContain('...restoreDeferGuestChoresPayload(auth.orgId),');
  // Not among the cold-only fields. A cold fallback copies the restore's shared fields, this one included, and the
  // host's create path ignores it (as it does holesNative): a cold boot starts its upkeep as before.
  const coldPayload = src.slice(src.indexOf('[COLD_FALLBACK_KEY]', at), src.indexOf('[COLD_FALLBACK_KEY]', at) + 4000);
  expect(coldPayload).not.toContain('restoreDeferGuestChoresPayload');
});
