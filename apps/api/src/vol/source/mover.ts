// One sync run: import (bucket -> volume), export (volume -> bucket), or
// verify (compare the two, write neither).
//
// The mover sees the bucket, the volume and the per-object records through
// three small interfaces (BucketSide, VolumeSide, RecordStore), so the same
// run can move bytes through the control plane today and from a gateway
// host later, and so the rules are tested without either.
//
// An import is paged and resumable. It walks the bucket's listing one page
// (PAGE_KEYS keys) at a time from the run's checkpoint {token, lastKey,
// scanned}; for each page it loads only that page's records and asks the
// volume only about that page's paths (VolumeSide.lookup), so its memory and
// its database reads follow the page, never the bucket or the volume. The
// checkpoint moves after the page's records are saved: a run that stops
// (its control plane died, its lease lapsed, its time slice ran out) starts
// again at the page it was on, and the records make the part of that page
// already copied "unchanged". A continuation token the bucket no longer
// accepts falls back to start-after the last key.
//
// Everything changed in the volume since the commit both sides last agreed
// at (the watermark) is folded into the records first (a null file mark =
// changed) for records that carry no fingerprint; a record of a shared
// volume's file carries the file's fingerprint, which says exactly whether
// the volume changed it. An import writes one commit per batch, landing only
// on the commit its lookup came from; its records and the new watermark are
// saved together, and a batch whose commit landed before that save is
// finished by the next run (pendingBatch). An export writes each object
// conditionally (If-Match the recorded ETag, or If-None-Match: * for a new
// one) and tags it with the file's mtime, so a restart recognises its own copy.

import { decideExport, decideImport, keyToPath, pathToKey, type KeyMapping, type FileState, type ObjectState, type Outcome, type SyncRecord } from './sync';
import { META_FILE_MTIME, type HeadResult, type ListedObject } from './bucket';
import { SourceError } from './providers';
import type { VolEntry, VolumeSide, WriteItem } from './volumeSide';

// ── bounds ────────────────────────────────────────────────────────────────
// WHY: in v1 every byte of a sync streams through the control plane, which
// serves the whole API and must not become a bulk data pipe. An import is
// bounded in what it holds at once, not in its total: one page of keys and
// records, one batch of files, `concurrency` objects in flight (a streaming
// side holds no file in memory; a block side holds at most HELD_MAX_BYTES),
// and a time slice after which the run hands its slot back to the queue.
/** Keys per listing page (S3's own page size). */
export const PAGE_KEYS = 1000;
// An export still lists the whole volume and the whole bucket in memory and
// is refused past these before any byte moves (the host-side mover lifts it).
export const RUN_MAX_OBJECTS = 10_000;
export const RUN_MAX_BYTES = 10 * 1024 ** 3;
/** Entries of the volume an export (and a block volume's lookup) lists at once. */
export const RUN_MAX_VOLUME_ENTRIES = 5 * RUN_MAX_OBJECTS;
// WHY: one import commit; small enough that a restart redoes little, large
// enough that a 10,000-object import is tens of commits, not thousands.
export const BATCH_MAX_FILES = 500;
export const BATCH_MAX_BYTES = 1024 ** 3;
// WHY: bytes of small objects kept in memory between hashing and upload, so
// they are downloaded once, for a block volume (which needs every block's
// hash before it writes); larger objects are fetched again by range for
// the blocks the store lacks. A shared volume streams each object once.
export const HELD_MAX_BYTES = 64 * 1024 * 1024;
const HELD_MAX_OBJECT = 4 * 1024 * 1024;
/** Problem paths a run keeps for its report. */
export const MAX_PROBLEMS = 100;
/** Times one page re-plans because the volume moved under it. */
const MAX_REPLANS = 5;
/** Objects fetched or written at once, by default (config: storage.vol_source_concurrency). */
export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 32;
/** How long a run moves bytes before it yields its slot (and its lease) to the queue. */
export const DEFAULT_SLICE_MS = 10 * 60_000;
/** S3's single-PUT limit. */
const SINGLE_PUT_MAX = 5 * 1024 ** 3;
const BLOCK = 1_048_576;
/** A plain (single-part) ETag is the object's MD5. */
const PLAIN_ETAG = /^[0-9a-f]{32}$/;

export const clampConcurrency = (n: unknown) => {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) ? Math.max(1, Math.min(MAX_CONCURRENCY, v)) : DEFAULT_CONCURRENCY;
};

