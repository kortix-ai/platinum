// The volume block sweep's engine, sharded by sha prefix so one org's sweep
// never holds that org's whole object listing or live set in memory.
//
// The key space is cut into shards by the leading hex digits of the sha (256
// shards of sha[:2] by default), taken a pass at a time. The retained roots
// are walked once per group of shards, not once per pass: every sha a volume
// reaches in the group is appended, with its owner, to the local spill file of
// its shard, and each pass then builds its slice of the live set from its
// shards' files. A group is as many shards as fit the spill budget
// (SPILL_BUDGET_BYTES), so the disk a walk takes is bounded however big the
// org is; a big org takes several walks. Memory is one pass's live slice
// (bounded by PASS_BYTES of records), one shard's sizes, the spill buffers
// and a bounded cache of parsed map segments. The walk holds a fixed number of
// bytes however much a volume reaches: each volume's shas are deduped by an
// external sort (fixed-size runs on local disk, then merged), records stream
// through local files, and the spill waits for the disk past a byte budget.
//
// Work is proportional to what changed. Commit roots, map segments and index
// pages are immutable and content addressed, so what a set of roots reaches
// never changes. Each live volume's reach (every page, segment and block sha
// its retained roots name) is recorded with the ids of those roots
// (ReachWriter). The next run reads that one record instead of walking the
// volume; a volume that only gained roots walks just the new ones; one that
// lost any is walked again from scratch. A record that is missing, torn or of
// another version is ignored and the volume walked.
//
// Format 2 splits what a volume reaches from where its blocks are stored. A
// block's recipe (the packs holding it) is mutable: a later commit of the same
// block may store it again over other packs. So a record holds only the
// immutable shas (pages, segments, blocks), and every call resolves the packs
// afresh: each block a chunked volume reaches is also written to a block
// spill that no shard filter touches, and after the walk that spill is joined,
// one sha prefix at a time, against a listing of recipes/ and trash/recipes/.
// Only a block with a listed recipe is read; a block stored whole costs
// nothing. Each pack is then spilled to the pass of its OWN shard, owned by
// the oldest chunked volume reaching a block that names it. A recipe written
// after the listing names only packs written or claimed with it, younger than
// the trash window, so a call never loses a pack to a recipe it did not list.
//
// Every rule of the whole-org sweep holds per shard: an object is a candidate
// only when unreferenced, older than the trash window and older than the oldest
// active intent; it is copied to trash and the original is deleted only if its
// mtime did not move (claim-on-dedup); held metadata and pending fast-acked
// blocks are live; live trash is restored; and any read or list error aborts
// before that shard deletes anything. A shard's decisions rest on a complete
// walk of every root, so shards finished before an abort are sound, and their
// progress is kept so the next run resumes where this one stopped.

import { createHash, randomBytes } from 'node:crypto';
import { appendFile, mkdir, open, readdir, rename, rm, stat, statfs, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHUNK_REC } from './format';
import type { ObjKind } from './s3';
import { sameLastModified } from '../lastModified';
import { captureMessage } from '../observability';

export class SweepAbort extends Error {}

const iso = (ms: number): string => (Number.isFinite(ms) ? new Date(ms).toISOString() : String(ms));

/** Prefixed to a deleted volume's age key: sorts after every live one, so a live volume always owns what it shares. */
const DELETED_RANK = '~';

export type SweepListed = { key: string; size: number; mtimeMs: number; etag?: string };
export type SweepVolume = {
  id: string;
  /** Sorts oldest first; billing charges a shared object to the smallest (live volumes first). */
  ageKey: string;
  deleted: boolean;
  /**
   * Format 2 (vol_format >= 2): its blocks may be recipes, whose packs it
   * reaches too. A recipe is keyed by its block's sha but a later commit of
   * the same block may store it again with other packs, so a volume's
   * recorded reach holds its blocks, never their packs: the packs are
   * resolved from a fresh listing of the recipes every call. Every pack a
   * recipe written since that listing names is younger than the trash window
   * (written, or claimed, with that recipe), so a call never loses one to a
   * recipe it has not read.
   */
  chunked?: boolean;
  /**
   * Set for a live format 2 data volume whose head counts toward the dedup
   * figure (HeadDedup): the head commit and its file bytes, read together
   * from the volume's row.
   */
  head?: { commitId: string; logicalBytes: number; fork: boolean };
  /** A live volume's file bytes (any format): the census's logical total. */
  logicalBytes?: number;
  /**
   * A live volume's head commit, as its row named it when the volume was
   * listed. Only with it can a retained root other than the head fence an
   * unreadable map segment instead of aborting the org (see walkRoots).
   */
  headCommitId?: string;
  /**
   * Shared volumes reach metadata-service chunks in addition to any retained
   * commit roots from before conversion.
   */
  sharedfs?: boolean;
};
export type SweepRoot = {
  imageKey: string; indexKey: string; commitId?: string; imageSha?: string; indexSha?: string;
  /** The commit's index has not landed (ptxp-v2 P1): no index.bin is not a missing root. */
  indexPending?: boolean;
  /** When the commit was made (the incremental sweep reads its record of recipe writes after it settles). */
  createdAtMs?: number;
};
/** A parsed commit root: its image's map segments and its index pages. */
export type ParsedRoot = { segments: Array<string | null | undefined>; pages: string[] };

/** The sweep's view of Postgres and the bucket, for one org. */
export interface SweepIO {
  /** The org's sweepable volumes, oldest first, a page at a time. */
  volumes(): AsyncIterable<SweepVolume[]>;
  roots(v: SweepVolume): Promise<SweepRoot[]>;
  /** null when the image or the index is missing. */
  readRoot(r: SweepRoot): Promise<ParsedRoot | null>;
  /**
   * A map segment's block shas (hex, or raw 32-byte records); null when
   * missing everywhere. `v` is the volume whose walk names it: a sweep over
   * several orgs (the _platform sweep) reads it from that volume's org. A
   * segment is content addressed, so its parse is cached by sha alone.
   */
  readMap(sha: string, v?: SweepVolume): Promise<string[] | Uint8Array | null>;
  /**
   * The packs block sha's recipe names (raw 32-byte records); null when the
   * block has no recipe (it is stored whole). With `chunks` the dedup figure
   * can parse the recipe's chunk table (recipeRefsRaw), called only for a
   * head's block and never on the packs' path.
   */
  readRecipe?(sha: string): Promise<Uint8Array | { packs: Uint8Array; chunks?: () => Uint8Array } | null>;
  /** Whether the org has (or had) format 2 volumes: only then are recipes and packs listed. */
  chunked?(): Promise<boolean>;
  /**
   * A shared volume's reach: every chunk it can still read (its head, its
   * snapshots, its history), as raw 32-byte shas, a batch at a time. Throws
   * when the reach cannot be read whole (the org's sweep aborts).
   */
  sharedReach?(v: SweepVolume): AsyncIterable<Buffer>;
  /** Packs the sweep quarantined or deleted (the chunk catalog drops their rows). */
  forgetPacks?(shas: string[]): Promise<void>;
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
  /**
   * True when the store lists `key` with a size but cannot return its bytes (HEAD answers, every GET breaks
   * off empty). Asked only after a quarantine copy failed. Scaleway lost a CAS chunk's bytes this way on
   * 2026-10-15 and a Kortix index page's (idx/d62a460b…) on 2026-11-09: its CopyObject answered 500 and the
   * org's sweep aborted on it every night after.
   */
  unreadable?(key: string): Promise<boolean>;
  /**
   * True when a copy failed only for now (throttled, a 5xx, a timeout, the network) after its own retries.
   * The candidate is left where it is for the next pass. 9SXKPT 2026-11-15 05:26: one recipe's CopyObject
   * answered 408 RequestTimeout four times and the org's whole pass aborted, nothing deleted.
   */
  transient?(e: unknown): boolean;
  del(key: string): Promise<void>;
  loadProgress(): Promise<SweepProgress | null>;
  saveProgress(p: SweepProgress): Promise<void>;
  /**
   * Copies a live volume's recorded reach to the local file `dst`, holding at
   * most REACH_PART_BYTES of it at once; false when there is none. Without
   * these every run walks every root.
   */
  loadReach?(v: SweepVolume, dst: string): Promise<boolean>;
  /** Stores the record written to the local file `src`. */
  saveReach?(v: SweepVolume, src: string): Promise<void>;
  /** Forget a deleted volume's record. */
  dropReach?(v: SweepVolume): Promise<void>;
  /**
   * The dedup figure's record of a head's blocks (HeadDedup), as loadReach /
   * saveReach / dropReach, apart from the reach record. Without these every
   * measurement reads every head.
   */
  loadHead?(v: SweepVolume, dst: string): Promise<boolean>;
  saveHead?(v: SweepVolume, src: string): Promise<void>;
  dropHead?(v: SweepVolume): Promise<void>;
}

/** What survives a restart: the run's clock, which shards are done, and the bill so far. */
export type SweepProgress = {
  now: number;
  /** When a shard last finished (epoch ms), for whoever reads the row. Absent on progress saved before it was kept. */
  savedAt?: number;
  shards: number;
  done: number[];
  bill: Record<string, number>;
  counters: SweepCounters;
  /** The run's dedup figure, once a call measured it: later calls of the run neither measure again nor lose it. */
  heads?: HeadDedup;
  /** The storage census so far: what the shards done have listed, by object kind. */
  census?: Census;
  /** A sample of the objects the measured heads reach, for the census's at-head split (HeadObjs). */
  headObjs?: { level: number; keys: string[] };
  /** Spill bytes one shard took in the run's last walk: sizes the next walk's group of shards (SPILL_BUDGET_BYTES). */
  spillPerShard?: number;
};
type SweepCounters = { live: number; listed: number; quarantined: number; skippedRelive: number; trashDeleted: number; trashRestored: number; deletedMissing: number; unreadable?: number; copyDeferred?: number; kept?: number };

type SweepOpts = {
  now: number;
  trashMs: number;
  dryRun?: boolean;
  /**
   * Delete nothing: shared volumes are left out of the walk (their reach
   * cannot be read: the shared volume service is out of this process's
   * reach), so what they reference would look unreferenced. Candidates are
   * counted (kept), the trash is left as it is, and the bill is made as
   * usual: a shared volume ranks after every block volume, so no block
   * volume's bill depends on its reach. No census (its unreferenced bytes
   * would count the shared volumes' chunks).
   */
  keep?: boolean;
  /** 1, 16 or 256 (sha[:0], sha[:1], sha[:2]). */
  shards?: number;
  /** Shards per pass: fewer passes against a smaller live slice. */
  shardsPerPass?: number;
  /** Shards listed and swept at once within a pass. */
  shardParallel?: number;
  /** Kinds of one shard listed and swept at once (default 3). */
  kindParallel?: number;
  /** Bound on the parsed map cache, in block shas held. */
  mapCacheShas?: number;
  parallel?: number;
  /** Volumes reached at once. */
  volumeParallel?: number;
  /** Names the sweep in its log lines (the org). */
  label?: string;
  /** Called as the sweep makes progress, and before each batch of deletes: throws (a lost lease) to stop it. */
  alive?: () => void;
  /** Start no further pass after this (epoch ms); what finished is kept and the next call resumes. */
  deadline?: number;
  /**
   * Start no further pass this long after the walk: the walk is redone by
   * every call, so a slice counted from the call's start spent most of itself
   * on the walk and did one pass (16 of 256 shards) per walk (prod 2026-10-30).
   * Takes precedence over `deadline`.
   */
  sliceMs?: number;
  /** Where the pass spill files go (default: the OS temp dir). */
  tmpDir?: string;
  /** Pass spill bytes one walk collects before it leaves shards to the next (default SPILL_BUDGET_BYTES). */
  spillBudget?: number;
  /** Pass spill bytes one pass builds its live slice from (default PASS_BYTES); one shard past it is a pass alone. */
  passBytes?: number;
  /** A mergeable spill file's first merge, in bytes (default COMPACT_BYTES). */
  compactBytes?: number;
  /** The spill's disk floor: see SpillFloor. Unset: SPILL_MIN_FREE_BYTES, read with statfs every 64 MiB written. */
  spillDisk?: SpillDiskOpts;
  /** Heads a sliced call measures before it samples instead (default HEAD_SLICED_MAX); the sample is this many. */
  headSampleMax?: number;
  /** Waits before each retry of a shared volume's reach that failed or was cut short (default SHARED_REACH_RETRY_MS). */
  sharedReachRetryMs?: number[];
  /**
   * The most candidates this call quarantines (a capped first apply of a
   * new sweep); the rest stay where they are, counted in `capped`, for a
   * later run. Unset: no cap. The trash pass is not capped: it only deletes
   * what an earlier, capped, call quarantined.
   */
  quarantineMax?: number;
};

/**
 * The status page's dedup figure for one org, measured by a call's walk:
 * file bytes of live format 2 data volume heads ÷ the raw bytes those heads
 * reference, each distinct chunk (or whole block) once. History, map
 * segments and index pages are left out. `stored` is the same bytes as they
 * are stored: each chunk's share of its compressed frame (a whole block, its
 * raw size), so file bytes ÷ stored is the end-to-end reduction, compression
 * included; records written before it lack it. `own` counts volumes made
 * from scratch; `all` adds forks, which share their source's bytes by
 * construction (a fork of a fork too).
 */
export type HeadDedup = {
  own: { volumes: number; logical: number; raw: number; stored?: number };
  all: { volumes: number; logical: number; raw: number; stored?: number };
  /** The chunk sample's level: raw counts 1 in 2^level distinct chunks, scaled up (0: exact). */
  sampleLevel: number;
  /** The run clock it was measured at. */
  at: number;
  /**
   * Set when only a deterministic sample of the org's heads was measured (a
   * sliced call of an org with more than HEAD_SLICED_MAX heads): the figure is
   * over `heads` of the `of` heads, volumes and logical bytes included, so
   * its ratios are lower bounds (a sample shares less than the whole). A
   * later call that is not sliced measures them all and drops it.
   */
  sample?: { heads: number; of: number };
};

/**
 * What one org's bucket holds, by object kind, as the sweep's listings see
 * it. Every listed object lands in exactly one of `billed` (owned by a volume:
 * these sum to the org's bill), `held` (live only through held inline
 * metadata, billed to nobody) or `unreferenced` (no retained root reaches it
 * yet: garbage inside the trash window, or shadowed by another kind's object of
 * the same sha). `atHead` is the part of `billed` the measured heads reach
 * (packs, recipes, blocks only; the rest is history, maps and index pages are
 * not split), estimated from a sha sample (HeadObjs); a count of objects is exact.
 */
