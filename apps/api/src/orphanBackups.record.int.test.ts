// recordOrphanBackup: the scan's one write. Until 2026-12-11 it bound the object's LastModified (a JS Date) straight
// into drizzle's sql``; drizzle's driver turns off postgres.js's timestamp serializer, so the Date reached the wire
// unencoded ("The "string" argument must be of type string ... Received an instance of Date") and every scan that
// found an orphan failed once the text[] fix (#4460) let it get that far.
import { afterAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { recordOrphanBackup } from './orphanBackups';

const pg = intPg(2);
const keys: string[] = [];
let seq = 0;
const orphan = (modifiedAt: Date | null) => {
  const sandboxId = `sbx_RECORDORPHAN${process.pid}${Date.now().toString(36).toUpperCase()}${seq++}`;
  const key = `test/backups/${sandboxId}.tar.zst`;
  keys.push(key);
  return { key, sandboxId, sizeBytes: 4096, modifiedAt };
};

afterAll(async () => {
  if (DB_READY) for (const k of keys) await pg`DELETE FROM orphan_backups WHERE s3_key = ${k}`;
  await pg.end();
});

describe('recordOrphanBackup', () => {
  dbTest('an object with a LastModified is recorded once, its time kept; a second sighting only moves last_seen_at', async () => {
    const at = new Date('2026-11-01T10:20:30.000Z');
    const o = orphan(at);
    expect(await recordOrphanBackup(o, 'bucket-x', null)).toBe(true);
    expect(await recordOrphanBackup({ ...o, sizeBytes: 8192 }, 'bucket-x', null)).toBe(false);
    const [row] = await pg`SELECT bucket, size_bytes, object_modified_at FROM orphan_backups WHERE s3_key = ${o.key}`;
    expect(row.bucket).toBe('bucket-x');
    expect(Number(row.size_bytes)).toBe(8192);
    expect(new Date(row.object_modified_at).toISOString()).toBe(at.toISOString());
  });

  dbTest('an object with no LastModified is recorded with a null time', async () => {
    const o = orphan(null);
    expect(await recordOrphanBackup(o, null, null)).toBe(true);
    const [row] = await pg`SELECT object_modified_at FROM orphan_backups WHERE s3_key = ${o.key}`;
    expect(row.object_modified_at).toBeNull();
  });
});