export interface BucketSide {
  list(prefix: string, token: string | null, maxKeys?: number, startAfter?: string | null): Promise<{ objects: ListedObject[]; next: string | null }>;
  head(key: string): Promise<HeadResult | null>;
  get(key: string, opts?: { ifMatch?: string; range?: [number, number] }): Promise<Response>;
  put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts: { size: number; ifMatch?: string; ifNoneMatch?: boolean; meta?: Record<string, string> }): Promise<{ etag: string }>;
}

export type StoredRecord = SyncRecord & {
  key: string; lastModified: number | null; syncedCommitId?: string | null;
  /** The object's Content-Type and Content-Disposition as the import read them. */
  contentType?: string | null; contentDisposition?: string | null;
};
export type PendingBatch = { commitId: string; rows: StoredRecord[] };

export interface RecordStore {
  /** The watermark and the pending batch. */
  state(): Promise<{ watermark: string | null; pending: PendingBatch | null }>;
  /** The records of `keys` (those that exist). */
  get(keys: string[]): Promise<Map<string, StoredRecord>>;
  /** True when some record has no file fingerprint (written before they were kept, or of a block volume). */
  hasUnfingerprinted(): Promise<boolean>;
  /**
   * Null the file marks of `keys` (all records when null; with
   * `unfingerprintedOnly`, only records without a fingerprint) and move the
   * watermark, together.
   */
  fold(keys: string[] | null, watermark: string, opts?: { unfingerprintedOnly?: boolean }): Promise<void>;
  /** Records without a fingerprint, in key order after `after`, up to `limit`. */
  unfingerprinted(after: string | null, limit: number): Promise<StoredRecord[]>;
  /** Set the file fingerprint of these records. */
  setFingerprints(rows: Array<{ key: string; fp: string }>): Promise<void>;
  /** Upsert records; with `watermark`, move it and clear the pending batch in the same write. */
  save(rows: StoredRecord[], opts?: { watermark?: string }): Promise<void>;
  setPending(p: PendingBatch | null): Promise<void>;
}

/** Where a paged run is in the bucket's listing. */
export type Checkpoint = { token: string | null; lastKey: string | null; scanned: number; scannedBytes: number };

export type Problem = { path: string; reason: string };
export type Progress = {
  copied?: number; copiedBytes?: number; unchanged?: number; skipped?: number; conflicts?: number; failed?: number; problems?: Problem[];
  /** The run's new place in the listing, saved with this progress (and the run's attempts reset). */
  checkpoint?: Checkpoint;
  /** Counters added to the run's summary (a verify run's findings). */
  summary?: Record<string, number>;
};
/** Called as the run goes. Throwing stops it (its lease was lost, or the source was disconnected). */
export type ProgressSink = (p: Progress) => Promise<void>;

/**
 * Throws when the run must stop (its lease was lost, the source was
 * disconnected, the run was cancelled, the org ran out of credit). Called
 * before each write to the bucket or the volume, so a stop stops new writes
 * at once; a write already in flight finishes, and the record store refuses
 * to record it.
 */
export type LiveCheck = () => Promise<void>;

/**
 * Where an imported object's Content-Type and Content-Disposition go besides
 * its record. The run passes a sink that keeps them per path for the volume's
 * S3 API (vol/s3Objects.ts recordImported), so the object reads back with the
 * Content-Type it had at the source. `since` is when the page's write began:
 * an S3 write recorded after it is newer and keeps its record.
 */
export type ObjectMetaSink = (rows: Array<{ path: string; fp: string | null; contentType: string | null; contentDisposition: string | null }>, since: Date) => Promise<void>;

export type MoverDeps = {
  bucket: BucketSide; volume: VolumeSide; records: RecordStore; prefix: string; progress: ProgressSink; live?: LiveCheck;
  mapped?: KeyMapping;
  /** Objects in flight at once (clamped 1-32). */
  concurrency?: number;
  /** Where a paged run resumes (its run row's checkpoint). */
  checkpoint?: Checkpoint | null;
  /** How long the run moves bytes before it yields. */
  sliceMs?: number;
  now?: () => number;
  meta?: ObjectMetaSink;
};

/** What a paged run did: finished the listing, or yielded at its checkpoint. */
export type RunEnd = 'done' | 'yield';

type Pair = { key: string; path: string; obj: ObjectState | null; listed: ListedObject | null; file: VolEntry | null };

