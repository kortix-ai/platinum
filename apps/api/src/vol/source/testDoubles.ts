// In-memory stand-ins for the three sides of a sync run (a bucket, a
// volume, the records), for the mover's tests. Each behaves like the real
// one where the rules depend on it: conditional writes, version-pinned
// reads, commits that land only on their base.

import { createHash } from 'node:crypto';
import { SourceError } from './providers';
import type { BucketSide, PendingBatch, RecordStore, StoredRecord } from './mover';
import type { ListedObject, HeadResult } from './bucket';
import { lookupFromListings, type VolEntry, type VolumeSide, type WriteItem } from './volumeSide';

const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');
const enc = (s: string | Uint8Array) => (typeof s === 'string' ? new TextEncoder().encode(s) : s);

async function drain(body: ReadableStream<Uint8Array> | Uint8Array): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

type Obj = { bytes: Uint8Array; etag: string; lastModified: Date; meta: Record<string, string>; contentType?: string };

export class MemBucket implements BucketSide {
  objects = new Map<string, Obj>();
  gets = 0;
  puts = 0;
  clock = Date.UTC(2026, 0, 1);
  pageSize = 3;
  lists = 0;
  /** Refuse continuation tokens (as a bucket does with an expired one): the run falls back to start-after. */
  rejectTokens = false;
  /** Runs before each get (a lifecycle rule deleting an object, say). */
  beforeGet: ((key: string) => void) | null = null;

  set(key: string, body: string | Uint8Array, meta: Record<string, string> = {}): Obj {
    this.clock += 1000;
    const bytes = enc(body);
    const o = { bytes, etag: md5(bytes), lastModified: new Date(this.clock), meta };
    this.objects.set(key, o);
    return o;
  }
  text(key: string): string | undefined {
    const o = this.objects.get(key);
    return o ? new TextDecoder().decode(o.bytes) : undefined;
  }
  async list(prefix: string, token: string | null, _maxKeys?: number, startAfter?: string | null) {
    this.lists++;
    if (token && this.rejectTokens) throw new SourceError(400, 'source_bad_argument', 'the continuation token is not valid');
    const after = token ? token.replace(/^tok:/, '') : startAfter ?? null;
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix) && (!after || k > after)).sort();
    const page = keys.slice(0, this.pageSize);
    const objects: ListedObject[] = page.map((k) => {
      const o = this.objects.get(k)!;
      return { key: k, etag: o.etag, size: o.bytes.byteLength, lastModified: o.lastModified };
    });
    return { objects, next: keys.length > this.pageSize ? `tok:${page[page.length - 1]!}` : null };
  }
  async head(key: string): Promise<HeadResult | null> {
    const o = this.objects.get(key);
    return o ? { etag: o.etag, size: o.bytes.byteLength, lastModified: o.lastModified, meta: { ...o.meta }, contentType: o.contentType ?? null } : null;
  }
  async get(key: string, opts: { ifMatch?: string; range?: [number, number] } = {}) {
    this.gets++;
    this.beforeGet?.(key);
    const o = this.objects.get(key);
    if (!o) throw new SourceError(404, 'source_object_gone', 'the object is gone from the bucket');
    if (opts.ifMatch && opts.ifMatch !== o.etag) throw new SourceError(409, 'source_changed', 'the object changed while it was copied');
    const headers: Record<string, string> = o.contentType ? { 'content-type': o.contentType } : {};
    if (!opts.range) return new Response(o.bytes, { headers });
    const [from, to] = opts.range;
    const b = o.bytes.subarray(from, to + 1);
    return new Response(b, { status: 206, headers: { ...headers, 'content-range': `bytes ${from}-${from + b.byteLength - 1}/${o.bytes.byteLength}` } });
  }
  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts: { size: number; ifMatch?: string; ifNoneMatch?: boolean; meta?: Record<string, string> }) {
    const cur = this.objects.get(key);
    if (opts.ifNoneMatch && cur) throw new SourceError(409, 'source_changed', 'the object changed in the bucket');
    if (opts.ifMatch && (!cur || cur.etag !== opts.ifMatch)) throw new SourceError(409, 'source_changed', 'the object changed in the bucket');
    const bytes = await drain(body);
    if (bytes.byteLength !== opts.size) throw new Error('length mismatch');
    this.puts++;
    const o = this.set(key, bytes, opts.meta ?? {});
    return { etag: o.etag };
  }
}

type File = { bytes: Uint8Array; mtime: number };

export class MemVolume implements VolumeSide {
  commits = new Map<string, Map<string, File | 'dir'>>();
  headId = 'c0';
  seq = 0;
  writes = 0;
  /** Throw after the next commit lands (a crash before the records are saved). */
  crashAfterCommit = false;
  /** Move the head (as another writer would) right before the next write is checked. */
  interfere: (() => void) | null = null;

