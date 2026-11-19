// Which chunks the format 2 catalog (vol/chunks.ts) probably holds, kept in
// this process so a claim asks the database only about those.
//
// A claim used to read one cold index page per chunk whether the chunk was
// stored or not (a random sha lands on a random leaf of a PK far larger than
// the database's cache), so a commit of new data paid ~5 ms of disk per chunk
// to learn that none of it was stored. This filter is a Bloom filter of the
// shas the table holds for an org (ShaBloom): a chunk it does not hold is new
// and is answered at once; only the ones it holds are looked up. It never
// answers no for a sha it was given, so a chunk the table holds is always
// looked up, and every `stored` answer comes from a row the claim read.
//
// It is only a hint about a hint. A sha it holds that the table no longer
// does (a pack the sweep deleted, here or through another process, or one of
// the ~0.8% of new shas a Bloom filter answers yes) costs one lookup that
// finds nothing. A sha
// it misses (stored through another process since this one last read the
// table) costs that chunk's dedup: the writer stores it again, and its report
// counts it as already stored. Neither costs data: the catalog itself is
// only a hint, and every reuse goes through the host's ClaimPack. So every
// process keeps its own filter and nothing depends on two processes agreeing.
//
// The table is read in passes over its heap, in physical page ranges (a TID
// range scan per range, a short statement each, on the control pool, never on
// a request connection). One pass reads every org this process claims for at
// once, so its cost is one read of the heap whatever the number of orgs. A
// pass starts every FILTER_REBUILD_MS, which replaces every org's filter:
// rows other processes added in reused space, rows they dropped, and the
// stale positives this one gathered go no later than that. The first claim
// of an org this process has not seen starts one sooner, at most once per
// FILTER_PASS_MIN_MS and FILTER_EARLY_PASSES times per FILTER_REBUILD_MS (a
// deploy brings every org at once). An org a bound dropped is read again by
// the next rebuild, never sooner, so orgs that do not fit together cost no
// more passes than orgs that do. In between, a catch-up every
// FILTER_CATCHUP_MS reads the pages the table grew by, and this process's
// own reports apply at once. Until an org is read, its claims ask the
// database about every chunk, as before.
//
// Rows another process adds in reused space below the end of the last read
// (the other blue-green colour, a second control plane, space a sweep freed)
// are missed until the next rebuild: their chunks are stored again, and their
// reports count them as already stored. That is dedup, never data, and the
// catalog line's `already stored` shows how much.
//
// A restart does not start over. Every pass (and, at most every
// FILTER_SAVE_EVERY_MS, a catch-up) saves the filters to a snapshot in the
// unit's state directory (vol/chunkFilterStore.ts); the next process loads it
// on its first claim, keeps the rebuild due FILTER_REBUILD_MS after the
// snapshot's pass, and catches up from the pages it had read. A pass reads
// the whole heap through shared buffers, and prod's control plane restarts
// with every release: before snapshots each start read it twice (2026-11-03,
// ~510k pages, 64-109 s a pass), while statements beside it timed out.
//
// The table holds a sample of an org's chunks (vol/chunks.ts catalogKeep:
// ~1 row per 64 chunks, plus one per pack), so ~80 M entries are ~150 TB of
// unique data at 32 KiB a chunk; one row per chunk outgrew them at ~2.4 TB.
//
// Memory is bounded in bytes, not entries, and a large org is never dropped
// for its size. The filters were exact sets of 40-bit prefixes, 4 bytes an
// entry under a 16 M entry bound, and an org past it alone had no filter:
// prod's two largest writers (2026-11-06: ~27 M and ~17 M rows, the table 42 M
// and growing ~10 M a day) had every chunk of every claim looked up. A Bloom
// filter at 10 bits (1.25 bytes) an entry answers yes for ~0.8% of new
// chunks: FILTER_MAX_BYTES (96 MB) holds ~80 M entries at that precision.
// Past it a pass sizes every org at fewer bits an entry (5 bits: ~9% looked
// up, 2.5 bits: ~30%), so growth costs lookups, never a filter. A pass builds
// the next filters beside the live ones, so it at most doubles the bound.
// Adds and lookups are a few hashes each, so nothing holds the event loop.

/** Bits an entry is sized at while the byte bound holds every org at it: ~0.8% of new chunks are looked up. */
export const FILTER_BITS_PER_ENTRY = 10;
/** Hashes an entry sets at most (the best count at FILTER_BITS_PER_ENTRY is 7; fewer bits use fewer). */
const MAX_HASHES = 7;
/**
 * Bytes of every org's filter together, and again while a pass builds the
 * next ones beside them. 96 MB holds ~80 M entries at 10 bits; past that a
 * pass sizes every filter at fewer bits (FPR, not entries, gives way).
 */