const objState = (o: ListedObject): ObjectState => ({ etag: o.etag, size: o.size, mtimeMs: o.lastModified ? o.lastModified.getTime() : null });
const fileState = (e: VolEntry | null | undefined): FileState | null => (e && e.type === 'file' ? { size: e.size, mtime: e.mtime, fp: e.fp ?? null } : null);
const width = (d: MoverDeps) => clampConcurrency(d.concurrency ?? DEFAULT_CONCURRENCY);

async function listBucket(bucket: BucketSide, prefix: string): Promise<ListedObject[]> {
  const out: ListedObject[] = [];
  let token: string | null = null;
  do {
    const page = await bucket.list(prefix, token);
    out.push(...page.objects);
    if (out.length > RUN_MAX_OBJECTS) {
      throw new SourceError(413, 'source_too_large', `the bucket holds more than ${RUN_MAX_OBJECTS} objects under this prefix; an export handles at most that many (use a narrower prefix)`);
    }
    token = page.next;
  } while (token);
  return out;
}

/**
 * Fold what changed in the volume since the watermark into the records, and
 * move it to `head`. A fingerprinting side needs it only for records
 * without a fingerprint, and skips the diff when there are none.
 */
async function foldChanges(d: MoverDeps, watermark: string | null, head: string): Promise<void> {
  if (watermark === head) return;
  const fp = !!d.volume.fingerprints;
  if (fp && !(await d.records.hasUnfingerprinted())) { await d.records.fold([], head); return; }
  const changed = watermark ? await d.volume.changed(watermark, head, RUN_MAX_VOLUME_ENTRIES) : null;
  let keys: string[] | null = null;
  if (changed !== null) {
    keys = [];
    for (const p of changed) { const k = pathToKey(p, d.prefix, d.mapped); if (k !== null) keys.push(k); }
  }
  await d.records.fold(keys, head, { unfingerprintedOnly: fp });
  if (fp) await adoptFingerprints(d, head);
}

/** The fingerprint of a record whose file changed (or went) before it had one: never a file's own ("<ino>.<ver>"). */
export const CHANGED_FP = '!';

/**
 * Give every record without a fingerprint one, once, right after the diff
 * that brought it up to `head` (records written before fingerprints were
 * kept). A record whose file still has the size and mtime it recorded takes
 * the file's fingerprint; one whose file changed or went takes CHANGED_FP
 * plus it, which no file's fingerprint equals, so it stays "changed in the
 * volume" until an import writes or adopts the file again. Afterwards no
 * record lacks one, and later runs skip the whole-volume diff.
 */
async function adoptFingerprints(d: MoverDeps, head: string): Promise<void> {
  let after: string | null = null;
  for (;;) {
    const recs = await d.records.unfingerprinted(after, PAGE_KEYS);
    if (!recs.length) return;
    after = recs[recs.length - 1]!.key;
    const paths = new Map<string, string>();
    for (const r of recs) { const m = keyToPath(r.key, d.prefix, d.mapped); if ('path' in m) paths.set(r.key, m.path); }
    const ents = await d.volume.lookup(head, [...new Set(paths.values())]);
    await d.records.setFingerprints(recs.map((r) => {
      const p = paths.get(r.key);
      const e = p === undefined ? undefined : ents.get(p);
      const same = !!e && e.type === 'file' && !!e.fp && r.fileSize !== null && r.fileSize === e.size && r.fileMtime === e.mtime;
      return { key: r.key, fp: same ? e!.fp! : `${CHANGED_FP}${e?.fp ?? ''}` };
    }));
    if (recs.length < PAGE_KEYS) return;
  }
}