type KindCensus = { objects: number; billed: number; held: number; unreferenced: number; atHead?: number };
export type Census = {
  kinds: Partial<Record<ObjKind, KindCensus>>;
  /** Sum of the volumes' bill: equals the sum of `billed` over kinds. */
  billed: number;
  /** The part of `billed` owned by the measured format 2 data volumes (the heads' own bills). */
  billedHeads: number;
  /** Live volumes' file bytes, every format, forks at full size. */
  logical: number;
  /** The at-head sample's level (bytes are scaled by 2^level), when heads were measured. */
  headSampleLevel?: number;
  /** Heads measured, of those the walk found. */
  heads?: { measured: number; of: number };
  at: number;
};
const emptyCensus = (): Census => ({ kinds: {}, billed: 0, billedHeads: 0, logical: 0, at: 0 });

export type SweepOutcome = SweepCounters & {
  /** The dedup figure of this call's walk; present only when the run completed and the org has format 2 volumes. */
  heads?: HeadDedup;
  /** The org's storage census; present only when the run completed. */
  census?: Census;
  /** Billed bytes per live volume that owns something; absent until every shard is done. */
  bill: Map<string, number> | null;
  complete: boolean;
  resumed: boolean;
  now: number;
  /** Memory accounting: the largest live slice and map cache (shas) held at once. */
  peakLive: number;
  peakMapCache: number;
  /** The most bytes the reach phase held at once: runs, merges, records, map reads and cache, spill buffers. */
  peakReachBytes: number;
  mapReads: number;
  /** Format 2 recipes read this call. */
  recipeReads: number;
  /** Recipes listed (org and trash) to resolve the chunked volumes' blocks. */
  recipeListed: number;
  /** Distinct shas chunked volumes reach with no listed recipe (blocks stored whole, and their pages and segments): resolved without a read. */
  wholeBlocks: number;
  /** Records written to the chunked block spill. */
  cblkRecords: number;
  /** Wall time of the recipe resolve. */
  resolveMs: number;
  /** Roots parsed this call, and live volumes whose recorded reach was used unchanged. */
  rootReads: number;
  reachHits: number;
  /** Candidates left in place by `quarantineMax` this call. */
  capped?: number;
  /** Walks this call made: one per group of shards whose records fit the spill budget. */
  walks: number;
  /** The most pass spill one walk held at once (what the budget bounds). */
  peakSpillBytes: number;
  /** The largest chunked block spill a walk ended with (merged: about 36 bytes a distinct block). */
  blockSpillBytes: number;
  /**
   * Retained non-head roots of live volumes that name a map segment no read
   * can find, fenced this call instead of aborting the org (walkRoots): one
   * per (volume, segment). Absent when there are none.
   */
  brokenRoots?: BrokenRoot[];
  /**
   * Set when a live volume's walk could not be completed: a map segment no
   * read can find named by a root that may not fence it (its head, a young or
   * pending commit, a volume whose head is not known), or a commit root that
   * is gone. The org was still walked and billed, and nothing was deleted
   * (as with `keep`). Names the first volume and root. The roots involved are
   * left out of their volume's reach record, so every run walks them again
   * and deletes nothing until the volume is repaired. Also set when more
   * candidates than UNREADABLE_MAX or COPY_DEFER_MAX could not be copied to
   * trash: the org was still walked and billed, and nothing more was moved or
   * deleted after that point (copies already in flight finish).
   */
  held?: string;
  /**
   * Every live volume a walk held, whatever `held` names first (a store hold
   * set in an earlier walk's pass comes first): none of them is billed from
   * this call.
   */
  heldVolumes?: string[];
  /**
   * A dry run only: what it would have quarantined, the objects that are
   * unreferenced, past the trash window and older than the oldest intent,
   * by kind (a real run quarantines them, less the ones a writer claims).
   */
  dryRunCandidates?: DryRunCandidates;
};
export type BrokenRoot = {
  volumeId: string; commitId: string; segment: string;
  /** Not fenceable (see `held`): this run deleted nothing. */
  held?: boolean;
};
export type DryRunCandidates = { objects: number; bytes: number; kinds: Partial<Record<ObjKind, { objects: number; bytes: number }>> };

const DEFAULT_SHARDS = 256;
/**
 * Waits before each retry of a shared volume's reach: four tries in all. The
 * shared volume service answers a reach it could not finish with an error, or
 * breaks it off (no "end" line); prod 2026-12-11 aborted four orgs on one such
 * answer each, two of them on empty shared volumes.
 */
export const SHARED_REACH_RETRY_MS = [5_000, 30_000, 120_000];
/**
 * A retained root fences an unreadable map segment only when its commit is at
 * least this old at the walk's start: a volume's head only ever moves to a
 * commit made in the same transaction, so a commit this much older than the
 * listing of its volume's row was not made the head after that listing (the
 * margin absorbs clock skew between control planes).
 */
const FENCE_MIN_AGE_MS = 3_600_000;
const DEFAULT_SHARDS_PER_PASS = 16;
/**
 * Pass spill bytes one walk collects. The pass spill holds one record per
 * (volume, sha) every root reaches, so it grows with the org: prod 2026-11-28,
 * two orgs (74 volumes / 336 GB, 21,439 volumes / 1,065 GB) needed more than
 * the CP's root disk had above the floor, every call stopped mid-walk with no
 * shard done, and neither was billed or reclaimed again. A walk now collects
 * the shards that fit this and leaves the rest to the next walk of the call:
 * more walks (each re-reads the volumes' recorded reach and resolves the
 * recipes again), never more disk.
 */
const SPILL_BUDGET_BYTES = 2 ** 30;
/**
 * Pass spill bytes a pass reads into its live slice: at most PASS_BYTES / 20
 * distinct keys in memory, however big the org.
 */
const PASS_BYTES = 64 * 2 ** 20;
/**
 * A run's saved progress is resumed until its clock is this old, and a run
 * older than this starts over: its finished shards' bill and its clock are
 * that old, and the bill it records is the org's measurement as of that
 * clock. There is no shorter window. One counted from the run's start threw
 * a 9,841-volume org's run away at 80 of 256 shards while it was still
 * finishing them (prod 2026-10-30), and one counted from its last finished
 * shard (72 h) would have thrown away 96 of 256 for a sweep that was only
 * paused (prod 2026-11-01). Resuming never makes a delete less safe: the
 * resumed clock is used only for the two cutoffs (a candidate must be older
 * than the trash window before it, a trash object a full window older than
 * it), and an older clock makes both stricter. Everything else a delete rests
 * on (the walk, held state, the oldest intent, the re-stat) is read fresh by
 * every call.
 */
export const MAX_RUN_AGE_MS = 7 * 24 * 3_600_000;
const DEFAULT_MAP_CACHE_SHAS = 524_288;
const KINDS: ObjKind[] = ['blocks', 'maps', 'idx'];
/** Format 2 kinds. */
const CHUNK_KINDS: ObjKind[] = ['recipes', 'packs'];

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

function shardPrefixes(n: number): string[] {
  const width = n === 1 ? 0 : n === 16 ? 1 : n === 256 ? 2 : -1;
  if (width < 0) throw new Error(`sweep shards must be 1, 16 or 256, not ${n}`);
  if (!width) return [''];
  return Array.from({ length: n }, (_, i) => i.toString(16).padStart(width, '0'));
}

/** Parsed map segments, least recently used first out, bounded by the shas they hold. */
export class MapCache<V extends { length: number } = string[]> {
  private m = new Map<string, V>();
  size = 0;
  peak = 0;
  /** weigh: a value's shas; moved: called with each change in shas held. */
  constructor(private cap: number, private weigh: (v: V) => number = (v) => v.length, private moved: (d: number) => void = () => {}) {}
  get(k: string): V | undefined {
    const v = this.m.get(k);
    if (v) { this.m.delete(k); this.m.set(k, v); }
    return v;
  }
  set(k: string, v: V): void {
    const w = this.weigh(v);
    if (w > this.cap || this.m.has(k)) return;
    this.m.set(k, v);
    this.size += w;
    this.moved(w);
    for (const [ek, ev] of this.m) {
      if (this.size <= this.cap) break;
      this.m.delete(ek);
      this.size -= this.weigh(ev);
      this.moved(-this.weigh(ev));
    }
    this.peak = Math.max(this.peak, this.size);
  }
}

// ── what the reach phase holds ────────────────────────────────────────────
// Walking the roots never holds a volume's reach in memory: each volume's
// shas are deduped by an external sort (bounded runs on local disk, merged),
// its record is streamed through local files, and spill writes wait for the
// disk once too many bytes are queued. Every buffer is charged to a Meter so
// the outcome reports what the phase held at its peak.

/** Bytes held, and the most held at once. */
class Meter {
  cur = 0;
  peak = 0;
  add(n: number): void { this.cur += n; if (this.cur > this.peak) this.peak = this.cur; }
}

/** A byte budget: take() waits for room, charge() records bytes already held and settle() waits for them to drain. */
class Pool {
  used = 0;
  private waiters: Array<() => void> = [];
  constructor(private cap: number, private meter: Meter) {}
  async take(n: number): Promise<void> {
    while (this.used > 0 && this.used + n > this.cap) await new Promise<void>((r) => this.waiters.push(r));
    this.charge(n);
  }
  charge(n: number): void { this.used += n; this.meter.add(n); }
  give(n: number): void {
    this.used -= n;
    this.meter.add(-n);
    for (const w of this.waiters.splice(0)) w();
  }
  async settle(): Promise<void> {
    while (this.used > this.cap) await new Promise<void>((r) => this.waiters.push(r));
  }
}

const SHA = 32;

// The two 32-byte shas at a[ai..] and b[bi..], compared bytewise (<0, 0, >0).
// Buffer#compare with offsets validates each of its four integer arguments,
// and on the prod CP's Bun (1.4.2, linux-x64) that validation goes through a
// software fmod: 27% of the control plane's CPU sat in it while a sweep ran
// (perf, 2026-10-30), with the event loop pegged at 100% and every create,
// resume and API call queued behind it. Bun 1.4.2 there: 2M offset compares
// 468 ms, this loop 21 ms.
function cmpSha(a: Uint8Array, ai: number, b: Uint8Array, bi: number): number {
  for (let k = 0; k < SHA; k++) {
    const d = a[ai + k]! - b[bi + k]!;
    if (d !== 0) return d;
  }
  return 0;
}

// The run index packed under a sort key (see sortedUnique). Not `key % RUN_SHAS`:
// a double modulo is the same software fmod (2M of them 101 ms vs 8 ms).
const keyIndex = (key: number) => key - Math.floor(key / RUN_SHAS) * RUN_SHAS;
/** Shas one volume dedups in memory before writing a sorted run to disk. */
const RUN_SHAS = 65_536;
/** One volume's working memory: its run, the sort's keys and order, and staging. */
const VOLUME_BYTES = RUN_SHAS * (SHA + 8 + 4) + 2 * 65_536;
/** Map segments being read and parsed at once, over every volume. */
const MAP_READ_BYTES = 12 + 4096 * SHA * 2;
const MAP_READS_BYTES = 128 * MAP_READ_BYTES;
/** Spill bytes queued for the disk before emitters wait. */
const SPILL_PENDING_BYTES = 16 << 20;
/** The spill's open buffers, over every pass. */
const SPILL_OPEN_BYTES = 8 << 20;
/** The most one loadReach call may hold at once (it streams the record in parts). */
export const REACH_PART_BYTES = 1 << 20;
/** A seen-segment entry (a 64-char key in a Set). */
const SEEN_ENTRY_BYTES = 128;
const STAGE = 65_536;

/** One volume's working memory, reused volume to volume (VOLUME_BYTES). */
type Workspace = { buf: Buffer; keys: Float64Array; out: Uint32Array; stageA: Buffer; stageB: Buffer };
const workspace = (): Workspace => ({
  buf: Buffer.allocUnsafe(RUN_SHAS * SHA), keys: new Float64Array(RUN_SHAS), out: new Uint32Array(RUN_SHAS),
  stageA: Buffer.allocUnsafe(STAGE), stageB: Buffer.allocUnsafe(STAGE),
});

/** Indices of the distinct shas in ws.buf[0, n), in sha order. */
function sortedUnique(ws: Workspace, n: number): Uint32Array {
  // Sort by the leading 32 bits packed above the index (exact in a double),
  // then order the rare ties by the whole sha.
  const { buf, out } = ws;
  const keys = ws.keys.subarray(0, n);
  for (let i = 0; i < n; i++) keys[i] = buf.readUInt32BE(i * SHA) * RUN_SHAS + i;
  keys.sort();
  let m = 0;
  for (let j = 0; j < n;) {
    const hi = Math.floor(keys[j]! / RUN_SHAS);
    let e = j + 1;
    while (e < n && Math.floor(keys[e]! / RUN_SHAS) === hi) e++;
    if (e - j === 1) out[m++] = keyIndex(keys[j]!);
    else {
      const g: number[] = [];
      for (let k = j; k < e; k++) g.push(keyIndex(keys[k]!));
      g.sort((a, b) => cmpSha(buf, a * SHA, buf, b * SHA));
      out[m++] = g[0]!;
      for (let k = 1; k < g.length; k++) {
        if (cmpSha(buf, g[k]! * SHA, buf, g[k - 1]! * SHA) !== 0) out[m++] = g[k]!;
      }
    }
    j = e;
  }
  return out.subarray(0, m);
}

/** Receives one sha at b[at, at+32); a returned promise is backpressure. */
type Sink = (b: Buffer, at: number) => Promise<void> | undefined;

/** Reads 32-byte records from a file range, a buffer at a time. */
class Reader {
  buf: Buffer;
  pos = 0;
  len = 0;
  private constructor(private fh: FileHandle, private at: number, private end: number, buf: Buffer) { this.buf = buf; }
  static async open(path: string, start: number, end: number, buf: Buffer): Promise<Reader> {
    return new Reader(await open(path, 'r'), start, end, buf);
  }
  /** False at the end. */
  async fill(): Promise<boolean> {
    this.pos = 0;
    this.len = 0;
    while (this.len < this.buf.length && this.at < this.end) {
      const { bytesRead } = await this.fh.read(this.buf, this.len, Math.min(this.buf.length - this.len, this.end - this.at), this.at);
      if (!bytesRead) throw new SweepAbort('torn sweep file');
      this.len += bytesRead;
      this.at += bytesRead;
    }
    if (this.len % SHA) throw new SweepAbort('torn sweep file');
    return this.len > 0;
  }
  async close(): Promise<void> { await this.fh.close(); }
}

