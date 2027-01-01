// The sync rules, as pure functions: how an object key becomes a file path
// and back, and what one run does with one key given both sides and what
// they looked like when they last agreed. Nothing here does I/O.
//
// Never lose data silently:
//   - a side is "changed" when it differs from the record of the last sync;
//   - a changed side is copied over an unchanged one;
//   - changed on both sides is a conflict and neither side is written;
//   - a delete is never copied (it is the one thing a bucket cannot undo):
//     the key is reported as only in the volume or only in the bucket.

import { isBackingPath, mappedName } from '../s3MappedKeys';
import { isLostFound } from '../validate';

/** The volume's limits on one path (vol/paths.ts normalizeVolPath). */
const MAX_PATH_BYTES = 4096;
const MAX_COMPONENT_BYTES = 255;
/** S3's limit on an object key. */
export const MAX_KEY_BYTES = 1024;

const utf8Len = (s: string) => Buffer.byteLength(s, 'utf8');

export type SkipReason = 'folder_marker' | 'unsafe_name' | 'too_long' | 'reserved' | 'mapped_backing';

/** Paths on both sides are relative to the connected bucket prefix. */
export type KeyMapping = { byKey: ReadonlyMap<string, string>; byPath: ReadonlyMap<string, string> };
export function keyMapping(keys?: string[]): KeyMapping | undefined {
  if (!keys?.length) return;
  const byKey = new Map(keys.map(key => [key, mappedName(key)]));
  return { byKey, byPath: new Map([...byKey].map(([key, path]) => [path, key])) };
}

/**
 * The volume path (relative, no leading '/') an object key maps to: the key
 * minus the prefix. Explicit S3 mappings take precedence. Otherwise refuse
 * folder markers, empty, '.' or '..' segments, a leading '/', NUL or
 * other control bytes, paths over the volume's limits, and /lost+found.
 */
export function keyToPath(key: string, prefix: string, mapped?: KeyMapping): { path: string } | { skip: SkipReason } {
  if (!key.startsWith(prefix)) return { skip: 'unsafe_name' };
  const rel = key.slice(prefix.length);
  if (isBackingPath(rel)) return { skip: 'mapped_backing' };
  if (mapped) {
    const path = mapped.byKey.get(rel);
    if (path) return utf8Len(key) > MAX_KEY_BYTES ? { skip: 'too_long' } : { path };
  }
  if (rel === '' || rel.endsWith('/')) return { skip: 'folder_marker' };
  if (/[\x00-\x1f\x7f]/.test(rel)) return { skip: 'unsafe_name' };
  const segs = rel.split('/');
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..') return { skip: 'unsafe_name' };
    if (utf8Len(s) > MAX_COMPONENT_BYTES) return { skip: 'too_long' };
  }
  if (utf8Len(rel) + 1 > MAX_PATH_BYTES) return { skip: 'too_long' };
  if (isLostFound(rel)) return { skip: 'reserved' };
  return { path: rel };
}

/** The object key a volume path (relative) exports to, or null when S3 cannot hold it. */
export function pathToKey(path: string, prefix: string, mapped?: KeyMapping): string | null {
  const key = prefix + (mapped?.byPath.get(path) ?? path);
  return utf8Len(key) > MAX_KEY_BYTES ? null : key;
}

/** The bucket side of one key now. */
export type ObjectState = { etag: string; size: number; mtimeMs: number | null };
/**
 * The volume side of one path now (a regular file). `fp`: its content
 * fingerprint where the volume keeps one (a shared volume: "<ino>.<ver>",
 * moved by every publish, truncate or replace).
 */
export type FileState = { size: number; mtime: number; fp?: string | null };
/**
 * Both sides as they were when they last agreed. A null file mark is
 * "changed in the volume". `fileFp`: the file's fingerprint then, where the
 * volume keeps one; with it, "changed in the volume" is exact (the
 * fingerprint moved), not inferred from size, mtime and the commit diff.
 */
export type SyncRecord = { etag: string | null; size: number | null; fileSize: number | null; fileMtime: number | null; fileFp?: string | null };

export type Facts = {
  rec: SyncRecord | null;
  obj: ObjectState | null;
  file: FileState | null;
  /** The path changed in the volume after the last agreed commit (the commit diff). */
  touched: boolean;
  /**
   * Export only: the object already holds this file's version (a copy whose
   * record was not saved before a restart). Undefined when not asked.
   */
  bucketHoldsFile?: boolean;
};

export type Outcome =
  | 'copy'            // write the other side
  | 'adopt'           // both sides already hold the same version: record it, move nothing
  | 'unchanged'
  | 'conflict'        // changed on both sides: neither is written
  | 'volume_newer'    // import: only the volume changed (an export copies it)
  | 'bucket_newer'    // export: only the bucket changed (an import copies it)
  | 'only_in_volume'  // a delete in the bucket, or a file never exported
  | 'only_in_bucket'  // a delete in the volume, or an object never imported
  | 'none';           // on neither side

const bucketChanged = (f: Facts) => !!f.obj && (!f.rec || f.rec.etag !== f.obj.etag || f.rec.size !== f.obj.size);
/** Both the record and the file carry a fingerprint: the comparison is exact. */
const byFingerprint = (f: Facts) => !!f.rec?.fileFp && !!f.file?.fp;
const volumeChanged = (f: Facts) => !!f.file && (!f.rec || (byFingerprint(f)
  ? f.rec.fileFp !== f.file.fp
  : f.touched || f.rec.fileSize === null || f.rec.fileSize !== f.file.size || f.rec.fileMtime !== f.file.mtime));

/**
 * What an import does with one key. The volume already holding the object
 * (same size, and the mtime an import sets: the object's Last-Modified) is
 * adopted, so a run that restarts after copying never calls its own copy a
 * conflict.
 */
export function decideImport(f: Facts): Outcome {
  if (!f.obj) return f.file ? 'only_in_volume' : 'none';
  const bc = bucketChanged(f);
  if (!f.file) {
    if (!f.rec) return 'copy';
    return bc ? 'conflict' : 'only_in_bucket';
  }
  const vc = volumeChanged(f);
  if (!bc && !vc) return 'unchanged';
  // Not when the volume is known to have changed the path (the diff, or a
  // folded mark): equal size and mtime would not prove equal bytes there.
  // With fingerprints the diff and the folded marks are not needed: our own
  // copy of a batch whose records were lost has the object's size and mtime.
  const known = byFingerprint(f) || (!f.touched && (!f.rec || f.rec.fileSize !== null));
  if (known && f.obj.mtimeMs !== null && f.file.size === f.obj.size && f.file.mtime === f.obj.mtimeMs) return 'adopt';
  if (bc && !vc) return 'copy';
  if (!bc && vc) return 'volume_newer';
  return 'conflict';
}

/**
 * What an export does with one path. A new object is created only where
 * none exists; a changed one is replaced only while it is still the version
 * the record names (the runner sends that ETag as If-Match).
 */
export function decideExport(f: Facts): Outcome {
  if (!f.file) return f.obj ? 'only_in_bucket' : 'none';
  const vc = volumeChanged(f);
  if (!f.obj) {
    if (!f.rec) return 'copy';
    return vc ? 'conflict' : 'only_in_volume';
  }
  const bc = bucketChanged(f);
  if (!bc && !vc) return 'unchanged';
  if (f.bucketHoldsFile) return 'adopt';
  if (vc && !bc) return 'copy';
  if (!vc && bc) return 'bucket_newer';
  return 'conflict';
}