class Tally {
  p: Required<Omit<Progress, 'checkpoint' | 'summary'>> = { copied: 0, copiedBytes: 0, unchanged: 0, skipped: 0, conflicts: 0, failed: 0, problems: [] };
  summary: Record<string, number> = {};
  private kept = 0;
  problem(path: string, reason: string, kind: 'skipped' | 'conflicts' | 'failed') {
    this.p[kind]++;
    if (this.kept < MAX_PROBLEMS) { this.p.problems.push({ path: `/${path}`, reason }); this.kept++; }
  }
  add(k: string, n = 1) { this.summary[k] = (this.summary[k] ?? 0) + n; }
  /** What changed since the last flush, and reset. */
  take(): Progress {
    const out: Progress = { ...this.p, ...(Object.keys(this.summary).length ? { summary: this.summary } : {}) };
    this.p = { copied: 0, copiedBytes: 0, unchanged: 0, skipped: 0, conflicts: 0, failed: 0, problems: [] };
    this.summary = {};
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
  mapped_backing: 'the name is reserved for a mapped S3 object',
  reserved: '/lost+found is reserved', not_a_file: 'a folder or link in the volume has this path',
  parent_is_a_file: 'a file in the volume is where a folder is needed', shadowed: 'another object uses this path as a folder',
  too_large: 'larger than one object write (5 GiB)',
};
/** The report line of an object the bucket lost after listing it (a lifecycle rule expired it). */
export const GONE_REASON = 'source_object_gone: deleted from the bucket after it was listed';
const CHANGED_REASON = 'changed in the bucket while it was copied';

/** An object's failure that is that object's (it changed, or it is gone), not the run's. */
const objectFailure = (e: unknown): string | null => {
  if (!(e instanceof SourceError)) return null;
  if (e.code === 'source_changed') return CHANGED_REASON;
  if (e.code === 'source_object_gone') return GONE_REASON;
  return null;
};

/** Pair bucket objects and volume files by path, with the keys that cannot map reported. */
function pairUp(objects: ListedObject[], entries: VolEntry[], d: MoverDeps, t: Tally): Map<string, Pair> {
  const byPath = new Map<string, Pair>();
  for (const o of objects) {
    const m = keyToPath(o.key, d.prefix, d.mapped);
    if ('skip' in m) { if (m.skip !== 'folder_marker') t.problem(o.key.slice(d.prefix.length) || o.key, SKIP_REASON[m.skip]!, 'skipped'); continue; }
    byPath.set(m.path, { key: o.key, path: m.path, obj: objState(o), listed: o, file: null });
  }
  for (const e of entries) {
    const p = byPath.get(e.path);
    if (p) { p.file = e; continue; }
    if (e.type !== 'file') continue;
    const key = pathToKey(e.path, d.prefix, d.mapped);
    if (key === null) { t.problem(e.path, SKIP_REASON.too_long!, 'skipped'); continue; }
    byPath.set(e.path, { key, path: e.path, obj: null, listed: null, file: e });
  }
  return byPath;
}

/**
 * Paths that cannot be written as files: a folder (or link) at the path, a
 * non-folder at a parent, or another object of the same set under it.
 * `types` holds the volume's entries for the paths and their parents.
 */
function blocked(objPaths: string[], types: Map<string, string>): Map<string, string> {
  const out = new Map<string, string>();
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

type Headers2 = { contentType: string | null; contentDisposition: string | null };
const headersOf = (res: Response): Headers2 => ({
  contentType: res.headers.get('content-type'), contentDisposition: res.headers.get('content-disposition'),
});

/**
 * Stream an object once: its 1 MiB block hashes, and (small objects, within
 * the batch's budget) its bytes. The length must be the listed size. For a
 * block volume, which needs every hash before it writes.
 */
async function hashObject(bucket: BucketSide, p: Pair, hold: { left: number }, h: Headers2): Promise<WriteItem> {
  const size = p.obj!.size;
  const res = await bucket.get(p.key, { ifMatch: p.obj!.etag });
  Object.assign(h, headersOf(res));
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
      const to = Math.min(size, from + BLOCK) - 1;
      const bytes = await readRange(await bucket.get(p.key, { ifMatch: p.obj!.etag, range: [from, to] }), from, to, size);
      if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== blocks[k]) {
        throw new SourceError(409, 'source_changed', 'the object changed while it was copied');
      }
      return bytes;
    },
  };
}

/**
 * The bytes `from`..`to` of a `size`-byte object, from the answer to a ranged
 * GET. The bucket may be any https endpoint, so its answer is held to the
 * range asked: a 206 whose Content-Range is that range (or a 200 only when the
 * range is the whole object), and never more bytes than the range read into
 * memory: a source that ignores Range, or streams without end, is cut off.
 */
export async function readRange(res: Response, from: number, to: number, size: number): Promise<Uint8Array> {
  const want = to - from + 1;
  const bad = async (): Promise<never> => {
    await res.body?.cancel().catch(() => {});
    throw new SourceError(502, 'source_unreachable', 'the bucket did not answer a ranged read with the range asked');
  };
  if (res.status === 206) {
    const cr = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec((res.headers.get('content-range') ?? '').trim());
    if (!cr || Number(cr[1]) !== from || Number(cr[2]) !== to || (cr[3] !== '*' && Number(cr[3]) !== size)) return bad();
  } else if (!(res.status === 200 && from === 0 && to === size - 1)) {
    return bad();
  }
  const cl = res.headers.get('content-length');
  if (cl !== null && Number(cl) !== want) return bad();
  const out = new Uint8Array(want);
  let fill = 0;
  const reader = res.body?.getReader();
  if (!reader) return bad();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (fill + value.byteLength > want) { await reader.cancel().catch(() => {}); return bad(); }
      out.set(value, fill);
      fill += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (fill !== want) throw new SourceError(409, 'source_changed', 'the object changed while it was copied');
  return out;
}