export const FILTER_MAX_BYTES = 96 << 20;
/** A pass sizes an org's filter for this many times the entries its last read found: growth until the next rebuild keeps its precision. */
const FILTER_HEADROOM = 1.25;
/** The smallest layer, in entries (1280 bytes at 10 bits): an org first read starts here and grows. */
export const FILTER_MIN_CAP = 1024;
/**
 * Orgs filtered at once; the least recently claimed is dropped past it. The
 * byte bound is what holds memory; this one only bounds the org list a pass
 * sends.
 */
const FILTER_MAX_ORGS = 1024;
/** Orgs remembered past the filtered ones (a few bytes each), so an org a bound dropped is not new again. */
const MARKERS_PER_ORG = 4;
/** Heap pages read per statement (8 MB). */
export const FILTER_SCAN_PAGES = 1024;
/**
 * Pause between two statements of a pass. A pass reads the whole heap through
 * shared buffers (no bulk-read ring), so its pace is what the rest of the
 * database pays: prod 2026-11-13 21:55-22:12, 50 ms here read 5.35 M pages
 * (41 GB) in 17.7 min, ~79% of all disk reads, and the evicted working set put
 * the database's other reads on disk (db.silent 2 → 17 per 10 min, create p50
 * 87 → 379 ms). 400 ms spreads a pass over ~50 min at about a third of the rate,
 * and the hot pages keep their place in shared buffers meanwhile.
 */
export const FILTER_SCAN_PAUSE_MS = 400;
/**
 * A pass slows down when the database does: the pause after a statement is at
 * least twice that statement's own time (a third of the wall time reading, at
 * most), up to this. A quiet database reads 1024 pages in ~120-200 ms (prod
 * passes 2026-11-15/16: 6 M pages in 51-60 min), so the pause stays
 * FILTER_SCAN_PAUSE_MS. Prod 2026-11-16 17:50-18:10: the pass (running since
 * 17:08) overlapped the cas-gc full revalidate and an admin-rollups rebuild,
 * the disk reads saturated, statements on sandboxes rows waited on locks held
 * by slowed transactions (db.silent Lock/transactionid x26), background jobs
 * hit their statement timeout, and customer requests over 3 s went 0-4 -> 19-26
 * per 10 min. A fixed pause kept the pass reading at the same pace through it;
 * this one gives way, and catches up when the database is quiet again.
 */
export const FILTER_SCAN_PAUSE_MAX_MS = 10_000;

/** The pause after a statement that took `lastScanMs`: FILTER_SCAN_PAUSE_MAX_MS above says why. */
export function scanPause(baseMs: number, lastScanMs: number, maxMs = FILTER_SCAN_PAUSE_MAX_MS): number {
  return Math.min(Math.max(maxMs, baseMs), Math.max(baseMs, 2 * Math.max(0, lastScanMs)));
}
/** Least time between the starts of two passes: an org first claimed meanwhile waits for the next. */
const FILTER_PASS_MIN_MS = 10 * 60_000;
/** Passes new orgs may start per FILTER_REBUILD_MS, besides the rebuild: past it they wait for the rebuild. */
export const FILTER_EARLY_PASSES = 4;
/**
 * How often a pass rebuilds every org's filter. Every pass reads the whole
 * heap through shared buffers (a TID range scan takes no bulk-read ring), so
 * rebuilds are rare: catch-ups and this process's own changes keep a filter
 * current in between, and what they miss costs dedup, never data. A rebuild
 * also drops the shas whose rows went, and sizes each filter to what it read.
 */
export const FILTER_REBUILD_MS = 6 * 60 * 60_000;
/**
 * A snapshot up to this many rebuild intervals old is still loaded, and its
 * rebuild starts at once. A pass takes ~45 min on prod and every release swaps
 * the control plane, so a rebuild due between two releases can be cut short
 * and leave the snapshot just past one interval. Discarding it then dropped
 * every org but the ones claimed in the first seconds after the start:
 * 2026-11-14 15:38, a 367 min old snapshot of 6 orgs (158 M chunks) was not
 * used, the rebuild read 1 org (5.4 M chunks), and the claims of the other
 * five asked the database for every chunk for the next two hours (start
 * claims 55 -> 150-650 ms, /limits of the large orgs 3-10x). A stale filter
 * is a hint like any other: its positives go through the host's ClaimPack,
 * and what it misses is stored again (dedup, never data).
 */
