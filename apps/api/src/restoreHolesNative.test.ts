// Snapshot holes served natively (flags.restore_holes_native, off by default; limits.org_overrides[org].restoreHolesNative,
// true or false for one org either way): what the restore_clone payload carries for an org's create. The host side
// (the marker CH patch 0013 reads beside memory-ranges) is hosts/host-agent holes_native_test.go's.
//
// Run: cd apps/api && bun test ./src/restoreHolesNative.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, restoreHolesNativeEnabled, restoreHolesNativePayload,
} from './config';

afterEach(() => {
  __setConfigValueForTest(K.RESTORE_HOLES_NATIVE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default: no org sends holesNative', () => {
  expect(REGISTRY[K.RESTORE_HOLES_NATIVE]?.default).toBe(false);
  expect(restoreHolesNativeEnabled('org_a')).toBe(false);
  expect(restoreHolesNativePayload('org_a')).toEqual({});
  expect(restoreHolesNativePayload(null)).toEqual({});
});

test('the flag turns it on for every org, an override wins for one org either way', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_on: { restoreHolesNative: true }, org_off: { restoreHolesNative: false } });
  expect(restoreHolesNativePayload('org_on')).toEqual({ holesNative: true });
  expect(restoreHolesNativePayload('org_x')).toEqual({});
  __setConfigValueForTest(K.RESTORE_HOLES_NATIVE, true);
  expect(restoreHolesNativePayload('org_x')).toEqual({ holesNative: true });
  expect(restoreHolesNativePayload('org_off')).toEqual({});
});

test('the override is a patchable boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('restoreHolesNative')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { restoreHolesNative: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { restoreHolesNative: 1 } })).toContain('restoreHolesNative must be a boolean');
});

test('the create sends it on the restore_clone payload, beside the CPU headroom', () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const at = src.indexOf("op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create'");
  expect(at).toBeGreaterThan(0);
  const restorePayload = src.slice(at, src.indexOf('[COLD_FALLBACK_KEY]', at));
  expect(restorePayload).toContain('...restoreHolesNativePayload(auth.orgId),');
});