/**
 * An object as a streaming write item: opened once, at its listed version
 * (If-Match), and failed (item.failure) when it ends short of or runs past
 * its listed size, so the volume refuses the put and publishes nothing.
 */
function streamItem(bucket: BucketSide, p: Pair, h: Headers2, live: () => Promise<void>): WriteItem {
  const size = p.obj!.size;
  const it: WriteItem = {
    path: p.path, size, mtime: p.obj!.mtimeMs ?? Date.now(), was: p.file?.type === 'file' ? (p.file.fp ?? undefined) : null,
    open: async () => {
      // A streaming side writes each file as it goes: a stopped run starts no further file.
      await live();
      const res = await bucket.get(p.key, { ifMatch: p.obj!.etag });
      Object.assign(h, headersOf(res));
      const reader = res.body!.getReader();
      let total = 0;
      const fail = (ctl: ReadableStreamDefaultController<Uint8Array>, e: unknown) => {
        it.failure = e;
        void reader.cancel().catch(() => {});
        ctl.error(e);
      };
      return new ReadableStream<Uint8Array>({
        async pull(ctl) {
          let r;
          try { r = await reader.read(); } catch (e) { return fail(ctl, objectFailure(e) ? e : new SourceError(502, 'source_unreachable', 'the bucket stopped sending the object')); }
          if (r.done) {
            if (total !== size) return fail(ctl, new SourceError(409, 'source_changed', 'the object changed while it was copied'));
            ctl.close();
            return;
          }
          total += r.value.byteLength;
          if (total > size) return fail(ctl, new SourceError(409, 'source_changed', 'the object changed while it was copied'));
          ctl.enqueue(r.value);
        },
        cancel() { void reader.cancel().catch(() => {}); },
      });
    },
  };
  return it;
}

/** `fn` at most once per `ms` (callers in between share the last answer's promise). */
function throttled(fn: (() => Promise<void>) | undefined, ms: number): () => Promise<void> {
  if (!fn) return async () => {};
  let last = 0;
  let cur: Promise<void> = Promise.resolve();
  return () => {
    const now = Date.now();
    if (now - last >= ms) { last = now; cur = fn(); }
    return cur;
  };
}

const recordOf = (p: Pair, file: FileState, commitId: string | null, h?: Headers2): StoredRecord => ({
  key: p.key, etag: p.obj?.etag ?? null, size: p.obj?.size ?? null, lastModified: p.obj?.mtimeMs ?? null,
  fileSize: file.size, fileMtime: file.mtime, fileFp: file.fp ?? null, syncedCommitId: commitId,
  ...(h ? { contentType: h.contentType, contentDisposition: h.contentDisposition } : {}),
});

/** A pending batch whose commit landed is finished; one that did not is dropped. */
async function finishPending(d: MoverDeps, pending: PendingBatch | null): Promise<void> {
  if (!pending) return;
  if (!(await d.volume.landed(pending.commitId))) { await d.records.setPending(null); return; }
  await d.records.save(pending.rows, { watermark: pending.commitId });
  // Their S3 records, for the files still at the fingerprint the batch wrote
  // (one changed since then is another writer's, and keeps its own).
  const rows = pending.rows.filter((r) => r.fileFp && (r.contentType || r.contentDisposition));
  if (!d.meta || !rows.length) return;
  const since = new Date();
  const paths = rows.map((r) => keyToPathOr(r.key, d));
  const now = await d.volume.lookup(await d.volume.head(), paths);
  await d.meta(rows.filter((r, i) => now.get(paths[i]!)?.fp === r.fileFp)
    .map((r) => ({ path: keyToPathOr(r.key, d), fp: r.fileFp ?? null, contentType: r.contentType ?? null, contentDisposition: r.contentDisposition ?? null })), since);
}

