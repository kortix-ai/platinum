// What the volume S3 API keeps about an object beyond its bytes: the
// Content-Type and other headers it was written with, its x-amz-meta-* user
// metadata, and the flexible checksum it was verified against (volume_s3_objects).
//
// A row describes the file only at the version it was written as (a block
// file's version, a shared file's fingerprint). A file changed any other way,
// through a mount or the files API, no longer matches its row, and reads then
// answer as for a file with no row (a Content-Type from the key's extension,
// no metadata, no checksum); the next S3 write replaces the row. A delete
// through S3 deletes it; one that S3 does not see leaves a row that matches
// nothing until the key is written again.
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeS3Objects } from '../db/schema';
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

/** The object's record when it describes the file at `version`; null otherwise. */
export async function objectMeta(volumeId: string, path: string, version: string): Promise<S3ObjectMeta | null> {
  const [r] = await db.select().from(volumeS3Objects).where(and(eq(volumeS3Objects.volumeId, volumeId), eq(volumeS3Objects.path, path))).limit(1);
  return r && r.version === version ? rowMeta(r) : null;
}

/**
 * Record what an object was written as, at the version the write made. A
 * write with nothing to keep deletes any older row instead: the table holds
 * only what reads need.
 */
export async function recordObject(volumeId: string, path: string, version: string, m: S3ObjectMeta): Promise<void> {
  if (!m.contentType && !Object.keys(m.headers).length && !m.checksum) {
    await forgetObjects(volumeId, [path]);
    return;
  }
  const row = {
    volumeId, path, version, contentType: m.contentType, headers: Object.keys(m.headers).length ? m.headers : null,
    checksumAlgo: m.checksum?.algo ?? null, checksum: m.checksum?.value ?? null, updatedAt: new Date(),
  };
  await db.insert(volumeS3Objects).values(row).onConflictDoUpdate({
    target: [volumeS3Objects.volumeId, volumeS3Objects.path],
    set: { version: row.version, contentType: row.contentType, headers: row.headers, checksumAlgo: row.checksumAlgo, checksum: row.checksum, updatedAt: row.updatedAt },
  });
}

/** Drop the records of deleted keys. */
export async function forgetObjects(volumeId: string, paths: string[]): Promise<void> {
  if (!paths.length) return;
  await db.delete(volumeS3Objects).where(and(eq(volumeS3Objects.volumeId, volumeId), inArray(volumeS3Objects.path, paths)));
}
