// The volume block sweep's engine, sharded by sha prefix so one org's sweep
// never holds that org's whole object listing or live set in memory.
//
// The key space is cut into shards by the leading hex digits of the sha (256
// shards of sha[:2] by default), taken a pass at a time. The retained roots
// are walked ONCE per run, not once per pass: every sha a volume reaches is
// appended, with its owner, to the local spill file of the pass its shard
// belongs to, and each pass then builds its slice of the live set from its own
// file. Memory is one pass's live slice, one shard's sizes, the spill buffers
// and a bounded cache of parsed map segments.
//
// Work is proportional to what changed. Commit roots, map segments and index
// pages are immutable and content addressed, so what a set of roots reaches
// never changes. Each live volume's reach (every page, segment and block sha
// its retained roots name) is recorded with the ids of those roots
// (encodeReach). The next run reads that one record instead of walking the
// volume; a volume that only gained roots walks just the new ones; one that
// lost any is walked again from scratch. A record that is missing, torn or of
// another version is ignored and the volume walked.
//
// Every rule of the whole-org sweep holds per shard: an object is a candidate
// only when unreferenced, older than the trash window and older than the oldest
// active intent; it is copied to trash and the original is deleted only if its
// mtime did not move (claim-on-dedup); held metadata and pending fast-acked
// blocks are live; live trash is restored; and any read or list error aborts
// before that shard deletes anything. A shard's decisions rest on a complete
// walk of every root, so shards finished before an abort are sound, and their
// progress is kept so the next run resumes where this one stopped.

import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ObjKind } from './s3';

export class SweepAbort extends Error {}

export type SweepListed = { key: string; size: number; mtimeMs: number };
export type SweepVolume = {
  id: string;
  /** Sorts oldest first; billing charges a shared object to the smallest. */
  ageKey: string;
  deleted: boolean;
};
export type SweepRoot = { imageKey: string; indexKey: string; commitId?: string; imageSha?: string; indexSha?: string };
/** A parsed commit root: its image's map segments and its index pages. */
export type ParsedRoot = { segments: Array<string | null | undefined>; pages: string[] };

/** The sweep's view of Postgres and the bucket, for one org. */
export interface SweepIO {
  /** The org's sweepable volumes, oldest first, a page at a time. */
  volumes(): AsyncIterable<SweepVolume[]>;
  roots(v: SweepVolume): Promise<SweepRoot[]>;
  /** null when the image or the index is missing. */
  readRoot(r: SweepRoot): Promise<ParsedRoot | null>;
  /** A map segment's block shas; null when missing everywhere. */
  readMap(sha: string): Promise<string[] | null>;
  /** Held inline metadata and pending blocks: live whatever the walk saw. Small. */
  held(): Promise<Iterable<string>>;
  oldestIntentMs(): Promise<number | null>;
  /** Objects of one kind whose sha starts with `shard`. */
  listObjects(kind: ObjKind, shard: string): AsyncIterable<SweepListed>;
  listTrash(kind: ObjKind, shard: string): AsyncIterable<SweepListed>;
  objKey(kind: ObjKind, sha: string): string;
  trashKey(kind: ObjKind, sha: string): string;
  stat(key: string): Promise<{ mtimeMs: number } | null>;
  copy(src: string, dst: string): Promise<void>;
  del(key: string): Promise<void>;
  loadProgress(): Promise<SweepProgress | null>;
  saveProgress(p: SweepProgress): Promise<void>;
  /** A live volume's recorded reach (encodeReach), or null. Without these every run walks every root. */
  loadReach?(v: SweepVolume): Promise<Uint8Array | null>;
  saveReach?(v: SweepVolume, body: Uint8Array): Promise<void>;
  /** Forget a deleted volume's record. */
  dropReach?(v: SweepVolume): Promise<void>;
}

/** What survives a restart: the run's clock, which shards are done, and the bill so far. */
export type SweepProgress = {
  now: number;
  shards: number;
  done: number[];
  bill: Record<string, number>;
  counters: SweepCounters;
};
export type SweepCounters = { live: number; listed: number; quarantined: number; skippedRelive: number; trashDeleted: number; trashRestored: number; deletedMissing: number };

