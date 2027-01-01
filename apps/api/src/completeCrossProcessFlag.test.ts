// hosts.complete_cross_process (bootOrgHint.ts peer hints, dbWake.ts pt_boot_hint and peerEventNotifyText): who it
// reaches, and the boot hints it hands between the control-plane processes of a region.
//
// Run: cd apps/api && bun test ./src/completeCrossProcessFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, completeCrossProcessEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';
import {
  __peekBoot, __resetBootOrgHints, noteBoot, noteBootCommand, notePeerBootHint, setBootHintPeerHook, takeBootHint, type PeerBootHint,
} from './bootOrgHint';

afterEach(() => {
  __setConfigValueForTest(K.COMPLETE_CROSS_PROCESS, undefined);
  __setConfigValueForTest(K.COMPLETE_PIPELINED, undefined);
  __setConfigValueForTest(K.CREATE_GATE_BATCH, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  setBootHintPeerHook(null);
  __resetBootOrgHints();
});

test('off by default, for every org', () => {
  expect(REGISTRY[K.COMPLETE_CROSS_PROCESS]?.default).toBe(false);
  __setConfigValueForTest(K.COMPLETE_PIPELINED, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_gb: { createGateBatch: true } });
  expect(completeCrossProcessEnabled('org_gb')).toBe(false);
  expect(completeCrossProcessEnabled('org_x')).toBe(false);
  expect(completeCrossProcessEnabled(null)).toBe(false);
});

test('the flag on reaches only orgs that batch their create gates and pipeline their completions', () => {
  __setConfigValueForTest(K.COMPLETE_PIPELINED, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_gb: { createGateBatch: true }, org_gb_nopipe: { createGateBatch: true, completePipelined: false } });
  __setConfigValueForTest(K.COMPLETE_CROSS_PROCESS, true);
  expect(completeCrossProcessEnabled('org_gb')).toBe(true);
  expect(completeCrossProcessEnabled('org_gb_nopipe')).toBe(false);
  expect(completeCrossProcessEnabled('org_other')).toBe(false);
});

test('the org override opts one batching org in while the flag is off, and one out while it is on; never another org', () => {
  __setConfigValueForTest(K.COMPLETE_PIPELINED, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, {
    org_in: { createGateBatch: true, completeCrossProcess: true },
    org_out: { createGateBatch: true, completeCrossProcess: false },
    org_nogb: { completeCrossProcess: true },
  });
  expect([completeCrossProcessEnabled('org_in'), completeCrossProcessEnabled('org_out'), completeCrossProcessEnabled('org_nogb')]).toEqual([true, false, false]);
  __setConfigValueForTest(K.COMPLETE_CROSS_PROCESS, true);
  expect([completeCrossProcessEnabled('org_in'), completeCrossProcessEnabled('org_out'), completeCrossProcessEnabled('org_nogb')]).toEqual([true, false, false]);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('completeCrossProcess')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { completeCrossProcess: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { completeCrossProcess: 'yes' } })).toContain('completeCrossProcess must be a boolean');
});

const SBX = 'sbx_01TESTPEERHINT000000000001';
const CMD = 'cmd_01TESTPEERHINT000000000001';
const ORG = 'org_01TESTPEERHINT000000000001';

test('a boot noted here is handed to the hook once its command is known; a hot resume is not', () => {
  const got: PeerBootHint[] = [];
  setBootHintPeerHook((h) => got.push(h));
  noteBoot(SBX, ORG);
  expect(got).toEqual([]);                         // no command yet
  noteBootCommand(SBX, 'sandbox.create', CMD);
  expect(got).toEqual([{ sandboxId: SBX, orgId: ORG, commandId: CMD, op: 'sandbox.create' }]);
  noteBoot('sbx_01TESTPEERHINT000000000002', ORG, null, Date.now(), true);
  noteBootCommand('sbx_01TESTPEERHINT000000000002', 'sandbox.start', 'cmd_01TESTPEERHINT000000000002');
  expect(got.length).toBe(1);
  noteBootCommand('sbx_01TESTPEERHINT000000000003', 'sandbox.create', 'cmd_01TESTPEERHINT000000000003'); // no route noted it
  expect(got.length).toBe(1);
});

