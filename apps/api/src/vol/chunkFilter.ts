// Which chunks the format 2 catalog (vol/chunks.ts) probably stores, held in
// this process so a claim asks the database only about those.
//
// A claim used to read one cold index page per chunk whether the chunk was
// stored or not (a random sha lands on a random leaf of a PK far larger than
// the database's cache), so a commit of new data paid ~5 ms of disk per chunk
// to learn that none of it was stored. This filter holds the first 8 bytes of
// every stored sha of an org: a chunk it does not hold is new and is answered
// at once; only the ones it holds are looked up.
//
// It is only a hint about a hint. A sha it holds that the table no longer
// does (a pack the sweep deleted in another process, a row another process
// dropped) costs one lookup that finds nothing. A sha it misses (stored
// through the other process of a blue/green pair after this one loaded, or
// into a page it already read) costs that chunk's dedup: the writer stores it
// again. Neither costs data: the catalog itself is only a hint, and every
// reuse goes through the host's ClaimPack. So every process keeps its own
// filter and nothing depends on two processes agreeing.
//
// It is loaded once per org per process, on the org's first claim, by
// reading the table in physical page ranges (a TID range scan per range, a
// short statement each, never in index order: that would be one cold random
// read per row), on the control pool, one org at a time. Until it is loaded a
// claim asks the database about every chunk, as before. After that it stays
// current from this process's own reports and drops, and reads only the pages
// the table grew by since (other processes' rows land there). It is never
// rebuilt on a timer.

/** The first 8 bytes of a hex sha, the filter's key. */
export const prefixOf = (sha: string): bigint => BigInt(`0x${sha.slice(0, 16)}`);

/** Unsorted changes held beside the sorted array before they are merged into it. */
export const FILTER_MERGE_AT = 65_536;
/** Entries held across every org (8 bytes each). An org past it is not filtered. */
export const FILTER_MAX_ENTRIES = 16_000_000;
/** Orgs held at once; the least recently claimed is dropped past it. */
export const FILTER_MAX_ORGS = 64;
/** Heap pages read per statement while loading (8 MB). */
export const FILTER_SCAN_PAGES = 1024;
/** Pause between two load statements. */
export const FILTER_SCAN_PAUSE_MS = 50;
/** How often a loaded filter reads the pages the table grew by. */
export const FILTER_CATCHUP_MS = 10 * 60_000;
/** Pages before the end of the last read that a catch-up reads again (their free space took rows since). */
export const FILTER_CATCHUP_OVERLAP = 8;
/** A load that failed is tried again after this long. */
export const FILTER_RETRY_MS = 10 * 60_000;