/** One page of the listing from `cp`; a continuation token the bucket refuses falls back to start-after. */
async function listPage(d: MoverDeps, cp: Checkpoint): Promise<{ objects: ListedObject[]; next: string | null }> {
  if (cp.token) {
    try {
      return await d.bucket.list(d.prefix, cp.token, PAGE_KEYS);
    } catch (e) {
      const fatal = e instanceof SourceError && ['source_access_denied', 'source_bucket_not_found', 'source_endpoint_not_allowed'].includes(e.code);
      if (fatal || !cp.lastKey) throw e;
    }
  }
  return d.bucket.list(d.prefix, null, PAGE_KEYS, cp.lastKey);
}

/** The page's objects that map to paths, with the keys that cannot map reported. */
function mapPage(objects: ListedObject[], d: MoverDeps, t: Tally): Pair[] {
  const out: Pair[] = [];
  for (const o of objects) {
    const m = keyToPath(o.key, d.prefix, d.mapped);
    if ('skip' in m) { if (m.skip !== 'folder_marker') t.problem(o.key.slice(d.prefix.length) || o.key, SKIP_REASON[m.skip]!, 'skipped'); continue; }
    out.push({ key: o.key, path: m.path, obj: objState(o), listed: o, file: null });
  }
  return out;
}

const newCheckpoint = (): Checkpoint => ({ token: null, lastKey: null, scanned: 0, scannedBytes: 0 });

/**
 * Walk the listing page by page from the checkpoint, calling `page` for
 * each, and move the checkpoint after it. Yields after the time slice:
 * between pages, or inside one when `page` says so (between its batches; a
 * page of large objects can take far longer than the slice). A page left
 * part-way keeps the checkpoint before it: the next run lists it again and
 * finds what was copied already recorded.
 */
async function paged(d: MoverDeps, t: Tally, page: (objects: ListedObject[], over: () => boolean) => Promise<void | 'yield'>): Promise<RunEnd> {
  const now = d.now ?? Date.now;
  const started = now();
  const slice = d.sliceMs ?? DEFAULT_SLICE_MS;
  const over = () => now() - started >= slice;
  let cp: Checkpoint = d.checkpoint ? { ...newCheckpoint(), ...d.checkpoint } : newCheckpoint();
  for (;;) {
    const r = await listPage(d, cp);
    if (r.objects.length && (await page(r.objects, over)) === 'yield') {
      await d.progress(t.take());
      return 'yield';
    }
    const last = r.objects.length ? r.objects[r.objects.length - 1]!.key : cp.lastKey;
    cp = {
      token: r.next, lastKey: last, scanned: cp.scanned + r.objects.length,
      scannedBytes: cp.scannedBytes + r.objects.reduce((a, o) => a + o.size, 0),
    };
    await d.progress({ ...t.take(), checkpoint: cp });
    if (!r.next) return 'done';
    if (over()) return 'yield';
  }
}

/**
 * Import: every object of the bucket under the prefix that the rules say
 * to copy, page by page. Returns 'yield' when the time slice ran out first
 * (the run is queued again and resumes at its checkpoint).
 */
export async function runImport(d: MoverDeps): Promise<RunEnd> {
  await finishPending(d, (await d.records.state()).pending);
  const { watermark } = await d.records.state();
  await foldChanges(d, watermark, await d.volume.head());
  const t = new Tally();
  return paged(d, t, async (objects, over) => {
    const pairs = mapPage(objects, d, t);
    for (let replan = 0; ; replan++) {
      if (replan > MAX_REPLANS) throw new SourceError(409, 'volume_busy', 'the volume kept changing during the import; run it again when the volume is less busy');
      const out = await importPage(d, pairs, t, replan, over);
      if (out !== 'replan') return out === 'yield' ? 'yield' : undefined;
    }
  });
}

