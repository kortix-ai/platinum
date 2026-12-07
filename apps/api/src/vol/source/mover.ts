// One sync run: import (bucket -> volume) or export (volume -> bucket).
//
// The mover sees the bucket, the volume and the per-object records through
// three small interfaces (BucketSide, VolumeSide, RecordStore), so the same
// run can move bytes through the control plane today and from a gateway
// host later, and so the rules are tested without either.
//
// A run is idempotent and resumable: it re-plans from the records every time
// it starts. Everything changed in the volume since the commit both sides
// last agreed at (the watermark) is folded into the records first (a null
// file mark = changed), so the watermark can move on without forgetting it.
// An import writes one commit per batch, landing only on the commit its
// listing came from; its records and the new watermark are saved together,
// and a batch whose commit landed before that save is finished by the next
// run (pendingBatch). An export writes each object conditionally (If-Match
// the recorded ETag, or If-None-Match: * for a new one) and tags it with the
// file's mtime, so a restart recognises its own copy.

import { decideExport, decideImport, keyToPath, pathToKey, type FileState, type ObjectState, type Outcome, type SyncRecord } from './sync';
import { META_FILE_MTIME, type HeadResult, type ListedObject } from './bucket';
import { SourceError } from './providers';
import type { VolEntry, VolumeSide, WriteItem } from './volumeSide';

// ── caps ──────────────────────────────────────────────────────────────────
// WHY: in v1 every byte of a sync streams through the control plane, which
// serves the whole API and must not become a bulk data pipe. A run is
// refused before any byte moves when it would copy more than this; larger
// buckets wait for the host-side mover. 10,000 objects is the upload plan's
// own file limit (files.ts UPLOAD_MAX_FILES; kept equal by a test, not
// imported, so this module needs no database).
export const RUN_MAX_OBJECTS = 10_000;
export const RUN_MAX_BYTES = 10 * 1024 ** 3;
// WHY: the listing of both sides is held in memory for one run; this bounds it.
export const RUN_MAX_VOLUME_ENTRIES = 5 * RUN_MAX_OBJECTS;
// WHY: one import commit; small enough that a restart redoes little, large
// enough that a 10,000-object import is tens of commits, not thousands.
export const BATCH_MAX_FILES = 500;
export const BATCH_MAX_BYTES = 1024 ** 3;
// WHY: bytes of small objects kept in memory between hashing and upload, so
// they are downloaded once; larger objects are fetched again by range for
// the blocks the store lacks. Bounds a run's memory.
export const HELD_MAX_BYTES = 64 * 1024 * 1024;
const HELD_MAX_OBJECT = 4 * 1024 * 1024;
/** Problem paths a run keeps for its report. */
export const MAX_PROBLEMS = 100;
/** Times an import re-plans because the volume moved under it. */
const MAX_REPLANS = 5;
/** Objects fetched or written at once. */
const CONCURRENCY = 4;
/** S3's single-PUT limit. */
const SINGLE_PUT_MAX = 5 * 1024 ** 3;
const BLOCK = 1_048_576;

export interface BucketSide {
  list(prefix: string, token: string | null, maxKeys?: number): Promise<{ objects: ListedObject[]; next: string | null }>;
  head(key: string): Promise<HeadResult | null>;
  get(key: string, opts?: { ifMatch?: string; range?: [number, number] }): Promise<Response>;
  put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts: { size: number; ifMatch?: string; ifNoneMatch?: boolean; meta?: Record<string, string> }): Promise<{ etag: string }>;
}

export type StoredRecord = SyncRecord & { key: string; lastModified: number | null; syncedCommitId?: string | null };
export type PendingBatch = { commitId: string; rows: StoredRecord[] };

export interface RecordStore {
  load(): Promise<{ records: Map<string, StoredRecord>; watermark: string | null; pending: PendingBatch | null }>;
  /** Null the file marks of `keys` (all records when null) and move the watermark, together. */
  fold(keys: string[] | null, watermark: string): Promise<void>;
  /** Upsert records; with `watermark`, move it and clear the pending batch in the same write. */
  save(rows: StoredRecord[], opts?: { watermark?: string }): Promise<void>;
  setPending(p: PendingBatch | null): Promise<void>;
}

export type Problem = { path: string; reason: string };
export type Progress = { copied?: number; copiedBytes?: number; unchanged?: number; skipped?: number; conflicts?: number; failed?: number; problems?: Problem[] };
/** Called as the run goes. Throwing stops it (its lease was lost, or the source was disconnected). */
export type ProgressSink = (p: Progress) => Promise<void>;

