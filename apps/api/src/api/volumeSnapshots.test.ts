import { expect, test } from 'bun:test';

// These are intentional source-level regression guards for the two promises
// that are easy to accidentally erase during a route refactor: never snapshot
// an active rw mount, and never expose an incomplete S3 copy as restorable.
const source = await Bun.file(new URL('./volumes.ts', import.meta.url)).text();

test('Shared Volume snapshots quiesce rw attachments and write their manifest last', () => {
  expect(source).toContain("AND (${operation !== 'create'} OR mode = 'rw')");
  expect(source).toContain("operation === 'create' ? 'rw_attached' : 'attached'");
  expect(source).toContain("state: 'creating'");
  expect(source).toContain("state: 'ready'");
  expect(source).toContain('store.createSnapshotGeneration(snapshotId, guard)');
});

test('Local Volume snapshots use bounded offline host capture', () => {
  expect(source).toContain("'volume.local_snapshot'");
  expect(source).toContain("'volume.local_restore'");
  expect(source).toContain('local_snapshot_detach_required');
});

test('direct upload presigns stay disabled until their quota and snapshot barriers can be enforced', () => {
  expect(source).toContain('shared_presign_upload_disabled');
  expect(source).toContain('direct shared uploads require a valid Content-Length');
});

test('direct writes use expiring DB leases without holding a transaction across S3 I/O', () => {
  expect(source).toContain('tx.insert(volumeWriteLeases)');
  expect(source).toContain('expiresAt: new Date(Date.now() + leaseMs)');
  expect(source).toContain('return await fn(guard);');
  const helper = source.slice(source.indexOf('async function withSharedWriteLease'), source.indexOf('async function recordSharedUsage'));
  expect(helper.indexOf('return await fn(guard);')).toBeGreaterThan(helper.lastIndexOf('const guard'));
  expect(helper).toContain('db.delete(volumeWriteLeases)');
  expect(helper).toContain('if (active.length) throw new SharedVolumeWriteBusyError()');
  expect(helper.indexOf('if (active.length)')).toBeLessThan(helper.indexOf('tx.insert(volumeWriteLeases)'));
  expect(helper).toContain('sqlExpr`${volumeWriteLeases.expiresAt} > NOW()`');
  expect(helper).toContain('if (!owned) throw new SharedVolumeWriteLeaseLostError()');
});

test('direct uploads stage before replacing the live object', () => {
  expect(source).toContain('shared.store.putStaged(uploadId');
  expect(source).toContain('if (actual !== contentLength)');
  expect(source).toContain('shared.store.commitStaged(uploadId, path, guard)');
  expect(source).toContain('shared.store.discardStaged(uploadId)');
  expect(source.indexOf('putStaged(uploadId')).toBeLessThan(source.indexOf('commitStaged(uploadId'));
});
