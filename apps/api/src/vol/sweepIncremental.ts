// The incremental sweep: what the org's retained roots reach, kept as counts
// (SweepLedger) that each run changes by the roots created and expired since
// the last one and by the blocks whose recipes were written, and what reached
// zero quarantined under the full sweep's own per-object rules. Its work is
// what changed. The full sweep (vol/sweep.ts) stays: it is the periodic
// backstop that also collects what no root ever named (an upload a failed
// commit left), and its decisions are the oracle the incremental one is
// tested against (sweepIncremental.test.ts): the incremental sweep never
// quarantines an object the full sweep would keep.
//
// A format 2 block's recipe is mutable (a commit can store the same bytes
// again over other packs; no segment changes), so the ledger must be told
// which blocks' recipes were written. That is the per-commit record in
// volume_recipe_writes, written by the commit's writer: the blocks whose
// recipes it stored, or NULL when it cannot say. No object format changes.
//
// When a record is read. A recipe written at time t names packs written or
// claimed at t, so for a trash window after t none of them can be a
// candidate (each is younger than the window). The record only has to be
// applied before that: a commit's recipe writes all land within
// RECORD_SETTLE_MS of the commit (its chunk write, or its write behind the
// ack, both bounded far below it), and its record is read once the commit is
// that old, so the recipes it re-reads are final. Then:
//   - a record that lists blocks: those recipes are read again;
//   - a record that is NULL, or none at all (a writer that crashed between
//     the commit and its record, a host that does not write them): the
//     volume falls back to a full walk, here: every block its retained roots
//     reach has its recipe read again. Nothing is guessed.
// A commit of a kind that writes no recipe (a fork, a restore, both of an
// image already stored) needs no record.
//
// The ledger is the run's state, saved only when a run completes; a run that
// fails part way is thrown away and the next starts from the last saved one.

import type { ObjKind } from './s3';
import { rootId, type ParsedRoot, type SweepIO, type SweepRoot, type SweepVolume } from './sweep';
import { SweepLedger, type LedgerIO, type LedgerKind, type LedgerRoot, type LedgerWork } from './sweepLedger';

/** How long after its commit a record is read (see above). Must stay well under the trash window. */
export const RECORD_SETTLE_MS = 6 * 3_600_000;

/** Commit kinds that write no recipe: their image is one already stored. */
const NO_WRITE_KINDS = new Set(['fork', 'restore']);

/** A root with what the incremental sweep needs beyond SweepRoot. */
export type IncRoot = SweepRoot & { createdAtMs?: number; kind?: string };

export interface IncrementalIO extends Pick<SweepIO, 'volumes' | 'readRoot' | 'readMap' | 'held' | 'oldestIntentMs' | 'objKey' | 'trashKey' | 'stat' | 'copy' | 'del'> {
  roots(v: SweepVolume): Promise<IncRoot[]>;
  /** The packs block sha's recipe names (raw 32-byte records), null when it is stored whole. */
  readRecipe(sha: string): Promise<Uint8Array | null>;
  /**
   * The records of these commits: blocks whose recipes the commit stored (hex),
   * null when its writer could not say. A commit with no record is absent.
   */
  recipeWrites(commitIds: string[]): Promise<Map<string, string[] | null>>;
}

/** What survives between runs. */
export type IncState = {
  ledger: SweepLedger;
  /** volume id -> the root keys counted for it. */
  vols: Map<string, Set<string>>;
  /** root key -> the root as counted. */
  roots: Map<string, LedgerRoot & { volumeId: string }>;
  /** commit id -> a chunked volume's commit whose record is not applied yet. */
  pending: Map<string, { volumeId: string; dueMs: number }>;
};

export type IncWork = LedgerWork & {
  recordsApplied: number;
  /** Volumes walked whole because a record was missing or could not say. */
  fallbacks: number;
  fallbackBlocks: number;
  candidates: number;
  quarantined: number;
  skippedRelive: number;
};

const hex = (b: Uint8Array, i: number) => Buffer.from(b.buffer, b.byteOffset + i, 32).toString('hex');

function shasOf(x: string[] | Uint8Array | null): string[] {
  if (!x) return [];
  if (Array.isArray(x)) return x.filter((s) => s && !/^0+$/.test(s));
  const out: string[] = [];
  for (let i = 0; i + 32 <= x.length; i += 32) {
    let zero = true;
    for (let j = 0; j < 32; j++) if (x[i + j]) { zero = false; break; }
    if (!zero) out.push(hex(x, i));
  }
  return out;
}

export function newIncState(io: IncrementalIO): IncState {
  return { ledger: new SweepLedger(ledgerIO(io)), vols: new Map(), roots: new Map(), pending: new Map() };
}

/** A copy of the state for one run (see the top of this file). */
export function cloneIncState(s: IncState, io: IncrementalIO): IncState {
  return {
    ledger: s.ledger.clone(ledgerIO(io)),
    vols: new Map([...s.vols].map(([k, v]) => [k, new Set(v)])),
    roots: new Map(s.roots),
    pending: new Map(s.pending),
  };
}

function ledgerIO(io: IncrementalIO): LedgerIO {
  return {
    async segmentBlocks(seg) {
      const m = await io.readMap(seg);
      if (m === null) throw new Error(`incremental sweep: map segment ${seg} is missing`);
      return shasOf(m);
    },
    async recipePacks(block) {
      const r = await io.readRecipe(block);
      return r ? shasOf(r) : null;
    },
  };
}