/**
 * One volume's reach, deduplicated in bounded memory: shas collect in a run
 * of at most RUN_SHAS; a full run is sorted, deduped and written to disk; the
 * runs (and an earlier record) are merged into one sorted, distinct stream.
 * Nothing is dropped but a repeat, so the stream is exactly the set added.
 */
class ShaRun {
  private n = 0;
  private runs: Array<{ path: string; bytes: number }> = [];
  private lock: Promise<void> = Promise.resolve();
  // `floor`: the spill's disk floor. The sort's runs are files in the spill dir (`<spill>/v<n>-r<k>`); until
  // 2026-11-21 only Spill.write counted against the floor, so a big org's runs took pt-cp's root disk from
  // ~6 GB free to 0.75 GB (spill dir 12 GB) while the 4 GiB floor saw a fraction of it.
  constructor(private base: string, private ws: Workspace, private floor?: SpillFloor) {}

  /** Adds count shas from src at `at`; calls are serialized. */
  add(src: Buffer, at: number, count: number): Promise<void> {
    const run = this.lock.then(async () => {
      for (let i = 0; i < count;) {
        if (this.n === RUN_SHAS) await this.writeRun();
        const k = Math.min(count - i, RUN_SHAS - this.n);
        src.copy(this.ws.buf, this.n * SHA, at + i * SHA, at + (i + k) * SHA);
        this.n += k;
        i += k;
      }
    });
    this.lock = run.catch(() => {});
    return run;
  }
  addHex(shas: string[]): Promise<void> {
    if (!shas.length) return Promise.resolve();
    const b = Buffer.allocUnsafe(shas.length * SHA);
    shas.forEach((s, i) => { if (s.length !== 64 || b.write(s, i * SHA, SHA, 'hex') !== SHA) throw new SweepAbort(`malformed sha ${s}`); });
    return this.add(b, 0, shas.length);
  }
  private async writeRun(): Promise<void> {
    const order = sortedUnique(this.ws, this.n);
    this.floor?.note(order.length * SHA);
    const path = `${this.base}-r${this.runs.length}`;
    const fh = await open(path, 'w');
    try {
      const stage = this.ws.stageA;
      let o = 0;
      for (let j = 0; j < order.length; j++) {
        this.ws.buf.copy(stage, o, order[j]! * SHA, order[j]! * SHA + SHA);
        o += SHA;
        if (o === STAGE) { await fh.write(stage, 0, o); o = 0; }
      }
      if (o) await fh.write(stage, 0, o);
    } finally { await fh.close(); }
    this.runs.push({ path, bytes: order.length * SHA });
    this.n = 0;
  }
  /** Frees the run and removes its files. */
  async dispose(): Promise<void> {
    await this.lock;
    for (const r of this.runs) await rm(r.path, { force: true }).catch(() => {});
    this.runs = [];
  }

  /**
   * Every distinct sha added (plus the records in `extra`, a file range), to
   * sink, in sha order. Returns how many.
   */
  async drain(sink: Sink, extra?: { path: string; start: number; end: number }): Promise<number> {
    await this.lock;
    let count = 0;
    if (!this.runs.length && !extra) {
      for (const i of sortedUnique(this.ws, this.n)) {
        count++;
        const w = sink(this.ws.buf, i * SHA);
        if (w) await w;
      }
      return count;
    }
    if (this.n) await this.writeRun();
    const inputs = this.runs.map((r) => ({ path: r.path, start: 0, end: r.bytes }));
    if (extra) inputs.push(extra);
    // The merge's buffers are slices of the run's (a volume never needs
    // more than 2,048 runs: 134M distinct shas).
    const size = Math.floor(RUN_SHAS / inputs.length) * SHA;
    if (size < SHA) throw new SweepAbort(`a volume's reach needs ${inputs.length} runs`);
    const readers: Reader[] = [];
    try {
      for (const [i, x] of inputs.entries()) readers.push(await Reader.open(x.path, x.start, x.end, this.ws.buf.subarray(i * size, (i + 1) * size)));
      const heap: Reader[] = [];
      const less = (a: Reader, b: Reader) => cmpSha(a.buf, a.pos, b.buf, b.pos) < 0;
      const up = (i: number) => {
        while (i > 0) {
          const p = (i - 1) >> 1;
          if (!less(heap[i]!, heap[p]!)) break;
          [heap[i], heap[p]] = [heap[p]!, heap[i]!];
          i = p;
        }
      };
      const down = (i: number) => {
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < heap.length && less(heap[l]!, heap[m]!)) m = l;
          if (r < heap.length && less(heap[r]!, heap[m]!)) m = r;
          if (m === i) return;
          [heap[i], heap[m]] = [heap[m]!, heap[i]!];
          i = m;
        }
      };
      for (const r of readers) if (await r.fill()) { heap.push(r); up(heap.length - 1); }
      const last = Buffer.allocUnsafe(SHA);
      let have = false;
      while (heap.length) {
        const r = heap[0]!;
        if (!have || cmpSha(r.buf, r.pos, last, 0) !== 0) {
          r.buf.copy(last, 0, r.pos, r.pos + SHA);
          have = true;
          count++;
          const w = sink(last, 0);
          if (w) await w;
        }
        r.pos += SHA;
        if (r.pos === r.len && !(await r.fill())) {
          heap[0] = heap[heap.length - 1]!;
          heap.pop();
        }
        if (heap.length) down(0);
      }
    } finally {
      for (const r of readers) await r.close().catch(() => {});
    }
    return count;
  }
}

// ── a volume's recorded reach ─────────────────────────────────────────────
// "PTVR" u16 version 2, u16 0 | u32 roots, 16 bytes each | the distinct shas,
// 32 bytes each, in sha order | u32 count | sha256 of everything before it.
// Written and read as a stream, so a record is never held whole.

const REACH_MAGIC = 0x52565450; // "PTVR" little endian
const REACH_VERSION = 2;
/**
 * A chunked (format 2) volume's record: its pages, segments and blocks only.
 * Before these, a chunked volume's walk mixed its recipes' packs into what it
 * reached; a record of that kind must never be read as one of these.
 */
const REACH_VERSION_CHUNKED = 3;

/** A root's identity: its keys and, when known, the shas of its content. */
export function rootId(r: SweepRoot): string {
  return createHash('sha256').update(`${r.imageKey}\0${r.indexKey}\0${r.imageSha ?? ''}\0${r.indexSha ?? ''}`).digest('hex').slice(0, 32);
}

/** Writes a record to a local file, a sha at a time. */
class ReachWriter {
  private hash = createHash('sha256');
  private o = 0;
  private n = 0;
  // `floor`: the spill's disk floor. A reach record is written into the spill dir (`<spill>/h<n>-new`),
  // so its bytes count against the same floor as the spill's own (see ShaRun).
  private constructor(private fh: FileHandle, private stage: Buffer, private floor?: SpillFloor) {}
  static async open(path: string, roots: string[], stage: Buffer, version: number, floor?: SpillFloor): Promise<ReachWriter> {
    const head = Buffer.alloc(12 + roots.length * 16);
    floor?.note(head.length);
    const w = new ReachWriter(await open(path, 'w'), stage, floor);
    head.writeUInt32LE(REACH_MAGIC, 0);
    head.writeUInt16LE(version, 4);
    head.writeUInt32LE(roots.length, 8);
    roots.forEach((r, i) => head.write(r, 12 + i * 16, 16, 'hex'));
    w.hash.update(head);
    await w.fh.write(head);
    return w;
  }
  push(b: Buffer, at: number): Promise<void> | undefined {
    b.copy(this.stage, this.o, at, at + SHA);
    this.o += SHA;
    this.n++;
    return this.o === STAGE ? this.flush() : undefined;
  }
  private async flush(): Promise<void> {
    const d = this.stage.subarray(0, this.o);
    this.floor?.note(d.length);
    this.hash.update(d);
    await this.fh.write(d);
    this.o = 0;
  }
  async finish(): Promise<void> {
    try {
      if (this.o) await this.flush();
      const tail = Buffer.alloc(4);
      tail.writeUInt32LE(this.n, 0);
      this.hash.update(tail);
      await this.fh.write(Buffer.concat([tail, this.hash.digest()]));
    } finally { await this.fh.close(); }
  }
  async abandon(): Promise<void> { await this.fh.close().catch(() => {}); }
}

/** A local record's roots and the byte range of its shas, or null when it is not a whole, valid one. */
async function checkReach(path: string, buf: Buffer, version: number): Promise<{ roots: Set<string>; start: number; end: number; n: number } | null> {
  const fh = await open(path, 'r');
  try {
    const size = (await fh.stat()).size;
    const head = Buffer.alloc(12);
    if (size < 12 + 36 || (await fh.read(head, 0, 12, 0)).bytesRead !== 12) return null;
    if (head.readUInt32LE(0) !== REACH_MAGIC || head.readUInt16LE(4) !== version) return null;
    const nr = head.readUInt32LE(8);
    const start = 12 + nr * 16;
    const end = size - 36;
    if (end < start || (end - start) % SHA) return null;
    const tail = Buffer.alloc(36);
    if ((await fh.read(tail, 0, 36, end)).bytesRead !== 36) return null;
    const n = tail.readUInt32LE(0);
    if (n * SHA !== end - start) return null;
    const hash = createHash('sha256');
    let ids: Buffer | null = null;
    for (let at = 0; at < size - 32;) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - 32 - at), at);
      if (!bytesRead) return null;
      hash.update(buf.subarray(0, bytesRead));
      at += bytesRead;
    }
    if (!hash.digest().equals(tail.subarray(4))) return null;
    ids = Buffer.alloc(nr * 16);
    if (nr && (await fh.read(ids, 0, nr * 16, 12)).bytesRead !== nr * 16) return null;
    const roots = new Set<string>();
    for (let i = 0; i < nr; i++) roots.add(ids.toString('hex', i * 16, i * 16 + 16));
    return { roots, start, end, n };
  } finally { await fh.close(); }
}

// ── the per-pass spill ────────────────────────────────────────────────────
// Records of a u32 owner (a volume's index, or NONE) and the raw sha: all 32
// bytes of it in the block spills (cblk, hblk), whose shas are read back to
// fetch recipes, and its first LIVE_KEY bytes in the pass spill.

const NONE = 0xffffffff;
const REC = 36;
const CHUNK = REC * 32_768;

/**
 * The bytes of a sha the pass spill and the live set keep. The pass spill is
 * most of a sweep's disk: one record per sha every retained root reaches, per
 * volume reaching it. The live set is only ever asked whether a listed sha is
 * live and who owns it, and a 16-byte prefix can only answer "live" for more
 * shas than the full one, never fewer: two shas sharing it (about n^2 / 2^129,
 * under 1e-18 at 10^10 shas) keep a garbage object and bill its bytes to the
 * live one's owner, and nothing live is ever reclaimed for it. 20-byte records
 * in place of 36: the pass spill and the live set's keys are 44% smaller.
 */
const LIVE_KEY = 16;
/** A mergeable spill file (Spill.within) is first merged at this size. */
const COMPACT_BYTES = 1 << 20;
const LIVE_HEX = LIVE_KEY * 2;

const SPILL_PREFIX = 'pt-vol-sweep-';

/** The spill dirs this process has open: a dir named for this pid and not in here is a leftover. */
const openSpills = new Set<string>();
let spillSeq = 0;

/**
 * Where a spill may go, in order of preference: the state directory
 * (systemd's StateDirectory=, else /var/lib/platinum, the CP's own data dir)
 * and the OS temp dir (TMPDIR). The one with the most free space is used
 * (Spill.open). Prod 2026-11-06: an org's sweep stopped at the floor on /tmp,
 * 2.5 GiB free, for 35 h; it took no other disk into account.
 */
function spillCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const state = (env.STATE_DIRECTORY ?? '').split(':').map((d) => d.trim()).filter(Boolean);
  return [...new Set([...(state.length ? state : ['/var/lib/platinum']), tmpdir()])];
}

const statfsFree = async (d: string): Promise<number> => { const s = await statfs(d); return Number(s.bavail) * Number(s.bsize); };

/** True when `pid` names a live process (EPERM: alive, just not ours). */
function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException)?.code === 'EPERM'; }
}

/**
 * Remove the spills of sweeps that are no longer running.
 *
 * A spill holds one 36-byte record per reachable sha, gigabytes at production
 * size, and it is removed only by close() in the sweep's finally. The sweep runs
 * inside the API process, and every blue-green swap stops the outgoing colour:
 * a swap, an OOM kill or a SIGKILL after TimeoutStopSec mid-sweep never reaches
 * that finally. 2026-10-27: three such spills (1.2, 2.5 and 3.2 GB) filled 7 GB of
 * pt-cp's 17 GB root disk, the upload spool fell under its 1 GiB floor, and every
 * file upload answered 503 disk-short.
 *
 * A spill is named for the pid that owns it, so a dead owner is certain. One
 * named for this pid that this process has not open (a close that failed) is
 * as dead. A spill from before the pid was in the name is removed only when it
 * is older than this process, which a sweep this process is running cannot be.
 */
export async function reapDeadSpills(base: string, self: number = process.pid, bootMs: number = Date.now() - process.uptime() * 1000, opened: ReadonlySet<string> = openSpills): Promise<string[]> {
  let names: string[];
  try { names = await readdir(base); } catch { return []; }
  const reaped: string[] = [];
  for (const name of names) {
    if (!name.startsWith(SPILL_PREFIX)) continue;
    const m = /^(\d+)-/.exec(name.slice(SPILL_PREFIX.length));
    const path = join(base, name);
    let dead: boolean;
    if (m) {
      const pid = Number(m[1]);
      dead = pid === self ? !opened.has(path) : !pidAlive(pid);
    } else {
      const st = await stat(path).catch(() => null);
      dead = !!st && st.isDirectory() && st.mtimeMs < bootMs;
    }
    if (!dead) continue;
    await rm(path, { recursive: true, force: true }).then(() => reaped.push(name), () => {});
  }
  if (reaped.length) console.warn(`[vol-sweep] removed ${reaped.length} spill(s) left by sweeps that died mid-run: ${reaped.join(', ')}`);
  return reaped;
}

