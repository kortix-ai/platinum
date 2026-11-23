// An incremental sweep (prototype, not wired): what the org's retained roots
// reach, kept as reference counts that each run changes only by the commits
// created and expired since the last one.
//
// The sweep (vol/sweep.ts) decides what is live from a complete walk: every
// run reads every live volume's recorded reach, lists every object, and for
// format 2 reads the recipe of every block a chunked volume reaches. Its work
// grows with every block the volumes reach, whatever changed. Here the
// counts are the state:
//
//   segment  the retained roots that name it (a root names one per 4 GiB of image)
//   block    the counted segments that hold it (once per position)
//   page     the retained roots that name it (index and ino pages)
//   pack     the counted blocks whose recipe names it
//
// Adding a root counts its segments and pages; a segment counted for the
// first time counts its blocks, and a block counted for the first time counts
// the packs of its recipe (read once, and remembered). Removing a root undoes
// that. So a run costs the segment tables of the roots created and expired
// (one sha per 4 GiB of image), plus the blocks of the segments that appeared
// or went, plus one recipe read per block that appeared: proportional to what
// changed. An object whose count reaches zero is a candidate from then on,
// and goes through the sweep's own rules before anything is deleted (older
// than the trash window and the oldest intent, mtime unmoved, to the trash
// first).
//
// A recipe is mutable: a commit can store a block again over other packs
// (a dirty block whose bytes did not change keeps its sha, so no segment
// changes). A pack such a recipe names would be counted by nobody, and the
// pack its old recipe named would keep a count it no longer has. The first
// is never deleted here (an object no count ever named is left to the full
// sweep); the second could be, while the new recipe of a live block still
// names it. So every run must be told the blocks whose recipes were written
// since the last (`rewritten`): their recipes are read again and their packs
// counted afresh. Without that list, packs are left to the full sweep. Where
// that list comes from (a per-commit record of the blocks a format 2 write
// stored recipes for) is the owner's call.
//
// Objects nothing ever counted (an upload a failed commit left) are not
// found here: the full sweep, run far less often, still collects them.

export type LedgerRoot = { key: string; segments: Array<string | null>; pages: string[] };

export interface LedgerIO {
  /** A map segment's block shas, in position order (zero blocks are left out by the caller). */
  segmentBlocks(seg: string): Promise<string[]>;
  /** The packs block sha's recipe names; null when the block is stored whole. */
  recipePacks(block: string): Promise<string[] | null>;
}

export type LedgerKind = 'segment' | 'block' | 'page' | 'pack';

/** Work a run did, in objects touched: what proportional-to-change means, measured. */
export type LedgerWork = { roots: number; segmentsTouched: number; segmentsRead: number; blocksTouched: number; recipesRead: number; pagesTouched: number };

export class SweepLedger {
  private roots = new Map<string, LedgerRoot>();
  private counts: Record<LedgerKind, Map<string, number>> = { segment: new Map(), block: new Map(), page: new Map(), pack: new Map() };
  /** The packs each counted block's recipe named when it was (last) read. */
  private recipeOf = new Map<string, string[]>();
  /** Objects whose count is zero, and since when. */
  private zero = new Map<string, { kind: LedgerKind; since: number }>();

  constructor(private io: LedgerIO) {}

  count(kind: LedgerKind, sha: string): number {
    return this.counts[kind].get(sha) ?? 0;
  }

  private bump(kind: LedgerKind, sha: string, by: 1 | -1, now: number): number {
    const m = this.counts[kind];
    const n = (m.get(sha) ?? 0) + by;
    if (n < 0) throw new Error(`sweep ledger: ${kind} ${sha} counted below zero`);
    if (n === 0) {
      m.delete(sha);
      this.zero.set(`${kind}:${sha}`, { kind, since: now });
    } else {
      m.set(sha, n);
      if (n === 1 && by === 1) this.zero.delete(`${kind}:${sha}`);
    }
    return n;
  }