export type SweepOpts = {
  now: number;
  trashMs: number;
  dryRun?: boolean;
  /** 1, 16 or 256 (sha[:0], sha[:1], sha[:2]). */
  shards?: number;
  /** Shards per pass: fewer passes against a smaller live slice. */
  shardsPerPass?: number;
  /** Shards listed and swept at once within a pass. */
  shardParallel?: number;
  /** Bound on the parsed map cache, in block shas held. */
  mapCacheShas?: number;
  parallel?: number;
  /** Volumes reached at once. */
  volumeParallel?: number;
  /** Resume a run whose progress is younger than this. */
  resumeMs?: number;
  /** Called as the sweep makes progress, and before each batch of deletes: throws (a lost lease) to stop it. */
  alive?: () => void;
  /** Start no further pass after this (epoch ms); what finished is kept and the next call resumes. */
  deadline?: number;
  /** Where the pass spill files go (default: the OS temp dir). */
  tmpDir?: string;
};

export type SweepOutcome = SweepCounters & {
  /** Billed bytes per live volume that owns something; absent until every shard is done. */
  bill: Map<string, number> | null;
  complete: boolean;
  resumed: boolean;
  now: number;
  /** Memory accounting: the largest live slice and map cache held at once. */
  peakLive: number;
  peakMapCache: number;
  mapReads: number;
  /** Roots parsed this call, and live volumes whose recorded reach was used unchanged. */
  rootReads: number;
  reachHits: number;
};

export const DEFAULT_SHARDS = 256;
export const DEFAULT_SHARDS_PER_PASS = 16;
const DEFAULT_MAP_CACHE_SHAS = 2_000_000;
const KINDS: ObjKind[] = ['blocks', 'maps', 'idx'];

/** Runs fn over items, at most `limit` at a time; the first failure rejects. */
export async function eachLimit<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (failed === null && next < items.length) {
      const x = items[next++]!;
      try { await fn(x); } catch (e) { failed ??= e; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed !== null) throw failed;
}

export function shardPrefixes(n: number): string[] {
  const width = n === 1 ? 0 : n === 16 ? 1 : n === 256 ? 2 : -1;
  if (width < 0) throw new Error(`sweep shards must be 1, 16 or 256, not ${n}`);
  if (!width) return [''];
  return Array.from({ length: n }, (_, i) => i.toString(16).padStart(width, '0'));
}

/** Parsed map segments, least recently used first out, bounded by the shas they hold. */
export class MapCache {
  private m = new Map<string, string[]>();
  size = 0;
  peak = 0;
  constructor(private cap: number) {}
  get(k: string): string[] | undefined {
    const v = this.m.get(k);
    if (v) { this.m.delete(k); this.m.set(k, v); }
    return v;
  }
  set(k: string, v: string[]): void {
    if (v.length > this.cap || this.m.has(k)) return;
    this.m.set(k, v);
    this.size += v.length;
    for (const [ek, ev] of this.m) {
      if (this.size <= this.cap) break;
      this.m.delete(ek);
      this.size -= ev.length;
    }
    this.peak = Math.max(this.peak, this.size);
  }
}

// ── a volume's recorded reach ─────────────────────────────────────────────
// "PTVR" u16 version, u16 0 | u32 roots, 16 bytes each | u32 shas, 32 bytes
// each | sha256 of everything before it.

const REACH_MAGIC = 0x52565450; // "PTVR" little endian

/** A root's identity: its keys and, when known, the shas of its content. */
export function rootId(r: SweepRoot): string {
  return createHash('sha256').update(`${r.imageKey}\0${r.indexKey}\0${r.imageSha ?? ''}\0${r.indexSha ?? ''}`).digest('hex').slice(0, 32);
}

export function encodeReach(roots: string[], shas: Iterable<string>): Uint8Array {
  const list = [...shas];
  const body = Buffer.alloc(12 + roots.length * 16 + 4 + list.length * 32 + 32);
  body.writeUInt32LE(REACH_MAGIC, 0);
  body.writeUInt16LE(1, 4);
  body.writeUInt32LE(roots.length, 8);
  let o = 12;
  for (const r of roots) { body.write(r, o, 16, 'hex'); o += 16; }
  body.writeUInt32LE(list.length, o); o += 4;
  for (const s of list) { if (s.length !== 64 || body.write(s, o, 32, 'hex') !== 32) throw new SweepAbort(`malformed sha ${s}`); o += 32; }
  createHash('sha256').update(body.subarray(0, o)).digest().copy(body, o);
  return new Uint8Array(body.buffer, body.byteOffset, o + 32);
}

