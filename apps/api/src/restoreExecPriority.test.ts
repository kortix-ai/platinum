// Exec priority after a restore (flags.restore_exec_priority, off by default; limits.org_overrides[org].restoreExecPriority,
// true or false for one org either way): what the restore_clone payload carries for an org's create. The host side
// (the scope's cpu.weight raised while a relayed RPC runs, for the guest's first seconds) is hosts/host-agent
// exec_priority_test.go's.
//
// Run: cd apps/api && bun test ./src/restoreExecPriority.test.ts
import { afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, restoreExecPriorityEnabled, restoreExecPriorityPayload,
} from './config';

afterEach(() => {
  __setConfigValueForTest(K.RESTORE_EXEC_PRIORITY, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default: no org sends execPriority', () => {
  expect(REGISTRY[K.RESTORE_EXEC_PRIORITY]?.default).toBe(false);
  expect(restoreExecPriorityEnabled('org_a')).toBe(false);
  expect(restoreExecPriorityPayload('org_a')).toEqual({});
  expect(restoreExecPriorityPayload(null)).toEqual({});
});

test('the flag turns it on for every org, an override wins for one org either way', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_on: { restoreExecPriority: true }, org_off: { restoreExecPriority: false } });
  expect(restoreExecPriorityPayload('org_on')).toEqual({ execPriority: true });
  expect(restoreExecPriorityPayload('org_x')).toEqual({});
  __setConfigValueForTest(K.RESTORE_EXEC_PRIORITY, true);
  expect(restoreExecPriorityPayload('org_x')).toEqual({ execPriority: true });
  expect(restoreExecPriorityPayload('org_off')).toEqual({});
  expect(restoreExecPriorityPayload(undefined)).toEqual({});
});

test('the override is a patchable boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('restoreExecPriority')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { restoreExecPriority: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { restoreExecPriority: 'yes' } })).toContain('restoreExecPriority must be a boolean');
});

test('the create sends it on the restore_clone payload, beside cpuHeadroom', () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const at = src.indexOf("op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create'");
  expect(at).toBeGreaterThan(0);
  const restorePayload = src.slice(at, src.indexOf('[COLD_FALLBACK_KEY]', at));
  expect(restorePayload).toContain('...restoreExecPriorityPayload(auth.orgId),');
  // Not among the cold-only fields: a create the host boots cold opens no window (a cold fallback of a restore
  // carries the restore's fields, this one included, and the host's create path ignores it).
  const coldPayload = src.slice(src.indexOf('[COLD_FALLBACK_KEY]', at), src.indexOf('[COLD_FALLBACK_KEY]', at) + 4000);
  expect(coldPayload).not.toContain('restoreExecPriorityPayload');
});