  private async addBlock(b: string, now: number, w: LedgerWork): Promise<void> {
    w.blocksTouched++;
    if (this.bump('block', b, 1, now) !== 1) return;
    w.recipesRead++;
    const packs = [...new Set((await this.io.recipePacks(b)) ?? [])];
    this.recipeOf.set(b, packs);
    for (const p of packs) this.bump('pack', p, 1, now);
  }

  private dropBlock(b: string, now: number, w: LedgerWork): void {
    w.blocksTouched++;
    if (this.bump('block', b, -1, now) !== 0) return;
    for (const p of this.recipeOf.get(b) ?? []) this.bump('pack', p, -1, now);
    this.recipeOf.delete(b);
  }

  /**
   * One run's changes: roots created, roots expired (or of deleted volumes),
   * and the blocks whose recipes were written since the last run.
   */
  async apply(added: LedgerRoot[], removed: string[], rewritten: string[], now: number): Promise<LedgerWork> {
    const w: LedgerWork = { roots: 0, segmentsTouched: 0, segmentsRead: 0, blocksTouched: 0, recipesRead: 0, pagesTouched: 0 };
    // Adds first: a segment a new root shares with an expiring one never
    // goes to zero in between.
    for (const r of added) {
      if (this.roots.has(r.key)) continue;
      this.roots.set(r.key, r);
      w.roots++;
      for (const p of r.pages) { w.pagesTouched++; this.bump('page', p, 1, now); }
      for (const s of r.segments) {
        if (!s) continue;
        w.segmentsTouched++;
        if (this.bump('segment', s, 1, now) !== 1) continue;
        w.segmentsRead++;
        for (const b of await this.io.segmentBlocks(s)) await this.addBlock(b, now, w);
      }
    }
    // Recipes written since the last run: count their packs afresh.
    for (const b of new Set(rewritten)) {
      if (!this.counts.block.has(b)) continue;
      w.recipesRead++;
      const now_ = [...new Set((await this.io.recipePacks(b)) ?? [])];
      const was = this.recipeOf.get(b) ?? [];
      for (const p of now_) this.bump('pack', p, 1, now);
      for (const p of was) this.bump('pack', p, -1, now);
      this.recipeOf.set(b, now_);
    }
    for (const key of removed) {
      const r = this.roots.get(key);
      if (!r) continue;
      this.roots.delete(key);
      w.roots++;
      for (const p of r.pages) { w.pagesTouched++; this.bump('page', p, -1, now); }
      for (const s of r.segments) {
        if (!s) continue;
        w.segmentsTouched++;
        if (this.bump('segment', s, -1, now) !== 0) continue;
        w.segmentsRead++;
        for (const b of await this.io.segmentBlocks(s)) this.dropBlock(b, now, w);
      }
    }
    return w;
  }

  /**
   * Objects at zero since at least `olderThan` (epoch ms): the candidates the
   * sweep's per-object rules then judge. A count that came back took the
   * object out of here.
   */
  candidates(olderThan: number): Array<{ kind: LedgerKind; sha: string }> {
    const out: Array<{ kind: LedgerKind; sha: string }> = [];
    for (const [k, v] of this.zero) if (v.since <= olderThan) out.push({ kind: v.kind, sha: k.slice(v.kind.length + 1) });
    return out;
  }

  /** The sweep deleted these for good: forget them. */
  forget(xs: Array<{ kind: LedgerKind; sha: string }>): void {
    for (const x of xs) if (!this.counts[x.kind].has(x.sha)) this.zero.delete(`${x.kind}:${x.sha}`);
  }

  /** A copy to run on: a run that fails part way leaves the original as it was. */
  clone(io: LedgerIO = this.io): SweepLedger {
    const c = new SweepLedger(io);
    c.roots = new Map(this.roots);
    for (const k of Object.keys(this.counts) as LedgerKind[]) c.counts[k] = new Map(this.counts[k]);
    c.recipeOf = new Map(this.recipeOf);
    c.zero = new Map(this.zero);
    return c;
  }

  /** Everything counted, for checks. */
  live(kind: LedgerKind): Set<string> {
    return new Set(this.counts[kind].keys());
  }
}