/** The roots and raw 32-byte shas of a record, or null when it is not a whole, valid one. */
export function decodeReach(raw: Uint8Array): { roots: Set<string>; shas: Buffer; n: number } | null {
  const b = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (b.length < 12 + 4 + 32 || b.readUInt32LE(0) !== REACH_MAGIC || b.readUInt16LE(4) !== 1) return null;
  const nr = b.readUInt32LE(8);
  let o = 12 + nr * 16;
  if (o + 4 + 32 > b.length) return null;
  const n = b.readUInt32LE(o); o += 4;
  if (o + n * 32 + 32 !== b.length) return null;
  const want = createHash('sha256').update(b.subarray(0, o + n * 32)).digest();
  if (!want.equals(b.subarray(o + n * 32))) return null;
  const roots = new Set<string>();
  for (let i = 0; i < nr; i++) roots.add(b.toString('hex', 12 + i * 16, 28 + i * 16));
  return { roots, shas: b.subarray(o, o + n * 32), n };
}

// ── the per-pass spill ────────────────────────────────────────────────────
// Records of 36 bytes: u32 owner (a volume's index, or NONE) and the raw sha.

const NONE = 0xffffffff;
const REC = 36;
const CHUNK = REC * 32_768;

class Spill {
  private cur: Buffer[] = [];
  private off: number[] = [];
  private chain: Promise<void>[] = [];
  private files: string[] = [];
  private constructor(private dir: string) {}
  static async open(passes: number, base?: string): Promise<Spill> {
    const s = new Spill(await mkdtemp(join(base ?? tmpdir(), 'pt-vol-sweep-')));
    for (let p = 0; p < passes; p++) {
      s.files.push(join(s.dir, `pass-${p}`));
      await writeFile(s.files[p]!, '');
      s.cur.push(Buffer.allocUnsafe(CHUNK));
      s.off.push(0);
      s.chain.push(Promise.resolve());
    }
    return s;
  }
  add(p: number, owner: number, src: Buffer, at: number): void {
    if (this.off[p]! + REC > CHUNK) this.flush(p);
    const b = this.cur[p]!;
    b.writeUInt32LE(owner, this.off[p]!);
    src.copy(b, this.off[p]! + 4, at, at + 32);
    this.off[p]! += REC;
  }
  private flush(p: number): void {
    if (!this.off[p]) return;
    const data = this.cur[p]!.subarray(0, this.off[p]);
    this.cur[p] = Buffer.allocUnsafe(CHUNK);
    this.off[p] = 0;
    this.chain[p] = this.chain[p]!.then(() => appendFile(this.files[p]!, data));
    this.chain[p]!.catch(() => {}); // surfaced by seal()
  }
  async seal(): Promise<void> {
    for (let p = 0; p < this.files.length; p++) this.flush(p);
    await Promise.all(this.chain);
    this.cur = [];
  }
  async *read(p: number): AsyncGenerator<Buffer> {
    const fh = await open(this.files[p]!, 'r');
    try {
      const buf = Buffer.allocUnsafe(CHUNK);
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, CHUNK, null);
        if (!bytesRead) return;
        if (bytesRead % REC) throw new SweepAbort('torn spill read');
        yield buf.subarray(0, bytesRead);
      }
    } finally { await fh.close(); }
  }
  async close(): Promise<void> { await rm(this.dir, { recursive: true, force: true }); }
}

const zero = (): SweepCounters => ({ live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0, deletedMissing: 0 });