/**
 * Throws when the run must stop (its lease was lost, or the source was
 * disconnected). Called before each write to the bucket or the volume, so a
 * disconnect stops new writes at once; a write already in flight finishes,
 * and the record store refuses to record it.
 */
export type LiveCheck = () => Promise<void>;

export type MoverDeps = { bucket: BucketSide; volume: VolumeSide; records: RecordStore; prefix: string; progress: ProgressSink; live?: LiveCheck };

type Pair = { key: string; path: string; obj: ObjectState | null; listed: ListedObject | null; file: VolEntry | null };

const objState = (o: ListedObject): ObjectState => ({ etag: o.etag, size: o.size, mtimeMs: o.lastModified ? o.lastModified.getTime() : null });
const fileState = (e: VolEntry | null): FileState | null => (e && e.type === 'file' ? { size: e.size, mtime: e.mtime } : null);

async function listBucket(bucket: BucketSide, prefix: string): Promise<ListedObject[]> {
  const out: ListedObject[] = [];
  let token: string | null = null;
  do {
    const page = await bucket.list(prefix, token);
    out.push(...page.objects);
    if (out.length > RUN_MAX_OBJECTS) {
      throw new SourceError(413, 'source_too_large', `the bucket holds more than ${RUN_MAX_OBJECTS} objects under this prefix; a sync handles at most that many (use a narrower prefix)`);
    }
    token = page.next;
  } while (token);
  return out;
}

/** Fold what changed in the volume since the watermark into the records, and move it to `head`. */
async function foldChanges(d: MoverDeps, records: Map<string, StoredRecord>, watermark: string | null, head: string): Promise<void> {
  if (watermark === head) return;
  const changed = watermark ? await d.volume.changed(watermark, head, RUN_MAX_VOLUME_ENTRIES) : null;
  let keys: string[] | null;
  if (changed === null) keys = records.size ? null : [];
  else {
    keys = [];
    for (const r of records.values()) {
      const p = keyToPath(r.key, d.prefix);
      if ('path' in p && changed.has(p.path)) keys.push(r.key);
    }
  }
  await d.records.fold(keys, head);
  for (const r of records.values()) {
    if (keys === null || keys.includes(r.key)) { r.fileSize = null; r.fileMtime = null; }
  }
}

class Tally {
  p: Required<Progress> = { copied: 0, copiedBytes: 0, unchanged: 0, skipped: 0, conflicts: 0, failed: 0, problems: [] };
  private kept = 0;
  problem(path: string, reason: string, kind: 'skipped' | 'conflicts' | 'failed') {
    this.p[kind]++;
    if (this.kept < MAX_PROBLEMS) { this.p.problems.push({ path: `/${path}`, reason }); this.kept++; }
  }
  /** What changed since the last flush, and reset. */
  take(): Progress {
    const out = this.p;
    this.p = { copied: 0, copiedBytes: 0, unchanged: 0, skipped: 0, conflicts: 0, failed: 0, problems: [] };
    return out;
  }
}

const OUTCOME_REASON: Partial<Record<Outcome, string>> = {
  conflict: 'changed in both the bucket and the volume',
  volume_newer: 'changed in the volume since the last sync (export it)',
  bucket_newer: 'changed in the bucket since the last sync (import it)',
  only_in_volume: 'only in the volume (deletes are not copied)',
  only_in_bucket: 'only in the bucket (deletes are not copied)',
};
const SKIP_REASON: Record<string, string> = {
  folder_marker: 'folder marker object', unsafe_name: 'the key is not a safe file path', too_long: 'the key or path is too long',
  reserved: '/lost+found is reserved', not_a_file: 'a folder or link in the volume has this path',
  parent_is_a_file: 'a file in the volume is where a folder is needed', shadowed: 'another object uses this path as a folder',
  too_large: 'larger than one object write (5 GiB)',
};