/** Ledger kind -> the object kinds an object of that sha is stored as. */
const KINDS: Record<LedgerKind, ObjKind[]> = { segment: ['maps'], page: ['idx'], block: ['blocks', 'recipes'], pack: ['packs'] };

/**
 * One incremental run over an org. `state` is changed in place: on a throw
 * the caller drops it and keeps the last saved one.
 */
export async function sweepIncremental(io: IncrementalIO, state: IncState, opts: { now: number; trashMs: number; dryRun?: boolean }): Promise<IncWork> {
  const { now } = opts;
  if (RECORD_SETTLE_MS * 2 > opts.trashMs) throw new Error('incremental sweep: the trash window must be at least twice RECORD_SETTLE_MS');
  const added: LedgerRoot[] = [];
  const removed: string[] = [];
  const seenVols = new Set<string>();
  for await (const page of io.volumes()) {
    for (const v of page) {
      seenVols.add(v.id);
      const have = state.vols.get(v.id) ?? new Set<string>();
      const now_ = new Set<string>();
      for (const r of await io.roots(v)) {
        const key = rootId(r);
        now_.add(key);
        if (have.has(key)) continue;
        const parsed: ParsedRoot | null = await io.readRoot(r);
        if (!parsed) throw new Error(`incremental sweep: root ${r.imageKey} is missing`);
        const root = { key, segments: parsed.segments.map((s) => s ?? null), pages: parsed.pages };
        added.push(root);
        state.roots.set(key, { ...root, volumeId: v.id });
        // A chunked volume's root waits for its commit's record. A root that
        // is no commit (a derived sub_path image) has no record to wait for:
        // its volume is walked whole once it settles.
        if (v.chunked && !NO_WRITE_KINDS.has(r.kind ?? '')) {
          const at = Number.isFinite(r.createdAtMs) ? Math.min(r.createdAtMs!, now) : now;
          state.pending.set(r.commitId ?? `root:${key}`, { volumeId: v.id, dueMs: at + RECORD_SETTLE_MS });
        }
      }
      for (const key of have) if (!now_.has(key)) { removed.push(key); state.roots.delete(key); }
      state.vols.set(v.id, now_);
    }
  }
  // A volume no longer listed (purged): its roots go.
  for (const [id, keys] of state.vols) {
    if (seenVols.has(id)) continue;
    for (const key of keys) { removed.push(key); state.roots.delete(key); }
    state.vols.delete(id);
  }

  // The records that are due: their recipes are final.
  const due = [...state.pending].filter(([, p]) => p.dueMs <= now).map(([c]) => c);
  const asked = due.filter((c) => !c.startsWith('root:'));
  const records = asked.length ? await io.recipeWrites(asked) : new Map<string, string[] | null>();
  const rewritten: string[] = [];
  const fallback = new Set<string>();
  let recordsApplied = 0;
  for (const c of due) {
    const p = state.pending.get(c)!;
    state.pending.delete(c);
    const rec = records.get(c);
    if (rec === undefined || rec === null) { fallback.add(p.volumeId); continue; }
    recordsApplied++;
    rewritten.push(...rec);
  }
  // The fallback: every block the volume's roots reach (the roots added in
  // this run are counted with fresh recipe reads already, so they are left
  // out only when they are the volume's only roots).
  let fallbackBlocks = 0;
  for (const id of fallback) {
    const seen = new Set<string>();
    for (const key of state.vols.get(id) ?? []) {
      const r = state.roots.get(key);
      for (const s of r?.segments ?? []) {
        if (!s || seen.has(s)) continue;
        seen.add(s);
        for (const b of await ledgerIO(io).segmentBlocks(s)) { rewritten.push(b); fallbackBlocks++; }
      }
    }
  }
  const work = await state.ledger.apply(added, removed, rewritten, now);

  // What reached zero long enough ago, through the full sweep's rules.
  const cutoff = now - opts.trashMs;
  const oldestIntentMs = await io.oldestIntentMs();
  const held = new Set(await io.held());
  const live = (sha: string) => held.has(sha) || (['segment', 'page', 'block', 'pack'] as LedgerKind[]).some((k) => state.ledger.count(k, sha) > 0);
  // Whatever is at zero now: the object's own age (below) is the rule, as
  // in the full sweep.
  const cands = state.ledger.candidates(now);
  let quarantined = 0, skippedRelive = 0;
  const gone: Array<{ kind: LedgerKind; sha: string }> = [];
  for (const c of cands) {
    if (live(c.sha)) continue;
    let left = false;
    for (const kind of KINDS[c.kind]) {
      const key = io.objKey(kind, c.sha);
      const st = await io.stat(key);
      if (!st) continue;
      if (!(Number.isFinite(st.mtimeMs) && st.mtimeMs < cutoff && (oldestIntentMs === null || st.mtimeMs < oldestIntentMs))) { left = true; continue; }
      if (opts.dryRun) { quarantined++; continue; }
      const tk = io.trashKey(kind, c.sha);
      await io.copy(key, tk);
      const again = await io.stat(key);
      if (again && again.mtimeMs !== st.mtimeMs) {
        // Claimed by a deduping writer since: withdraw the copy.
        await io.del(tk);
        skippedRelive++;
        left = true;
        continue;
      }
      if (again) await io.del(key);
      quarantined++;
    }
    // Forgotten once nothing of it is left to judge; an object too young
    // stays a candidate for a later run.
    if (!left) gone.push(c);
  }
  if (!opts.dryRun) state.ledger.forget(gone);
  return { ...work, recordsApplied, fallbacks: fallback.size, fallbackBlocks, candidates: cands.length, quarantined, skippedRelive };
}
