// Which chunks the format 2 catalog (vol/chunks.ts) probably holds, kept in
// this process so a claim asks the database only about those.
//
// A claim used to read one cold index page per chunk whether the chunk was
// stored or not (a random sha lands on a random leaf of a PK far larger than
// the database's cache), so a commit of new data paid ~5 ms of disk per chunk
// to learn that none of it was stored. This filter holds 40 bits of every sha
// the table holds for an org: a chunk it does not hold is new and is answered
// at once; only the ones it holds are looked up.
//
// It is only a hint about a hint. A sha it holds that the table no longer
// does (a pack the sweep deleted through another process, or one of the
// ~1 in 2^40 keys two shas share) costs one lookup that finds nothing. A sha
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
// own reports and drops apply at once. Until an org is read, its claims ask
// the database about every chunk, as before.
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
// Each org's filter is 256 sorted Uint32Array buckets keyed by the sha's
// first byte, with a few hundred unmerged changes per bucket: a change merges
// one bucket (at most ~62k entries), never the whole set, so no merge holds
// the event loop. 4 bytes an entry: FILTER_MAX_ENTRIES across every org is
// 64 MB, and a pass building the next filters beside the live ones at most
// doubles it.

/** Buckets of a filter: one per first byte of the sha. */
const BUCKETS = 256;
/** Unmerged changes a bucket holds before they are merged into its sorted array. */
export const FILTER_MERGE_AT = 256;
/** Entries held across every org (4 bytes each), and again while a pass builds. An org past it alone is not filtered. */
export const FILTER_MAX_ENTRIES = 16_000_000;
/**
 * Orgs filtered at once; the least recently claimed is dropped past it. An
 * org without a filter costs a few KB, so the entry bound is what holds
 * memory; this one only bounds the org list a pass sends.
 */
export const FILTER_MAX_ORGS = 1024;
/** Orgs remembered past the filtered ones (a few bytes each), so an org a bound dropped is not new again. */
const MARKERS_PER_ORG = 4;
/** Heap pages read per statement (8 MB). */
export const FILTER_SCAN_PAGES = 1024;
/** Pause between two statements of a pass. */
export const FILTER_SCAN_PAUSE_MS = 50;
/** Least time between the starts of two passes: an org first claimed meanwhile waits for the next. */
export const FILTER_PASS_MIN_MS = 10 * 60_000;
/** Passes new orgs may start per FILTER_REBUILD_MS, besides the rebuild: past it they wait for the rebuild. */
export const FILTER_EARLY_PASSES = 4;
/**
 * How often a pass rebuilds every org's filter. Every pass reads the whole
 * heap through shared buffers (a TID range scan takes no bulk-read ring), so
 * rebuilds are rare: catch-ups and this process's own changes keep a filter
 * current in between, and what they miss costs dedup, never data.
 */
export const FILTER_REBUILD_MS = 6 * 60 * 60_000;
/** How often the filters read the pages the table grew by. */
export const FILTER_CATCHUP_MS = 10 * 60_000;
/** Least time between two snapshot saves after catch-ups (a pass always saves). */
export const FILTER_SAVE_EVERY_MS = 60 * 60_000;
/** Pages before the end of the last read that a catch-up reads again (their free space took rows since). */
export const FILTER_CATCHUP_OVERLAP = 8;
/** Drops recorded while a pass reads (a row it read just before it went); past it, a drop is a stale positive until the next pass. */
const MAX_TOMBS = 1 << 20;

const bucketOf = (sha: string) => parseInt(sha.slice(0, 2), 16);
const valueOf = (sha: string) => parseInt(sha.slice(2, 10), 16);
const EMPTY = new Uint32Array(0);

function inSorted(a: ArrayLike<number>, v: number): number {
  let lo = 0;
  let hi = a.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const x = a[mid]!;
    if (x === v) return mid;
    if (x < v) lo = mid + 1;
    else hi = mid - 1;
  }
  return -(lo + 1);
}

function insertSorted(a: number[], v: number): void {
  const i = inSorted(a, v);
  if (i < 0) a.splice(-(i + 1), 0, v);
}

function dropSorted(a: number[] | undefined, v: number): boolean {
  if (!a) return false;
  const i = inSorted(a, v);
  if (i < 0) return false;
  a.splice(i, 1);
  return true;
}

/**
 * A set of 40-bit sha prefixes: per first byte, a sorted Uint32Array of the
 * next four bytes searched by bisection, plus the adds and removes since
 * that bucket's last merge, merged in once they pass `mergeAt`.
 */
