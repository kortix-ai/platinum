// One-trip restores (flags.restore_one_trip, off by default; limits.org_overrides[org].restoreOneTrip, true or false
// for one org either way): what the restore_clone payload carries for an org's create. The host side (one
// restore_init for the reseed, the move without a link bounce, the env and the identity, verified by the guest's own
// ARP) is hosts/host-agent restore_one_trip_test.go's; the guest side hosts/invm-agent restoreinit_test.go's.
//
// Run: cd apps/api && bun test ./src/restoreOneTrip.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, restoreOneTripEnabled,
  restoreOneTripPayload,
} from './config';

afterEach(() => {
  __setConfigValueForTest(K.RESTORE_ONE_TRIP, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default: no org sends oneTrip', () => {
  expect(REGISTRY[K.RESTORE_ONE_TRIP]?.default).toBe(false);
  expect(restoreOneTripEnabled('org_a')).toBe(false);
  expect(restoreOneTripPayload('org_a')).toEqual({});
  expect(restoreOneTripPayload(null)).toEqual({});
});

test('the flag turns it on for every org, an override wins for one org either way', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_on: { restoreOneTrip: true }, org_off: { restoreOneTrip: false } });
  expect(restoreOneTripPayload('org_on')).toEqual({ oneTrip: true });
  expect(restoreOneTripPayload('org_x')).toEqual({});
  __setConfigValueForTest(K.RESTORE_ONE_TRIP, true);
  expect(restoreOneTripPayload('org_x')).toEqual({ oneTrip: true });
  expect(restoreOneTripPayload('org_off')).toEqual({});
  expect(restoreOneTripPayload(undefined)).toEqual({});
});

test('the override is a patchable boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('restoreOneTrip')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { restoreOneTrip: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { restoreOneTrip: 'yes' } })).toContain('restoreOneTrip must be a boolean');
});

test('the create sends it on the restore_clone payload, beside deferChores', () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const at = src.indexOf("op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create'");
  expect(at).toBeGreaterThan(0);
  const restorePayload = src.slice(at, src.indexOf('[COLD_FALLBACK_KEY]', at));
  expect(restorePayload).toContain('...restoreOneTripPayload(auth.orgId),');
  expect(restorePayload).toContain('...restoreDeferGuestChoresPayload(auth.orgId),');
  // Not among the cold-only fields. A cold fallback copies the restore's shared fields, this one included, and the
  // host's create path ignores it (as it does holesNative): a cold boot configures its guest as before.
  const coldPayload = src.slice(src.indexOf('[COLD_FALLBACK_KEY]', at), src.indexOf('[COLD_FALLBACK_KEY]', at) + 4000);
  expect(coldPayload).not.toContain('restoreOneTripPayload');
});