  constructor() { this.commits.set('c0', new Map()); }
  private tree(id = this.headId) { return this.commits.get(id)!; }
  /** A change made by someone else: a new head commit. */
  edit(path: string, body: string | null, mtime = Date.now()) {
    const t = new Map(this.tree());
    if (body === null) t.delete(path); else t.set(path, { bytes: enc(body), mtime });
    const id = `c${++this.seq}x`;
    this.commits.set(id, t);
    this.headId = id;
  }
  mkdir(path: string) { const t = new Map(this.tree()); t.set(path, 'dir'); const id = `c${++this.seq}d`; this.commits.set(id, t); this.headId = id; }
  text(path: string): string | undefined {
    const f = this.tree().get(path);
    return f && f !== 'dir' ? new TextDecoder().decode(f.bytes) : undefined;
  }
  file(path: string): File | undefined { const f = this.tree().get(path); return f && f !== 'dir' ? f : undefined; }

  async head() { return this.headId; }
  lookups = 0;
  private looker = lookupFromListings((at, max) => this.list(at, max));
  async lookup(at: string, paths: string[]) { this.lookups++; return this.looker(at, paths); }
  async list(at: string, max: number): Promise<VolEntry[]> {
    const t = this.commits.get(at)!;
    const out: VolEntry[] = [];
    const dirs = new Set<string>();
    for (const [p, f] of t) {
      const segs = p.split('/');
      for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join('/'));
      out.push(f === 'dir' ? { path: p, type: 'dir', size: 0, mtime: 0 } : { path: p, type: 'file', size: f.bytes.byteLength, mtime: f.mtime });
    }
    for (const d of dirs) if (!t.has(d)) out.push({ path: d, type: 'dir', size: 0, mtime: 0 });
    if (out.length > max) throw new SourceError(413, 'source_too_large', 'too many');
    return out;
  }
  async changed(from: string, to: string) {
    const a = this.commits.get(from), b = this.commits.get(to)!;
    if (!a) return null;
    const out = new Set<string>();
    for (const p of new Set([...a.keys(), ...b.keys()])) {
      const x = a.get(p), y = b.get(p);
      if (x === y) continue;
      if (!x || !y || x === 'dir' || y === 'dir' || x.mtime !== y.mtime || md5(x.bytes) !== md5(y.bytes)) out.add(p);
    }
    return out;
  }
  async read(at: string, path: string) {
    const f = this.commits.get(at)!.get(path);
    if (!f || f === 'dir') throw new Error('not a file');
    return new Response(f.bytes).body!;
  }
  async landed(id: string) { return this.commits.has(id); }
  async write(base: string, items: WriteItem[], onCommitId: (id: string) => Promise<void>) {
    if (this.interfere) { const f = this.interfere; this.interfere = null; f(); }
    if (this.headId !== base) return 'head_moved' as const;
    const id = `c${++this.seq}w`;
    await onCommitId(id);
    const t = new Map(this.tree());
    for (const it of items) {
      const parts: Uint8Array[] = [];
      for (let k = 0; k < it.blocks!.length; k++) parts.push(await it.block!(k));
      const bytes = new Uint8Array(Buffer.concat(parts));
      if (bytes.byteLength !== it.size) throw new Error('block bytes do not add up');
      t.set(it.path, { bytes, mtime: it.mtime });
    }
    this.commits.set(id, t);
    this.headId = id;
    this.writes++;
    if (this.crashAfterCommit) { this.crashAfterCommit = false; throw new Error('crash after the commit landed'); }
    return { commitId: id };
  }
}

export class MemRecords implements RecordStore {
  records = new Map<string, StoredRecord>();
  watermark: string | null = null;
  pending: PendingBatch | null = null;
  /** Keys asked for by get(), per call: what a run reads at once. */
  gets: number[] = [];
  async state() { return { watermark: this.watermark, pending: this.pending }; }
  async get(keys: string[]) {
    this.gets.push(keys.length);
    const out = new Map<string, StoredRecord>();
    for (const k of keys) { const r = this.records.get(k); if (r) out.set(k, { ...r }); }
    return out;
  }
  async hasUnfingerprinted() { return [...this.records.values()].some((r) => !r.fileFp); }
  async unfingerprinted(after: string | null, limit: number) {
    return [...this.records.values()].filter((r) => !r.fileFp && (after === null || r.key > after)).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, limit);
  }
  async setFingerprints(rows: Array<{ key: string; fp: string }>) {
    for (const { key, fp } of rows) { const r = this.records.get(key); if (r) this.records.set(key, { ...r, fileFp: fp }); }
  }
  async fold(keys: string[] | null, watermark: string, opts: { unfingerprintedOnly?: boolean } = {}) {
    const set = keys === null ? null : new Set(keys);
    for (const r of this.records.values()) {
      if (opts.unfingerprintedOnly && r.fileFp) continue;
      if (set === null || set.has(r.key)) { r.fileSize = null; r.fileMtime = null; }
    }
    this.watermark = watermark;
  }
  async save(rows: StoredRecord[], opts: { watermark?: string } = {}) {
    for (const r of rows) {
      const old = this.records.get(r.key);
      this.records.set(r.key, { ...r, contentType: r.contentType ?? old?.contentType ?? null, contentDisposition: r.contentDisposition ?? old?.contentDisposition ?? null });
    }
    if (opts.watermark) { this.watermark = opts.watermark; this.pending = null; }
  }
  async setPending(p: PendingBatch | null) { this.pending = p; }
}