export class PrefixSet {
  private sorted: Uint32Array[] = Array.from({ length: BUCKETS }, () => EMPTY);
  private adds: Array<number[] | undefined> = new Array(BUCKETS);
  private dels: Array<number[] | undefined> = new Array(BUCKETS);
  private n = 0;

  constructor(private readonly mergeAt = FILTER_MERGE_AT) {}

  /** A set of these buckets, each sorted, unique, and `BUCKETS` long. */
  static of(buckets: Uint32Array[], mergeAt = FILTER_MERGE_AT): PrefixSet {
    const s = new PrefixSet(mergeAt);
    for (let b = 0; b < BUCKETS; b++) {
      s.sorted[b] = buckets[b] ?? EMPTY;
      s.n += s.sorted[b]!.length;
    }
    return s;
  }

  /** Entries held. */
  get size(): number { return this.n; }

  /** Unmerged changes (tests). */
  get unmerged(): number {
    let k = 0;
    for (let b = 0; b < BUCKETS; b++) k += (this.adds[b]?.length ?? 0) + (this.dels[b]?.length ?? 0);
    return k;
  }

  has(sha: string): boolean {
    const b = bucketOf(sha), v = valueOf(sha);
    const d = this.dels[b];
    if (d && inSorted(d, v) >= 0) return false;
    const a = this.adds[b];
    return inSorted(this.sorted[b]!, v) >= 0 || (!!a && inSorted(a, v) >= 0);
  }

  add(sha: string): void {
    const b = bucketOf(sha), v = valueOf(sha);
    if (dropSorted(this.dels[b], v)) { this.n++; return; }
    if (inSorted(this.sorted[b]!, v) >= 0) return;
    const a = (this.adds[b] ??= []);
    const before = a.length;
    insertSorted(a, v);
    if (a.length === before) return;
    this.n++;
    this.maybeMerge(b);
  }

  remove(sha: string): void {
    const b = bucketOf(sha), v = valueOf(sha);
    if (dropSorted(this.adds[b], v)) { this.n--; return; }
    if (inSorted(this.sorted[b]!, v) < 0) return;
    const d = (this.dels[b] ??= []);
    const before = d.length;
    insertSorted(d, v);
    if (d.length === before) return;
    this.n--;
    this.maybeMerge(b);
  }

  /**
   * Every bucket with its changes merged in: sorted, unique, BUCKETS long.
   * The arrays are never written again (a merge replaces a bucket's array),
   * so a caller may hold them while the set keeps changing. Yields to the
   * event loop between buckets, as a pass's sort does.
   */
  async buckets(): Promise<Uint32Array[]> {
    const out: Uint32Array[] = new Array(BUCKETS);
    for (let b = 0; b < BUCKETS; b++) {
      if (this.adds[b] || this.dels[b]) this.merge(b);
      out[b] = this.sorted[b]!;
      if ((b & 15) === 15) await new Promise<void>((r) => setImmediate(r));
    }
    return out;
  }

  private maybeMerge(b: number): void {
    const a = this.adds[b], d = this.dels[b];
    if ((a?.length ?? 0) + (d?.length ?? 0) < this.mergeAt) return;
    this.merge(b);
  }

  private merge(b: number): void {
    const a = this.adds[b], d = this.dels[b];
    const s = this.sorted[b]!;
    const add = a ?? [], del = d ?? [];
    const out = new Uint32Array(s.length + add.length - del.length);
    let n = 0, x = 0, y = 0, z = 0;
    while (x < s.length || y < add.length) {
      if (y >= add.length || (x < s.length && s[x]! < add[y]!)) {
        const v = s[x++]!;
        while (z < del.length && del[z]! < v) z++;
        if (z < del.length && del[z] === v) continue;
        out[n++] = v;
      } else {
        out[n++] = add[y++]!;
      }
    }
    this.sorted[b] = out;
    this.adds[b] = undefined;
    this.dels[b] = undefined;
  }
}

/**
 * The prefixes a pass read for one org, unsorted, in growing blocks per
 * bucket, then sorted bucket by bucket into a PrefixSet.
 */
class Gather {
  private blocks: Uint32Array[][] = Array.from({ length: BUCKETS }, () => []);
  private fill = new Uint32Array(BUCKETS);
  private held = new Uint32Array(BUCKETS);
  private tombs = new Set<number>();
  n = 0;
  /** Changes this process made while the gather was sorting: replayed onto the result. */
  late: Array<[boolean, string]> | null = null;