async function importPage(d: MoverDeps, pairs: Pair[], t: Tally, replan: number, over: () => boolean = () => false): Promise<'done' | 'replan' | 'yield'> {
  if (!pairs.length) return 'done';
  const since = new Date();
  let head = await d.volume.head();
  const records = await d.records.get(pairs.map((p) => p.key));
  const ents = await d.volume.lookup(head, pairs.map((p) => p.path));
  const types = new Map([...ents].map(([k, e]) => [k, e.type] as const));
  const cannot = blocked(pairs.map((p) => p.path), types);
  // A re-plan finds again what the first pass reported (and its own copies
  // as unchanged): only the first pass reports the plan.
  const plan = replan === 0 ? t : new Tally();
  const copies: Pair[] = [];
  const adopt: StoredRecord[] = [];
  for (const p of pairs) {
    p.file = ents.get(p.path) ?? null;
    const why = cannot.get(p.path);
    if (why) { plan.problem(p.path, SKIP_REASON[why]!, 'skipped'); continue; }
    const f = fileState(p.file);
    const out = decideImport({ rec: records.get(p.key) ?? null, obj: p.obj, file: f, touched: false });
    if (out === 'copy') copies.push(p);
    else if (out === 'adopt') adopt.push(recordOf(p, f!, head));
    else if (out === 'unchanged') plan.p.unchanged++;
    else if (out === 'conflict') plan.problem(p.path, OUTCOME_REASON.conflict!, 'conflicts');
    else if (out !== 'none' && out !== 'only_in_volume') plan.problem(p.path, OUTCOME_REASON[out]!, 'skipped');
  }
  if (adopt.length) {
    await adoptHeaders(d, adopt);
    await d.records.save(adopt);
    if (d.meta) await d.meta(adopt.filter((r) => r.contentType !== undefined).map((r) => ({ path: keyToPathOr(r.key, d), fp: r.fileFp ?? null, contentType: r.contentType ?? null, contentDisposition: r.contentDisposition ?? null })), since);
    plan.p.unchanged += adopt.length;
  }

  for (let i = 0; i < copies.length;) {
    const batch: Pair[] = [];
    let b = 0;
    while (i < copies.length && batch.length < BATCH_MAX_FILES && (batch.length === 0 || b + copies[i]!.obj!.size <= BATCH_MAX_BYTES)) {
      b += copies[i]!.obj!.size;
      batch.push(copies[i++]!);
    }
    await d.live?.();
    const hdrs = new Map<string, Headers2>(batch.map((p) => [p.path, { contentType: null, contentDisposition: null }]));
    const items: Array<{ p: Pair; item: WriteItem }> = [];
    if (d.volume.streams) {
      const live = throttled(d.live, 1000);
      for (const p of batch) items.push({ p, item: streamItem(d.bucket, p, hdrs.get(p.path)!, live) });
    } else {
      const hold = { left: HELD_MAX_BYTES };
      await pool(batch, width(d), async (p) => {
        try { items.push({ p, item: await hashObject(d.bucket, p, hold, hdrs.get(p.path)!) }); }
        catch (e) {
          const why = objectFailure(e);
          if (why) { t.problem(p.path, why, 'skipped'); return; }
          throw e;
        }
      });
    }
    if (!items.length) continue;
    const rowsOf = (commitId: string, files?: Map<string, VolEntry>) => items
      .filter(({ p }) => !files || files.has(p.path))
      .map(({ p, item }) => recordOf(p, { size: item.size, mtime: item.mtime, fp: files?.get(p.path)?.fp ?? null }, commitId, hdrs.get(p.path)));
    const since = new Date();
    const w = await d.volume.write(head, items.map((x) => x.item), async (commitId, files) => {
      await d.records.setPending({ commitId, rows: rowsOf(commitId, files) });
    });
    if (w === 'head_moved') {
      await d.records.setPending(null);
      await d.progress(t.take());
      return 'replan';
    }
    for (const f of w.failed ?? []) t.problem(f.path, objectFailure(f.error) ?? 'the copy failed', 'skipped');
    const rows = rowsOf(w.commitId, w.files);
    if (rows.length) {
      await d.records.save(rows, { watermark: w.commitId });
      await d.meta?.(rows.map((r) => ({ path: keyToPathOr(r.key, d), fp: r.fileFp ?? null, contentType: r.contentType ?? null, contentDisposition: r.contentDisposition ?? null })), since);
    }
    head = w.commitId;
    t.p.copied += rows.length;
    t.p.copiedBytes += rows.reduce((a, r) => a + (r.size ?? 0), 0);
    await d.progress(t.take());
    if (i < copies.length && over()) return 'yield';
  }
  return 'done';
}

/**
 * The source headers of files the volume already holds with no record (a
 * batch written by a run that died before recording it): one HEAD each, only
 * where a meta sink keeps them and the file has a fingerprint. At most one
 * batch per crash. A HEAD that fails leaves the record without headers.
 */
async function adoptHeaders(d: MoverDeps, adopt: StoredRecord[]): Promise<void> {
  if (!d.meta) return;
  const want = adopt.filter((r) => r.fileFp);
  const width = clampConcurrency(d.concurrency);
  for (let i = 0; i < want.length; i += width) {
    await Promise.all(want.slice(i, i + width).map(async (r) => {
      const h = await d.bucket.head(r.key).catch(() => null);
      if (h && h.etag === r.etag) { r.contentType = h.contentType ?? null; r.contentDisposition = h.contentDisposition ?? null; }
    }));
  }
}

