// What the volume S3 API keeps about an object beyond its bytes: the
// Content-Type and other headers it was written with, its x-amz-meta-* user
// metadata, and the flexible checksum it was verified against (volume_s3_objects).
//
// A row describes the file only at the version it was written as (a block
// file's version, a shared file's fingerprint). A file changed any other way,
// through a mount or the files API, no longer matches its row, and reads then
// answer as for a file with no row (a Content-Type from the key's extension,
// no metadata, no checksum); the next S3 write replaces the row.
//
// Every S3 write leaves a row, metadata or not: the row is what makes the file
// an S3 object, and lifecycle expires only S3 objects, by when S3 wrote them
// (updated_at), never a file a mount or the files API wrote, whatever its mtime.
//
// Bounded: a delete through S3 deletes the row; deleting the volume deletes
// its rows (forgetVolumeObjects); and the region leader's GC (api/volumeS3.ts
// gcS3Objects) removes, a bounded batch a run, rows of deleted volumes and rows
// whose file is gone or changed outside S3.
import { mappedName } from './s3MappedKeys';
import { notInArray, or, and, asc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeS3Objects, volumes } from '../db/schema';
import type { ChecksumAlgo } from '../s3Checksum';

/** The headers an object keeps from its write and answers on every read, besides Content-Type. */
export const STORED_HEADERS = ['cache-control', 'content-disposition', 'content-encoding', 'content-language', 'expires'] as const;
/** S3's own bound on an object's user metadata (names and values, x-amz-meta- left out). */
export const USER_META_MAX_BYTES = 2048;

export type S3Checksum = { algo: ChecksumAlgo; value: string; type: 'FULL_OBJECT' | 'COMPOSITE' };
export type S3ObjectMeta = { contentType: string | null; headers: Record<string, string>; checksum: S3Checksum | null };

/** A write's headers outgrew S3's bounds. */
export class MetadataTooLarge extends Error {}

/**
 * What a write's request headers say the object is: its Content-Type, the
 * headers it keeps, and its user metadata. `aws-chunked` is the body's
 * framing (sigv4.ts unframes it), never the object's encoding. Pure.
 */
export function metaFromRequest(h: Headers): { contentType: string | null; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  let userBytes = 0;
  for (const [k, v] of h) {
    if (k.startsWith('x-amz-meta-')) {
      headers[k] = v;
      userBytes += Buffer.byteLength(k.slice('x-amz-meta-'.length)) + Buffer.byteLength(v);
    }
  }
  if (userBytes > USER_META_MAX_BYTES) throw new MetadataTooLarge(`Your metadata headers exceed the maximum allowed metadata size (${USER_META_MAX_BYTES} bytes)`);
  for (const k of STORED_HEADERS) {
    let v = h.get(k);
    if (v === null) continue;
    if (k === 'content-encoding') v = v.split(',').map((s) => s.trim()).filter((s) => s && s.toLowerCase() !== 'aws-chunked').join(', ');
    if (v) headers[k] = v;
  }
  const ct = h.get('content-type')?.trim();
  return { contentType: ct || null, headers };
}

const rowMeta = (r: typeof volumeS3Objects.$inferSelect): S3ObjectMeta => ({
  contentType: r.contentType,
  headers: (r.headers ?? {}) as Record<string, string>,
  checksum: r.checksumAlgo && r.checksum ? { algo: r.checksumAlgo as ChecksumAlgo, value: r.checksum, type: /-\d+$/.test(r.checksum) ? 'COMPOSITE' : 'FULL_OBJECT' } : null,
});

/** The path's record, and the file version it describes; null when there is none. */
export async function objectRecord(volumeId: string, path: string): Promise<{ version: string; meta: S3ObjectMeta } | null> {
  const [r] = await db.select().from(volumeS3Objects).where(and(eq(volumeS3Objects.volumeId, volumeId), eq(volumeS3Objects.path, path))).limit(1);
  return r ? { version: r.version, meta: rowMeta(r) } : null;
}

