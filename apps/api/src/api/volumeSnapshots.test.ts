import { expect, test } from 'bun:test';

// These are intentional source-level regression guards for the two promises
// that are easy to accidentally erase during a route refactor: never snapshot
// an active rw mount, and never expose an incomplete S3 copy as restorable.
const source = await Bun.file(new URL('./volumes.ts', import.meta.url)).text();

test('Shared Volume snapshots quiesce rw attachments and write their manifest last', () => {
  expect(source).toContain("AND mode = 'rw'");
  expect(source).toContain("state: 'creating'");
  expect(source).toContain("state: 'ready'");
  expect(source).toContain('createSnapshotGeneration(snapshotId)');
});

test('Local Volume snapshots fail closed until the host has offline capture support', () => {
  expect(source).toContain('local_snapshot_offline_capture_required');
  expect(source).not.toContain("op: 'volume.snapshot'");
});

test('direct upload presigns stay disabled until their quota and snapshot barriers can be enforced', () => {
  expect(source).toContain('shared_presign_upload_disabled');
  expect(source).toContain('direct shared uploads require a valid Content-Length');
});

test('direct writes use expiring DB leases without holding a transaction across S3 I/O', () => {
  expect(source).toContain('tx.insert(volumeWriteLeases)');
  expect(source).toContain('expiresAt: new Date(Date.now() + leaseMs)');
  expect(source).toContain('return await fn();');
  const helper = source.slice(source.indexOf('async function withSharedWriteLease'), source.indexOf('async function recordSharedUsage'));
  expect(helper.indexOf('return await fn();')).toBeGreaterThan(helper.lastIndexOf('db.transaction'));
  expect(helper).toContain('db.delete(volumeWriteLeases)');
  expect(helper).toContain('if (active.length) throw new SharedVolumeWriteBusyError()');
  expect(helper.indexOf('if (active.length)')).toBeLessThan(helper.indexOf('tx.insert(volumeWriteLeases)'));
});