/** One org's sweep, shard by shard. Throws on abort; what finished before it is kept in progress. */
export async function sweepSharded(io: SweepIO, opts: SweepOpts): Promise<SweepOutcome> {
  const nShards = opts.shards ?? DEFAULT_SHARDS;
  const prefixes = shardPrefixes(nShards);
  const plen = prefixes[0]!.length;
  const perPass = Math.max(1, Math.min(nShards, opts.shardsPerPass ?? DEFAULT_SHARDS_PER_PASS));
  const par = opts.parallel ?? 32;
  const cache = new MapCache(opts.mapCacheShas ?? DEFAULT_MAP_CACHE_SHAS);
  const alive = opts.alive ?? (() => {});

  // Resume an unfinished run at its own clock: judged by a later `now`, the
  // shards it already did and the ones it has left would disagree.
  let now = opts.now;
  let counters = zero();
  const done = new Set<number>();
  const bill = new Map<string, number>();
  let resumed = false;
  if (!opts.dryRun) {
    const p = await io.loadProgress();
    if (p && p.shards === nShards && opts.now - p.now < (opts.resumeMs ?? 20 * 3_600_000) && p.now <= opts.now) {
      now = p.now;
      counters = { ...zero(), ...p.counters };
      for (const i of p.done) done.add(i);
      for (const [k, v] of Object.entries(p.bill)) bill.set(k, v);
      resumed = true;
    }
  }
  let saving: Promise<void> = Promise.resolve();
  const save = () => {
    if (opts.dryRun) return saving;
    const snap: SweepProgress = { now, shards: nShards, done: [...done].sort((a, b) => a - b), bill: Object.fromEntries(bill), counters: { ...counters } };
    saving = saving.then(() => io.saveProgress(snap));
    return saving;
  };
  if (!resumed && !opts.dryRun) await save();

  const todo = prefixes.map((_, i) => i).filter((i) => !done.has(i));
  const passes: number[][] = [];
  for (let at = 0; at < todo.length; at += perPass) passes.push(todo.slice(at, at + perPass));
  const passOf = new Int32Array(nShards).fill(-1);
  passes.forEach((pass, p) => { for (const i of pass) passOf[i] = p; });
  const shardOfRaw = (b: Buffer, at: number) => plen === 0 ? 0 : plen === 1 ? b[at]! >> 4 : b[at]!;

  let peakLive = 0;
  let mapReads = 0;
  let rootReads = 0;
  let reachHits = 0;
  if (!passes.length) {
    await saving;
    return { ...counters, bill: done.size === nShards ? bill : null, complete: done.size === nShards, resumed, now, peakLive, peakMapCache: 0, mapReads, rootReads, reachHits };
  }

  const spill = await Spill.open(passes.length, opts.tmpDir);
  try {
    // 1. Every sha every retained root reaches, once, into the spill of its
    //    pass. Owner: the index of the volume (live) or NONE (a deleted
    //    volume or held metadata: live, but billed to nobody).
    const ages: string[] = [];
    const ids: string[] = [];
    const emitRaw = (owner: number, raw: Buffer, n: number) => {
      for (let i = 0; i < n; i++) {
        const p = passOf[shardOfRaw(raw, i * 32)]!;
        if (p >= 0) spill.add(p, owner, raw, i * 32);
      }
    };
    const tmp = Buffer.alloc(32);
    const emitHex = (owner: number, sha: string) => {
      if (sha.length !== 64 || tmp.write(sha, 0, 32, 'hex') !== 32) throw new SweepAbort(`malformed sha ${sha}`);
      const p = passOf[shardOfRaw(tmp, 0)]!;
      if (p >= 0) spill.add(p, owner, tmp, 0);
    };
    let rootsSeen = 0;
    let reached = 0;
    const missing = { n: 0 };
    const readMap = async (sha: string): Promise<string[] | null> => {
      const hit = cache.get(sha);
      if (hit) return hit;
      mapReads++;
      const shas = await io.readMap(sha);
      if (shas) cache.set(sha, shas);
      return shas;
    };
    /** What `roots` of `v` reach, walked. Strict for a live volume; a deleted one's losses are counted. */
    const walkRoots = async (v: SweepVolume, roots: SweepRoot[], into: Set<string>): Promise<boolean> => {
      let whole = true;
      const seenMaps = new Set<string>();
      const walk = async (r: SweepRoot) => {
        rootReads++;
        const root = await io.readRoot(r);
        if (!root) throw new SweepAbort(`commit root missing: ${r.imageKey}`);
        for (const p of root.pages) into.add(p);
        const segs: string[] = [];
        for (const seg of root.segments) {
          if (!seg) continue;
          into.add(seg);
          if (seenMaps.has(seg)) continue;
          seenMaps.add(seg);
          segs.push(seg);
        }
        await eachLimit(segs, par, async (seg) => {
          const blocks = await readMap(seg);
          if (!blocks) {
            if (!v.deleted) throw new SweepAbort(`maps/${seg} is referenced but missing`);
            missing.n++;
            whole = false;
            return;
          }
          for (const b of blocks) into.add(b);
        });
      };
      // A deleted volume's roots are kept only through the trash window and
      // nothing live depends on them: one missing or torn must not stop the
      // org's reclamation. What a live volume shares with it is protected by
      // that volume's own walk.
      await eachLimit(roots, par, v.deleted ? async (r) => { try { await walk(r); } catch { missing.n++; whole = false; } } : walk);
      return whole;
    };
    const reach = async (v: SweepVolume, owner: number) => {
      alive();
      const roots = await io.roots(v);
      rootsSeen += roots.length;
      if (v.deleted) {
        const shas = new Set<string>();
        await walkRoots(v, roots, shas);
        for (const s of shas) emitHex(owner, s);
        reached += shas.size;
        if (!opts.dryRun) await io.dropReach?.(v).catch(() => {});
        return;
      }
      const rids = roots.map(rootId);
      const cur = new Set(rids);
      const raw = io.loadReach ? await io.loadReach(v) : null;
      const rec = raw ? decodeReach(raw) : null;
      const usable = rec !== null && [...rec.roots].every((r) => cur.has(r));
      if (usable && rec!.roots.size === cur.size) {
        reachHits++;
        emitRaw(owner, rec!.shas, rec!.n);
        reached += rec!.n;
        return;
      }
      // Gained roots only: walk the new ones on top of the record. Lost any
      // (or no usable record): walk them all.
      const shas = new Set<string>();
      if (usable) for (let i = 0; i < rec!.n; i++) shas.add(rec!.shas.toString('hex', i * 32, i * 32 + 32));
      await walkRoots(v, usable ? roots.filter((_, i) => !rec!.roots.has(rids[i]!)) : roots, shas);
      for (const s of shas) emitHex(owner, s);
      reached += shas.size;
      // A record is a cache: failing to write one only costs the next run a walk.
      if (!opts.dryRun && io.saveReach) await io.saveReach(v, encodeReach([...cur], shas)).catch(() => {});
    };
    for await (const page of io.volumes()) {
      const owners = page.map((v) => {
        if (v.deleted) return NONE;
        ages.push(v.ageKey);
        ids.push(v.id);
        return ids.length - 1;
      });
      await eachLimit(page.map((v, i) => ({ v, owner: owners[i]! })), opts.volumeParallel ?? 8, ({ v, owner }) => reach(v, owner));
    }
    for (const s of await io.held()) { reached++; emitHex(NONE, s); }
    if (!reached && rootsSeen) throw new SweepAbort('empty live set while retained commits exist');
    if (!resumed) counters.deletedMissing = missing.n;
    await spill.seal();

    for (let pi = 0; pi < passes.length; pi++) {
      if (pi > 0 && opts.deadline !== undefined && Date.now() > opts.deadline) break;
      alive();
      const pass = passes[pi]!;
      // This pass's slice of the live set. Value: the oldest live volume
      // reaching the sha, NONE when only deleted volumes or held metadata do.
      const live = new Map<string, number>();
      for await (const chunk of spill.read(pi)) {
        for (let o = 0; o < chunk.length; o += REC) {
          const owner = chunk.readUInt32LE(o);
          const sha = chunk.toString('hex', o + 4, o + REC);
          const cur = live.get(sha);
          if (cur === undefined || (owner !== NONE && (cur === NONE || ages[owner]! < ages[cur]!))) live.set(sha, owner);
        }
      }
      peakLive = Math.max(peakLive, live.size);
      counters.live += live.size;

      // 2. The oldest active intent bounds what may be old enough to reclaim.
      const oldestIntentMs = await io.oldestIntentMs();
      const cutoff = now - opts.trashMs;
      const candidate = (o: SweepListed, sha: string) => Number.isFinite(o.mtimeMs) && !live.has(sha) && o.mtimeMs < cutoff
        && (oldestIntentMs === null || o.mtimeMs < oldestIntentMs);

      // 3. Each shard of the pass: list, quarantine, empty its trash, bill.
      await eachLimit(pass, opts.shardParallel ?? 4, async (i) => {
        alive();
        const shard = prefixes[i]!;
        const sizes = new Map<string, number>();
        const justQuarantined = new Set<string>();
        const quarantine = async (c: { key: string; kind: ObjKind; sha: string; mtimeMs: number }) => {
          const tk = io.trashKey(c.kind, c.sha);
          await io.copy(c.key, tk);
          const st = await io.stat(c.key);
          if (st && st.mtimeMs !== c.mtimeMs) {
            // Claimed by a deduping writer since it was listed: withdraw the copy.
            await io.del(tk);
            counters.skippedRelive++;
            return;
          }
          if (st) await io.del(c.key);
          justQuarantined.add(tk);
          counters.quarantined++;
        };
        const drain = async <T>(items: T[], fn: (x: T) => Promise<void>) => { if (items.length) { alive(); await eachLimit(items, par, fn); } };
        for (const kind of KINDS) {
          let page: Array<{ key: string; kind: ObjKind; sha: string; mtimeMs: number }> = [];
          for await (const o of io.listObjects(kind, shard)) {
            const sha = o.key.slice(o.key.lastIndexOf('/') + 1);
            counters.listed++;
            sizes.set(sha, o.size);
            if (!candidate(o, sha) || opts.dryRun) continue;
            page.push({ key: o.key, kind, sha, mtimeMs: o.mtimeMs });
            if (page.length >= 1000) { await drain(page, quarantine); page = []; }
          }
          await drain(page, quarantine);
        }
        if (!opts.dryRun) {
          for (const kind of KINDS) {
            const handle = async (o: SweepListed) => {
              const sha = o.key.slice(o.key.lastIndexOf('/') + 1);
              // What this pass moved to the trash sits there a full window
              // whatever the clocks say.
              const act = justQuarantined.has(o.key) && !live.has(sha) ? 'keep' : trashAction({ sha, mtimeMs: o.mtimeMs }, live, now, opts.trashMs);
              if (act === 'keep') return;
              if (act === 'restore') {
                const orig = io.objKey(kind, sha);
                if (!(await io.stat(orig))) await io.copy(o.key, orig);
                await io.del(o.key);
                counters.trashRestored++;
                return;
              }
              await io.del(o.key);
              counters.trashDeleted++;
            };
            let page: SweepListed[] = [];
            for await (const o of io.listTrash(kind, shard)) {
              page.push(o);
              if (page.length >= 1000) { await drain(page, handle); page = []; }
            }
            await drain(page, handle);
          }
        }
        // Billed bytes: each distinct live object's stored size, charged to the
        // oldest live volume reaching it.
        for (const [sha, size] of sizes) {
          const owner = live.get(sha);
          if (owner === undefined || owner === NONE) continue;
          const id = ids[owner]!;
          bill.set(id, (bill.get(id) ?? 0) + size);
        }
        done.add(i);
        await save();
      });
    }
  } finally {
    await spill.close().catch(() => {});
  }
  await saving;
  return { ...counters, bill: done.size === nShards ? bill : null, complete: done.size === nShards, resumed, now, peakLive, peakMapCache: cache.peak, mapReads, rootReads, reachHits };
}

/**
 * What the trash pass does with one trash object. A live sha is restored
 * (copied back unless its original exists) and its trash copy dropped: a
 * restore, fork or tag of an expired-but-unpurged commit makes blocks live
 * again after the sweep quarantined them, and deleting them here would leave
 * that head pointing at nothing. Anything else is deleted once it has sat a
 * full window, and kept until then.
 */
export function trashAction(o: { sha: string; mtimeMs: number }, live: { has(sha: string): boolean }, now: number, trashMs: number): 'restore' | 'delete' | 'keep' {
  if (live.has(o.sha)) return 'restore';
  return Number.isFinite(o.mtimeMs) && o.mtimeMs < now - trashMs ? 'delete' : 'keep';
}
