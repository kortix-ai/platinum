// flags.snapshot_route_fast (api/sandboxes.ts POST /:id/snapshot): off by default, per org through
// limits.org_overrides[org].snapshotRouteFast; and the in-process note (snapshotRecorded.ts) the route reads to
// skip inserting a row its completion already committed.
//
// Run: cd apps/api && bun test ./src/snapshotRouteFastFlag.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, configValidationError, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY, snapshotRouteFastEnabled } from './config';
import { expectSnapshotRecord, noteSnapshotRecorded, takeSnapshotRecorded, SNAPSHOT_RECORD_MAX, SNAPSHOT_RECORD_TTL_MS, __resetSnapshotRecords, __snapshotRecordCount } from './snapshotRecorded';

afterEach(() => {
  __setConfigValueForTest(K.SNAPSHOT_ROUTE_FAST, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __resetSnapshotRecords();
});

test('off by default, for every org; the flag turns it on; an org override wins either way', () => {
  expect(REGISTRY[K.SNAPSHOT_ROUTE_FAST]?.default).toBe(false);
  expect(snapshotRouteFastEnabled('org_a')).toBe(false);
  expect(snapshotRouteFastEnabled(undefined)).toBe(false);
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { snapshotRouteFast: true }, org_b: { snapshotRouteFast: false } });
  expect(snapshotRouteFastEnabled('org_a')).toBe(true);
  expect(snapshotRouteFastEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.SNAPSHOT_ROUTE_FAST, true);
  expect(snapshotRouteFastEnabled('org_b')).toBe(false);
  expect(snapshotRouteFastEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('snapshotRouteFast')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { snapshotRouteFast: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { snapshotRouteFast: 'yes' } })).toContain('snapshotRouteFast must be a boolean');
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