test('a peer hint is taken by its command\'s completion, once, and says it came from a peer', () => {
  expect(notePeerBootHint({ sandboxId: SBX, orgId: ORG, commandId: CMD, op: 'sandbox.restore_clone' })).toBe(true);
  expect(takeBootHint(SBX, 'cmd_01OTHER0000000000000000001')).toBeUndefined();
  expect(takeBootHint(SBX, CMD)).toEqual({ orgId: ORG, op: 'sandbox.restore_clone', peer: true });
  expect(takeBootHint(SBX, CMD)).toBeUndefined();
});

test('this process\'s own entry wins over a peer\'s; a malformed or unknown-op hint is refused; a peer entry takes no local command', () => {
  noteBoot(SBX, ORG);
  noteBootCommand(SBX, 'sandbox.create', CMD);
  expect(notePeerBootHint({ sandboxId: SBX, orgId: 'org_01SOMEONEELSE00000000000001', commandId: 'cmd_01X00000000000000000000001', op: 'sandbox.create' })).toBe(false);
  expect(__peekBoot(SBX)).toMatchObject({ orgId: ORG, commandId: CMD });
  for (const bad of [null, 'x', {}, { sandboxId: 'nope', orgId: ORG, commandId: CMD, op: 'sandbox.create' },
    { sandboxId: 'sbx_01TESTPEERHINT000000000009', orgId: ORG, commandId: CMD, op: 'sandbox.delete' },
    { sandboxId: 'sbx_01TESTPEERHINT000000000009', orgId: 7, commandId: CMD, op: 'sandbox.create' }]) {
    expect(notePeerBootHint(bad)).toBe(false);
  }
  const P = 'sbx_01TESTPEERHINT000000000004';
  expect(notePeerBootHint({ sandboxId: P, orgId: ORG, commandId: 'cmd_01TESTPEERHINT000000000004', op: 'sandbox.create' })).toBe(true);
  const handed: PeerBootHint[] = [];
  setBootHintPeerHook((h) => handed.push(h));
  noteBootCommand(P, 'sandbox.create', 'cmd_01LOCAL00000000000000000001');
  expect(__peekBoot(P)).toMatchObject({ commandId: 'cmd_01TESTPEERHINT000000000004', peer: true });
  expect(handed).toEqual([]);                      // a peer's entry is never handed on
});

test('a peer entry goes when its command completes elsewhere (its cmd event); this process\'s own entry does not', async () => {
  const { forgetPeerBootHintByCommand, __peerByCommandCount } = await import('./bootOrgHint');
  expect(notePeerBootHint({ sandboxId: 'sbx_01TESTPEERHINT000000000005', orgId: ORG, commandId: 'cmd_01TESTPEERHINT000000000005', op: 'sandbox.create' })).toBe(true);
  expect(__peerByCommandCount()).toBe(1);
  expect(forgetPeerBootHintByCommand('cmd_01TESTPEERHINT000000000005')).toBe(true);
  expect(__peekBoot('sbx_01TESTPEERHINT000000000005')).toBeUndefined();
  expect(__peerByCommandCount()).toBe(0);
  expect(forgetPeerBootHintByCommand('cmd_01TESTPEERHINT000000000005')).toBe(false);
  noteBoot(SBX, ORG);
  noteBootCommand(SBX, 'sandbox.create', CMD);
  expect(forgetPeerBootHintByCommand(CMD)).toBe(false);          // own entries are this process's, not a peer's
  expect(__peekBoot(SBX)).toMatchObject({ commandId: CMD });
  // A peer entry replaced by this process's own, or taken by its completion: the index forgets it too.
  expect(notePeerBootHint({ sandboxId: 'sbx_01TESTPEERHINT000000000006', orgId: ORG, commandId: 'cmd_01TESTPEERHINT000000000006', op: 'sandbox.create' })).toBe(true);
  noteBoot('sbx_01TESTPEERHINT000000000006', ORG);
  expect(__peerByCommandCount()).toBe(0);
  expect(notePeerBootHint({ sandboxId: 'sbx_01TESTPEERHINT000000000007', orgId: ORG, commandId: 'cmd_01TESTPEERHINT000000000007', op: 'sandbox.create' })).toBe(true);
  expect(takeBootHint('sbx_01TESTPEERHINT000000000007', 'cmd_01TESTPEERHINT000000000007')?.peer).toBe(true);
  expect(__peerByCommandCount()).toBe(0);
});