  /** A row read, or (`mine`) one this process recorded: that one also undoes an earlier drop. */
  push(sha: string, mine = false): void {
    if (this.late) { this.late.push([true, sha]); return; }
    const b = bucketOf(sha);
    const bl = this.blocks[b]!;
    let last = bl[bl.length - 1];
    if (!last || this.fill[b] === last.length) {
      last = new Uint32Array(Math.min(4096, Math.max(64, this.held[b]!)));
      bl.push(last);
      this.fill[b] = 0;
    }
    last[this.fill[b]!++] = valueOf(sha);
    this.held[b]!++;
    this.n++;
    if (mine && this.tombs.size) this.tombs.delete(b * 2 ** 32 + valueOf(sha));
  }

  /** A row this process dropped: a read that saw it before it went does not bring it back. */
  drop(sha: string): void {
    if (this.late) { this.late.push([false, sha]); return; }
    if (this.tombs.size < MAX_TOMBS) this.tombs.add(bucketOf(sha) * 2 ** 32 + valueOf(sha));
  }

  /** Sort every bucket into a PrefixSet, yielding to the event loop between buckets. */
  async finish(mergeAt: number): Promise<PrefixSet> {
    this.late = [];
    const out: Uint32Array[] = new Array(BUCKETS);
    for (let b = 0; b < BUCKETS; b++) {
      const all = new Uint32Array(this.held[b]!);
      let at = 0;
      const bl = this.blocks[b]!;
      for (let i = 0; i < bl.length; i++) {
        const k = i === bl.length - 1 ? this.fill[b]! : bl[i]!.length;
        all.set(bl[i]!.subarray(0, k), at);
        at += k;
      }
      this.blocks[b] = [];
      all.sort();
      let n = 0;
      for (let i = 0; i < all.length; i++) {
        const v = all[i]!;
        if (n > 0 && all[n - 1] === v) continue;
        if (this.tombs.size && this.tombs.has(b * 2 ** 32 + v)) continue;
        all[n++] = v;
      }
      out[b] = n === all.length ? all : all.slice(0, n);
      await new Promise<void>((r) => setImmediate(r));
    }
    const set = PrefixSet.of(out, mergeAt);
    for (const [add, sha] of this.late) add ? set.add(sha) : set.remove(sha);
    return set;
  }
}

/** Where a filter is read from: the table's size in pages, and the shas (first 10 hex digits) of some orgs in a page range. */
export interface FilterSource {
  pages(): Promise<number>;
  scan(orgIds: string[], fromPage: number, toPage: number): Promise<Array<{ o: string; p: string }>>;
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
  /** Orgs with a filter, least recently claimed first; each BUCKETS sorted, unique arrays. */
  orgs: Array<{ id: string; buckets: Uint32Array[] }>;
  /** Orgs past maxEntries on their own: claims ask the database, and no pass reads them before a rebuild. */
  large: string[];
};

/** Where a process keeps its snapshot (vol/chunkFilterStore.ts: a file in the unit's state directory). */
export interface SnapshotStore {
  load(): Promise<FilterSnapshot | null>;
  save(s: FilterSnapshot): Promise<void>;
}

export type FilterState = 'loading' | 'ready' | 'off';

type Entry = {
  state: FilterState;
  set: PrefixSet | null;
  /** 'off': past FILTER_MAX_ENTRIES on its own; a pass does not read it again. */
  large: boolean;
  /** Being read by the running pass. */
  gather: Gather | null;
  /** 'off' by a bound and claimed since: the next rebuild reads it (no pass of its own, so orgs a bound cannot hold together never make a claim a pass). */
  want: boolean;
};