export const FILTER_STALE_SNAPSHOT_REBUILDS = 2;
/** How often the filters read the pages the table grew by. */
const FILTER_CATCHUP_MS = 10 * 60_000;
/** Least time between two snapshot saves after catch-ups (a pass always saves). */
const FILTER_SAVE_EVERY_MS = 60 * 60_000;
/** Pages before the end of the last read that a catch-up reads again (their free space took rows since). */
const FILTER_CATCHUP_OVERLAP = 8;
/**
 * Shas this process records while a pass reads the table's size and the
 * orgs' statistics, before it has a filter to take them: kept for the pass,
 * at most this many (two round trips' worth; past it, a sha is a lookup that
 * finds nothing until the next catch-up).
 */
const FILTER_SIZING_HOLD_MAX = 65_536;

const fmix32 = (x: number) => {
  x ^= x >>> 16; x = Math.imul(x, 0x85ebca6b);
  x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
};

/** The two hashes of a sha's first 40 bits (all a pass reads of it); every index of an entry derives from them. */
function hashesOf(sha: string): [number, number] {
  const b = parseInt(sha.slice(0, 2), 16), v = parseInt(sha.slice(2, 10), 16);
  const h1 = fmix32((v ^ Math.imul(b + 1, 0x9e3779b1)) >>> 0);
  const h2 = (fmix32((v + Math.imul(b + 1, 0x27d4eb2f) ^ 0x5bd1e995) >>> 0) | 1) >>> 0;
  return [h1, h2];
}

/** One layer of a ShaBloom: `cap` entries at the bits it was sized with, `n` added. */
export type BloomLayer = { k: number; cap: number; n: number; bits: Uint32Array };

/** A layer of `cap` entries at `bitsPerEntry` (at least 64 bits), with the hash count that suits it. */
function newLayer(cap: number, bitsPerEntry: number): BloomLayer {
  const words = Math.max(2, Math.ceil((cap * bitsPerEntry) / 32));
  const k = Math.max(1, Math.min(MAX_HASHES, Math.round(((words * 32) / cap) * Math.LN2)));
  return { k, cap, n: 0, bits: new Uint32Array(words) };
}

/** Bytes a layer of `cap` entries at `bitsPerEntry` takes. */
const layerBytes = (cap: number, bitsPerEntry: number) => Math.max(2, Math.ceil((cap * bitsPerEntry) / 32)) * 4;

/**
 * Which shas an org's catalog probably holds: a Bloom filter over the first
 * 40 bits of each sha, in layers. It answers no only for a sha never added
 * (no false negatives: a claim never skips the lookup of a chunk it was told
 * of), and yes for ~0.8% of the others at 10 bits an entry. A layer that is
 * full is followed by one as large as all before it while the byte bound
 * allows; past it the last layer takes more than it was sized for, and
 * answers yes more often: a lookup each, never a chunk missed.
 *
 * Nothing is removed: a sha whose row went stays a yes (one lookup that finds
 * nothing) until the next rebuild reads the table again.
 */
export class ShaBloom {
  private constructor(private readonly layers: BloomLayer[], private count: number) {}

  /** An empty filter sized for `cap` entries at `bitsPerEntry`. */
  static sized(cap: number, bitsPerEntry = FILTER_BITS_PER_ENTRY): ShaBloom {
    return new ShaBloom([newLayer(Math.max(1, Math.ceil(cap)), bitsPerEntry)], 0);
  }

  /** A filter of these layers (a snapshot's). */
  static of(layers: BloomLayer[]): ShaBloom {
    return new ShaBloom(layers, layers.reduce((n, l) => n + l.n, 0));
  }

  /** Entries added (one already answered yes is not counted again). */
  get size(): number { return this.count; }

  /** Bytes held. */
  get bytes(): number { return this.layers.reduce((n, l) => n + l.bits.byteLength, 0); }

  /** Entries every layer was sized for. */
  get cap(): number { return this.layers.reduce((n, l) => n + l.cap, 0); }

  /**
   * The last add filled the last layer: the adds after it raise its false
   * positives unless it grows. True once a layer, so a filter left past its
   * size costs nothing more per add.
   */
  get filled(): boolean { const l = this.layers[this.layers.length - 1]!; return l.n === l.cap; }

  /** The layers, as they are (a snapshot's; the arrays keep changing while the filter is used). */
  get state(): BloomLayer[] { return this.layers; }

  has(sha: string): boolean {
    const [h1, h2] = hashesOf(sha);
    for (const l of this.layers) if (inLayer(l, h1, h2)) return true;
    return false;
  }