// The disk a spill may not take. A spill's size is the walk's, not the disk's: a
// run over every org writes one record per reachable sha of every volume. Prod
// 2026-11-06: the first _platform dry run took the 13 GB free on pt-cp's 17 GB
// root disk, which is also what the upload spool and the journal live on, and
// stopped only on ENOSPC, minutes after the disk was full. A spill now stops at
// a floor above the upload spool's own (1 GiB), the way any aborted sweep stops:
// nothing deleted in this pass, and the spill removed by the sweep's finally.
const envSpillFloor = Number(process.env.PT_VOL_SWEEP_SPILL_MIN_FREE_BYTES);
const SPILL_MIN_FREE_BYTES = Number.isSafeInteger(envSpillFloor) && envSpillFloor > 0 ? envSpillFloor : 4 * 2 ** 30;
const SPILL_FLOOR_CHECK_BYTES = 64 * 2 ** 20;

type SpillDiskOpts = {
  minFreeBytes?: number;
  /** Bytes spilled between two reads of the free space. */
  checkBytes?: number;
  freeBytes?: (dir: string) => Promise<number>;
};

class SpillFloor {
  private since = 0;
  private checking = false;
  private stop: SweepAbort | null = null;
  private readonly min: number;
  private readonly every: number;
  private readonly free: (dir: string) => Promise<number>;
  /** Bytes queued for the disk, over every spill sharing this floor. */
  total = 0;
  /**
   * The last free space read, and `total` when that read started. Bytes queued
   * since count against it until the next read: prod 2026-11-14 03:09, statfs
   * answered slowly under I/O pressure while writes went on, and a 4 GiB floor
   * stopped the spill at 0.3 GiB free on the CP's root disk.
   */
  private observedFree: number | null = null;
  private observedAt = 0;
  constructor(readonly dir: string, o: SpillDiskOpts = {}) {
    this.min = o.minFreeBytes ?? SPILL_MIN_FREE_BYTES;
    this.every = o.checkBytes ?? SPILL_FLOOR_CHECK_BYTES;
    this.free = o.freeBytes ?? statfsFree;
  }
  /** Throws when the disk is under the floor. Free space it cannot read is no stop: ENOSPC still is. */
  async check(): Promise<void> {
    const at = this.total;
    const free = await this.free(this.dir).catch(() => Infinity);
    if (Number.isFinite(free)) { this.observedFree = free; this.observedAt = at; }
    if (free < this.min) {
      const gib = (n: number) => (n / 2 ** 30).toFixed(1);
      this.stop = new SweepAbort(`spill stopped at the disk floor: ${gib(free)} GiB free on ${this.dir}, floor ${gib(this.min)} GiB`);
    }
    if (this.stop) throw this.stop;
  }
  /** `bytes` were queued for the disk. Off the write path: the read's answer stops a later buffer. */
  note(bytes: number): void {
    if (this.stop) throw this.stop;
    this.total += bytes;
    this.since += bytes;
    // What the last read left, less everything queued since: a slow or stale read cannot let the spill run past it.
    if (this.observedFree !== null && this.observedFree - (this.total - this.observedAt) < this.min) {
      const gib = (n: number) => (n / 2 ** 30).toFixed(1);
      this.stop = new SweepAbort(`spill stopped at the disk floor: ${gib(this.observedFree - (this.total - this.observedAt))} GiB free on ${this.dir} (estimated: last read less ${gib(this.total - this.observedAt)} GiB queued since), floor ${gib(this.min)} GiB`);
      throw this.stop;
    }
    if (this.since < this.every || this.checking) return;
    this.since = 0;
    this.checking = true;
    void this.check().catch(() => {}).finally(() => { this.checking = false; });
  }
}

class Spill {
  private cur: Buffer[] = [];
  private off: number[] = [];
  private chain: Promise<void>[] = [];
  private files: string[] = [];
  private size = CHUNK;
  /** Written buffers, reused: the spill allocates nothing once it is warm. */
  private spare: Buffer[] = [];
  /** One record: the u32 owner and the first `key` bytes of the sha. */
  readonly rec: number;
  /** Bytes added to each file (written, queued or buffered); a dropped file's are gone. */
  private bytes: number[] = [];
  /** Bytes added to every file. */
  total = 0;
  /** The most `total` was at once. */
  peak = 0;
  private dropped: boolean[] = [];
  /**
   * A spill whose records can be merged (see `within`): one file is rewritten
   * with one record per sha once it holds `compactAt` bytes, the threshold
   * doubling while the file stays more than half that after it.
   */
  private reduce: ((cur: number, next: number) => number) | null = null;
  private compactAt: number[] = [];
  private compactBase = Infinity;
  private compacting: Promise<void> = Promise.resolve();
  compactions = 0;
  private constructor(readonly dir: string, private pending: Pool, private meter: Meter, readonly floor: SpillFloor, readonly key: number = SHA) {
    this.rec = 4 + key;
  }
  /**
   * A second spill of `parts` files named `name-<i>` inside an open spill's dir (removed with it), of whole shas.
   * With `reduce` a file's records of one sha merge into one, `reduce` folding their owners in the order they
   * were added: a file holds one record per (volume, sha) a walk reaches, and every volume that forks or shares
   * a block adds one, so it grows with the org's volumes; merged, with the shas it holds (prod 2026-11-28: one
   * org's 21,439 volumes took the spill past the disk floor). `reduce` must be what the reader folds with, so a
   * merged file reads as the whole one did.
   */
  static async within(dir: string, name: string, parts: number, pending: Pool, meter: Meter, floor: SpillFloor, reduce?: (cur: number, next: number) => number, compactBytes: number = COMPACT_BYTES): Promise<Spill> {
    const s = new Spill(dir, pending, meter, floor);
    s.size = Math.max(REC * 256, Math.min(CHUNK, Math.floor(SPILL_OPEN_BYTES / parts / REC) * REC));
    s.reduce = reduce ?? null;
    s.compactBase = compactBytes;
    for (let p = 0; p < parts; p++) {
      s.files.push(join(dir, `${name}-${p}`));
      await writeFile(s.files[p]!, '');
      s.cur.push(Buffer.allocUnsafe(s.size));
      s.off.push(0);
      s.chain.push(Promise.resolve());
      s.bytes.push(0);
      s.dropped.push(false);
      s.compactAt.push(compactBytes);
    }
    meter.add(parts * s.size);
    return s;
  }
  /** Bytes file `p` holds. */
  sizeOf(p: number): number { return this.bytes[p]!; }
  /**
   * Stops collecting file `p` and removes what it held: its records are left to a later walk. Nothing may be added
   * to it after this.
   */
  drop(p: number): void {
    if (this.dropped[p]) return;
    this.dropped[p] = true;
    this.off[p] = 0;
    this.total -= this.bytes[p]!;
    this.bytes[p] = 0;
    this.chain[p] = this.chain[p]!.catch(() => {}).then(() => writeFile(this.files[p]!, ''));
    this.chain[p]!.catch(() => {});
  }
  /** Rewrites file `p` with one record per key, owners folded by `reduce` in file order. */
  private compact(p: number): Promise<void> {
    const run = this.compacting.then(async () => {
      if (this.dropped[p]) return;
      const reduce = this.reduce!;
      const m = new Map<string, number>();
      let before = 0;
      for await (const chunk of this.read(p)) {
        before += chunk.length;
        for (let o = 0; o < chunk.length; o += this.rec) {
          const k = chunk.toString('latin1', o + 4, o + this.rec);
          const owner = chunk.readUInt32LE(o);
          const cur = m.get(k);
          m.set(k, cur === undefined ? owner : reduce(cur, owner));
        }
      }
      const after = m.size * this.rec;
      this.floor.note(after);
      const tmp = `${this.files[p]!}-c`;
      const fh = await open(tmp, 'w');
      try {
        const out = Buffer.allocUnsafe(this.rec * 4096);
        let o = 0;
        for (const [k, owner] of m) {
          out.writeUInt32LE(owner, o);
          out.write(k, o + 4, this.rec - 4, 'latin1');
          o += this.rec;
          if (o === out.length) { await fh.write(out, 0, o); o = 0; }
        }
        if (o) await fh.write(out, 0, o);
      } finally { await fh.close(); }
      await rename(tmp, this.files[p]!);
      this.compactions++;
      this.bytes[p]! -= before - after;
      this.total -= before - after;
      this.compactAt[p] = Math.max(this.compactBase, after * 2);
    });
    this.compacting = run.catch(() => {});
    return run;
  }
  /**
   * The pass spill, of LIVE_KEY-byte sha prefixes, one file per shard, in a
   * new dir under `base`, else under whichever of spillCandidates() has the
   * most free space. Every candidate's dead spills are removed first, so what
   * they held counts.
   */
  static async open(shards: number, pending: Pool, meter: Meter, base?: string, disk?: SpillDiskOpts): Promise<Spill> {
    const roots = base !== undefined ? [base] : spillCandidates();
    for (const r of roots) await reapDeadSpills(r);
    const freeOf = disk?.freeBytes ?? statfsFree;
    // Most free first; a candidate whose free space cannot be read (it does
    // not exist) last. Equal ones keep the candidates' order.
    const ranked = (await Promise.all(roots.map(async (r) => ({ r, free: await freeOf(r).catch(() => -1) }))))
      .sort((a, b) => b.free - a.free).map((x) => x.r);
    let dir = '';
    let floor: SpillFloor | null = null;
    let err: unknown = null;
    for (const root of ranked) {
      const f = new SpillFloor(root, disk);
      // The most free is under the floor: so is every other.
      await f.check();
      const d = join(root, `${SPILL_PREFIX}${process.pid}-${++spillSeq}-${randomBytes(4).toString('hex')}`);
      openSpills.add(d);
      try { await mkdir(d); dir = d; floor = f; break; }
      catch (e) { openSpills.delete(d); err ??= e; }
    }
    if (!floor) throw err ?? new SweepAbort('no spill directory');
    const s = new Spill(dir, pending, meter, floor, LIVE_KEY);
    // Every shard has a buffer open at once: they share SPILL_OPEN_BYTES.
    s.size = Math.max(s.rec * 256, Math.min(s.rec * 32_768, Math.floor(SPILL_OPEN_BYTES / shards / s.rec) * s.rec));
    for (let p = 0; p < shards; p++) {
      s.files.push(join(s.dir, `shard-${p}`));
      await writeFile(s.files[p]!, '');
      s.cur.push(Buffer.allocUnsafe(s.size));
      s.off.push(0);
      s.chain.push(Promise.resolve());
      s.bytes.push(0);
      s.dropped.push(false);
      s.compactAt.push(Infinity);
    }
    meter.add(shards * s.size);
    return s;
  }
  /** A returned promise means too much is queued for the disk: await it before adding more. */
  add(p: number, owner: number, src: Buffer, at: number): Promise<void> | undefined {
    const b = this.cur[p]!;
    b.writeUInt32LE(owner, this.off[p]!);
    src.copy(b, this.off[p]! + 4, at, at + this.key);
    this.off[p]! += this.rec;
    // Counted as added, buffered or not: the budget (sweepSharded) sees every record a shard holds.
    this.bytes[p]! += this.rec;
    if ((this.total += this.rec) > this.peak) this.peak = this.total;
    return this.off[p] === this.size ? this.flush(p) : undefined;
  }
  private flush(p: number): Promise<void> | undefined {
    if (!this.off[p]) return;
    const bytes = this.off[p]!;
    const full = this.cur[p]!;
    const data = full.subarray(0, bytes);
    const n = this.size;
    this.cur[p] = this.spare.pop() ?? Buffer.allocUnsafe(n);
    this.off[p] = 0;
    this.pending.charge(n);
    this.chain[p] = this.chain[p]!.then(() => appendFile(this.files[p]!, data)).finally(() => { this.spare.push(full); this.pending.give(n); });
    if (this.reduce && this.bytes[p]! >= this.compactAt[p]!) {
      // Queued behind the file's own writes, so it reads every record added before it.
      this.compactAt[p] = Infinity;
      this.chain[p] = this.chain[p]!.then(() => this.compact(p));
    }
    this.chain[p]!.catch(() => {}); // surfaced by seal()
    // Last: a stop thrown here must leave a fresh buffer. Thrown with this one
    // still full, the next walker's add wrote past its end, and the sweep failed
    // with that RangeError, not the floor's stop (1 run in 10 of the test below).
    this.floor.note(bytes);
    return this.pending.settle();
  }
  async seal(): Promise<void> {
    for (let p = 0; p < this.files.length; p++) this.flush(p);
    await Promise.all(this.chain);
    if (this.cur.length) this.meter.add(-this.cur.length * this.size);
    this.cur = [];
    this.spare = [];
  }
  async *read(p: number): AsyncGenerator<Buffer> {
    const fh = await open(this.files[p]!, 'r');
    try {
      const n = this.rec * 32_768;
      const buf = Buffer.allocUnsafe(n);
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, n, null);
        if (!bytesRead) return;
        if (bytesRead % this.rec) throw new SweepAbort('torn spill read');
        yield buf.subarray(0, bytesRead);
      }
    } finally { await fh.close(); }
  }
  async close(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true });
    openSpills.delete(this.dir);
  }
}

// ── format 2: resolving blocks to packs ───────────────────────────────────

/** The chunked block spill's partitions: a sha's leading byte. */
const CBLK_PARTS = 256;
/** Recipe prefixes (a sha's leading hex digit, 16 block partitions each) resolved at once. */
const RESOLVE_PARALLEL = 16;

/** A listing's shas in key order, advanced in step with an ascending walk of the blocks. */
class ListCursor {
  private it: AsyncIterator<SweepListed>;
  private cur: string | null = null;
  private started = false;
  private ended = false;
  listed = 0;
  constructor(src: AsyncIterable<SweepListed>, private what: string) { this.it = src[Symbol.asyncIterator](); }
  private async next(): Promise<void> {
    for (;;) {
      const r = await this.it.next();
      if (r.done) { this.ended = true; this.cur = null; return; }
      const sha = r.value.key.slice(r.value.key.lastIndexOf('/') + 1);
      // Nothing but a sha can name a block: anything else is passed over.
      if (sha.length !== 64) continue;
      this.listed++;
      if (this.cur !== null && sha <= this.cur) {
        if (sha === this.cur) continue;
        // The join needs key order: out of it, a recipe could be missed.
        throw new SweepAbort(`${this.what} listing is out of order at ${r.value.key}`);
      }
      this.cur = sha;
      return;
    }
  }
  /** Whether `sha` is listed. Calls come in ascending sha order. */
  async has(sha: string): Promise<boolean> {
    if (!this.started) { this.started = true; await this.next(); }
    while (!this.ended && this.cur! < sha) await this.next();
    return !this.ended && this.cur === sha;
  }
  async close(): Promise<void> { await this.it.return?.().catch(() => {}); }
}

// ── format 2: the dedup figure ────────────────────────────────────────────