function has(a: BigUint64Array, p: bigint): boolean {
  let lo = 0;
  let hi = a.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = a[mid]!;
    if (v === p) return true;
    if (v < p) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

/**
 * A set of 8-byte prefixes: a sorted BigUint64Array searched by bisection,
 * plus the adds and removes since its last merge, merged in once they pass
 * `mergeAt`.
 */
export class PrefixSet {
  private sorted = new BigUint64Array(0);
  private added = new Set<bigint>();
  private removed = new Set<bigint>();

  constructor(private readonly mergeAt = FILTER_MERGE_AT) {}

  /** Entries held (the sorted array and the unmerged adds). */
  get size(): number { return this.sorted.length + this.added.size; }

  /** Entries in the sorted array (tests). */
  get merged(): number { return this.sorted.length; }

  has(p: bigint): boolean {
    if (this.removed.has(p)) return false;
    return this.added.has(p) || has(this.sorted, p);
  }

  add(p: bigint): void {
    if (this.removed.delete(p) && has(this.sorted, p)) return;
    if (!has(this.sorted, p)) this.added.add(p);
    this.maybeMerge();
  }

  /** Also drops `p` from what the next absorb brings (a load that read its row before it went). */
  remove(p: bigint): void {
    this.added.delete(p);
    this.removed.add(p);
    this.maybeMerge();
  }

  private maybeMerge(): void {
    if (this.added.size + this.removed.size >= this.mergeAt) this.absorb(new BigUint64Array(0));
  }

  /** Merge `more` (any order, duplicates allowed) and the pending changes into the sorted array. */
  absorb(more: BigUint64Array): void {
    const extra = new BigUint64Array(more.length + this.added.size);
    extra.set(more);
    let i = more.length;
    for (const p of this.added) extra[i++] = p;
    extra.sort();
    const a = this.sorted;
    const out = new BigUint64Array(a.length + extra.length);
    let n = 0, x = 0, y = 0;
    while (x < a.length || y < extra.length) {
      const v = y >= extra.length || (x < a.length && a[x]! <= extra[y]!) ? a[x++]! : extra[y++]!;
      if ((n > 0 && out[n - 1] === v) || this.removed.has(v)) continue;
      out[n++] = v;
    }
    this.sorted = n === out.length ? out : out.slice(0, n);
    this.added.clear();
    this.removed.clear();
  }
}

/** Where a filter is loaded from: the table's size in pages, and an org's stored shas in a page range. */
export interface FilterSource {
  pages(): Promise<number>;
  scan(orgId: string, fromPage: number, toPage: number): Promise<string[]>;
}

export type FilterState = 'loading' | 'ready' | 'off';

type Entry = {
  set: PrefixSet;
  state: FilterState;
  /** Pages read so far: a catch-up reads from here (less the overlap). */
  pages: number;
  caughtUpAt: number;
  catchingUp: boolean;
  /** 'off' after a failed load: when to try again (Infinity: too large, never). */
  retryAt: number;
  loaded?: Promise<void>;
};

export type FilterOptions = {
  maxEntries?: number;
  maxOrgs?: number;
  scanPages?: number;
  pauseMs?: number;
  catchupMs?: number;
  retryMs?: number;
  mergeAt?: number;
  now?: () => number;
  log?: (msg: string) => void;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The filters of every org this process claims for. */
export class ChunkFilters {
  private orgs = new Map<string, Entry>();
  /** Loads and catch-ups run one at a time: one control-pool connection at most. */
  private queue: Promise<void> = Promise.resolve();
  private readonly o: Required<FilterOptions>;

  constructor(private readonly src: FilterSource, opts: FilterOptions = {}) {
    this.o = {
      maxEntries: FILTER_MAX_ENTRIES,
      maxOrgs: FILTER_MAX_ORGS,
      scanPages: FILTER_SCAN_PAGES,
      pauseMs: FILTER_SCAN_PAUSE_MS,
      catchupMs: FILTER_CATCHUP_MS,
      retryMs: FILTER_RETRY_MS,
      mergeAt: FILTER_MERGE_AT,
      now: Date.now,
      log: (m) => console.warn(m),
      ...opts,
    };
  }

  /**
   * The shas of `shas` the org probably stores, or null when its filter is
   * not loaded (ask the database about all of them). The first ask starts
   * the load.
   */
  probable(orgId: string, shas: string[]): Set<string> | null {
    const now = this.o.now();
    let e = this.orgs.get(orgId);
    if (e) {
      this.orgs.delete(orgId);
      this.orgs.set(orgId, e);
    }
    if (!e || (e.state === 'off' && now >= e.retryAt)) {
      e = this.start(orgId);
      return null;
    }
    if (e.state !== 'ready') return null;
    if (now - e.caughtUpAt >= this.o.catchupMs && !e.catchingUp) this.catchUp(orgId, e);
    const out = new Set<string>();
    for (const s of shas) if (e.set.has(prefixOf(s))) out.add(s);
    return out;
  }

  /** This process recorded these shas as stored. */
  stored(orgId: string, shas: string[]): void {
    const e = this.orgs.get(orgId);
    if (!e || e.state === 'off') return;
    for (const s of shas) e.set.add(prefixOf(s));
    this.fit(orgId);
  }

  /** This process dropped these shas' rows. */
  forgot(orgId: string, shas: string[]): void {
    const e = this.orgs.get(orgId);
    if (!e || e.state === 'off') return;
    for (const s of shas) e.set.remove(prefixOf(s));
  }

  state(orgId: string): FilterState | null {
    return this.orgs.get(orgId)?.state ?? null;
  }

  /** Entries held across every org. */
  entries(): number {
    let n = 0;
    for (const e of this.orgs.values()) n += e.set.size;
    return n;
  }

  /** Tests: settle the org's load, and any catch-up queued behind it. */
  async settled(orgId: string): Promise<void> {
    await this.orgs.get(orgId)?.loaded;
    await this.queue;
  }

  /** Tests: read the pages the table grew by now. */
  catchUpNow(orgId: string): Promise<void> {
    const e = this.orgs.get(orgId);
    if (!e || e.state !== 'ready') return Promise.resolve();
    return this.catchUp(orgId, e);
  }

  /** Tests: forget every org. */
  reset(): void {
    this.orgs.clear();
  }

  private start(orgId: string): Entry {
    const e: Entry = { set: new PrefixSet(this.o.mergeAt), state: 'loading', pages: 0, caughtUpAt: 0, catchingUp: false, retryAt: 0 };
    this.orgs.delete(orgId);
    this.orgs.set(orgId, e);
    while (this.orgs.size > this.o.maxOrgs) this.orgs.delete(this.orgs.keys().next().value!);
    e.loaded = this.enqueue(() => this.load(orgId, e));
    return e;
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const run = this.queue.then(job);
    this.queue = run.catch(() => {});
    return this.queue;
  }

  private live(orgId: string, e: Entry): boolean {
    return this.orgs.get(orgId) === e;
  }

  /** Read pages [from, to) of the table for the org's stored shas; null if the org was dropped meanwhile or grew too large. */
  private async read(orgId: string, e: Entry, from: number, to: number, base: number): Promise<BigUint64Array | null> {
    const parts: BigUint64Array[] = [];
    let n = 0;
    for (let p = from; p < to; p += this.o.scanPages) {
      if (!this.live(orgId, e)) return null;
      if (p > from) await sleep(this.o.pauseMs);
      const shas = await this.src.scan(orgId, p, Math.min(p + this.o.scanPages, to));
      const part = new BigUint64Array(shas.length);
      for (let i = 0; i < shas.length; i++) part[i] = prefixOf(shas[i]!);
      parts.push(part);
      n += part.length;
      if (base + n > this.o.maxEntries) {
        this.tooLarge(orgId, e);
        return null;
      }
    }
    const all = new BigUint64Array(n);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    return all;
  }

  private tooLarge(orgId: string, e: Entry): void {
    e.state = 'off';
    e.set = new PrefixSet(this.o.mergeAt);
    e.retryAt = Infinity;
    this.o.log(`[vol] chunk filter for ${orgId} holds more than ${this.o.maxEntries} chunks: its claims ask the database about every chunk`);
  }

  private async load(orgId: string, e: Entry): Promise<void> {
    const t0 = this.o.now();
    try {
      if (!this.live(orgId, e)) return;
      const pages = await this.src.pages();
      const got = await this.read(orgId, e, 0, pages, 0);
      if (!got || !this.live(orgId, e)) return;
      e.set.absorb(got);
      e.pages = pages;
      e.state = 'ready';
      e.caughtUpAt = this.o.now();
      this.fit(orgId);
      if (e.state === 'ready') console.log(`[vol] chunk filter for ${orgId} loaded: ${e.set.size} chunks from ${pages} pages in ${this.o.now() - t0} ms`);
    } catch (err: any) {
      if (!this.live(orgId, e)) return;
      e.state = 'off';
      e.set = new PrefixSet(this.o.mergeAt);
      e.retryAt = this.o.now() + this.o.retryMs;
      this.o.log(`[vol] chunk filter for ${orgId} did not load (${err?.message ?? err}); claims ask the database until it does`);
    }
  }

  private catchUp(orgId: string, e: Entry): Promise<void> {
    e.catchingUp = true;
    return this.enqueue(async () => {
      try {
        if (!this.live(orgId, e) || e.state !== 'ready') return;
        const pages = await this.src.pages();
        const from = Math.max(0, e.pages - FILTER_CATCHUP_OVERLAP);
        const got = await this.read(orgId, e, from, pages, e.set.size);
        if (!got || !this.live(orgId, e) || e.state !== 'ready') return;
        e.set.absorb(got);
        e.pages = Math.max(e.pages, pages);
        this.fit(orgId);
      } catch (err: any) {
        this.o.log(`[vol] chunk filter catch-up for ${orgId}: ${err?.message ?? err}`);
      } finally {
        e.caughtUpAt = this.o.now();
        e.catchingUp = false;
      }
    });
  }

  /** Keep every org's filter within the entry bound: drop the least recently claimed other orgs first. */
  private fit(orgId: string): void {
    let total = this.entries();
    if (total <= this.o.maxEntries) return;
    for (const [k, v] of this.orgs) {
      if (total <= this.o.maxEntries) return;
      if (k === orgId) continue;
      total -= v.set.size;
      this.orgs.delete(k);
    }
    const e = this.orgs.get(orgId);
    if (e && total > this.o.maxEntries) this.tooLarge(orgId, e);
  }
}
