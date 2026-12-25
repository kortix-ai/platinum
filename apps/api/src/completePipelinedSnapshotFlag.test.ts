// hosts.complete_pipelined_snapshot (api/hosts.ts completeSnapshotInOneTrip): off by default, per org through
// limits.org_overrides[org].completePipelinedSnapshot, and only for a snapshot command POST /:id/snapshot noted
// (snapshotCaptureHint.ts), whose note its completion takes once.
//
// Run: cd apps/api && bun test ./src/completePipelinedSnapshotFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, completePipelinedSnapshotEnabled, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';
import { noteSnapshotCapture, takeSnapshotCapture, SNAPSHOT_HINT_MAX, SNAPSHOT_HINT_TTL_MS, __resetSnapshotHints, __snapshotHintCount } from './snapshotCaptureHint';
import { expectSnapshotRecord, noteSnapshotRecorded, takeSnapshotRecorded, SNAPSHOT_RECORD_MAX, SNAPSHOT_RECORD_TTL_MS, __resetSnapshotRecords, __snapshotRecordCount } from './snapshotRecorded';

afterEach(() => {
  __setConfigValueForTest(K.COMPLETE_PIPELINED_SNAPSHOT, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __resetSnapshotHints();
  __resetSnapshotRecords();
});

const hint = (n = 1) => ({ sandboxId: `sbx_${n}`, snapshotId: `snap_${n}`, hostId: 'host_a', orgId: 'org_a', kind: 'user' as const, durable: false });

test('off by default, for every org; the flag turns it on; an org override wins either way', () => {
  expect(REGISTRY[K.COMPLETE_PIPELINED_SNAPSHOT]?.default).toBe(false);
  expect(completePipelinedSnapshotEnabled('org_a')).toBe(false);
  expect(completePipelinedSnapshotEnabled(null)).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { completePipelinedSnapshot: true }, org_b: { completePipelinedSnapshot: false } });
  expect(completePipelinedSnapshotEnabled('org_a')).toBe(true);
  expect(completePipelinedSnapshotEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.COMPLETE_PIPELINED_SNAPSHOT, true);
  expect(completePipelinedSnapshotEnabled('org_b')).toBe(false);
  expect(completePipelinedSnapshotEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('completePipelinedSnapshot')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { completePipelinedSnapshot: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { completePipelinedSnapshot: 1 } })).toContain('completePipelinedSnapshot must be a boolean');
});

test('a noted command is taken once, by its own id; an incomplete note is not kept', () => {
  noteSnapshotCapture('cmd_1', hint(1));
  expect(takeSnapshotCapture('cmd_2')).toBeUndefined();
  expect(takeSnapshotCapture('cmd_1')).toEqual(hint(1));
  expect(takeSnapshotCapture('cmd_1')).toBeUndefined();
  noteSnapshotCapture('cmd_3', { ...hint(3), hostId: '' });
  noteSnapshotCapture(null, hint(4));
  expect(__snapshotHintCount()).toBe(0);
});

test('a note expires, an expired note is dropped by the next one, and the oldest go first past the cap', () => {
  noteSnapshotCapture('cmd_old', hint(1), 0);
  expect(takeSnapshotCapture('cmd_old', SNAPSHOT_HINT_TTL_MS + 1)).toBeUndefined();
  // A note never taken (its report went to another control plane) does not wait for the cap.
  noteSnapshotCapture('cmd_elsewhere', hint(2), 0);
  noteSnapshotCapture('cmd_young', hint(3), 10);
  noteSnapshotCapture('cmd_new', hint(4), SNAPSHOT_HINT_TTL_MS + 5);
  expect(__snapshotHintCount()).toBe(2);
  expect(takeSnapshotCapture('cmd_young', SNAPSHOT_HINT_TTL_MS + 6)).toEqual(hint(3));
  __resetSnapshotHints();
  for (let i = 0; i < SNAPSHOT_HINT_MAX + 3; i++) noteSnapshotCapture(`cmd_${i}`, hint(i));
  expect(__snapshotHintCount()).toBe(SNAPSHOT_HINT_MAX);
  expect(takeSnapshotCapture('cmd_0')).toBeUndefined();
  expect(takeSnapshotCapture(`cmd_${SNAPSHOT_HINT_MAX + 2}`)).toEqual(hint(SNAPSHOT_HINT_MAX + 2));
});

test('a completion notes its row only for a route waiting in this process, which takes it once', () => {
  noteSnapshotRecorded('cmd_nobody');
  expect(__snapshotRecordCount()).toBe(0);
  expectSnapshotRecord('cmd_a');
  expect(takeSnapshotRecorded('cmd_a')).toBe(false);      // nothing recorded: the route inserts
  expectSnapshotRecord('cmd_b');
  noteSnapshotRecorded('cmd_b');
  expect(takeSnapshotRecorded('cmd_b')).toBe(true);
  expect(takeSnapshotRecorded('cmd_b')).toBe(false);
  expectSnapshotRecord('cmd_c', 0);
  noteSnapshotRecorded('cmd_c', SNAPSHOT_RECORD_TTL_MS + 1); // the route gave up long ago
  expect(takeSnapshotRecorded('cmd_c')).toBe(false);
  // An entry its route never took (a crash of that request) is dropped by the next one once expired.
  __resetSnapshotRecords();
  expectSnapshotRecord('cmd_lost', 0);
  expectSnapshotRecord('cmd_next', SNAPSHOT_RECORD_TTL_MS + 1);
  expect(__snapshotRecordCount()).toBe(1);
  for (let i = 0; i < SNAPSHOT_RECORD_MAX + 2; i++) expectSnapshotRecord(`cmd_${i}`);
  expect(__snapshotRecordCount()).toBe(SNAPSHOT_RECORD_MAX);
});