/** Pair bucket objects and volume files by path, with the keys that cannot map reported. */
function pairUp(objects: ListedObject[], entries: VolEntry[], prefix: string, t: Tally): Map<string, Pair> {
  const byPath = new Map<string, Pair>();
  for (const o of objects) {
    const m = keyToPath(o.key, prefix);
    if ('skip' in m) { if (m.skip !== 'folder_marker') t.problem(o.key.slice(prefix.length) || o.key, SKIP_REASON[m.skip]!, 'skipped'); continue; }
    byPath.set(m.path, { key: o.key, path: m.path, obj: objState(o), listed: o, file: null });
  }
  for (const e of entries) {
    const p = byPath.get(e.path);
    if (p) { p.file = e; continue; }
    if (e.type !== 'file') continue;
    const key = pathToKey(e.path, prefix);
    if (key === null) { t.problem(e.path, SKIP_REASON.too_long!, 'skipped'); continue; }
    byPath.set(e.path, { key, path: e.path, obj: null, listed: null, file: e });
  }
  return byPath;
}

/** Paths that cannot be written as files: a folder at the path, a file at a parent, or an object under it. */
function blocked(pairs: Map<string, Pair>, entries: VolEntry[]): Map<string, string> {
  const types = new Map(entries.map((e) => [e.path, e.type]));
  const out = new Map<string, string>();
  const objPaths = [...pairs.values()].filter((p) => p.obj).map((p) => p.path);
  const asFolder = new Set<string>();
  for (const p of objPaths) {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) asFolder.add(segs.slice(0, i).join('/'));
  }
  for (const p of objPaths) {
    const t = types.get(p);
    if (t && t !== 'file') { out.set(p, 'not_a_file'); continue; }
    if (asFolder.has(p)) { out.set(p, 'shadowed'); continue; }
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) {
      const tp = types.get(segs.slice(0, i).join('/'));
      if (tp && tp !== 'dir') { out.set(p, 'parent_is_a_file'); break; }
    }
  }
  return out;
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  const q = [...items];
  let failed = false;
  // The first failure stops every worker taking another item, and pool
  // returns only once each has finished the one it holds: a failed copy must
  // not keep writing behind its caller (it filled the store's disk).
  const runs = await Promise.allSettled(Array.from({ length: Math.min(n, q.length) }, async () => {
    for (let x = q.shift(); x !== undefined && !failed; x = failed ? undefined : q.shift()) {
      try {
        await fn(x);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  }));
  const bad = runs.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (bad) throw bad.reason;
}

/**
 * Stream an object once: its 1 MiB block hashes, and (small objects, within
 * the batch's budget) its bytes. The length must be the listed size.
 */
async function hashObject(bucket: BucketSide, p: Pair, hold: { left: number }): Promise<WriteItem> {
  const size = p.obj!.size;
  const res = await bucket.get(p.key, { ifMatch: p.obj!.etag });
  const keep = size <= HELD_MAX_OBJECT && hold.left >= size;
  if (keep) hold.left -= size;
  const blocks: string[] = [];
  const held: Uint8Array[] = [];
  let cur = new Uint8Array(Math.min(BLOCK, Math.max(1, size)));
  let fill = 0;
  let total = 0;
  const finish = () => {
    const b = cur.subarray(0, fill);
    blocks.push(new Bun.CryptoHasher('sha256').update(b).digest('hex'));
    if (keep) held.push(b);
    cur = new Uint8Array(BLOCK);
    fill = 0;
  };
  const reader = res.body!.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > size) throw new SourceError(409, 'source_changed', 'the object changed while it was copied');
      let off = 0;
      while (off < value.byteLength) {
        const n = Math.min(BLOCK - fill, value.byteLength - off);
        cur.set(value.subarray(off, off + n), fill);
        fill += n; off += n;
        if (fill === BLOCK) finish();
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (total !== size) throw new SourceError(409, 'source_changed', 'the object changed while it was copied');
  if (fill > 0) finish();
  const mtime = p.obj!.mtimeMs ?? Date.now();
  return {
    path: p.path, size, mtime, blocks,
    block: async (k) => {
      if (keep) return held[k]!;
      const from = k * BLOCK;
      const r = await bucket.get(p.key, { ifMatch: p.obj!.etag, range: [from, Math.min(size, from + BLOCK) - 1] });
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== blocks[k]) {
        throw new SourceError(409, 'source_changed', 'the object changed while it was copied');
      }
      return bytes;
    },
  };
}

const recordOf = (p: Pair, file: FileState, commitId: string | null): StoredRecord => ({
  key: p.key, etag: p.obj?.etag ?? null, size: p.obj?.size ?? null, lastModified: p.obj?.mtimeMs ?? null,
  fileSize: file.size, fileMtime: file.mtime, syncedCommitId: commitId,
});

