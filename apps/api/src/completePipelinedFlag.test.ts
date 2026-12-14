// Who gets the one-trip completion (api/hosts.ts completeRunningInOneTrip): hosts.complete_pipelined, off by
// default, and limits.org_overrides[org].completePipelined, true or false for one org either way. The
// operator writes the override through PATCH /internal/admin/org-overrides/:orgId, which only takes fields
// in ORG_OVERRIDE_PATCH_FIELDS and validates booleans. A completion does not name its org, so the create
// and start routes note a boot for an org with the setting, its command notes its id, and only that
// command's completion takes the entry (bootOrgHint.ts).
//
// Run: cd apps/api && bun test ./src/completePipelinedFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, completePipelinedCloneEnabled, completePipelinedEnabled, completePipelinedOrgs, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';
import { BOOT_ORG_MAX, BOOT_ORG_TTL_MS, noteBoot, noteBootCommand, takeBoot, takeBootHint, __bootHintCount, __peekBoot, __resetBootOrgHints } from './bootOrgHint';

afterEach(() => {
  __setConfigValueForTest(K.COMPLETE_PIPELINED, undefined);
  __setConfigValueForTest(K.COMPLETE_PIPELINED_CLONE, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __resetBootOrgHints();
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.COMPLETE_PIPELINED]?.default).toBe(false);
  expect(completePipelinedEnabled('org_a')).toBe(false);
  expect(completePipelinedOrgs()).toEqual({ all: false, on: [], off: [] });
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { completePipelined: true }, org_b: { completePipelined: false } });
  expect(completePipelinedEnabled('org_a')).toBe(true);
  expect(completePipelinedEnabled('org_b')).toBe(false);
  expect(completePipelinedEnabled('org_c')).toBe(false);
  expect(completePipelinedOrgs()).toEqual({ all: false, on: ['org_a'], off: ['org_b'] });
  __setConfigValueForTest(K.COMPLETE_PIPELINED, true);
  expect(completePipelinedEnabled('org_a')).toBe(true);
  expect(completePipelinedEnabled('org_b')).toBe(false);
  expect(completePipelinedEnabled('org_c')).toBe(true);
  expect(completePipelinedOrgs()).toEqual({ all: true, on: ['org_a'], off: ['org_b'] });
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('completePipelined')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { completePipelined: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { completePipelined: 1 } })).toContain('completePipelined must be a boolean');
});

test('a command notes its id only onto a boot a route noted, and only for the four boot ops', () => {
  noteBootCommand('sbx_a', 'sandbox.create', 'cmd_1');
  expect(__bootHintCount()).toBe(0);              // no route noted it: nothing kept
  noteBoot('sbx_a', 'org_a');
  noteBootCommand('sbx_a', 'sandbox.resume', 'cmd_resume');
  expect(__peekBoot('sbx_a')?.commandId).toBe(null);
  noteBootCommand('sbx_a', 'sandbox.start', 'cmd_2');
  expect(__peekBoot('sbx_a')).toMatchObject({ orgId: 'org_a', commandId: 'cmd_2' });
  // A clone or create from a snapshot (POST /:id/clone, POST /from-snapshot): a cold boot of the snapshot's disk.
  noteBoot('sbx_b', 'org_a');
  noteBootCommand('sbx_b', 'sandbox.clone', 'cmd_clone');
  expect(__peekBoot('sbx_b')).toMatchObject({ orgId: 'org_a', commandId: 'cmd_clone', op: 'sandbox.clone' });
  // The completion learns the op, so it can ask for the clone setting at that moment (api/hosts.ts oneTripWanted).
  expect(takeBootHint('sbx_b', 'cmd_clone')).toEqual({ orgId: 'org_a', op: 'sandbox.clone' });
  expect(takeBoot('sbx_b', 'cmd_clone')).toBeUndefined();
});

test('the clone report: off by default, and only for an org that has the one-trip report itself', () => {
  expect(REGISTRY[K.COMPLETE_PIPELINED_CLONE]?.default).toBe(false);
  expect(completePipelinedCloneEnabled('org_a')).toBe(false);
  // The clone flag alone is not enough: the one-trip statement checks completePipelined on the row.
  __setConfigValueForTest(K.COMPLETE_PIPELINED_CLONE, true);
  expect(completePipelinedCloneEnabled('org_a')).toBe(false);
  __setConfigValueForTest(K.COMPLETE_PIPELINED, true);
  expect(completePipelinedCloneEnabled('org_a')).toBe(true);
  expect(completePipelinedCloneEnabled(null)).toBe(false);
  // Prod's state today: hosts.complete_pipelined on, the clone flag off. Clones stay on the ordinary report.
  __setConfigValueForTest(K.COMPLETE_PIPELINED_CLONE, undefined);
  expect(completePipelinedCloneEnabled('org_a')).toBe(false);
});

test('the clone report per org: the override wins over the flag either way, and is patchable', () => {
  __setConfigValueForTest(K.COMPLETE_PIPELINED, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { completePipelinedClone: true }, org_b: { completePipelinedClone: false },
    org_c: { completePipelinedClone: true, completePipelined: false } });
  expect(completePipelinedCloneEnabled('org_a')).toBe(true);
  expect(completePipelinedCloneEnabled('org_b')).toBe(false);
  expect(completePipelinedCloneEnabled('org_c')).toBe(false);   // its one-trip report is off
  expect(completePipelinedCloneEnabled('org_d')).toBe(false);
  __setConfigValueForTest(K.COMPLETE_PIPELINED_CLONE, true);
  expect(completePipelinedCloneEnabled('org_b')).toBe(false);
  expect(completePipelinedCloneEnabled('org_d')).toBe(true);
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('completePipelinedClone')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { completePipelinedClone: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { completePipelinedClone: 'yes' } })).toContain('completePipelinedClone must be a boolean');
});

test('only the noted command\'s completion takes the entry, once', () => {
  noteBoot('sbx_a', 'org_a', 'cmd_1');
  expect(takeBoot('sbx_a', 'cmd_other')).toBeUndefined();  // another command's report: not tried, entry kept
  expect(__bootHintCount()).toBe(1);
  expect(takeBoot('sbx_a', 'cmd_1')).toBe('org_a');
  expect(__bootHintCount()).toBe(0);                       // taken: a duplicate finds nothing
  expect(takeBoot('sbx_a', 'cmd_1')).toBeUndefined();
});

test('entries age out, and past the cap the oldest go first', () => {
  const t0 = 1_000_000;
  noteBoot('sbx_a', 'org_a', 'cmd_1', t0);
  expect(takeBoot('sbx_a', 'cmd_1', t0 + BOOT_ORG_TTL_MS + 1)).toBeUndefined();
  expect(__bootHintCount()).toBe(0);
  noteBoot(null, 'org_a', 'cmd_x', t0);
  noteBoot('sbx_c', undefined, 'cmd_x', t0);
  expect(__bootHintCount()).toBe(0);
  for (let i = 0; i <= BOOT_ORG_MAX; i++) noteBoot(`sbx_${i}`, 'org_x', `cmd_${i}`, t0);
  expect(__bootHintCount()).toBe(BOOT_ORG_MAX);
  expect(__peekBoot('sbx_0')).toBeUndefined();
  expect(__peekBoot(`sbx_${BOOT_ORG_MAX}`)?.commandId).toBe(`cmd_${BOOT_ORG_MAX}`);
});