/** A block a head reaches with no recipe is stored whole: its raw size. */
const BLOCK_RAW = 1_048_576;
/** The most a chunk's stored share can be in a HeadChunks entry: under 2^22, the most a chunk holds. */
const STORED_SHARE_MAX = (1 << 22) - 1;
/** Distinct chunks the dedup figure holds at once (about 30 MB). */
const HEAD_CHUNKS_CAP = 1 << 18;
/**
 * Heads a sliced call measures: an org with more is measured by the call that
 * runs to its end (gc.ts slices only an org's first call of a run), so a
 * figure is read once a run, not once a slice.
 */
const HEAD_SLICED_MAX = 500;
/** Heads a run measures at most; an org with more keeps its last figure. */
const HEAD_RUN_MAX = 20_000;
/** A head's record of its blocks: a reach record of its one root. */
const REACH_VERSION_HEAD = 4;

/**
 * The distinct chunks the heads reference, and whether a volume made from
 * scratch (not a fork) is among them. Exact up to HEAD_CHUNKS_CAP chunks;
 * past it, a hash sample: a chunk is kept while its sha's top `level` bits
 * are zero, and each level halves what is kept. Chunk shas are uniform, and a
 * chunk is in or out by its sha alone (every copy of it alike), so the sample's
 * raw bytes times 2^level estimate the whole, within a fraction of a percent
 * at this size. Memory is bounded however much the org stores.
 */
export class HeadChunks {
  level = 0;
  /**
   * latin1 sha -> ((raw length * 2^22 + stored share) * 2) + (1 when a
   * non-fork head references it). A chunk is at most 4 MiB (2^22), and its
   * stored share is clamped under 2^22, so the sum is exact in a double.
   */
  private kept = new Map<string, number>();
  private top = (k: string) => ((k.charCodeAt(0) << 24) | (k.charCodeAt(1) << 16) | (k.charCodeAt(2) << 8) | k.charCodeAt(3)) >>> 0;
  private keeps = (top: number) => this.level === 0 || top >>> (32 - this.level) === 0;
  /** `recs`: CHUNK_REC-byte records: u32 raw length, u32 stored share, then the sha (recipeRefsRaw). */
  add(recs: Buffer, own: boolean): void {
    for (let at = 0; at + CHUNK_REC <= recs.length; at += CHUNK_REC) {
      if (!this.keeps(recs.readUInt32BE(at + 8))) continue;
      const k = recs.toString('latin1', at + 8, at + CHUNK_REC);
      const v = this.kept.get(k);
      const flag = own ? 1 : 0;
      if (v === undefined) {
        const stored = Math.min(recs.readUInt32LE(at + 4), STORED_SHARE_MAX);
        this.kept.set(k, (recs.readUInt32LE(at) * (STORED_SHARE_MAX + 1) + stored) * 2 + flag);
      } else if (flag && v % 2 === 0) this.kept.set(k, v + 1);
    }
    while (this.kept.size > HEAD_CHUNKS_CAP && this.level < 32) {
      this.level++;
      for (const k of this.kept.keys()) if (!this.keeps(this.top(k))) this.kept.delete(k);
    }
  }
  /** Raw and stored bytes, estimated past the cap: [non-fork heads, all heads] of each. */
  totals(): { raw: [number, number]; stored: [number, number] } {
    const raw: [number, number] = [0, 0];
    const stored: [number, number] = [0, 0];
    for (const v of this.kept.values()) {
      const own = v % 2;
      const q = (v - own) / 2;
      const r = Math.floor(q / (STORED_SHARE_MAX + 1));
      const s = q - r * (STORED_SHARE_MAX + 1);
      raw[1] += r;
      stored[1] += s;
      if (own) { raw[0] += r; stored[0] += s; }
    }
    const scale = 2 ** this.level;
    return { raw: [raw[0] * scale, raw[1] * scale], stored: [stored[0] * scale, stored[1] * scale] };
  }
  /** Raw bytes, estimated past the cap: [non-fork heads, all heads]. */
  raw(): [number, number] { return this.totals().raw; }
}

/**
 * A sha sample of the objects (blocks, recipes, packs) the measured heads
 * reach, for the census's at-head split. An object is kept while its sha's top
 * `level` bits are zero, and the level rises to hold at most HEAD_OBJS_CAP
 * keys (the first 8 bytes of the sha). Bounded however much the org stores, and
 * small enough to ride in the sweep's progress record.
 */
const HEAD_OBJS_CAP = 2048;
export class HeadObjs {
  level = 0;
  private keys = new Set<string>();
  private keeps = (top: number) => this.level === 0 || top >>> (32 - this.level) === 0;
  static from(j: { level: number; keys: string[] }): HeadObjs {
    const o = new HeadObjs();
    o.level = j.level;
    o.keys = new Set(j.keys);
    return o;
  }
  toJSON(): { level: number; keys: string[] } { return { level: this.level, keys: [...this.keys] }; }
  /** `sha`: 64 hex digits. */
  addHex(sha: string): void {
    const key = sha.slice(0, 16);
    if (this.keeps(parseInt(key.slice(0, 8), 16))) this.insert(key);
  }
  /** The raw 32-byte sha at `buf[at]`. */
  addRaw(buf: Buffer, at: number): void {
    if (this.keeps(buf.readUInt32BE(at))) this.insert(buf.toString('hex', at, at + 8));
  }
  private insert(key: string): void {
    this.keys.add(key);
    while (this.keys.size > HEAD_OBJS_CAP && this.level < 32) {
      this.level++;
      for (const k of this.keys) if (!this.keeps(parseInt(k.slice(0, 8), 16))) this.keys.delete(k);
    }
  }
  has(sha: string): boolean { return this.keys.size > 0 && this.keys.has(sha.slice(0, 16)); }
}

/** What resolvePacks counts for the dedup figure: the heads' blocks (by partition) in, chunks and whole blocks out. */
type HeadTally = { hblk: Spill; chunks: HeadChunks; objs: HeadObjs; whole: [number, number]; failed: boolean };

/**
 * Resolves the chunked volumes' blocks to their packs: each block partition,
 * sorted, is joined against one listing of recipes/ and trash/recipes/ per
 * leading hex digit. A block in neither is stored whole and costs nothing; a
 * listed one's recipe is read (the org's copy first, as gc reads it). Each
 * pack goes to the pass of its own shard, owned by the oldest chunked volume
 * reaching a block that names it: over every block, the same owner the walk
 * gave it when it read the recipes itself. Nothing is carried across calls.
 */
async function resolvePacks(
  io: SweepIO, cblk: Spill, ages: string[], toSpill: (owner: number) => Sink, alive: () => void, par: number,
  add: (c: { reads: number; listed: number; whole: number }) => void,
  heads: HeadTally | null = null,
): Promise<void> {
  await eachLimit(shardPrefixes(16), RESOLVE_PARALLEL, async (h) => {
    const org = new ListCursor(io.listObjects('recipes', h), 'recipes');
    const trash = new ListCursor(io.listTrash('recipes', h), 'trash/recipes');
    let reads = 0;
    let whole = 0;
    try {
      const top = parseInt(h, 16);
      for (let p = top * 16; p < top * 16 + 16; p++) {
        alive();
        // The oldest chunked owner of each block in the partition. One
        // partition is 1/256 of the chunked reach, under a pass's live slice.
        const best = new Map<string, number>();
        for await (const chunk of cblk.read(p)) {
          for (let o = 0; o < chunk.length; o += REC) {
            const owner = chunk.readUInt32LE(o);
            const sha = chunk.toString('hex', o + 4, o + REC);
            const cur = best.get(sha);
            if (cur === undefined || ages[owner]! < ages[cur]!) best.set(sha, owner);
          }
        }
        // The heads' blocks in the partition (dedup figure): 1 when a
        // non-fork head reaches the block, 0 when only forks do. Every one is
        // a retained root's block, so also in `best`.
        // Never fatal: a read that fails drops the figure, not the sweep.
        const head = new Map<string, number>();
        if (heads && !heads.failed) {
          try {
            for await (const chunk of heads.hblk.read(p)) {
              for (let o = 0; o < chunk.length; o += REC) {
                const sha = chunk.toString('hex', o + 4, o + REC);
                head.set(sha, Math.max(head.get(sha) ?? 0, chunk.readUInt32LE(o)));
              }
            }
          } catch { heads.failed = true; head.clear(); }
        }
        const found: Array<{ sha: string; owner: number; head?: number }> = [];
        for (const sha of [...best.keys()].sort()) {
          if (await org.has(sha) || await trash.has(sha)) found.push({ sha, owner: best.get(sha)!, head: head.get(sha) });
          else {
            whole++;
            const h = head.get(sha);
            if (h !== undefined && heads) {
              heads.whole[1] += BLOCK_RAW;
              if (h) heads.whole[0] += BLOCK_RAW;
              heads.objs.addHex(sha);
            }
          }
        }
        best.clear();
        head.clear();
        await eachLimit(found, par, async ({ sha, owner, head: h }) => {
          reads++;
          const got = await io.readRecipe!(sha);
          // A listed recipe was part of the live reach calculation. If it
          // disappears before GET, its packs are unknown, not unreachable.
          // Abort before collection; a later sweep can take a fresh listing.
          if (!got) throw new SweepAbort(`listed recipe ${sha} disappeared before its pack references could be read`);
          const refs = got instanceof Uint8Array ? { packs: got, chunks: undefined } : got;
          if (h !== undefined && heads) {
            // A chunk table that will not parse counts the block whole: the
            // figure is an estimate, the packs below are what GC needs.
            let chunks: Uint8Array | null = null;
            try { chunks = refs.chunks?.() ?? null; } catch { chunks = null; }
            if (chunks) heads.chunks.add(Buffer.from(chunks.buffer, chunks.byteOffset, chunks.byteLength), h === 1);
            else { heads.whole[1] += BLOCK_RAW; if (h) heads.whole[0] += BLOCK_RAW; }
          }
          const packs = Buffer.from(refs.packs.buffer, refs.packs.byteOffset, refs.packs.byteLength);
          if (packs.length % SHA) throw new SweepAbort(`recipes/${sha} is torn`);
          if (h !== undefined && heads) {
            heads.objs.addHex(sha);
            for (let at = 0; at < packs.length; at += SHA) heads.objs.addRaw(packs, at);
          }
          const sink = toSpill(owner);
          for (let at = 0; at < packs.length; at += SHA) { const w = sink(packs, at); if (w) await w; }
        });
      }
    } finally {
      add({ reads, listed: org.listed + trash.listed, whole });
      await org.close();
      await trash.close();
    }
  });
}

const zero = (): SweepCounters => ({ live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0, deletedMissing: 0 });
/** Lost-bytes candidates one run leaves in place before it treats them as a store failure and holds its deletes. */
export const UNREADABLE_MAX = 25;
/** Candidate copies that failed only for now, left for the next pass, before one run treats it as a store failure and holds. */
export const COPY_DEFER_MAX = 25;