/** A pending batch whose commit landed is finished; one that did not is dropped. */
async function finishPending(d: MoverDeps, pending: PendingBatch | null): Promise<void> {
  if (!pending) return;
  if (await d.volume.landed(pending.commitId)) await d.records.save(pending.rows, { watermark: pending.commitId });
  else await d.records.setPending(null);
}

export async function runImport(d: MoverDeps): Promise<void> {
  for (let replan = 0; ; replan++) {
    if (replan > MAX_REPLANS) throw new SourceError(409, 'volume_busy', 'the volume kept changing during the import; run it again when the volume is less busy');
    const r = await importOnce(d, replan);
    if (r === 'done') return;
  }
}

async function importOnce(d: MoverDeps, replan: number): Promise<'done' | 'replan'> {
  await finishPending(d, (await d.records.load()).pending);
  const { records, watermark } = await d.records.load();
  let head = await d.volume.head();
  await foldChanges(d, records, watermark, head);
  const objects = await listBucket(d.bucket, d.prefix);
  const entries = await d.volume.list(head, RUN_MAX_VOLUME_ENTRIES);
  const t = new Tally();
  const pairs = pairUp(objects, entries, d.prefix, t);
  const cannot = blocked(pairs, entries);
  const copies: Pair[] = [];
  const adopt: StoredRecord[] = [];
  for (const p of pairs.values()) {
    const why = cannot.get(p.path);
    if (why) { t.problem(p.path, SKIP_REASON[why]!, 'skipped'); continue; }
    const f = fileState(p.file);
    const out = decideImport({ rec: records.get(p.key) ?? null, obj: p.obj, file: f, touched: false });
    if (out === 'copy') copies.push(p);
    else if (out === 'adopt') adopt.push(recordOf(p, f!, head));
    else if (out === 'unchanged') t.p.unchanged++;
    else if (out === 'conflict') t.problem(p.path, OUTCOME_REASON.conflict!, 'conflicts');
    else if (out !== 'none' && out !== 'only_in_volume') t.problem(p.path, OUTCOME_REASON[out]!, 'skipped');
  }
  const bytes = copies.reduce((a, p) => a + p.obj!.size, 0);
  if (bytes > RUN_MAX_BYTES) {
    throw new SourceError(413, 'source_too_large', `the import would copy ${bytes} bytes; a sync copies at most ${RUN_MAX_BYTES} (use a narrower prefix)`);
  }
  if (adopt.length) { await d.records.save(adopt); t.p.unchanged += adopt.length; }
  // A re-plan finds again what the first pass reported (and its own copies
  // as unchanged): only the first pass reports the plan.
  if (replan === 0) await d.progress(t.take()); else t.take();

  for (let i = 0; i < copies.length;) {
    const batch: Pair[] = [];
    let b = 0;
    while (i < copies.length && batch.length < BATCH_MAX_FILES && (batch.length === 0 || b + copies[i]!.obj!.size <= BATCH_MAX_BYTES)) {
      b += copies[i]!.obj!.size;
      batch.push(copies[i++]!);
    }
    await d.live?.();
    const hold = { left: HELD_MAX_BYTES };
    const items: Array<{ p: Pair; item: WriteItem }> = [];
    await pool(batch, CONCURRENCY, async (p) => {
      try { items.push({ p, item: await hashObject(d.bucket, p, hold) }); }
      catch (e) {
        if (e instanceof SourceError && e.code === 'source_changed') { t.problem(p.path, 'changed in the bucket while it was copied', 'skipped'); return; }
        throw e;
      }
    });
    if (!items.length) { await d.progress(t.take()); continue; }
    const rows = items.map(({ p, item }) => recordOf(p, { size: item.size, mtime: item.mtime }, null));
    const w = await d.volume.write(head, items.map((x) => x.item), async (commitId) => {
      await d.records.setPending({ commitId, rows: rows.map((r) => ({ ...r, syncedCommitId: commitId })) });
    });
    if (w === 'head_moved') {
      await d.records.setPending(null);
      await d.progress(t.take());
      return 'replan';
    }
    await d.records.save(rows.map((r) => ({ ...r, syncedCommitId: w.commitId })), { watermark: w.commitId });
    head = w.commitId;
    t.p.copied += items.length;
    t.p.copiedBytes += items.reduce((a, x) => a + x.item.size, 0);
    await d.progress(t.take());
  }
  return 'done';
}