export type FilterOptions = {
  maxEntries?: number;
  maxOrgs?: number;
  scanPages?: number;
  pauseMs?: number;
  passMinMs?: number;
  earlyPasses?: number;
  rebuildMs?: number;
  catchupMs?: number;
  mergeAt?: number;
  /** Saves the filters after a pass (and at most every saveEveryMs after a catch-up); the first claim loads them. null: none. */
  store?: SnapshotStore | null;
  saveEveryMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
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
      maxEntries: FILTER_MAX_ENTRIES,
      maxOrgs: FILTER_MAX_ORGS,
      scanPages: FILTER_SCAN_PAGES,
      pauseMs: FILTER_SCAN_PAUSE_MS,
      passMinMs: FILTER_PASS_MIN_MS,
      earlyPasses: FILTER_EARLY_PASSES,
      rebuildMs: FILTER_REBUILD_MS,
      catchupMs: FILTER_CATCHUP_MS,
      mergeAt: FILTER_MERGE_AT,
      store: null,
      saveEveryMs: FILTER_SAVE_EVERY_MS,
      now: Date.now,
      log: (m) => console.warn(m),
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
    else e = { state: 'loading', set: null, large: false, gather: null, want: false };
    this.orgs.set(orgId, e);
    if (e.state === 'off' && !e.large) e.want = true;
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
    for (const s of shas) {
      e.set?.add(s);
      e.gather?.push(s, true);
    }
    if (e.set) this.fit(orgId);
  }

  /** This process dropped these shas' rows (committed). */
  forgot(orgId: string, shas: string[]): void {
    const e = this.orgs.get(orgId);
    if (!e) return;
    for (const s of shas) {
      e.set?.remove(s);
      e.gather?.drop(s);
    }
  }

  state(orgId: string): FilterState | null {
    return this.orgs.get(orgId)?.state ?? null;
  }

  /** Entries held across every org's live filter. */
  entries(): number {
    let n = 0;
    for (const e of this.orgs.values()) n += e.set?.size ?? 0;
    return n;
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
    const saved = new Map(snap.orgs.map((o) => [o.id, o.buckets] as const));
    const large = new Set(snap.large);
    // Snapshot orgs were claimed before anything this process saw: they go
    // first in the claim order (least recently claimed).
    const next = new Map<string, Entry>();
    for (const [id, buckets] of saved) {
      if (!this.orgs.has(id)) next.set(id, { state: 'ready', set: PrefixSet.of(buckets, this.o.mergeAt), large: false, gather: null, want: false });
    }
    for (const id of large) {
      if (!this.orgs.has(id) && !next.has(id)) next.set(id, { state: 'off', set: null, large: true, gather: null, want: false });
    }
    for (const [id, e] of this.orgs) {
      if (e.state === 'loading' && saved.has(id)) {
        e.set = PrefixSet.of(saved.get(id)!, this.o.mergeAt);
        e.state = 'ready';
      } else if (e.state === 'loading' && large.has(id)) {
        e.state = 'off';
        e.large = true;
      }
      next.set(id, e);
    }
    this.orgs = next;
    this.passAt = snap.passAt;
    this.pages = snap.pages;
    this.caughtUpAt = -Infinity;
    this.savedAt = now;
    this.fitAll();
    let held = 0;
    for (const e of this.orgs.values()) held += e.set?.size ?? 0;
    console.log(`[vol] chunk filter: ${saved.size} orgs, ${held} chunks from the snapshot of the pass at ${new Date(snap.passAt).toISOString()}; catching up from page ${snap.pages} of ${pages}`);
  }

  /** Why a snapshot cannot be used, or null. */
  private unusable(s: FilterSnapshot, now: number, pages: number): string | null {
    if (!Number.isFinite(s.passAt) || s.passAt > now) return 'its pass time is not in the past';
    if (now - s.passAt >= this.o.rebuildMs) return `its pass is ${Math.round((now - s.passAt) / 60_000)} min old, past the rebuild interval`;
    if (!Number.isInteger(s.pages) || s.pages < 0 || s.pages > pages) return `it read ${s.pages} pages and the table has ${pages}`;
    if (!Array.isArray(s.orgs) || !Array.isArray(s.large) || s.orgs.length > this.o.maxOrgs) return 'its org list is malformed or past the org bound';
    let total = 0;
    for (const o of s.orgs) {
      if (typeof o?.id !== 'string' || !Array.isArray(o.buckets) || o.buckets.length !== BUCKETS) return 'an org has no full bucket list';
      for (const a of o.buckets) {
        if (!(a instanceof Uint32Array)) return 'a bucket is not a Uint32Array';
        for (let i = 1; i < a.length; i++) if (a[i - 1]! >= a[i]!) return `${o.id} has a bucket that is not sorted and unique`;
        total += a.length;
      }
    }
    if (total > this.o.maxEntries) return `it holds ${total} entries, past ${this.o.maxEntries}`;
    return null;
  }

  /** Keep what a restart starts from: every org with a filter, and the ones too large for one. */
  private async save(): Promise<void> {
    const store = this.o.store;
    if (!store) return;
    const orgs: FilterSnapshot['orgs'] = [];
    const large: string[] = [];
    for (const [id, e] of [...this.orgs]) {
      if (e.state === 'ready' && e.set) orgs.push({ id, buckets: await e.set.buckets() });
      else if (e.large) large.push(id);
    }
    if (!orgs.length && !large.length) return;
    try {
      await store.save({ passAt: this.passAt, pages: this.pages, orgs, large });
      this.savedAt = this.o.now();
    } catch (err: any) {
      this.o.log(`[vol] chunk filter snapshot not saved (${err?.message ?? err}); a restart reads the table again`);
    }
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
    try {
      pages = await this.src.pages();
      // Every org claimed by now is read: the orgs a burst of claims brings
      // share the pass.
      for (const [k, e] of this.orgs) {
        if (e.state === 'off') {
          if (!e.want || e.large) continue;
          e.state = 'loading';
          e.want = false;
        }
        e.gather = new Gather();
        taking.set(k, e);
      }
      for (let p = 0; p < pages && taking.size; p += this.o.scanPages) {
        if (p > 0) await sleep(this.o.pauseMs);
        for (const [k, e] of taking) if (this.orgs.get(k) !== e || e.state === 'off') { e.gather = null; taking.delete(k); }
        if (!taking.size) break;
        const rows = await this.src.scan([...taking.keys()], p, Math.min(p + this.o.scanPages, pages));
        for (const r of rows) taking.get(r.o)?.gather?.push(r.p);
        this.trimPass(taking);
      }
    } catch (err) {
      failed = err;
    }
    if (failed) {
      for (const e of taking.values()) e.gather = null;
      // The orgs keep what they had; the ones waiting wait for the next pass.
      this.o.log(`[vol] chunk filter pass did not finish (${(failed as any)?.message ?? failed}); claims of orgs it did not read ask the database`);
      return;
    }
    let held = 0;
    for (const [k, e] of taking) {
      const g = e.gather;
      if (!g || this.orgs.get(k) !== e) continue;
      const set = await g.finish(this.o.mergeAt);
      e.gather = null;
      if (this.orgs.get(k) !== e || e.state === 'off') continue;
      e.set = set;
      e.state = 'ready';
      held += set.size;
    }
    this.pages = pages;
    this.fitAll();
    console.log(`[vol] chunk filter pass: ${taking.size} orgs, ${held} chunks from ${pages} pages in ${this.o.now() - t0} ms`);
    await this.save();
  }

  /** Keep a pass's gathers within the entry bound: drop the least recently claimed orgs from it; one past it alone is not filtered. */
  private trimPass(taking: Map<string, Entry>): void {
    let total = 0;
    for (const e of taking.values()) total += e.gather?.n ?? 0;
    for (const [k, e] of taking) {
      if (total <= this.o.maxEntries) return;
      const n = e.gather?.n ?? 0;
      total -= n;
      e.gather = null;
      taking.delete(k);
      if (n > this.o.maxEntries) this.tooLarge(k, e);
      else this.evict(e);
    }
  }

  /** Read the pages the table grew by, for every org with a filter. */
  private async catchUp(): Promise<void> {
    this.caughtUpAt = this.o.now();
    const orgs = [...this.orgs].filter(([, e]) => e.state === 'ready').map(([k]) => k);
    if (!orgs.length) return;
    const pages = await this.src.pages();
    const from = Math.max(0, this.pages - FILTER_CATCHUP_OVERLAP);
    for (let p = from; p < pages; p += this.o.scanPages) {
      if (p > from) await sleep(this.o.pauseMs);
      const rows = await this.src.scan(orgs, p, Math.min(p + this.o.scanPages, pages));
      for (const r of rows) {
        const e = this.orgs.get(r.o);
        if (e?.state === 'ready') e.set?.add(r.p);
      }
    }
    this.pages = Math.max(this.pages, pages);
    this.fitAll();
    if (this.o.now() - this.savedAt >= this.o.saveEveryMs) await this.save();
  }

  /** Unfiltered until a rebuild reads it again (if it is claimed by then): orgs that do not fit the bounds together never make a claim a pass. */
  private evict(e: Entry): void {
    e.want = false;
    e.state = 'off';
    e.set = null;
    e.gather = null;
  }

  private tooLarge(orgId: string, e: Entry): void {
    this.evict(e);
    e.large = true;
    this.o.log(`[vol] chunk filter for ${orgId} holds more than ${this.o.maxEntries} chunks: its claims ask the database about every chunk`);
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

  /** fit() for the most recently claimed org with a filter. */
  private fitAll(): void {
    let last: string | null = null;
    for (const [k, e] of this.orgs) if (e.set) last = k;
    if (last) this.fit(last);
  }

  /** Keep the live filters within the entry bound: drop the least recently claimed other orgs first. */
  private fit(orgId: string): void {
    let total = this.entries();
    if (total <= this.o.maxEntries) return;
    for (const [k, e] of this.orgs) {
      if (total <= this.o.maxEntries) return;
      if (k === orgId || !e.set) continue;
      total -= e.set.size;
      this.evict(e);
    }
    const e = this.orgs.get(orgId);
    if (e?.set && total > this.o.maxEntries) this.tooLarge(orgId, e);
  }
}
