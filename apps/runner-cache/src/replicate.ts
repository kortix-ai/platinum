// Between this host's disk and the S3 tier (s3.ts), when one is configured:
//
//   upload queue  every committed entry this host took is copied to S3 in the
//                 background, blob first, then its index object. The queue is
//                 the metadata itself (s3_at IS NULL), so it survives a
//                 restart: a host that crashed picks up where it stopped.
//                 Failures back off (1 s doubling to 5 min, jittered) and
//                 retry forever; Bun does the multipart upload, s3.ts
//                 verifies what landed.
//   index sync    a lookup that finds nothing on this host lists the
//                 tenant's (scope, version) index directory in S3 and takes in
//                 the entries it has not seen (Store.importRemote), so an entry
//                 saved on another host, or before this host lost its disk,
//                 is a hit here.
//   fills         a hit this host does not have on disk streams from S3 into
//                 a temp file once (single flight per blob); every download
//                 of it, ranged or not, reads that file as it grows, so one
//                 S3 GET serves all of them and nothing is held in memory. The
//                 sha256 is checked before the last byte is served and before
//                 the file becomes a local copy.
//   local LRU     the disk budget evicts local copies, oldest use first, and
//                 only of entries already in S3: it never loses an entry.
//   S3 sweep      index objects not marked used for longer than the S3
//                 retention go, with their blobs; blobs with no index object
//                 (an upload that raced a delete, a delete that failed), older
//                 than an hour, are removed.
import { closeSync, existsSync, mkdirSync, openSync, rmSync, utimesSync } from 'node:fs';
import { open, rename, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { randomId } from './hmac.ts';
import { isNotFound, type S3Tier } from './s3.ts';
import type { Entry, Store, Tenant } from './store.ts';

type Log = (msg: string, fields?: Record<string, unknown>) => void;
type Counters = { inc(name: string, by?: number): void };

export type ReplicatorOptions = {
  /** Uploads in flight (default 2). */
  concurrency?: number;
  /** Local disk budget for blob copies; unset: no local LRU. */
  localMaxBytes?: number;
  /** How often the queue is polled besides the kick after each finalize (default 2 s). */
  pollMs?: number;
  backoffBaseMs?: number;   // default 1 s
  backoffMaxMs?: number;    // default 5 min
  /** An index object not marked used for this long is removed with its blob (default 7 days). */
  retentionMs?: number;
  /** A hit re-writes its index object (marks it used) at most this often (default 1 day). */
  touchEveryMs?: number;
  /** The same (tenant, scope, version) index directory is listed at most this often (default 2 s). */
  indexListMinMs?: number;
  /** Index objects read per listing, newest first (default 100). */
  indexReadMax?: number;
  log?: Log;
  metrics?: Counters;
};

/** How long a local copy just handed to a reader is kept out of the local LRU. */
const READ_GRACE_MS = 60_000;

/** A blob being copied from S3 to this host's disk. */
export class Fill {
  written = 0;
  done = false;
  error: Error | null = null;
  readonly tmp: string;
  readonly final: string;
  readonly size: number;
  private waiters = new Set<() => void>();
  readonly finished: Promise<void>;

  constructor(readonly e: Entry, store: Store, run: (f: Fill) => Promise<void>) {
    this.final = store.blobPath(e);
    this.tmp = `${this.final}.${randomId()}.fill`;
    this.size = e.size ?? 0;
    mkdirSync(join(this.final, '..'), { recursive: true });
    closeSync(openSync(this.tmp, 'w'));
    this.finished = run(this).then(
      () => { this.done = true; this.wake(); },
      err => { this.error = err instanceof Error ? err : new Error(String(err)); this.wake(); },
    );
  }

  progress(n: number) { this.written += n; this.wake(); }
  private wake() { const w = [...this.waiters]; this.waiters.clear(); for (const f of w) f(); }

  /** Resolves once `n` bytes are on disk (or the fill ended either way). `Infinity`: once verified. */
  async waitFor(n: number): Promise<void> {
    while (!this.done && !this.error && (n === Infinity || this.written < n)) {
      await new Promise<void>(r => this.waiters.add(r));
    }
  }

  /**
   * Bytes [start, end] as they arrive. The chunk holding the last byte waits
   * for the checksum, so a corrupt object never reaches the client whole.
   */
  stream(start: number, end: number): ReadableStream<Uint8Array> {
    let pos = start;
    let fh: FileHandle | null = null;
    const CHUNK = 1 << 20;
    const close = async () => { const h = fh; fh = null; await h?.close().catch(() => {}); };
    return new ReadableStream<Uint8Array>({
      pull: async ctl => {
        try {
          if (pos > end) { await close(); ctl.close(); return; }
          const upto = Math.min(end + 1, pos + CHUNK);
          await this.waitFor(upto >= this.size ? Infinity : upto);
          if (this.error) throw this.error;
          if (!fh) {
            // The fill renames tmp to final when it is done; an open handle survives that.
            fh = await open(this.tmp, 'r').catch(() => open(this.final, 'r'));
          }
          const buf = Buffer.allocUnsafe(upto - pos);
          let got = 0;
          while (got < buf.length) {
            const { bytesRead } = await fh.read(buf, got, buf.length - got, pos + got);
            if (bytesRead === 0) throw new Error('local copy shorter than its fill progress');
            got += bytesRead;
          }
          pos += got;
          ctl.enqueue(buf);
        } catch {
          // End short of Content-Length rather than erroring the stream: Bun
          // reports an errored body as an uncaught error, and a short body
          // already reads as a broken transfer to the toolkit, which then
          // treats the restore as a miss. The fill has logged why.
          await close();
          ctl.close();
        }
      },
      cancel: close,
    });
  }
}

export class Replicator {
  private inFlight = new Set<number>();
  private fills = new Map<string, Fill>();
  /** Blob id → when a reader was last handed its local copy (see trimLocal). */
  private handedOut = new Map<string, number>();
  /** Index directory → when it was last listed, and the listing in flight. */
  private listed = new Map<string, { at: number; p: Promise<void> | null }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private pumping: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  private log: Log;
  private m: Counters;
  readonly concurrency: number;
  readonly localMaxBytes: number | undefined;
  readonly retentionMs: number;

  constructor(readonly store: Store, readonly s3: S3Tier, private o: ReplicatorOptions = {}) {
    this.concurrency = o.concurrency ?? 2;
    this.localMaxBytes = o.localMaxBytes;
    this.retentionMs = o.retentionMs ?? 7 * 24 * 3600_000;
    this.log = o.log ?? (() => {});
    this.m = o.metrics ?? { inc() {} };
  }

  /** Start polling the queue (and resume whatever a previous run left). */
  start() {
    this.stopped = false;
    if (!this.timer) this.timer = setInterval(() => this.kick(), this.o.pollMs ?? 2000);
    this.kick();
  }

  /** Stop taking new uploads; in-flight ones finish (or are retried by the next run). */
  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Look at the queue now (after a finalize). Never throws. */
  kick(): void {
    if (this.stopped) return;
    if (this.pumping) { this.again = true; return; }
    this.pumping = this.pump().catch(err => this.log('s3 upload queue', { err: String(err) })).finally(() => {
      this.pumping = null;
      if (this.again) { this.again = false; this.kick(); }
    });
  }

  private async pump(now = Date.now()) {
    const free = this.concurrency - this.inFlight.size;
    if (free <= 0) return;
    for (const e of this.store.uploadQueue([...this.inFlight], free, now)) {
      this.inFlight.add(e.id);
      void this.upload(e).finally(() => { this.inFlight.delete(e.id); this.kick(); });
    }
  }

  private async upload(e: Entry): Promise<void> {
    const path = this.store.blobPath(e);
    if (!existsSync(path)) {
      if (!this.live(e)) return; // evicted before its turn
      // Committed here, never uploaded, and the file is gone (disk wiped):
      // the entry is lost. Drop the row so lookups stop finding it.
      this.log('s3 upload: local blob missing, dropping entry', { id: e.id, blob: e.blob_id });
      await this.store.delete(e.id);
      return;
    }
    const t0 = Date.now();
    try {
      const d = await this.s3.put(path, e);
      // The index object last: an entry is findable from another host only once its bytes are there.
      await this.s3.putManifest(e, d.sha256);
      if (!this.store.markUploaded(e, d.sha256)) {
        // Evicted while it was uploading.
        await this.s3.delete(e).catch(() => {});
        return;
      }
      this.m.inc('s3_uploads_total');
      this.m.inc('s3_bytes_up_total', d.size);
      this.log('s3 uploaded', { id: e.id, bytes: d.size, parts: d.parts, ms: Date.now() - t0 });
    } catch (err) {
      // Evicted while it was uploading (the file went with it, typically
      // ENOENT): nothing to copy and nothing to retry.
      if (!this.live(e)) {
        await this.s3.delete(e).catch(() => {});
        return;
      }
      const attempts = (e.s3_attempts ?? 0) + 1;
      const base = this.o.backoffBaseMs ?? 1000, max = this.o.backoffMaxMs ?? 5 * 60_000;
      const delay = Math.min(max, base * 2 ** Math.min(attempts - 1, 20)) * (0.8 + Math.random() * 0.4);
      try { this.store.markUploadFailed(e.id, attempts, Date.now() + Math.round(delay), String(err)); } catch { /* closed */ }
      this.m.inc('s3_upload_failures_total');
      this.log('s3 upload failed', { id: e.id, attempts, retryInMs: Math.round(delay), err: String(err).slice(0, 200) });
    }
  }

  /** The entry is still there (not evicted since it was queued). A metadata error counts as yes. */
  private live(e: Entry): boolean {
    try { const r = this.store.get(e.id); return !!r && r.blob_id === e.blob_id && r.state === 'committed'; } catch { return true; }
  }

  /** Entries not in S3 yet: what losing this host now would lose. */
  pending() { return this.store.uploadPending(); }

  /** Resolves once the upload queue is empty (tests, graceful shutdown). */
  async drain(timeoutMs = 30_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      if (this.pending().entries === 0 && this.inFlight.size === 0) return;
      if (Date.now() > until) throw new Error('s3 upload queue did not drain');
      // Retry now rather than waiting out the backoff.
      this.store.retryUploadsNow();
      this.kick();
      await Bun.sleep(25);
    }
  }

  // ─── index sync ──────────────────────────────────────────────────────────

  /**
   * Take in the tenant's entries of one (scope, version) from the S3 index
   * that this host has no row for: Store.lookup calls it on a local miss.
   * Listings of one directory are shared while in flight and at most one per
   * indexListMinMs; the newest indexReadMax index objects are read.
   */
  async syncIndex(t: Tenant, scope: string, version: string): Promise<void> {
    const dir = this.s3.indexDir(t, scope, version);
    const cur = this.listed.get(dir);
    if (cur?.p) return cur.p;
    if (cur && Date.now() - cur.at < (this.o.indexListMinMs ?? 2000)) return;
    const p = this.listIndex(t, scope, version, dir).finally(() => this.listed.set(dir, { at: Date.now(), p: null }));
    this.listed.set(dir, { at: Date.now(), p });
    if (this.listed.size > 10_000) this.listed.delete(this.listed.keys().next().value!);
    return p;
  }

  private async listIndex(t: Tenant, scope: string, version: string, dir: string): Promise<void> {
    this.m.inc('s3_index_lists_total');
    const objs: Array<{ key: string; lastModified: number; blobId: string }> = [];
    for await (const o of this.s3.list(dir.slice(this.s3.prefix.length))) {
      const blobId = this.s3.blobIdOf(o.key);
      if (blobId && o.key.endsWith('.json')) objs.push({ key: o.key, lastModified: o.lastModified, blobId });
    }
    if (!objs.length) return;
    const known = this.store.knownBlobIds(objs.map(o => o.blobId));
    const fresh = objs.filter(o => !known.has(o.blobId)).sort((a, b) => b.lastModified - a.lastModified).slice(0, this.o.indexReadMax ?? 100);
    let n = 0;
    await Promise.all(fresh.map(async o => {
      const m = await this.s3.getManifest(o.key, { ...t, scope, version }).catch(err => { this.log('s3 index read', { key: o.key, err: String(err).slice(0, 200) }); return null; });
      if (m && this.store.importRemote(m, o.lastModified)) n++;
    }));
    if (n) { this.m.inc('s3_index_imported_total', n); this.log('s3 index imported', { org: t.orgId, repo: t.repoId, entries: n }); }
  }

  /** A hit on an entry in S3: re-write its index object (marks it used) when it was last marked over touchEveryMs ago. */
  touchRemote(e: Entry, now = Date.now()): void {
    if (e.s3_at == null || !e.sha256) return;
    if (now - (e.s3_touched_at ?? 0) < (this.o.touchEveryMs ?? 24 * 3600_000)) return;
    try { this.store.markTouched(e.id, now); } catch { return; }
    void this.s3.putManifest(e, e.sha256).catch(err => this.log('s3 index touch', { blob: e.blob_id, err: String(err).slice(0, 200) }));
  }

  // ─── fills ───────────────────────────────────────────────────────────────

  /** The fill for an entry, starting one if none is running. */
  fill(e: Entry): Fill {
    const cur = this.fills.get(e.blob_id);
    if (cur && !cur.error) return cur;
    const f = new Fill(e, this.store, fl => this.runFill(fl));
    this.fills.set(e.blob_id, f);
    void f.finished.then(() => {
      if (this.fills.get(e.blob_id) === f) this.fills.delete(e.blob_id);
      // Whoever asked for this fill has not necessarily opened the file yet.
      if (!f.error) this.handOut(e.blob_id);
      if (!f.error) void this.trimLocal().catch(err => this.log('local lru', { err: String(err) }));
    });
    return f;
  }

  private async runFill(f: Fill): Promise<void> {
    const e = f.e;
    const sha = new Bun.CryptoHasher('sha256');
    const t0 = Date.now();
    const fh = await open(f.tmp, 'w');
    try {
      try {
        for await (const chunk of this.s3.stream(e) as unknown as AsyncIterable<Uint8Array>) {
          if (f.written + chunk.byteLength > f.size) {
            throw new Error(`s3 object exceeds entry size ${f.size}`);
          }
          let off = 0;
          while (off < chunk.byteLength) off += (await fh.write(chunk, off, chunk.byteLength - off)).bytesWritten;
          sha.update(chunk);
          f.progress(chunk.byteLength);
        }
      } finally {
        await fh.close();
      }
      if (f.written !== f.size) throw new Error(`s3 object is ${f.written} bytes, entry says ${f.size}`);
      const got = sha.digest('hex');
      if (e.sha256 && got !== e.sha256) throw new Error(`s3 object checksum mismatch: ${got}, uploaded ${e.sha256}`);
      await rename(f.tmp, f.final);
      this.m.inc('s3_fills_total');
      this.m.inc('s3_bytes_down_total', f.written);
      this.log('s3 fill', { id: e.id, bytes: f.written, ms: Date.now() - t0 });
    } catch (err) {
      await rm(f.tmp, { force: true });
      this.m.inc('s3_fill_failures_total');
      this.log('s3 fill failed', { id: e.id, blob: e.blob_id, err: String(err).slice(0, 200) });
      // The object is gone or corrupt: no host can restore it, so drop the
      // row here and what is left of it in S3; the key is free again.
      if (isNotFound(err) || /checksum mismatch|bytes, entry says/.test(String(err))) await this.store.delete(e.id, { remote: true });
      throw err;
    }
  }

  // ─── local disk ──────────────────────────────────────────────────────────

  /** Mark a local copy as just used (the local LRU's clock is the file's mtime). */
  touch(e: Entry) {
    const now = new Date();
    this.handOut(e.blob_id);
    try { utimesSync(this.store.blobPath(e), now, now); } catch { /* not local */ }
  }

  /** Only recorded with a local budget: without one nothing trims, or prunes the map. */
  private handOut(blobId: string) {
    if (this.localMaxBytes) this.handedOut.set(blobId, Date.now());
  }

  /**
   * Bring local copies under localMaxBytes, least recently used first. Only
   * copies of entries already in S3 go (they can be filled again); an entry
   * whose only copy is here is never evicted locally, and neither is one a
   * reader was handed in the last READ_GRACE_MS: the download that follows a
   * lookup, or a fill's reader, may not have opened it yet, and unlinking it
   * first would serve a short body or none. Until they age out the budget
   * can be exceeded.
   */
  async trimLocal(): Promise<number> {
    if (!this.localMaxBytes) return 0;
    const now = Date.now();
    for (const [id, at] of this.handedOut) if (now - at > READ_GRACE_MS) this.handedOut.delete(id);
    const files = this.store.localBlobs().filter(f => !f.file.endsWith('.fill'));
    let total = files.reduce((s, f) => s + f.size, 0);
    if (total <= this.localMaxBytes) return 0;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const rows = this.store.s3State(files.map(f => f.blobId));
    let n = 0;
    for (const f of files) {
      if (total <= this.localMaxBytes) break;
      const r = rows.get(f.blobId);
      // No row: an orphan, gcOrphanBlobs' (or a finalize between rename and commit).
      if (!r || r.s3_at === null) continue;
      if (this.fills.has(f.blobId) || this.handedOut.has(f.blobId)) continue;
      rmSync(f.path, { force: true });
      total -= f.size;
      n++;
    }
    if (n) { this.m.inc('local_evicted_total', n); this.log('local lru', { evicted: n, bytes: total }); }
    return n;
  }

  /**
   * The S3 sweep: index objects older than the retention (not marked used
   * since) go with their blobs; blobs with no index object older than
   * minAgeMs (default 1 h) go. Every host runs it; deletes are idempotent.
   */
  async sweep(o: { minAgeMs?: number; now?: number } = {}): Promise<{ expired: number; orphans: number }> {
    const now = o.now ?? Date.now();
    const indexed = new Set<string>();
    let expired = 0, orphans = 0;
    for await (const obj of this.s3.list('index/')) {
      const blobKey = this.s3.blobKeyOfIndex(obj.key);
      if (!blobKey) continue;
      if (now - obj.lastModified > this.retentionMs) {
        await this.s3.deleteKey(obj.key).catch(err => this.log('s3 expire', { key: obj.key, err: String(err) }));
        await this.s3.deleteKey(blobKey).catch(err => this.log('s3 expire', { key: blobKey, err: String(err) }));
        expired++;
        continue;
      }
      indexed.add(blobKey);
    }
    for await (const obj of this.s3.list('blobs/')) {
      if (indexed.has(obj.key) || now - obj.lastModified < (o.minAgeMs ?? 3600_000)) continue;
      if (!this.s3.blobIdOf(obj.key)) continue;
      await this.s3.deleteKey(obj.key).catch(err => this.log('s3 orphan delete', { key: obj.key, err: String(err) }));
      orphans++;
    }
    if (expired) this.m.inc('s3_expired_total', expired);
    if (orphans) this.m.inc('s3_orphans_deleted_total', orphans);
    return { expired, orphans };
  }
}