export async function runExport(d: MoverDeps): Promise<void> {
  await finishPending(d, (await d.records.load()).pending);
  const { records, watermark } = await d.records.load();
  const head = await d.volume.head();
  await foldChanges(d, records, watermark, head);
  const objects = await listBucket(d.bucket, d.prefix);
  const entries = await d.volume.list(head, RUN_MAX_VOLUME_ENTRIES);
  const t = new Tally();
  const pairs = pairUp(objects, entries, d.prefix, t);
  const copies: Pair[] = [];
  const adopt: StoredRecord[] = [];
  for (const p of pairs.values()) {
    const f = fileState(p.file);
    if (p.file && !f) { if (p.obj) t.problem(p.path, SKIP_REASON.not_a_file!, 'skipped'); continue; }
    // Only paths an import would map back to the same file are exported.
    if (f && !('path' in keyToPath(p.key, d.prefix))) { t.problem(p.path, SKIP_REASON.unsafe_name!, 'skipped'); continue; }
    const rec = records.get(p.key) ?? null;
    let out = decideExport({ rec, obj: p.obj, file: f, touched: false });
    if (out === 'conflict' && p.obj && f) {
      // A copy a restarted export already made carries the file's mtime.
      const h = await d.bucket.head(p.key);
      const holds = !!h && h.size === f.size && h.meta[META_FILE_MTIME] === String(f.mtime);
      out = decideExport({ rec, obj: p.obj, file: f, touched: false, bucketHoldsFile: holds });
      if (h && out === 'adopt') p.obj = { etag: h.etag, size: h.size, mtimeMs: h.lastModified?.getTime() ?? null };
    }
    if (out === 'copy' && f!.size > SINGLE_PUT_MAX) { t.problem(p.path, SKIP_REASON.too_large!, 'skipped'); continue; }
    if (out === 'copy') copies.push(p);
    else if (out === 'adopt') adopt.push(recordOf(p, f!, head));
    else if (out === 'unchanged') t.p.unchanged++;
    else if (out === 'conflict') t.problem(p.path, OUTCOME_REASON.conflict!, 'conflicts');
    else if (out !== 'none' && out !== 'only_in_bucket') t.problem(p.path, OUTCOME_REASON[out]!, 'skipped');
  }
  if (copies.length > RUN_MAX_OBJECTS) {
    throw new SourceError(413, 'source_too_large', `the export would write ${copies.length} objects; a sync writes at most ${RUN_MAX_OBJECTS}`);
  }
  const bytes = copies.reduce((a, p) => a + p.file!.size, 0);
  if (bytes > RUN_MAX_BYTES) {
    throw new SourceError(413, 'source_too_large', `the export would copy ${bytes} bytes; a sync copies at most ${RUN_MAX_BYTES}`);
  }
  if (adopt.length) { await d.records.save(adopt); t.p.unchanged += adopt.length; }
  await d.progress(t.take());

  let done: StoredRecord[] = [];
  const flush = async () => {
    if (done.length) { const rows = done; done = []; await d.records.save(rows); }
    await d.progress(t.take());
  };
  await pool(copies, CONCURRENCY, async (p) => {
    const f = fileState(p.file)!;
    const rec = records.get(p.key) ?? null;
    await d.live?.(); // outside the try: a stopped run is not one failed copy
    try {
      const body = await d.volume.read(head, p.path);
      const r = await d.bucket.put(p.key, body, {
        size: f.size, meta: { [META_FILE_MTIME]: String(f.mtime) },
        ...(p.obj ? { ifMatch: rec?.etag ?? p.obj.etag } : { ifNoneMatch: true }),
      });
      let etag = r.etag;
      let lastModified: number | null = null;
      if (!etag) { const h = await d.bucket.head(p.key); etag = h?.etag ?? ''; lastModified = h?.lastModified?.getTime() ?? null; }
      done.push({ key: p.key, etag, size: f.size, lastModified, fileSize: f.size, fileMtime: f.mtime, syncedCommitId: head });
      t.p.copied++;
      t.p.copiedBytes += f.size;
    } catch (e) {
      if (e instanceof SourceError && e.code === 'source_changed') { t.problem(p.path, OUTCOME_REASON.conflict!, 'conflicts'); return; }
      if (e instanceof SourceError && (e.code === 'source_access_denied' || e.code === 'source_bucket_not_found' || e.code === 'source_endpoint_not_allowed')) throw e;
      t.problem(p.path, 'the copy failed', 'failed');
    }
    if (done.length >= 100) await flush();
  });
  await flush();
}
