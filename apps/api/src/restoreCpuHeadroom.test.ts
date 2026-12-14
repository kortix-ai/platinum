// Restore CPU headroom (flags.restore_cpu_headroom, off by default; limits.org_overrides[org].restoreCpuHeadroom,
// true or false for one org either way): what the restore_clone payload carries for an org's create. The host side
// (the scope's cpu.max raised until the prefault is done) is hosts/host-agent restore_cpu_headroom_test.go's.
//
// Run: cd apps/api && bun test ./src/restoreCpuHeadroom.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, restoreCpuHeadroomFor, restoreCpuHeadroomPayload,
} from './config';

afterEach(() => {
  __setConfigValueForTest(K.RESTORE_CPU_HEADROOM, undefined);
  __setConfigValueForTest(K.RESTORE_CPU_HEADROOM_CPUS, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default: no org sends cpuHeadroom', () => {
  expect(REGISTRY[K.RESTORE_CPU_HEADROOM]?.default).toBe(false);
  expect(REGISTRY[K.RESTORE_CPU_HEADROOM_CPUS]?.default).toBe(2);
  expect(restoreCpuHeadroomFor('org_a')).toBe(0);
  expect(restoreCpuHeadroomPayload('org_a')).toEqual({});
  expect(restoreCpuHeadroomPayload(null)).toEqual({});
});

test('the flag turns it on for every org, an override wins for one org either way', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_on: { restoreCpuHeadroom: true }, org_off: { restoreCpuHeadroom: false } });
  expect(restoreCpuHeadroomPayload('org_on')).toEqual({ cpuHeadroom: 2 });
  expect(restoreCpuHeadroomPayload('org_x')).toEqual({});
  __setConfigValueForTest(K.RESTORE_CPU_HEADROOM, true);
  expect(restoreCpuHeadroomPayload('org_x')).toEqual({ cpuHeadroom: 2 });
  expect(restoreCpuHeadroomPayload('org_off')).toEqual({});
  __setConfigValueForTest(K.RESTORE_CPU_HEADROOM_CPUS, 3);
  expect(restoreCpuHeadroomFor('org_on')).toBe(3);
});

test('the amount is 1-4 whole CPUs, and the override is a patchable boolean', () => {
  const cpus = REGISTRY[K.RESTORE_CPU_HEADROOM_CPUS]!;
  expect(configValidationError(cpus, 2)).toBeNull();
  expect(configValidationError(cpus, 0)).not.toBeNull();
  expect(configValidationError(cpus, 5)).not.toBeNull();
  expect(configValidationError(cpus, 1.5)).not.toBeNull();
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('restoreCpuHeadroom')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { restoreCpuHeadroom: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { restoreCpuHeadroom: 2 } })).toContain('restoreCpuHeadroom must be a boolean');
});

test('the create sends it on the restore_clone payload, beside fastNet', () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const at = src.indexOf("op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create'");
  expect(at).toBeGreaterThan(0);
  const restorePayload = src.slice(at, src.indexOf('[COLD_FALLBACK_KEY]', at));
  expect(restorePayload).toContain('...restoreCpuHeadroomPayload(auth.orgId),');
});
