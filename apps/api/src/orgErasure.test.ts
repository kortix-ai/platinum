// orgErasure.ts without a database: the key layout it deletes under, the
// switch's fail-closed read, the CAS trash gate it turns on, and the metadata
// keys it keeps.
import { expect, test, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { K, __setConfigValueForTest } from './config';
import { trashPurgeOn } from './casGC';
import {
  safeIdForPrefix, sandboxVmsPrefixes, orgVolumePrefix, templateDirPrefix, orgErasureMode,
  __setOrgErasureStoreForTest, PLATFORM_METADATA_KEYS, ERASURE_GRACE_DAYS, ERASURE_DEADLINE_DAYS,
} from './orgErasure';

afterEach(() => {
  __setConfigValueForTest(K.ORG_ERASURE, undefined);
  __setOrgErasureStoreForTest(undefined);
});

test('the return window and the deadline are the contract\'s numbers, not knobs', () => {
  expect(ERASURE_GRACE_DAYS).toBe(30);
  expect(ERASURE_DEADLINE_DAYS).toBe(90);
});

test('an id that could name a parent directory never becomes a prefix', () => {
  for (const bad of ['', '..', 'a/b', 'org_x/..', 'abc', 'org.x.y', ' org_123456', null, undefined, 42]) {
    expect(safeIdForPrefix(bad)).toBe(false);
  }
  expect(orgVolumePrefix('a/b', 'prod')).toBeNull();
  expect(orgVolumePrefix('', 'prod')).toBeNull();
  expect(templateDirPrefix('..', 'prod')).toBeNull();
  expect(sandboxVmsPrefixes('../x', ['prod/vms/../x/rootfs.manifest'], 'prod')).toEqual([]);
});

test('prefixes end in the id they were built for', () => {
  expect(orgVolumePrefix('org_01KVE121TX', 'prod')).toBe('prod/vol/org_01KVE121TX/');
  expect(orgVolumePrefix('org_01KVE121TX', '')).toBe('vol/org_01KVE121TX/');
  expect(templateDirPrefix('tpl_01ABCDEF', 'prod')).toBe('prod/templates/tpl_01ABCDEF/');
  // The CP's own prefix, plus wherever the host actually wrote (another PT_S3_PREFIX).
  expect(sandboxVmsPrefixes('sbx_01ABCDEF', ['dev/vms/sbx_01ABCDEF/generations/1-aa/rootfs.manifest', null], 'prod').sort())
    .toEqual(['dev/vms/sbx_01ABCDEF/', 'prod/vms/sbx_01ABCDEF/']);
  // A key that merely contains the id elsewhere does not widen the set.
  expect(sandboxVmsPrefixes('sbx_01ABCDEF', ['prod/xvms/sbx_01ABCDEF/a'], 'prod')).toEqual(['prod/vms/sbx_01ABCDEF/']);
});

test('the switch is off by default and refuses anything but off, dry_run and on', () => {
  expect(orgErasureMode()).toBe('off');
  __setConfigValueForTest(K.ORG_ERASURE, 'dry_run');
  expect(orgErasureMode()).toBe('dry_run');
  __setConfigValueForTest(K.ORG_ERASURE, 'on');
  expect(orgErasureMode()).toBe('on');
  // The registry refuses any other value (the leak reapers' 'apply' included).
  expect(() => __setConfigValueForTest(K.ORG_ERASURE, 'apply')).toThrow(/off \| dry_run \| on/);
});

test('the CAS chunks-trash purge runs while the erasure is on, not in dry_run or off', () => {
  expect(trashPurgeOn(false, 'off')).toBe(false);
  expect(trashPurgeOn(false, 'dry_run')).toBe(false);
  expect(trashPurgeOn(false, 'on')).toBe(true);
  expect(trashPurgeOn(true, 'off')).toBe(true);
});

test('the metadata keys it keeps are the ones auth/index.ts reserves for the platform', () => {
  const src = readFileSync(join(import.meta.dir, 'auth', 'index.ts'), 'utf8');
  const m = /const RESERVED_ORG_METADATA_KEYS = \[([^\]]+)\]/.exec(src);
  expect(m).not.toBeNull();
  const reserved = m![1].split(',').map((x) => x.trim().replace(/^'|'$/g, '')).filter(Boolean);
  expect(([...PLATFORM_METADATA_KEYS] as string[]).sort()).toEqual(reserved.sort());
});