const keyToPathOr = (key: string, d: MoverDeps) => { const m = keyToPath(key, d.prefix, d.mapped); return 'path' in m ? m.path : key; };

// ── verify ────────────────────────────────────────────────────────────────

async function digest(body: ReadableStream<Uint8Array>, algo: 'md5' | 'sha256'): Promise<{ hex: string; bytes: number }> {
  const h = new Bun.CryptoHasher(algo);
  let n = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      h.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { hex: h.digest('hex'), bytes: n };
}

/**
 * Verify: every object under the prefix is in the volume as a file of its
 * size, and (with `content`) of its bytes: the file's MD5 against a plain
 * ETag (a single-part upload's MD5); a multipart ETag ("…-N") or an MD5
 * that differs is settled by the SHA-256 of both sides. Writes nothing;
 * counts land in the run's summary and each mismatch is a problem line.
 */
export async function runVerify(d: MoverDeps, opts: { content?: boolean } = {}): Promise<RunEnd> {
  const content = opts.content !== false;
  const t = new Tally();
  return paged(d, t, async (objects) => {
    const pairs = mapPage(objects, d, t);
    if (!pairs.length) return;
    const head = await d.volume.head();
    const ents = await d.volume.lookup(head, pairs.map((p) => p.path));
    await pool(pairs, width(d), async (p) => {
      t.add('objects'); t.add('bytes', p.obj!.size);
      const e = ents.get(p.path);
      if (!e) { t.add('missing'); t.problem(p.path, 'missing from the volume', 'failed'); return; }
      if (e.type !== 'file') { t.add('not_a_file'); t.problem(p.path, SKIP_REASON.not_a_file!, 'failed'); return; }
      if (e.size !== p.obj!.size) { t.add('size_mismatch'); t.problem(p.path, `size differs: bucket ${p.obj!.size}, volume ${e.size}`, 'failed'); return; }
      if (!content) { t.p.unchanged++; return; }
      await d.live?.();
      try {
        if (PLAIN_ETAG.test(p.obj!.etag)) {
          t.add('md5_checked');
          if ((await digest(await d.volume.read(head, p.path), 'md5')).hex === p.obj!.etag) { t.p.unchanged++; return; }
        }
        t.add('sha256_checked');
        const [a, b] = await Promise.all([
          digest(await d.volume.read(head, p.path), 'sha256'),
          d.bucket.get(p.key, { ifMatch: p.obj!.etag }).then((r) => digest(r.body!, 'sha256')),
        ]);
        if (a.hex === b.hex && a.bytes === b.bytes) { t.p.unchanged++; return; }
        t.add('content_mismatch');
        t.problem(p.path, 'content differs between the bucket and the volume', 'failed');
      } catch (err) {
        const why = objectFailure(err);
        if (!why) throw err;
        t.add(why === GONE_REASON ? 'gone' : 'changed');
        t.problem(p.path, why, 'skipped');
      }
    });
  });
}

// ── export ────────────────────────────────────────────────────────────────

export async function runExport(d: MoverDeps): Promise<void> {
  await finishPending(d, (await d.records.state()).pending);
  const { watermark } = await d.records.state();
  const head = await d.volume.head();
  await foldChanges(d, watermark, head);
  const objects = await listBucket(d.bucket, d.prefix);
  const entries = await d.volume.list(head, RUN_MAX_VOLUME_ENTRIES);
  const t = new Tally();
  const pairs = pairUp(objects, entries, d, t);
  const records = await d.records.get([...pairs.values()].map((p) => p.key));
  const copies: Pair[] = [];
  const adopt: StoredRecord[] = [];
  for (const p of pairs.values()) {
    const f = fileState(p.file);
    if (p.file && !f) { if (p.obj) t.problem(p.path, SKIP_REASON.not_a_file!, 'skipped'); continue; }
    // Only paths an import would map back to the same file are exported.
    const m = keyToPath(p.key, d.prefix, d.mapped);
    if (f && ('skip' in m || m.path !== p.path)) { t.problem(p.path, SKIP_REASON.unsafe_name!, 'skipped'); continue; }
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
  await pool(copies, width(d), async (p) => {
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
      done.push({ key: p.key, etag, size: f.size, lastModified, fileSize: f.size, fileMtime: f.mtime, fileFp: f.fp ?? null, syncedCommitId: head });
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
