// The volume block sweep's engine, sharded by sha prefix so one org's sweep
// never holds that org's whole object listing or live set in memory.
//
// The key space is cut into shards by the leading hex digits of the sha (256
// shards of sha[:2] by default). Shards are taken a pass at a time; each pass
// walks every retained root once, keeping only the shas that fall in its
// shards, then lists, quarantines and empties the trash of those shards alone.
// Memory is one pass's slice of the live set, one shard's sizes, and a bounded
// cache of parsed map segments (which is what makes re-walking the roots once
// per pass cheap).
//
// Every rule of the whole-org sweep holds per shard: an object is a candidate
// only when unreferenced, older than the trash window and older than the oldest
// active intent; it is copied to trash and the original is deleted only if its
// mtime did not move (claim-on-dedup); held metadata and pending fast-acked
// blocks are live; live trash is restored; and any read or list error aborts
// before that shard deletes anything. A shard's decisions rest on a complete
// walk of every root, so shards finished before an abort are sound, and their
// progress is kept so the next run resumes where this one stopped.

import type { ObjKind } from './s3';

export class SweepAbort extends Error {}

/** Prefixed to a deleted volume's age key: sorts after every live one, so a live volume always owns what it shares. */
const DELETED_RANK = '~';

export type SweepListed = { key: string; size: number; mtimeMs: number };
export type SweepVolume = {
  id: string;
  /** Sorts oldest first; billing charges a shared object to the smallest (live volumes first). */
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
  /** Shards per walk of the roots: fewer walks against a smaller live slice. */
  shardsPerPass?: number;
  /** Shards listed and swept at once within a pass. */
  shardParallel?: number;
  /** Bound on the parsed map cache, in block shas held. */
  mapCacheShas?: number;
  parallel?: number;
  /** Resume a run whose progress is younger than this. */
  resumeMs?: number;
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

const zero = (): SweepCounters => ({ live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0, deletedMissing: 0 });

/** One org's sweep, shard by shard. Throws on abort; what finished before it is kept in progress. */
export async function sweepSharded(io: SweepIO, opts: SweepOpts): Promise<SweepOutcome> {
  const nShards = opts.shards ?? DEFAULT_SHARDS;
  const prefixes = shardPrefixes(nShards);
  const plen = prefixes[0]!.length;
  const perPass = Math.max(1, Math.min(nShards, opts.shardsPerPass ?? DEFAULT_SHARDS_PER_PASS));
  const par = opts.parallel ?? 32;
  const cache = new MapCache(opts.mapCacheShas ?? DEFAULT_MAP_CACHE_SHAS);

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

  let peakLive = 0;
  let mapReads = 0;
  let missingCounted = resumed;
  const todo = prefixes.map((_, i) => i).filter((i) => !done.has(i));
  for (let at = 0; at < todo.length; at += perPass) {
    const pass = todo.slice(at, at + perPass);
    const inPass = new Set(pass.map((i) => prefixes[i]!));
    const want = (sha: string) => inPass.has(sha.slice(0, plen));

    // 1. This pass's slice of the live set. Value: the age key of the volume
    //    billed for the sha: the oldest live volume reaching it, else the
    //    oldest deleted one (still in the trash window, billed up to its
    //    delete), '' when only held metadata does (live, billed to nobody).
    const live = new Map<string, string>();
    const mark = (sha: string, v: SweepVolume | null) => {
      if (!want(sha)) return;
      const owner = !v ? '' : v.deleted ? `${DELETED_RANK}${v.ageKey}` : v.ageKey;
      const cur = live.get(sha);
      if (cur === undefined || (owner && (!cur || owner < cur))) live.set(sha, owner);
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
    for await (const page of io.volumes()) {
      await eachLimit(page, 4, async (v) => {
        const roots = await io.roots(v);
        rootsSeen += roots.length;
        const seenMaps = new Set<string>();
        const walk = async (r: SweepRoot) => {
          const root = await io.readRoot(r);
          if (!root) throw new SweepAbort(`commit root missing: ${r.imageKey}`);
          for (const p of root.pages) { reached++; mark(p, v); }
          const segs: string[] = [];
          for (const seg of root.segments) {
            if (!seg) continue;
            reached++;
            mark(seg, v);
            if (seenMaps.has(seg)) continue;
            seenMaps.add(seg);
            segs.push(seg);
          }
          await eachLimit(segs, par, async (seg) => {
            const blocks = await readMap(seg);
            if (!blocks) {
              if (!v.deleted) throw new SweepAbort(`maps/${seg} is referenced but missing`);
              missing.n++;
              return;
            }
            for (const b of blocks) { reached++; mark(b, v); }
          });
        };
        // A deleted volume's roots are kept only through the trash window and
        // nothing live depends on them: one missing or torn must not stop the
        // org's reclamation. What a live volume shares with it is protected by
        // that volume's own walk.
        await eachLimit(roots, par, v.deleted ? async (r) => { try { await walk(r); } catch { missing.n++; } } : walk);
      });
    }
    for (const s of await io.held()) { reached++; mark(s, null); }
    if (!reached && rootsSeen) throw new SweepAbort('empty live set while retained commits exist');
    if (!missingCounted) { counters.deletedMissing = missing.n; missingCounted = true; }
    peakLive = Math.max(peakLive, live.size);
    counters.live += live.size;

    // 2. The oldest active intent bounds what may be old enough to reclaim.
    const oldestIntentMs = await io.oldestIntentMs();
    const cutoff = now - opts.trashMs;
    const candidate = (o: SweepListed, sha: string) => Number.isFinite(o.mtimeMs) && !live.has(sha) && o.mtimeMs < cutoff
      && (oldestIntentMs === null || o.mtimeMs < oldestIntentMs);

    // 3. Each shard of the pass: list, quarantine, empty its trash, bill.
    await eachLimit(pass, opts.shardParallel ?? 4, async (i) => {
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
      for (const kind of KINDS) {
        let page: Array<{ key: string; kind: ObjKind; sha: string; mtimeMs: number }> = [];
        for await (const o of io.listObjects(kind, shard)) {
          const sha = o.key.slice(o.key.lastIndexOf('/') + 1);
          counters.listed++;
          sizes.set(sha, o.size);
          if (!candidate(o, sha) || opts.dryRun) continue;
          page.push({ key: o.key, kind, sha, mtimeMs: o.mtimeMs });
          if (page.length >= 1000) { await eachLimit(page, par, quarantine); page = []; }
        }
        await eachLimit(page, par, quarantine);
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
            if (page.length >= 1000) { await eachLimit(page, par, handle); page = []; }
          }
          await eachLimit(page, par, handle);
        }
      }
      // Billed bytes: each distinct live object's stored size, charged to the
      // volume that owns it (above).
      for (const [sha, size] of sizes) {
        const owner = live.get(sha);
        if (!owner) continue;
        const id = owner.slice(owner.lastIndexOf('|') + 1);
        bill.set(id, (bill.get(id) ?? 0) + size);
      }
      done.add(i);
      await save();
    });
  }
  await saving;
  return { ...counters, bill: done.size === nShards ? bill : null, complete: done.size === nShards, resumed, now, peakLive, peakMapCache: cache.peak, mapReads };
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