/** One org's sweep, shard by shard. Throws on abort; what finished before it is kept in progress. */
export async function sweepSharded(io: SweepIO, opts: SweepOpts): Promise<SweepOutcome> {
  const nShards = opts.shards ?? DEFAULT_SHARDS;
  const prefixes = shardPrefixes(nShards);
  const plen = prefixes[0]!.length;
  const perPass = Math.max(1, Math.min(nShards, opts.shardsPerPass ?? DEFAULT_SHARDS_PER_PASS));
  const par = opts.parallel ?? 32;
  const meter = new Meter();
  const cache = new MapCache<Buffer>(opts.mapCacheShas ?? DEFAULT_MAP_CACHE_SHAS, (b) => b.length / SHA, (d) => meter.add(d * SHA));
  let recipeReads = 0;
  let recipeListed = 0;
  let wholeBlocks = 0;
  let cblkRecords = 0;
  let resolveMs = 0;
  const wouldQuarantine: DryRunCandidates = { objects: 0, bytes: 0, kinds: {} };
  let quarantineLeft = opts.quarantineMax ?? Infinity;
  let capped = 0;
  const chunkedOrg = !!(await io.chunked?.());
  const kinds = chunkedOrg ? [...KINDS, ...CHUNK_KINDS] : KINDS;
  // Recipes are resolved only where they are listed (and so swept).
  const resolving = chunkedOrg && !!io.readRecipe;
  const alive = opts.alive ?? (() => {});
  const label = opts.label ?? 'org';
  /** Segments this call's walks fenced (walkRoots), by volume and segment. */
  const broken = new Map<string, BrokenRoot>();
  /**
   * Why this call deletes nothing, once a live volume's walk could not be
   * completed (SweepOutcome.held): set during a walk, so before any pass of
   * this call quarantines or empties the trash. Or why it deletes nothing
   * more, once more candidates than UNREADABLE_MAX or COPY_DEFER_MAX could not
   * be copied to trash (the store, not one object): set during a pass, after
   * which no further candidate is moved and no trash is emptied (work already
   * in flight finishes; across kinds running side by side, best effort).
   */
  let held: string | null = null;
  /** Every live volume a walk of this call held (hold): not billed from it, whatever `held` names first. */
  const heldVolumes = new Set<string>();
  /** Whether a walk held (not only the store): the census of a partial walk is not recorded. */
  let walkHeld = false;

  // On the caller's clock: `now` plus the time this call has taken.
  const callStart = Date.now();
  // Resume an unfinished run at its own clock: judged by a later `now`, the
  // shards it already did and the ones it has left would disagree.
  let now = opts.now;
  let counters = zero();
  const done = new Set<number>();
  const bill = new Map<string, number>();
  let heads: HeadDedup | null = null;
  let headObjs: HeadObjs | null = null;
  let census: Census = emptyCensus();
  let censusPartial = !!opts.keep;
  let resumed = false;
  let perShard: number | undefined;
  if (!opts.dryRun) {
    const p = await io.loadProgress();
    const why = !p ? null
      : p.shards !== nShards ? 'shard count changed'
      : p.now > opts.now ? 'clock ahead'
      : opts.now - p.now >= MAX_RUN_AGE_MS ? 'older than MAX_RUN_AGE_MS'
      : null;
    if (p && !why) {
      now = p.now;
      counters = { ...zero(), ...p.counters };
      for (const i of p.done) done.add(i);
      for (const [k, v] of Object.entries(p.bill)) bill.set(k, v);
      heads = p.heads ?? null;
      perShard = p.spillPerShard;
      headObjs = p.headObjs ? HeadObjs.from(p.headObjs) : null;
      // Progress saved before the census was kept lacks the shards it did: no census this run.
      if (p.census) census = JSON.parse(JSON.stringify(p.census)); else if (p.done.length) censusPartial = true;
      resumed = true;
    } else if (p && why) {
      // Work thrown away is days of a big org's run: say so.
      const msg = `[vol-gc] sweep ${label}: discarding progress of ${p.done.length}/${p.shards} shards from run clock ${iso(p.now)} (${why})`;
      console.warn(msg);
      captureMessage('volume block sweep discarded its progress', 'warning', { alertKey: 'vol_sweep_progress_discarded', org: label, done: p.done.length, shards: p.shards, reason: why });
    }
  }
  // Saved after each shard, in order. Each snapshot holds every shard done so
  // far with exactly their bill, so a save that fails is made good by the
  // next one; it must not stop the next ones (a rejected chain skipped every
  // later save, and a run that finished shards left `done` as it started).
  let saving: Promise<void> = Promise.resolve();
  let unsaved: unknown = null;
  const save = () => {
    if (opts.dryRun) return saving;
    const snap: SweepProgress = { now, savedAt: opts.now + (Date.now() - callStart), shards: nShards, done: [...done].sort((a, b) => a - b), bill: Object.fromEntries(bill), counters: { ...counters }, ...(heads ? { heads } : {}), ...(headObjs ? { headObjs: headObjs.toJSON() } : {}), ...(perShard !== undefined ? { spillPerShard: perShard } : {}), ...(censusPartial ? {} : { census: JSON.parse(JSON.stringify(census)) }) };
    saving = saving.then(() => io.saveProgress(snap)).then(() => { unsaved = null; }, (e) => { unsaved = e; });
    return saving;
  };
  if (!resumed && !opts.dryRun) await save();

  // This call's walk: the live volumes' file bytes and the measured heads' ids.
  let logicalLive = 0;
  const headVols: string[] = [];
  /** The census once every shard is done: the per-kind sums from the shards, the totals from the bill and this walk. */
  const finishCensus = (): Census => {
    let billed = 0;
    for (const b of bill.values()) billed += b;
    let billedHeads = 0;
    for (const id of headVols) billedHeads += bill.get(id) ?? 0;
    const kindsOut: Census['kinds'] = {};
    for (const [k, v] of Object.entries(census.kinds) as Array<[ObjKind, KindCensus]>) {
      kindsOut[k] = { ...v, ...(v.atHead !== undefined ? { atHead: Math.min(Math.round(v.atHead), v.billed) } : {}) };
    }
    return { kinds: kindsOut, billed, billedHeads, logical: logicalLive, at: now, ...(headObjs ? { headSampleLevel: headObjs.level } : {}), ...(heads ? { heads: { measured: heads.all.volumes, of: headVols.length } } : {}) };
  };
  // Later kinds shadow earlier ones of the same sha in the bill (sizes below).
  const laterOf = new Map<ObjKind, ObjKind[]>(kinds.map((k, i) => [k, kinds.slice(i + 1)]));
  const HEAD_KINDS = new Set<ObjKind>(['blocks', 'recipes', 'packs']);

  let todo = prefixes.map((_, i) => i).filter((i) => !done.has(i));
  const shardOfRaw = (b: Buffer, at: number) => plen === 0 ? 0 : plen === 1 ? b[at]! >> 4 : b[at]!;

  let peakLive = 0;
  let peakReachBytes = 0;
  let mapReads = 0;
  let rootReads = 0;
  let reachHits = 0;
  let walks = 0;
  let peakSpillBytes = 0;
  let blockSpillBytes = 0;
  if (!todo.length) {
    await saving;
    return { ...counters, bill: done.size === nShards ? bill : null, ...(heads && done.size === nShards ? { heads } : {}), ...(done.size === nShards && !censusPartial ? { census: finishCensus() } : {}), complete: done.size === nShards, resumed, now, peakLive, peakMapCache: 0, peakReachBytes: 0, mapReads, recipeReads, rootReads, reachHits, recipeListed, wholeBlocks, cblkRecords, resolveMs, walks, peakSpillBytes, blockSpillBytes, ...(opts.dryRun ? { dryRunCandidates: wouldQuarantine } : {}), ...(opts.quarantineMax !== undefined ? { capped } : {}) };
  }

  const volParallel = Math.max(1, opts.volumeParallel ?? 8);
  const volumesPool = new Pool(volParallel * VOLUME_BYTES, meter);
  const spare: Workspace[] = [];
  const ioPool = new Pool(MAP_READS_BYTES, meter);
  const pending = new Pool(SPILL_PENDING_BYTES, meter);
  // Progress lines, for a run that takes days: where it is, how fast, and
  // when it would start over. Only for a named sweep (gc.ts): a handful per
  // org per call, never inside the delete loop.
  const say = (line: string) => { if (opts.label) console.log(`[vol-gc] sweep ${opts.label}: ${line}`); };
  const gib = (n: number) => (n / 2 ** 30).toFixed(2);
  // Walks of a bounded spill (see SPILL_BUDGET_BYTES). Each walk collects the
  // records of a group of the shards left, sized from the bytes a shard took
  // the last time it was measured; with no measure yet it starts with them
  // all, and drops the group's last shards while the spill is past the budget.
  // A shard's records are all of them or none, so each shard the passes take
  // rests on a whole walk, as with one walk.
  const budget = Math.max(1, opts.spillBudget ?? SPILL_BUDGET_BYTES);
  const passMax = Math.max(1, opts.passBytes ?? PASS_BYTES);
  let stopAt: number | undefined;
  let measured = false;
  for (let walkNo = 0; todo.length; walkNo++) {
    if (walkNo > 0 && stopAt !== undefined && Date.now() > stopAt) break;
    const take = perShard !== undefined ? Math.max(1, Math.min(todo.length, Math.floor(budget / Math.max(1, perShard)))) : todo.length;
    const group = todo.slice(0, take);
    const inGroup = new Uint8Array(nShards);
    for (const i of group) inGroup[i] = 1;
    let kept = group.length;
    const keptShards = () => group.filter((i) => inGroup[i]);
    const span = (xs: number[]) => (xs.length ? `${prefixes[xs[0]!] || '*'}..${prefixes[xs[xs.length - 1]!] || '*'}` : 'none');
    let spillRef: Spill | null = null;
    let cblkRef: Spill | null = null;
    let where = () => `walk ${walkNo + 1} (shards ${span(keptShards())}, ${kept} of ${todo.length} left; ${done.size}/${nShards} done)`;
    const scratch = () => `spill ${gib(spillRef?.total ?? 0)} GiB of a ${gib(budget)} GiB budget, chunked blocks ${gib(cblkRef?.total ?? 0)} GiB`;
    walks++;
    const walkStart = Date.now();
    // What the census reads from the walk: this walk's alone.
    logicalLive = 0;
    headVols.length = 0;
    try {
      const spill = spillRef = await Spill.open(nShards, pending, meter, opts.tmpDir, opts.spillDisk);
      const ages: string[] = [];
      const ids: string[] = [];
      // Format 2: every sha a chunked volume reaches, by the sha's own 256-way
      // shard and NEVER filtered by pass. A resumed call drops the shas of the
      // shards it already did from the pass spill, but a block in a done shard
      // may name a pack in a shard still to do: resolved from the filtered
      // spill, that pack would lose its only reference and be reclaimed live.
      // Merged as it grows: a block keeps the oldest volume reaching it, as resolvePacks folds them.
      const cblk = cblkRef = resolving ? await Spill.within(spill.dir, 'cblk', CBLK_PARTS, pending, meter, spill.floor, (cur, next) => (ages[next]! < ages[cur]! ? next : cur), opts.compactBytes) : null;
      // The dedup figure (HeadDedup): every block a measured head reaches, by
      // the same partitions as cblk, read beside it when the packs are resolved.
      // Not when an earlier call of this run measured it (progress holds it).
      // A sliced call samples a big org's heads; a later call that is not
      // sliced measures a sampled figure over again, whole.
      const sliced = opts.sliceMs !== undefined || opts.deadline !== undefined;
      let tally: HeadTally | null = null;
      // Measured once a call: a later walk of the same call reads the same heads.
      if (cblk && !measured && (!heads || (heads.sample && !sliced))) {
        measured = true;
        try { tally = { hblk: await Spill.within(spill.dir, 'hblk', CBLK_PARTS, pending, meter, spill.floor, Math.max, opts.compactBytes), chunks: new HeadChunks(), objs: new HeadObjs(), whole: [0, 0], failed: false }; } catch { tally = null; }
      }
      let sampled: { heads: number; of: number } | undefined;
      const headSum = { own: { volumes: 0, logical: 0 }, all: { volumes: 0, logical: 0 } };
      /** The measured volumes and their head roots, as the walk finds them; read after it. */
      const headRoots: Array<{ v: SweepVolume; r: SweepRoot }> = [];
      // 1. Every sha every retained root reaches, once, into the spill of its
      //    pass. Owner: the index of the volume, a deleted one (still in the
      //    trash window, billed up to its delete) ranked after every live one,
      //    or NONE for held metadata (live, but billed to nobody).
      /** Past the budget: the group's last shards are left to a later walk, until the rest are under 3/4 of it. */
      const shrink = () => {
        for (let j = group.length - 1; j > 0 && kept > 1 && spill.total > budget * 0.75; j--) {
          const i = group[j]!;
          if (!inGroup[i]) continue;
          inGroup[i] = 0;
          kept--;
          spill.drop(i);
        }
      };
      const toSpill = (owner: number): Sink => (b, at) => {
        const i = shardOfRaw(b, at);
        if (!inGroup[i]) return undefined;
        const w = spill.add(i, owner, b, at);
        if (spill.total > budget && kept > 1) shrink();
        return w;
      };
      /** What a volume reaches, to its pass spill and, for a chunked one, to the block spill. */
      const reachSink = (v: SweepVolume, owner: number): Sink => {
        const s = toSpill(owner);
        if (!cblk || !v.chunked) return s;
        return (b, at) => {
          cblkRecords++;
          const c = cblk.add(b[at]!, owner, b, at);
          const w = s(b, at);
          return c && w ? Promise.all([c, w]).then(() => {}) : (c ?? w);
        };
      };
      let rootsSeen = 0;
      let reached = 0;
      let seq = 0;
      const missing = { n: 0 };
      const readMap = async (sha: string, v: SweepVolume): Promise<Buffer | null> => {
        const hit = cache.get(sha);
        if (hit) return hit;
        mapReads++;
        const got = await io.readMap(sha, v);
        if (!got) return null;
        let shas: Buffer;
        if (Array.isArray(got)) {
          shas = Buffer.allocUnsafe(got.length * SHA);
          got.forEach((s, i) => { if (s.length !== 64 || shas.write(s, i * SHA, SHA, 'hex') !== SHA) throw new SweepAbort(`malformed sha ${s}`); });
        } else {
          if (got.length % SHA) throw new SweepAbort(`maps/${sha} is torn`);
          shas = Buffer.from(got.buffer, got.byteOffset, got.byteLength);
        }
        cache.set(sha, shas);
        return shas;
      };
      /**
       * Adds what `roots` of `v` reach to `into`. Strict for a live volume; a
       * deleted one's losses are counted. Returns the ids (rootId) of the live
       * volume's roots that fenced a segment: they must not enter its reach
       * record, so every call walks them again (and alerts again, and picks the
       * segment's blocks up if it ever reads again).
       *
       * A live volume's retained root that names a map segment no read can
       * find (io.readMap answers null only when the org's store, _platform,
       * both trashes and the held metadata all say not found; any other
       * failure throws and aborts as before), read twice to close the race
       * with an inline segment's flush, fences that segment instead of
       * aborting the org when the root is a commit that is NOT the volume's
       * head, and old enough that it cannot have become the head since the
       * volume's row was listed (FENCE_MIN_AGE_MS). Everything else the root
       * names stays live exactly as before: its index pages, its other
       * segments and their blocks, and the missing segment's own sha.
       *
       * Why that is safe: the sweep deletes an object only when no readable
       * root, reach record or held set names it. The only objects fencing can
       * newly leave unnamed are blocks named solely by the missing segment,
       * and a block is found only through the segment that maps it (blocks
       * are content addressed; an index page names no block), so no reader of
       * that root, or of anything else, could resolve them anyway. A writer
       * that makes the same block again claims it (a fresh mtime), which keeps
       * it out of the candidates.
       *
       * Still an abort: a missing segment named by the head, by a root of a
       * volume whose head is not known, by a sub_path image, by a commit whose
       * index is pending or that is too young, and a fenced segment that any
       * such root also names, whichever of them read it first.
       */
      const walkRoots = async (v: SweepVolume, roots: SweepRoot[], into: ShaRun): Promise<Set<string>> => {
        const seenMaps = new Set<string>();
        const fencedRoots = new Set<string>();
        /** Fenced segments, with the root that found each. */
        const fencedSegs = new Map<string, SweepRoot>();
        /** Segments named by roots that may not fence. */
        const strictSegs = new Set<string>();
        const missingWhy = (r: SweepRoot, seg: string) => `volume ${v.id} root ${r.commitId ?? r.imageKey}: maps/${seg} is referenced but missing`;
        /**
         * A live volume's walk that cannot be completed: the call goes on
         * walking and billing, deletes nothing (held), and none of this
         * volume's roots enter its reach record, so the next run walks them
         * again and holds again until the volume is repaired.
         */
        let holding = false;
        const hold = (why: string, r: SweepRoot, seg?: string) => {
          held ??= why;
          walkHeld = true;
          heldVolumes.add(v.id);
          holding = true;
          if (seg) {
            const key = `${v.id}|${seg}`;
            const b = broken.get(key);
            if (b) b.held = true; else broken.set(key, { volumeId: v.id, commitId: r.commitId ?? r.imageKey, segment: seg, held: true });
          }
        };
        const mayFence = (r: SweepRoot) => !v.deleted && !!v.headCommitId && !!r.commitId && r.commitId !== v.headCommitId
          && !r.indexPending && r.createdAtMs !== undefined && r.createdAtMs < walkStart - FENCE_MIN_AGE_MS;
        const walk = async (r: SweepRoot) => {
          // A big volume's walk is minutes of reads: progress, root by root.
          alive();
          rootReads++;
          const root = await io.readRoot(r);
          if (!root) {
            if (v.deleted) throw new SweepAbort(`commit root missing: ${r.imageKey}`);
            hold(`volume ${v.id}: commit root missing: ${r.imageKey}`, r);
            return;
          }
          const fence = mayFence(r);
          const segs: string[] = [];
          const named: string[] = [...root.pages];
          for (const seg of root.segments) {
            if (!seg) continue;
            named.push(seg);
            if (!fence && !v.deleted) {
              strictSegs.add(seg);
              // Fenced by a root that read it first: not for this one.
              if (fencedSegs.has(seg)) hold(`${missingWhy(r, seg)}, and a root that cannot fence it (the head, a sub_path image, a young or pending commit) names it too`, r, seg);
            }
            if (seenMaps.has(seg)) continue;
            seenMaps.add(seg);
            meter.add(SEEN_ENTRY_BYTES);
            segs.push(seg);
          }
          await into.addHex(named);
          await eachLimit(segs, par, async (seg) => {
            await ioPool.take(MAP_READ_BYTES);
            try {
              // A second read before a segment is fenced: an inline one flushed
              // between the store read and the held-metadata read (PUT, then
              // the row deleted) reads on the second try.
              const blocks = await readMap(seg, v) ?? (fence ? await readMap(seg, v) : null);
              if (!blocks) {
                // Named first: an alert shortens the reason, and without the
                // volume and root finding them meant reading every image.json.
                if (v.deleted) { missing.n++; return; }
                if (!fence || strictSegs.has(seg)) { hold(missingWhy(r, seg), r, seg); return; }
                fencedSegs.set(seg, r);
                fencedRoots.add(rootId(r));
                const key = `${v.id}|${seg}`;
                if (!broken.has(key)) broken.set(key, { volumeId: v.id, commitId: r.commitId!, segment: seg });
                return;
              }
              await into.add(blocks, 0, blocks.length / SHA);
            } finally { ioPool.give(MAP_READ_BYTES); }
          });
        };
        try {
          // A deleted volume's roots are kept only through the trash window and
          // nothing live depends on them: one missing or torn must not stop the
          // org's reclamation. What a live volume shares with it is protected by
          // that volume's own walk.
          await eachLimit(roots, par, v.deleted ? async (r) => { try { await walk(r); } catch { missing.n++; } } : walk);
        } finally { meter.add(-seenMaps.size * SEEN_ENTRY_BYTES); }
        // A strict root that named a fenced segment after it was fenced is
        // caught in walk; one that named it before, here.
        for (const [seg, r] of fencedSegs) if (strictSegs.has(seg)) hold(`${missingWhy(r, seg)}, and a root that cannot fence it (the head, a sub_path image, a young or pending commit) names it too`, r, seg);
        if (holding) for (const r of roots) fencedRoots.add(rootId(r));
        return fencedRoots;
      };
      /**
       * The blocks of `v`'s head, to the dedup figure's block spill. From the
       * head's record when it is of this head (one read), else walked (its
       * image and map segments) and recorded. Only counts: it never fails the
       * sweep (the caller catches), and the walk decides what is live.
       */
      const measureHead = async (v: SweepVolume, r: SweepRoot): Promise<void> => {
        const h = v.head!;
        const flag = h.fork ? 0 : 1;
        const sink: Sink = (b, at) => tally!.hblk.add(b[at]!, flag, b, at);
        const base = join(spill.dir, `h${seq++}`);
        const rid = [rootId(r)];
        await volumesPool.take(VOLUME_BYTES);
        const ws = spare.pop() ?? workspace();
        const into = new ShaRun(base, ws, spill.floor);
        try {
          let rec: Awaited<ReturnType<typeof checkReach>> = null;
          if (io.loadHead) {
            await ioPool.take(REACH_PART_BYTES);
            let got = false;
            try { got = await io.loadHead(v, `${base}-old`).catch(() => false); } finally { ioPool.give(REACH_PART_BYTES); }
            if (got) rec = await checkReach(`${base}-old`, ws.stageB, REACH_VERSION_HEAD);
          }
          if (rec && rec.roots.size === 1 && rec.roots.has(rid[0]!)) {
            const rd = await Reader.open(`${base}-old`, rec.start, rec.end, ws.stageB);
            try {
              while (await rd.fill()) {
                for (let at = 0; at < rd.len; at += SHA) { const w = sink(rd.buf, at); if (w) await w; }
              }
            } finally { await rd.close(); }
          } else {
            rootReads++;
            const root = await io.readRoot(r);
            if (!root) return;
            const segs = [...new Set(root.segments.filter((x): x is string => !!x))];
            await eachLimit(segs, par, async (seg) => {
              await ioPool.take(MAP_READ_BYTES);
              try {
                const blocks = await readMap(seg, v);
                if (!blocks) throw new SweepAbort(`maps/${seg} is missing`);
                await into.add(blocks, 0, blocks.length / SHA);
              } finally { ioPool.give(MAP_READ_BYTES); }
            });
            const save = !opts.dryRun && io.saveHead ? await ReachWriter.open(`${base}-new`, rid, ws.stageB, REACH_VERSION_HEAD, spill.floor) : null;
            try {
              await into.drain((b, at) => {
                const a = save?.push(b, at);
                const w = sink(b, at);
                return a && w ? Promise.all([a, w]).then(() => {}) : (a ?? w);
              });
            } catch (e) { await save?.abandon(); throw e; }
            if (save) {
              await save.finish();
              await io.saveHead!(v, `${base}-new`).catch(() => {});
            }
          }
          for (const x of h.fork ? [headSum.all] : [headSum.all, headSum.own]) { x.volumes++; x.logical += h.logicalBytes; }
        } finally {
          await into.dispose();
          spare.push(ws);
          volumesPool.give(VOLUME_BYTES);
          await rm(`${base}-old`, { force: true }).catch(() => {});
          await rm(`${base}-new`, { force: true }).catch(() => {});
        }
      };
      const reach = async (v: SweepVolume, owner: number) => {
        alive();
        if (v.sharedfs) {
          if (opts.keep) return;
          // Metadata names current chunks, but a converted drive can still
          // have retained commits. Their maps and blocks must survive too.
          await reachShared(v, owner);
        }
        let roots = await io.roots(v);
        if (v.sharedfs && !roots.length) return;
        rootsSeen += roots.length;
        if (!v.deleted && !v.sharedfs) logicalLive += v.logicalBytes ?? 0;
        if (v.head && v.chunked && !v.deleted) headVols.push(v.id);
        if (tally && v.head && v.chunked && !v.deleted) {
          const r = roots.find((x) => x.commitId === v.head!.commitId && !x.indexPending);
          if (r) headRoots.push({ v, r });
        }
        const base = join(spill.dir, `v${seq++}`);
        // The volume's working memory, held until its reach is in the spill.
        await volumesPool.take(VOLUME_BYTES);
        const ws = spare.pop() ?? workspace();
        const into = new ShaRun(base, ws, spill.floor);
        try {
          if (v.deleted) {
            await walkRoots(v, roots, into);
            reached += await into.drain(reachSink(v, owner));
            if (!opts.dryRun) await io.dropReach?.(v).catch(() => {});
            if (!opts.dryRun) await io.dropHead?.(v).catch(() => {});
            return;
          }
          // An index.bin can appear while its DB hash is still pending. Its
          // pages are mutable reach despite the unchanged image/key identity.
          // Walk those roots each pass and keep them outside the cached union;
          // settled roots can still reuse their bounded reach record.
          const pending = roots.filter((r) => r.indexPending);
          if (pending.length) {
            const fresh = new ShaRun(`${base}-pending`, ws, spill.floor);
            try {
              await walkRoots(v, pending, fresh);
              reached += await fresh.drain(reachSink(v, owner));
            } finally { await fresh.dispose(); }
            roots = roots.filter((r) => !r.indexPending);
            if (!roots.length) {
              if (!opts.dryRun) await io.dropReach?.(v).catch(() => {});
              return;
            }
          }
          const rids = roots.map(rootId);
          const cur = new Set(rids);
          let rec: Awaited<ReturnType<typeof checkReach>> = null;
          // A chunked volume's record is of its own version: one written before
          // records held only immutable shas could name packs, and is ignored.
          const version = v.chunked ? REACH_VERSION_CHUNKED : REACH_VERSION;
          if (io.loadReach) {
            await ioPool.take(REACH_PART_BYTES);
            let got = false;
            // A record is a cache: one that cannot be read is a walk, not an abort.
            try { got = await io.loadReach(v, `${base}-old`).catch(() => false); } finally { ioPool.give(REACH_PART_BYTES); }
            if (got) rec = await checkReach(`${base}-old`, ws.stageB, version);
          }
          const usable = rec !== null && [...rec.roots].every((r) => cur.has(r));
          if (usable && rec!.roots.size === cur.size) {
            // Unchanged: the record is the reach, streamed straight to the spill.
            reachHits++;
            const r = await Reader.open(`${base}-old`, rec!.start, rec!.end, ws.stageB);
            const sink = reachSink(v, owner);
            try {
              while (await r.fill()) {
                for (let at = 0; at < r.len; at += SHA) { const w = sink(r.buf, at); if (w) await w; }
              }
            } finally { await r.close(); }
            reached += rec!.n;
            return;
          }
          // Gained roots only: walk the new ones and merge in the record. Lost
          // any (or no usable record): walk them all.
          const fenced = await walkRoots(v, usable ? roots.filter((_, i) => !rec!.roots.has(rids[i]!)) : roots, into);
          // A root that fenced a segment is left out of the record's roots, so
          // the next call walks it again (see walkRoots).
          const save = !opts.dryRun && io.saveReach ? await ReachWriter.open(`${base}-new`, [...cur].filter((r) => !fenced.has(r)), ws.stageB, version, spill.floor) : null;
          const spillSink = reachSink(v, owner);
          const sink: Sink = save
            ? (b, at) => {
              const a = save.push(b, at);
              const s = spillSink(b, at);
              return a && s ? Promise.all([a, s]).then(() => {}) : (a ?? s);
            }
            : spillSink;
          try {
            reached += await into.drain(sink, usable ? { path: `${base}-old`, start: rec!.start, end: rec!.end } : undefined);
          } catch (e) { await save?.abandon(); throw e; }
          if (save) {
            await save.finish();
            // A record is a cache: failing to write one only costs the next run a walk.
            await io.saveReach!(v, `${base}-new`).catch(() => {});
          }
        } finally {
          await into.dispose();
          spare.push(ws);
          volumesPool.give(VOLUME_BYTES);
          await rm(`${base}-old`, { force: true }).catch(() => {});
          await rm(`${base}-new`, { force: true }).catch(() => {});
        }
      };
      /**
       * A shared volume: its reach, read whole from its metadata service every
       * call (no record). Only a reach read to its "end" counts: one that fails
       * or is cut short is read again from the start, into a fresh run, after
       * each wait of opts.sharedReachRetryMs. Past the last the org aborts, as
       * before: a shared volume has no earlier reach to fall back on.
       */
      const reachShared = async (v: SweepVolume, owner: number) => {
        if (!io.sharedReach) throw new SweepAbort(`shared volume ${v.id}: no reach source`);
        if (!v.deleted) logicalLive += v.logicalBytes ?? 0;
        const waits = opts.sharedReachRetryMs ?? SHARED_REACH_RETRY_MS;
        const base = join(spill.dir, `v${seq++}`);
        await volumesPool.take(VOLUME_BYTES);
        const ws = spare.pop() ?? workspace();
        try {
          for (let attempt = 0; ; attempt++) {
            const into = new ShaRun(`${base}-${attempt}`, ws, spill.floor);
            try {
              let failed: SweepAbort | null = null;
              const it = io.sharedReach(v)[Symbol.asyncIterator]();
              for (;;) {
                // Only the reach's own failures are retried: a lost lease
                // (alive) or the spill's disk floor stops the org as before.
                let r: IteratorResult<Buffer>;
                try { r = await it.next(); } catch (e) {
                  if (!(e instanceof SweepAbort)) throw e;
                  failed = e;
                  break;
                }
                if (r.done) break;
                alive();
                if (r.value.length % SHA) { failed = new SweepAbort(`shared volume ${v.id}: torn reach`); await it.return?.(undefined).catch(() => {}); break; }
                await into.add(r.value, 0, r.value.length / SHA);
              }
              if (!failed) {
                reached += await into.drain(reachSink(v, owner));
                if (attempt) say(`shared volume ${v.id}: reach read on try ${attempt + 1}`);
                return;
              }
              if (attempt >= waits.length) {
                throw attempt ? new SweepAbort(`${failed.message} (${attempt + 1} tries)`, { cause: failed }) : failed;
              }
              console.warn(`[vol-gc] sweep ${label}: ${failed.message}; try ${attempt + 2} of ${waits.length + 1} in ${Math.round(waits[attempt]! / 1000)} s`);
            } finally { await into.dispose(); }
            // The wait reports progress, so a lease is not taken for a wedged sweep.
            for (let left = waits[attempt]!; left > 0; left -= 10_000) {
              alive();
              await new Promise((res) => setTimeout(res, Math.min(left, 10_000)));
            }
            alive();
          }
        } finally {
          spare.push(ws);
          volumesPool.give(VOLUME_BYTES);
        }
      };
      for await (const page of io.volumes()) {
        const owners = page.map((v) => {
          ages.push(v.deleted ? `${DELETED_RANK}${v.ageKey}` : v.ageKey);
          ids.push(v.id);
          return ids.length - 1;
        });
        await eachLimit(page.map((v, i) => ({ v, owner: owners[i]! })), volParallel, ({ v, owner }) => reach(v, owner));
      }
      const heldSink = toSpill(NONE);
      const one = Buffer.allocUnsafe(SHA);
      for (const s of await io.held()) {
        if (s.length !== 64 || one.write(s, 0, SHA, 'hex') !== SHA) throw new SweepAbort(`malformed sha ${s}`);
        reached++;
        const w = heldSink(one, 0);
        if (w) await w;
      }
      if (!reached && rootsSeen) throw new SweepAbort('empty live set while retained commits exist');
      if (!resumed && walkNo === 0) counters.deletedMissing = missing.n;
      if (tally) {
        // The dedup figure's heads: all of them, or a deterministic sample of
        // headSampleMax when the call is sliced (a slice has a time budget the
        // walk of thousands of heads would spend) or the org is past HEAD_RUN_MAX.
        // Sampled by a hash of the volume id, so the same volumes are measured
        // every call. Never fatal.
        const sampleMax = opts.headSampleMax ?? HEAD_SLICED_MAX;
        const sample = headRoots.length > HEAD_RUN_MAX || (sliced && headRoots.length > sampleMax);
        let toMeasure = headRoots;
        if (sample) {
          const rank = (id: string) => createHash('sha256').update(id).digest('hex');
          toMeasure = headRoots.map((h) => ({ h, k: rank(h.v.id) })).sort((a, b) => (a.k < b.k ? -1 : 1)).slice(0, sampleMax).map((x) => x.h);
          say(`${headRoots.length} heads: dedup figure sampled over ${toMeasure.length}`);
        }
        sampled = sample ? { heads: toMeasure.length, of: headRoots.length } : undefined;
        await eachLimit(toMeasure, volParallel, async ({ v, r }) => { alive(); await measureHead(v, r).catch(() => {}); });
        try { await tally.hblk.seal(); } catch { tally.failed = true; }
      }
      if (cblk) {
        await cblk.seal();
        const t0 = Date.now();
        await resolvePacks(io, cblk, ages, toSpill, alive, par, (c) => { recipeReads += c.reads; recipeListed += c.listed; wholeBlocks += c.whole; }, tally?.failed ? null : tally);
        resolveMs = Date.now() - t0;
        if (tally && !tally.failed) {
          const { raw: [own, all], stored: [ownStored, allStored] } = tally.chunks.totals();
          // A block stored whole counts its raw size as stored: its object's size is not known here.
          heads = {
            own: { ...headSum.own, raw: own + tally.whole[0], stored: ownStored + tally.whole[0] },
            all: { ...headSum.all, raw: all + tally.whole[1], stored: allStored + tally.whole[1] },
            sampleLevel: tally.chunks.level,
            at: now,
            ...(sampled ? { sample: sampled } : {}),
          };
          if (done.size > 0) {
            // Shards already done were split by another sample (or none): blending
            // two would be wrong, so the rest of this run has no at-head split.
            headObjs = null;
            for (const k of Object.values(census.kinds)) if (k) delete k.atHead;
          } else headObjs = tally.objs;
        }
      }
      await spill.seal();
      // The shards this walk collected, and what a shard takes: the next walk's group is sized from it.
      const walked = keptShards();
      perShard = Math.max(1, walked.reduce((n, i) => n + spill.sizeOf(i), 0) / walked.length);
      // Passes of consecutive shards, each holding at most passMax bytes of records (one shard past it alone):
      // a pass's live slice is built from them, so memory is bounded by passMax, not by the org.
      const passes: number[][] = [];
      for (let at = 0, bytes = 0; at < walked.length; at++) {
        const i = walked[at]!;
        const last = passes[passes.length - 1];
        if (last && last.length < perPass && bytes + spill.sizeOf(i) <= passMax) { last.push(i); bytes += spill.sizeOf(i); }
        else { passes.push([i]); bytes = spill.sizeOf(i); }
      }
      say(`walk ${walkNo + 1} done, ${rootsSeen} roots, ${walked.length} of ${todo.length} shards left collected, ${scratch()} (peak ${gib(spill.peak)}, ${spill.floor.total ? gib(spill.floor.total) : '0'} GiB written) in ${spill.dir}, `
        + `${reachHits} record hits, in ${Math.round((Date.now() - walkStart) / 60_000)} min; ${done.size}/${nShards} shards done${resumed ? ` (resumed, run clock ${iso(now)})` : ''}`);
      const passStart = Date.now();
      const doneAtWalk = done.size;
      peakReachBytes = Math.max(peakReachBytes, meter.peak);
      if (walkNo === 0) stopAt = opts.sliceMs !== undefined ? Date.now() + opts.sliceMs : opts.deadline;

      for (let pi = 0; pi < passes.length; pi++) {
        if (pi > 0 && stopAt !== undefined && Date.now() > stopAt) break;
        alive();
        const pass = passes[pi]!;
        where = () => `pass ${pi + 1}/${passes.length} of walk ${walkNo + 1} (shards ${span(pass)}; ${done.size}/${nShards} done)`;
        // This pass's slice of the live set. Value: the volume billed for the
        // sha (the oldest live one reaching it, else the oldest deleted one),
        // NONE when only held metadata does.
        // Keyed by the sha's first LIVE_KEY bytes (see LIVE_KEY), asked by the whole sha.
        const liveKeys = new Map<string, number>();
        const rec = spill.rec;
        for (const i of pass) {
          for await (const chunk of spill.read(i)) {
            for (let o = 0; o < chunk.length; o += rec) {
              const owner = chunk.readUInt32LE(o);
              const key = chunk.toString('hex', o + 4, o + rec);
              const cur = liveKeys.get(key);
              if (cur === undefined || (owner !== NONE && (cur === NONE || ages[owner]! < ages[cur]!))) liveKeys.set(key, owner);
            }
          }
        }
        const live = {
          has: (sha: string) => liveKeys.has(sha.slice(0, LIVE_HEX)),
          get: (sha: string) => liveKeys.get(sha.slice(0, LIVE_HEX)),
          get size() { return liveKeys.size; },
        };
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
          const gonepacks: string[] = [];
          const justQuarantined = new Set<string>();
          const quarantine = async (c: { key: string; kind: ObjKind; sha: string; mtimeMs: number }) => {
            // Held during this page (the store failing): the rest of it stays where it is.
            if (held) { counters.kept = (counters.kept ?? 0) + 1; return; }
            const tk = io.trashKey(c.kind, c.sha);
            try {
              await io.copy(c.key, tk);
            } catch (e) {
              // A candidate is unreferenced, and nothing is deleted without its copy in trash, so an object
              // whose bytes the store lost is left where it is and counted: one such object used to abort the
              // org's whole pass, every night, its bill unrefreshed and nothing reclaimed. Any other copy
              // failure still aborts. More than UNREADABLE_MAX of these is the store, not one object: the run
              // holds (deletes nothing more, as with `keep`) and still walks and bills the org. It aborted
              // instead, and one lost key range did that every night (prod 2026-12-07..15: Kortix Dev, 29 of
              // 36 maps under one prefix answered HEAD but no GET, so no volume of the org was measured).
              if (!io.unreadable || !(await io.unreadable(c.key).catch(() => false))) {
                // A copy that failed only for now leaves the candidate in place for the next pass, the same
                // way: it is unreferenced, and nothing is deleted without its copy. More than COPY_DEFER_MAX
                // in one run is the store, not one object, and holds the same way.
                if (!io.transient?.(e)) throw e;
                counters.copyDeferred = (counters.copyDeferred ?? 0) + 1;
                console.warn(`[vol-gc] sweep ${label}: ${c.key} not moved to trash this pass (copy failed for now: ${(e as Error)?.message ?? e}); left for the next`);
                if (counters.copyDeferred > COPY_DEFER_MAX) held ??= `${counters.copyDeferred} candidate copies failed for now in one run: the object store, not one object`;
                return;
              }
              counters.unreadable = (counters.unreadable ?? 0) + 1;
              console.warn(`[vol-gc] sweep ${label}: ${c.key} is listed but its bytes do not come back (copy: ${(e as Error)?.message ?? e}); left in place`);
              if (counters.unreadable > UNREADABLE_MAX) held ??= `${counters.unreadable} candidates listed but unreadable in one run: the object store, not one object`;
              return;
            }
            const st = await io.stat(c.key);
            // Compared at whole seconds: a store may list milliseconds and answer HEAD in seconds.
            if (st && !sameLastModified(st.mtimeMs, c.mtimeMs)) {
              // Claimed by a deduping writer since it was listed: withdraw the copy.
              await io.del(tk);
              counters.skippedRelive++;
              return;
            }
            if (st) await io.del(c.key);
            // A dedup hit here would copy the entire pack back out of trash.
            // Only forget it after the writer recheck and successful removal.
            if (c.kind === 'packs') gonepacks.push(c.sha);
            justQuarantined.add(tk);
            counters.quarantined++;
          };
          const drain = async <T>(items: T[], fn: (x: T) => Promise<void>) => { if (items.length) { alive(); await eachLimit(items, par, fn); } };
          // Kinds are separate key prefixes with no state between them but the
          // sizes (merged below in kind order) and the pack list, so a shard's
          // kinds run side by side: each kind's list, quarantine and trash
          // pass is the serial one, only the round trips overlap.
          const sizesOf = new Map<ObjKind, Map<string, number>>();
          await eachLimit(kinds, opts.kindParallel ?? 3, async (kind) => {
            const ks = new Map<string, number>();
            sizesOf.set(kind, ks);
            let page: Array<{ key: string; kind: ObjKind; sha: string; mtimeMs: number }> = [];
            for await (const o of io.listObjects(kind, shard)) {
              const sha = o.key.slice(o.key.lastIndexOf('/') + 1);
              // A listing with few candidates drains rarely: progress, a page at a time.
              if (++counters.listed % 1000 === 0) alive();
              ks.set(sha, o.size);
              if (!candidate(o, sha)) continue;
              if (opts.dryRun) {
                const k = (wouldQuarantine.kinds[kind] ??= { objects: 0, bytes: 0 });
                k.objects++;
                k.bytes += o.size;
                wouldQuarantine.objects++;
                wouldQuarantine.bytes += o.size;
                continue;
              }
              if (opts.keep || held) { counters.kept = (counters.kept ?? 0) + 1; continue; }
              if (quarantineLeft <= 0) { capped++; continue; }
              quarantineLeft--;
              page.push({ key: o.key, kind, sha, mtimeMs: o.mtimeMs });
              if (page.length >= 1000) { await drain(page, quarantine); page = []; }
            }
            await drain(page, quarantine);
            if (opts.dryRun || opts.keep || held) return;
            const handle = async (o: SweepListed) => {
              // Held since this kind's own pass (another kind's copies failing): nothing more is deleted.
              // Best effort across kinds running side by side: what one deleted before the hold stands.
              if (held) return;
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
              if (kind === 'packs') gonepacks.push(sha);
            };
            let tpage: SweepListed[] = [];
            for await (const o of io.listTrash(kind, shard)) {
              tpage.push(o);
              if (tpage.length >= 1000) { await drain(tpage, handle); tpage = []; }
            }
            await drain(tpage, handle);
          });
          for (const kind of kinds) {
            for (const [sha, size] of sizesOf.get(kind) ?? []) sizes.set(sha, size);
          }
          // The catalog must not send a writer to a pack that is gone (a
          // writer that finds one gone also drops its rows).
          if (!opts.dryRun && gonepacks.length && io.forgetPacks) await io.forgetPacks(gonePacksOnce(gonepacks));
          // Billed bytes: each distinct live object's stored size, charged to the
          // volume that owns it (above).
          for (const [sha, size] of sizes) {
            const owner = live.get(sha);
            if (owner === undefined || owner === NONE) continue;
            const id = ids[owner]!;
            bill.set(id, (bill.get(id) ?? 0) + size);
          }
          // The census of the same objects, in the same turn as the bill, so a
          // saved snapshot never holds one without the other.
          for (const kind of kinds) {
            const ks = sizesOf.get(kind);
            if (!ks?.size) continue;
            const e = (census.kinds[kind] ??= { objects: 0, billed: 0, held: 0, unreferenced: 0 });
            const later = laterOf.get(kind);
            for (const [sha, size] of ks) {
              e.objects++;
              const owner = live.get(sha);
              if (later?.some((k) => sizesOf.get(k)?.has(sha)) || owner === undefined) e.unreferenced += size;
              else if (owner === NONE) e.held += size;
              else {
                e.billed += size;
                if (headObjs && HEAD_KINDS.has(kind) && headObjs.has(sha)) e.atHead = (e.atHead ?? 0) + size * 2 ** headObjs.level;
              }
            }
          }
          done.add(i);
          await save();
        });
        const hours = Math.max(1e-9, (Date.now() - passStart) / 3_600_000);
        const rate = (done.size - doneAtWalk) / hours;
        say(`${done.size}/${nShards} shards, ${Math.round(rate)}/h, ETA ~${rate > 0 ? Math.ceil((nShards - done.size) / rate) : '?'}h; `
          + `starts over at ${iso(now + MAX_RUN_AGE_MS)} if unfinished; live set ${live.size}, rss ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
      }
    } catch (e) {
      // Where it stopped and how much scratch it held, for the alert: a big org that cannot finish names its
      // walk or pass, not just the org. Only the sweep's own stops are reworded: an error gc.ts classes (a
      // database blip it retries) passes through as it is.
      if (e instanceof SweepAbort) throw new SweepAbort(`${where()}, ${scratch()}: ${e.message}`, { cause: e });
      console.warn(`[vol-gc] sweep ${label}: stopped in ${where()}, ${scratch()}`);
      throw e;
    } finally {
      peakSpillBytes = Math.max(peakSpillBytes, spillRef?.peak ?? 0);
      blockSpillBytes = Math.max(blockSpillBytes, cblkRef?.total ?? 0);
      await spillRef?.close().catch(() => {});
    }
    todo = todo.filter((i) => !done.has(i));
  }
  await saving;
  // A last snapshot that did not land leaves an earlier one, as consistent:
  // the next call redoes the shards it lacks.
  if (unsaved) console.warn(`[vol-gc] sweep progress not saved: ${(unsaved as any)?.message ?? unsaved}`);
  return { ...counters, bill: done.size === nShards ? bill : null, ...(heads && done.size === nShards ? { heads } : {}), ...(done.size === nShards && !censusPartial && !walkHeld ? { census: finishCensus() } : {}), complete: done.size === nShards, resumed, now, peakLive, peakMapCache: cache.peak, peakReachBytes, mapReads, recipeReads, rootReads, reachHits, recipeListed, wholeBlocks, cblkRecords, resolveMs, walks, peakSpillBytes, blockSpillBytes, ...(broken.size ? { brokenRoots: [...broken.values()] } : {}), ...(held ? { held } : {}), ...(heldVolumes.size ? { heldVolumes: [...heldVolumes] } : {}), ...(opts.dryRun ? { dryRunCandidates: wouldQuarantine } : {}), ...(opts.quarantineMax !== undefined ? { capped } : {}) };
}

/**
 * What the trash pass does with one trash object. A live sha is restored
 * (copied back unless its original exists) and its trash copy dropped: a
 * restore, fork or tag of an expired-but-unpurged commit makes blocks live
 * again after the sweep quarantined them, and deleting them here would leave
 * that head pointing at nothing. Anything else is deleted once it has sat a
 * full window, and kept until then.
 */
function gonePacksOnce(xs: string[]): string[] { return [...new Set(xs)]; }

export function trashAction(o: { sha: string; mtimeMs: number }, live: { has(sha: string): boolean }, now: number, trashMs: number): 'restore' | 'delete' | 'keep' {
  if (live.has(o.sha)) return 'restore';
  return Number.isFinite(o.mtimeMs) && o.mtimeMs < now - trashMs ? 'delete' : 'keep';
}