  /** Add a sha; false when it already answered yes. */
  add(sha: string): boolean {
    const [h1, h2] = hashesOf(sha);
    for (const l of this.layers) if (inLayer(l, h1, h2)) return false;
    const l = this.layers[this.layers.length - 1]!;
    const m = l.bits.length * 32;
    let x = h1;
    for (let i = 0; i < l.k; i++) {
      const at = Math.min(m - 1, Math.floor((x * m) / 4294967296));
      l.bits[at >>> 5]! |= 1 << (at & 31);
      x = (x + h2) >>> 0;
    }
    l.n++;
    this.count++;
    return true;
  }

  /** Add a layer of `cap` entries. */
  grow(cap: number, bitsPerEntry = FILTER_BITS_PER_ENTRY): void {
    this.layers.push(newLayer(Math.max(1, Math.ceil(cap)), bitsPerEntry));
  }
}

function inLayer(l: BloomLayer, h1: number, h2: number): boolean {
  const m = l.bits.length * 32;
  let x = h1;
  for (let i = 0; i < l.k; i++) {
    const at = Math.min(m - 1, Math.floor((x * m) / 4294967296));
    if (!(l.bits[at >>> 5]! & (1 << (at & 31)))) return false;
    x = (x + h2) >>> 0;
  }
  return true;
}

/** Where a filter is read from: the table's size in pages, and the shas (first 10 hex digits) of some orgs in a page range. */
export interface FilterSource {
  pages(): Promise<number>;
  scan(orgIds: string[], fromPage: number, toPage: number): Promise<Array<{ o: string; p: string }>>;
  /**
   * Rows the table holds per org, roughly (the planner's statistics): a pass
   * sizes an org it has no filter for from it, so a start without a snapshot
   * sizes a large org in one layer instead of growing it a layer at a time
   * (each full layer adds its ~0.8% of yes answers). Orgs it does not name
   * start small and grow.
   */
  sizes?(orgIds: string[]): Promise<Map<string, number>>;
}

/**
 * The filters as a process last saved them. A restart starts from the newest
 * one instead of a pass: on prod (2026-11-03) every control-plane start read
 * the whole heap twice (~510k pages, 64-109 s each, through shared buffers,
 * as the second org claimed waited out FILTER_PASS_MIN_MS), and a day of
 * releases restarts it six times or more.
 */
export type FilterSnapshot = {
  /** When the pass these filters come from started: the rebuild is due rebuildMs after it, restart or not. */
  passAt: number;
  /** Heap pages read by the time it was saved: a catch-up reads on from here. */
  pages: number;
  /** Orgs with a filter, least recently claimed first, and its layers. */
  orgs: Array<{ id: string; layers: BloomLayer[] }>;
};

/** Where a process keeps its snapshot (vol/chunkFilterStore.ts: a file in the unit's state directory). */
export interface SnapshotStore {
  load(): Promise<FilterSnapshot | null>;
  save(s: FilterSnapshot): Promise<void>;
}

type FilterState = 'loading' | 'ready' | 'off';

type Entry = {
  state: FilterState;
  set: ShaBloom | null;
  /** Being read by the running pass. */
  gather: ShaBloom | null;
  /** 'off' by a bound and claimed since: the next rebuild reads it (no pass of its own, so orgs a bound cannot hold together never make a claim a pass). */
  want: boolean;
};