/** The object's record when it describes the file at `version`; null otherwise. */
export async function objectMeta(volumeId: string, path: string, version: string): Promise<S3ObjectMeta | null> {
  const r = await objectRecord(volumeId, path);
  return r && r.version === version ? r.meta : null;
}

/** Record what an object was written as, at the version the write made, and when (now). */
export async function recordObject(volumeId: string, path: string, version: string, m: S3ObjectMeta): Promise<void> {
  const row = {
    volumeId, path, version, contentType: m.contentType, headers: Object.keys(m.headers).length ? m.headers : null,
    checksumAlgo: m.checksum?.algo ?? null, checksum: m.checksum?.value ?? null, updatedAt: new Date(), origin: null,
  };
  await db.insert(volumeS3Objects).values(row).onConflictDoUpdate({
    target: [volumeS3Objects.volumeId, volumeS3Objects.path],
    set: { version: row.version, contentType: row.contentType, headers: row.headers, checksumAlgo: row.checksumAlgo, checksum: row.checksum, updatedAt: row.updatedAt, origin: null },
  });
}

/** The origin of a record a bucket import wrote (vol/source). */
export const IMPORT_ORIGIN = 'import';

/**
 * Record objects a bucket import wrote (vol/source), marked IMPORT_ORIGIN:
 * they answer S3 reads with their headers, but lifecycle never expires them
 * (it expires only what the S3 API wrote). with the Content-Type and
 * Content-Disposition they had at the source, at the version each write made.
 * A record S3 wrote at or after `since` (when the import's write began) is
 * newer than the import's file and is kept.
 */
export async function recordImported(volumeId: string, rows: Array<{ path: string; version: string; contentType: string | null; contentDisposition: string | null }>, since: Date): Promise<void> {
  if (!rows.length) return;
  const now = new Date();
  const values = rows.map((r) => ({
    volumeId, path: r.path, version: r.version, contentType: r.contentType,
    headers: r.contentDisposition ? { 'content-disposition': r.contentDisposition } : null,
    checksumAlgo: null, checksum: null, updatedAt: now, origin: IMPORT_ORIGIN,
  }));
  await db.insert(volumeS3Objects).values(values).onConflictDoUpdate({
    target: [volumeS3Objects.volumeId, volumeS3Objects.path],
    set: { version: sql`excluded.version`, contentType: sql`excluded.content_type`, headers: sql`excluded.headers`, checksumAlgo: sql`excluded.checksum_algo`, checksum: sql`excluded.checksum`, updatedAt: sql`excluded.updated_at`, origin: sql`excluded.origin` },
    setWhere: lt(volumeS3Objects.updatedAt, since),
  });
}

/** Drop the records of deleted keys. */
export async function forgetObjects(volumeId: string, paths: string[]): Promise<void> {
  if (!paths.length) return;
  await db.delete(volumeS3Objects).where(and(eq(volumeS3Objects.volumeId, volumeId), inArray(volumeS3Objects.path, paths)));
}

/**
 * Drop the records of keys deleted at the times given, in one statement. A
 * record written after its key's delete (an S3 write of the key since) is
 * kept: it describes the new file.
 */
export async function forgetDeleted(volumeId: string, deleted: Array<{ path: string; deletedAt: Date }>): Promise<void> {
  if (!deleted.length) return;
  const rows = sql.join(deleted.map((d) => sql`(${d.path}::text, ${d.deletedAt.toISOString()}::timestamptz)`), sql`, `);
  await db.execute(sql`DELETE FROM volume_s3_objects o USING (VALUES ${rows}) AS d(path, deleted_at)
    WHERE o.volume_id = ${volumeId} AND o.path = d.path AND o.updated_at <= d.deleted_at`);
}

/**
 * The S3 objects of a volume under `pathPrefix` (a path, "/tmp/") last written
 * by the S3 API (never an import's record) before `cutoff`, in path order after `afterPath`: what a lifecycle
 * rule may expire. A row whose file changed since is still listed; the sweep
 * checks the version before deleting.
 */
