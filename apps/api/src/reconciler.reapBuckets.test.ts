// The purge reaps each object out of the bucket its row says it was written to.
//
// archive_s3_bucket / backup_s3_bucket / snap_refs_bucket were write-only: the
// reaper deleted every key against PT_S3_BUCKET. With one bucket that was the
// same thing. With a second region it is a DELETE against the wrong bucket —
// which S3 answers with success (no such key, nothing to do) — and a US archive
// that leaks forever. These tests pin the grouping and the two rules that make
// it safe: a null bucket means "this control plane's own bucket" (rows older
// than the columns), and a bucket we hold no credentials for is left alone,
// never deleted "against" another bucket.

import { test, expect, describe } from 'bun:test';
import { groupS3RefsByBucket } from './reconciler';

describe('groupS3RefsByBucket', () => {
  test('keys are grouped by the bucket their row named', () => {
    const g = groupS3RefsByBucket([
      { key: 'prod/archives/a.tar.zst', bucket: 'platinum-production' },
      { key: 'prod/archives/b.tar.zst', bucket: 'platinum-prod-us' },
      { key: 'prod/vms/sbx_1/rootfs.json', bucket: 'platinum-prod-us' },
    ], 'platinum-production');
    expect([...g.keys()].sort()).toEqual(['platinum-prod-us', 'platinum-production']);
    expect(g.get('platinum-production')).toEqual(['prod/archives/a.tar.zst']);
    expect(g.get('platinum-prod-us')).toEqual(['prod/archives/b.tar.zst', 'prod/vms/sbx_1/rootfs.json']);
  });

  test('identical keys in different buckets are distinct objects, including the legacy own-bucket default', () => {
    const key = `test/${crypto.randomUUID()}/backups/sandbox.tar.zst`;
    const g = groupS3RefsByBucket([
      { key, bucket: null },
      { key, bucket: 'peer' },
      { key, bucket: 'unconfigured' },
    ], 'own');
    expect([...g.entries()]).toEqual([
      ['own', [key]],
      ['peer', [key]],
      ['unconfigured', [key]],
    ]);
  });

  test('a row with no bucket (written before the columns existed) means this control plane\'s own bucket', () => {
    const g = groupS3RefsByBucket([{ key: 'prod/backups/old.tar.zst', bucket: null }], 'platinum-production');
    expect(g.get('platinum-production')).toEqual(['prod/backups/old.tar.zst']);
  });

  test('with no own bucket configured, bucket-less rows are dropped rather than sent anywhere', () => {
    const g = groupS3RefsByBucket([
      { key: 'x', bucket: null },
      { key: 'y', bucket: 'platinum-prod-us' },
    ], null);
    expect([...g.keys()]).toEqual(['platinum-prod-us']);
  });

  test('order within a bucket is preserved', () => {
    const g = groupS3RefsByBucket([
      { key: 'c', bucket: 'b' }, { key: 'a', bucket: 'b' }, { key: 'b', bucket: 'b' },
    ], 'b');
    expect(g.get('b')).toEqual(['c', 'a', 'b']);
  });
});