export type FilterOptions = {
  maxBytes?: number;
  maxOrgs?: number;
  scanPages?: number;
  pauseMs?: number;
  pauseMaxMs?: number;
  passMinMs?: number;
  earlyPasses?: number;
  rebuildMs?: number;
  catchupMs?: number;
  /** Saves the filters after a pass (and at most every saveEveryMs after a catch-up); the first claim loads them. null: none. */
  store?: SnapshotStore | null;
  saveEveryMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The filters of every org this process claims for. */
export class ChunkFilters {
  /** Every org seen, least recently claimed first; orgs without a filter are markers of a few bytes. */
  private orgs = new Map<string, Entry>();
  private readonly o: Required<FilterOptions>;
  /** A pass or catch-up runs: one control-pool connection at most. */
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private passAt = -Infinity;
  /** Starts of the passes new orgs started, within the last rebuildMs. */
  private early: number[] = [];
  /** Non-null while a pass sizes its filters: what stored() recorded meanwhile, by org. */
  private sizing: Map<string, string[]> | null = null;
  private sizingHeld = 0;
  private caughtUpAt = -Infinity;
  /** Heap pages read so far: a catch-up reads from here (less the overlap). */
  private pages = 0;
  /** The store was asked for a snapshot (once, on the first kick). */
  private loaded = false;
  private savedAt = -Infinity;
  /** Passes started (tests, and the load line). */
  passes = 0;

  constructor(private readonly src: FilterSource, opts: FilterOptions = {}) {
    this.o = {
      maxBytes: FILTER_MAX_BYTES,
      maxOrgs: FILTER_MAX_ORGS,
      scanPages: FILTER_SCAN_PAGES,
      pauseMs: FILTER_SCAN_PAUSE_MS,
      pauseMaxMs: FILTER_SCAN_PAUSE_MAX_MS,
      passMinMs: FILTER_PASS_MIN_MS,
      earlyPasses: FILTER_EARLY_PASSES,
      rebuildMs: FILTER_REBUILD_MS,
      catchupMs: FILTER_CATCHUP_MS,
      store: null,
      saveEveryMs: FILTER_SAVE_EVERY_MS,
      now: Date.now,
      log: (m) => console.warn(m),
      sleep,
      ...opts,
    };
  }

  /**
   * The shas of `shas` the org probably holds, or null when its filter is
   * not read yet (ask the database about all of them). The first ask queues
   * the org for the next pass; an org a bound dropped, for the next rebuild.
   */
  probable(orgId: string, shas: string[]): Set<string> | null {
    let e = this.orgs.get(orgId);
    if (e) this.orgs.delete(orgId);
    else e = { state: 'loading', set: null, gather: null, want: false };
    this.orgs.set(orgId, e);
    if (e.state === 'off') e.want = true;
    this.bound(e);
    this.kick();
    if (e.state !== 'ready' || !e.set) return null;
    const out = new Set<string>();
    for (const s of shas) if (e.set.has(s)) out.add(s);
    return out;
  }

  /** This process recorded these shas (committed). */
  stored(orgId: string, shas: string[]): void {
    const e = this.orgs.get(orgId);
    if (!e) return;
    // A pass that has not built its filters yet would replace this org's
    // filter with one that never saw these rows (they may sit past the pages
    // it read): until the next catch-up, each of them would be uploaded again.
    if (this.sizing && !e.gather) {
      const room = FILTER_SIZING_HOLD_MAX - this.sizingHeld;
      if (room > 0) {
        const got = this.sizing.get(orgId) ?? [];
        const take = shas.length <= room ? shas : shas.slice(0, room);
        got.push(...take);
        this.sizing.set(orgId, got);
        this.sizingHeld += take.length;
      }
    }
    for (const s of shas) {
      if (e.set?.add(s) && e.set.filled) this.growLive(e.set);
      if (e.gather?.add(s) && e.gather.filled) this.growPass(e.gather);
    }
  }

  /**
   * This process dropped these shas' rows (committed). A Bloom filter keeps
   * them: each is one lookup that finds nothing until the next rebuild.
   */
  forgot(_orgId: string, _shas: string[]): void {}

  state(orgId: string): FilterState | null {
    return this.orgs.get(orgId)?.state ?? null;
  }

  /** Entries held across every org's live filter. */
  entries(): number {
    let n = 0;
    for (const e of this.orgs.values()) n += e.set?.size ?? 0;
    return n;
  }

  /** Bytes held by every org's live filter. */
  bytes(): number {
    let n = 0;
    for (const e of this.orgs.values()) n += e.set?.bytes ?? 0;
    return n;
  }

  /** Bytes held by the filters the running pass builds. */
  private passBytes(): number {
    let n = 0;
    for (const e of this.orgs.values()) n += e.gather?.bytes ?? 0;
    return n;
  }

  /** A filled filter takes a layer as large as it is, if the live bound holds it; otherwise it fills past its size (more lookups, never a miss). */
  private growLive(f: ShaBloom): void {
    if (this.bytes() + layerBytes(f.cap, FILTER_BITS_PER_ENTRY) <= this.o.maxBytes) f.grow(f.cap);
  }

  /** growLive for a filter the running pass builds, within the pass's own bound. */
  private growPass(f: ShaBloom): void {
    if (this.passBytes() + layerBytes(f.cap, FILTER_BITS_PER_ENTRY) <= this.o.maxBytes) f.grow(f.cap);
  }

  /** Tests: wait until no pass or catch-up runs or is due. */
  async settled(): Promise<void> {
    while (this.running) await this.running;
  }

  /** Tests: read the pages the table grew by now. */
  async catchUpNow(): Promise<void> {
    await this.settled();
    this.caughtUpAt = -Infinity;
    this.kick();
    await this.settled();
  }

  /** Tests: forget every org and every pass. */
  reset(): void {
    this.orgs.clear();
    this.passAt = -Infinity;
    this.early = [];
    this.caughtUpAt = -Infinity;
    this.pages = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Start what is due: a rebuild, or a pass for new orgs waiting, else a catch-up. */
  private kick(): void {
    if (this.running) return;
    if (!this.loaded) {
      // Before anything is read: a snapshot may make the first pass unneeded.
      this.loaded = true;
      if (this.o.store) { this.start(() => this.load()); return; }
    }
    const now = this.o.now();
    let waiting = false, ready = false, wanted = false;
    for (const e of this.orgs.values()) {
      if (e.state === 'loading') waiting = true;
      else if (e.state === 'ready') ready = true;
      else if (e.want) wanted = true;
    }
    while (this.early.length && this.early[0]! <= now - this.o.rebuildMs) this.early.shift();
    const rebuildDue = this.passAt + this.o.rebuildMs;
    // New orgs start a pass at most once per passMinMs, and earlyPasses times
    // per rebuildMs; past that they wait for the rebuild.
    const earlyDue = this.early.length < this.o.earlyPasses
      ? this.passAt + this.o.passMinMs
      : Math.max(this.passAt + this.o.passMinMs, this.early[0]! + this.o.rebuildMs);
    const passDue = Math.min(rebuildDue, earlyDue);
    let job: (() => Promise<void>) | null = null;
    if ((ready || wanted || waiting) && now >= rebuildDue) job = () => this.pass();
    else if (waiting && now >= earlyDue) {
      this.early.push(now);
      job = () => this.pass();
    } else if (ready && now >= this.caughtUpAt + this.o.catchupMs) job = () => this.catchUp();
    if (!job) {
      if ((waiting || wanted) && !this.timer) {
        const at = waiting ? passDue : rebuildDue;
        this.timer = setTimeout(() => { this.timer = null; this.kick(); }, Math.max(0, at - now));
        (this.timer as { unref?: () => void }).unref?.();
      }
      return;
    }
    this.start(job);
  }

  private start(job: () => Promise<void>): void {
    const run = job().catch((err: any) => this.o.log(`[vol] chunk filter: ${err?.message ?? err}`)).finally(() => {
      this.running = null;
      this.kick();
    });
    this.running = run;
  }

  /**
   * Start from the store's snapshot: its orgs are ready at once, the rebuild
   * stays due rebuildMs after its pass, and the next catch-up reads the pages
   * the table grew by since. Rows other processes added below its end since
   * are missed until that rebuild, as they are between two passes of one
   * process: dedup, never data. A snapshot that cannot be trusted is ignored,
   * and the first claim's pass reads the table as before.
   */
  private async load(): Promise<void> {
    let snap: FilterSnapshot | null;
    let pages: number;
    try {
      snap = await this.o.store!.load();
      if (!snap) return;
      pages = await this.src.pages();
    } catch (err: any) {
      this.o.log(`[vol] chunk filter snapshot not read (${err?.message ?? err}); a pass reads the table`);
      return;
    }
    const now = this.o.now();
    const why = this.unusable(snap, now, pages);
    if (why) {
      this.o.log(`[vol] chunk filter snapshot not used (${why}); a pass reads the table`);
      return;
    }
    if (now - snap.passAt >= this.o.rebuildMs) {
      this.o.log(`[vol] chunk filter snapshot is ${Math.round((now - snap.passAt) / 60_000)} min old, past the rebuild interval: `
        + `its ${snap.orgs.length} orgs are filtered from it until the rebuild, which starts now and reads them all`);
    }
    const saved = new Map(snap.orgs.map((o) => [o.id, o.layers] as const));
    // Snapshot orgs were claimed before anything this process saw: they go
    // first in the claim order (least recently claimed).
    const next = new Map<string, Entry>();
    for (const [id, layers] of saved) {
      if (!this.orgs.has(id)) next.set(id, { state: 'ready', set: ShaBloom.of(layers), gather: null, want: false });
    }
    for (const [id, e] of this.orgs) {
      if (e.state === 'loading' && saved.has(id)) {
        e.set = ShaBloom.of(saved.get(id)!);
        e.state = 'ready';
      }
      next.set(id, e);
    }
    this.orgs = next;
    this.passAt = snap.passAt;
    this.pages = snap.pages;
    this.caughtUpAt = -Infinity;
    this.savedAt = now;
    let held = 0;
    for (const e of this.orgs.values()) held += e.set?.size ?? 0;
    console.log(`[vol] chunk filter: ${saved.size} orgs, ${held} chunks in ${this.bytes()} bytes from the snapshot of the pass at ${new Date(snap.passAt).toISOString()}; catching up from page ${snap.pages} of ${pages}`);
  }

  /** Why a snapshot cannot be used, or null. */
  private unusable(s: FilterSnapshot, now: number, pages: number): string | null {
    if (!Number.isFinite(s.passAt) || s.passAt > now) return 'its pass time is not in the past';
    if (now - s.passAt >= FILTER_STALE_SNAPSHOT_REBUILDS * this.o.rebuildMs) {
      return `its pass is ${Math.round((now - s.passAt) / 60_000)} min old, past ${FILTER_STALE_SNAPSHOT_REBUILDS} rebuild intervals`;
    }
    if (!Number.isInteger(s.pages) || s.pages < 0 || s.pages > pages) return `it read ${s.pages} pages and the table has ${pages}`;
    if (!Array.isArray(s.orgs) || s.orgs.length > this.o.maxOrgs) return 'its org list is malformed or past the org bound';
    let total = 0;
    for (const o of s.orgs) {
      if (typeof o?.id !== 'string' || !Array.isArray(o.layers) || !o.layers.length) return 'an org has no layers';
      for (const l of o.layers) {
        if (!(l?.bits instanceof Uint32Array) || l.bits.length < 2) return 'a layer has no bit array';
        if (!Number.isInteger(l.k) || l.k < 1 || l.k > 16 || !(l.cap > 0) || !Number.isInteger(l.n) || l.n < 0) return `${o.id} has a layer out of range`;
        total += l.bits.byteLength;
      }
    }
    // A pass may leave each org a minimum layer past the bound.
    if (total > this.o.maxBytes + s.orgs.length * layerBytes(FILTER_MIN_CAP, FILTER_BITS_PER_ENTRY)) return `it holds ${total} bytes, past ${this.o.maxBytes}`;
    return null;
  }

  /** Keep what a restart starts from: every org with a filter. */
  private async save(): Promise<void> {
    const store = this.o.store;
    if (!store) return;
    const orgs: FilterSnapshot['orgs'] = [];
    for (const [id, e] of this.orgs) {
      // Bits are only ever set, so one set while the file is written is an
      // entry the snapshot also holds; its counts are this moment's.
      if (e.state === 'ready' && e.set) orgs.push({ id, layers: e.set.state.map((l) => ({ ...l })) });
    }
    if (!orgs.length) return;
    try {
      await store.save({ passAt: this.passAt, pages: this.pages, orgs });
      this.savedAt = this.o.now();
    } catch (err: any) {
      this.o.log(`[vol] chunk filter snapshot not saved (${err?.message ?? err}); a restart reads the table again`);
    }
  }

  /**
   * Bits an entry for the orgs a pass reads: FILTER_BITS_PER_ENTRY while the
   * byte bound holds every org at what its last read found (with headroom),
   * fewer past it, so a pass sizes every org at once and drops none.
   */
  private passSizing(taking: Map<string, Entry>, est: Map<string, number> | null): { bits: number; caps: Map<string, number> } {
    const caps = new Map<string, number>();
    let want = 0;
    for (const [k, e] of taking) {
      const seen = e.set?.size ?? est?.get(k) ?? 0;
      const cap = Math.max(FILTER_MIN_CAP, Math.ceil((Number.isFinite(seen) ? seen : 0) * FILTER_HEADROOM));
      caps.set(k, cap);
      want += cap;
    }
    const bits = want ? Math.min(FILTER_BITS_PER_ENTRY, (this.o.maxBytes * 8) / want) : FILTER_BITS_PER_ENTRY;
    return { bits, caps };
  }

  /** Read the whole heap once for every org that is read or waiting, and replace their filters. */
  private async pass(): Promise<void> {
    const t0 = this.o.now();
    this.passAt = t0;
    this.caughtUpAt = t0;
    this.passes++;
    const taking = new Map<string, Entry>();
    let failed: unknown = null;
    let pages = 0;
    let slowed = 0;
    let bits = FILTER_BITS_PER_ENTRY;
    this.sizing = new Map();
    this.sizingHeld = 0;
    try {
      pages = await this.src.pages();
      // Every org claimed by now is read: the orgs a burst of claims brings
      // share the pass.
      for (const [k, e] of this.orgs) {
        if (e.state === 'off') {
          if (!e.want) continue;
          e.state = 'loading';
          e.want = false;
        }
        taking.set(k, e);
      }
      let est: Map<string, number> | null = null;
      if (this.src.sizes && [...taking.values()].some((e) => !e.set)) {
        est = await this.src.sizes([...taking.keys()]).catch(() => null);
      }
      const sizing = this.passSizing(taking, est);
      bits = sizing.bits;
      for (const [k, e] of taking) {
        const g = e.gather = ShaBloom.sized(sizing.caps.get(k)!, bits);
        for (const s of this.sizing.get(k) ?? []) if (g.add(s) && g.filled) this.growPass(g);
      }
      this.sizing = null;
      let lastMs = 0;
      for (let p = 0; p < pages && taking.size; p += this.o.scanPages) {
        if (p > 0) {
          const pause = scanPause(this.o.pauseMs, lastMs, this.o.pauseMaxMs);
          if (pause > this.o.pauseMs) slowed++;
          await this.o.sleep(pause);
        }
        for (const [k, e] of taking) if (this.orgs.get(k) !== e || e.state === 'off') { e.gather = null; taking.delete(k); }
        if (!taking.size) break;
        const t = this.o.now();
        const rows = await this.src.scan([...taking.keys()], p, Math.min(p + this.o.scanPages, pages));
        lastMs = this.o.now() - t;
        for (const r of rows) {
          const g = taking.get(r.o)?.gather;
          if (g && g.add(r.p) && g.filled) this.growPass(g);
        }
      }
    } catch (err) {
      failed = err;
    }
    this.sizing = null;
    this.sizingHeld = 0;
    if (failed) {
      for (const e of taking.values()) e.gather = null;
      // The orgs keep what they had; the ones waiting wait for the next pass.
      this.o.log(`[vol] chunk filter pass did not finish (${(failed as any)?.message ?? failed}); claims of orgs it did not read ask the database`);
      return;
    }
    let held = 0;
    for (const [k, e] of taking) {
      const g = e.gather;
      e.gather = null;
      if (!g || this.orgs.get(k) !== e || e.state === 'off') continue;
      e.set = g;
      e.state = 'ready';
      held += g.size;
    }
    this.pages = pages;
    const sized = bits < FILTER_BITS_PER_ENTRY ? `, sized at ${bits.toFixed(1)} bits a chunk to stay within ${this.o.maxBytes} bytes` : '';
    const gave = slowed ? `, paused longer after ${slowed} slow statement(s)` : '';
    console.log(`[vol] chunk filter pass: ${taking.size} orgs, ${held} chunks in ${this.bytes()} bytes from ${pages} pages in ${this.o.now() - t0} ms${sized}${gave}`);
    await this.save();
  }

  /** Read the pages the table grew by, for every org with a filter. */
  private async catchUp(): Promise<void> {
    this.caughtUpAt = this.o.now();
    const orgs = [...this.orgs].filter(([, e]) => e.state === 'ready').map(([k]) => k);
    if (!orgs.length) return;
    const pages = await this.src.pages();
    const from = Math.max(0, this.pages - FILTER_CATCHUP_OVERLAP);
    let lastMs = 0;
    for (let p = from; p < pages; p += this.o.scanPages) {
      if (p > from) await this.o.sleep(scanPause(this.o.pauseMs, lastMs, this.o.pauseMaxMs));
      const t = this.o.now();
      const rows = await this.src.scan(orgs, p, Math.min(p + this.o.scanPages, pages));
      lastMs = this.o.now() - t;
      for (const r of rows) {
        const e = this.orgs.get(r.o);
        if (e?.state === 'ready' && e.set?.add(r.p) && e.set.filled)this.growLive(e.set);
      }
    }
    this.pages = Math.max(this.pages, pages);
    if (this.o.now() - this.savedAt >= this.o.saveEveryMs) await this.save();
  }

  /** Unfiltered until a rebuild reads it again (if it is claimed by then): orgs that do not fit the bounds together never make a claim a pass. */
  private evict(e: Entry): void {
    e.want = false;
    e.state = 'off';
    e.set = null;
    e.gather = null;
  }

  /**
   * At most maxOrgs filtered orgs (least recently claimed go first, never
   * `keep`, the one claiming), and a bounded number of markers: an org whose
   * marker goes is new again.
   */
  private bound(keep: Entry): void {
    let live = 0;
    for (const e of this.orgs.values()) if (e.state !== 'off') live++;
    for (const e of this.orgs.values()) {
      if (live <= this.o.maxOrgs) break;
      if (e.state === 'off' || e === keep) continue;
      this.evict(e);
      live--;
    }
    const markersMax = this.o.maxOrgs * MARKERS_PER_ORG;
    if (this.orgs.size <= markersMax) return;
    for (const [k, e] of this.orgs) {
      if (this.orgs.size <= markersMax) break;
      if (e.state === 'off' && e !== keep) this.orgs.delete(k);
    }
  }
}