export async function objectsWrittenBefore(volumeId: string, pathPrefix: string, cutoff: Date, afterPath: string, limit: number, mapped: string[] = []): Promise<Array<{ path: string; version: string }>> {
  const path = volumeS3Objects.path;
  const ordinary = sql`left(${path}, length(${pathPrefix})) = ${pathPrefix}`;
  const backing = (key: string) => '/' + mappedName(key);
  const matching = mapped.filter(key => ('/' + key).startsWith(pathPrefix));
  return db.select({ path: volumeS3Objects.path, version: volumeS3Objects.version }).from(volumeS3Objects)
    .where(and(
      eq(volumeS3Objects.volumeId, volumeId), lt(volumeS3Objects.updatedAt, cutoff), gt(volumeS3Objects.path, afterPath),
      // Only what the S3 API wrote: an imported object is the bucket's copy, not an S3 write.
      isNull(volumeS3Objects.origin),
      mapped.length ? or(and(ordinary, notInArray(path, mapped.map(backing))), inArray(path, matching.map(backing))) : ordinary,
    ))
    .orderBy(asc(volumeS3Objects.path)).limit(limit);
}

/** Rows deleted a statement: a volume of many objects is cleared over several. */
export const FORGET_BATCH = 5000;

/** Delete up to `max` rows of a deleted volume, FORGET_BATCH a statement; how many. */
export async function forgetVolumeObjects(volumeId: string, max = 50_000): Promise<number> {
  let n = 0;
  while (n < max) {
    const want = Math.min(FORGET_BATCH, max - n);
    const r = await db.execute(sql`DELETE FROM volume_s3_objects WHERE ctid IN (
      SELECT ctid FROM volume_s3_objects WHERE volume_id = ${volumeId} LIMIT ${want})`);
    const k = Number((r as any).count ?? (r as any).rowCount ?? 0);
    n += k;
    if (k < want) break;
  }
  return n;
}

/** Delete up to `max` rows of volumes that are deleted (soft-deleted rows keep their FK), FORGET_BATCH a statement. */
export async function forgetDeletedVolumesObjects(max: number): Promise<number> {
  let n = 0;
  while (n < max) {
    const want = Math.min(FORGET_BATCH, max - n);
    const r = await db.execute(sql`DELETE FROM volume_s3_objects WHERE ctid IN (
      SELECT o.ctid FROM volume_s3_objects o JOIN volumes v ON v.id = o.volume_id WHERE v.deleted_at IS NOT NULL LIMIT ${want})`);
    const k = Number((r as any).count ?? (r as any).rowCount ?? 0);
    n += k;
    if (k < want) break;
  }
  return n;
}

/**
 * The next `limit` rows of live volumes after the (volume, path) cursor, in
 * key order, with their volume's org: the GC's batch to verify.
 */
export async function objectsAfter(cursor: { volumeId: string; path: string }, limit: number): Promise<Array<{ volumeId: string; orgId: string; path: string; version: string }>> {
  return db.select({ volumeId: volumeS3Objects.volumeId, orgId: volumes.orgId, path: volumeS3Objects.path, version: volumeS3Objects.version })
    .from(volumeS3Objects).innerJoin(volumes, eq(volumes.id, volumeS3Objects.volumeId))
    .where(and(sql`(${volumeS3Objects.volumeId}, ${volumeS3Objects.path}) > (${cursor.volumeId}, ${cursor.path})`, isNull(volumes.deletedAt)))
    .orderBy(asc(volumeS3Objects.volumeId), asc(volumeS3Objects.path)).limit(limit);
}

/** Delete one row only while it still names `version` (a write since then made it current again). */
export async function forgetIfVersion(volumeId: string, path: string, version: string): Promise<void> {
  await db.delete(volumeS3Objects).where(and(eq(volumeS3Objects.volumeId, volumeId), eq(volumeS3Objects.path, path), eq(volumeS3Objects.version, version)));
}
