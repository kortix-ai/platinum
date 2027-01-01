// A big org's sweep in walks of a bounded spill (sweep.ts SPILL_BUDGET_BYTES)
// must decide exactly what one walk over every shard decides: the same bill
// (unique_bytes), the same objects quarantined, restored and deleted, the same
// census and dedup figure. Checked on a synthetic format 2 org with forks,
// snapshots, deleted volumes, packs shared across recipes and held metadata,
// against one walk with no budget, for budgets that need many walks, merged
// block spills, and a sweep stopped mid-walk or mid-pass and resumed.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHUNK_REC } from './format';
import { sweepSharded, SweepAbort, type SweepIO, type SweepOutcome, type SweepProgress, type SweepRoot, type SweepVolume } from './sweep';
import type { ObjKind } from './s3';

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 29, 3, 0, 0);
const TRASH_MS = 48 * H;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const okey = (kind: ObjKind, s: string) => `o/${kind}/${s.slice(0, 2)}/${s}`;
const tkey = (kind: ObjKind, s: string) => `o/trash/${kind}/${s}`;
const ALL_KINDS: ObjKind[] = ['blocks', 'maps', 'idx', 'recipes', 'packs'];

type Obj = { size: number; mtimeMs: number };
type Root = { key: string; segments: string[]; pages: string[] };
type Vol = SweepVolume & { roots: Root[] };
type World = {
  vols: Vol[];
  maps: Map<string, string[]>;
  /** block sha -> its recipe's packs (a block with none is stored whole). */
  recipes: Map<string, string[]>;
  store: Map<string, Obj>;
  held: string[];
};

/**
 * A seeded format 2 org. Every third volume forks an earlier one (its roots
 * name the source's segments, plus its own); each has 3 snapshots (roots);
 * every seventh is deleted; most blocks are recipes over a shared pool of
 * packs, the rest whole; some volumes are format 1. Garbage of every kind is
 * old (reclaimable) or young (kept); the trash holds live shas (restored) and
 * dead ones old and young.
 */
function world(seed: number, nVols: number, blocksPerSeg: number): World {
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
  const store = new Map<string, Obj>();
  const maps = new Map<string, string[]>();
  const recipes = new Map<string, string[]>();
  const put = (kind: ObjKind, s: string, age: number) => store.set(okey(kind, s), { size: 1 + Math.floor(rnd() * 4096), mtimeMs: NOW - age });
  const packs = Array.from({ length: Math.max(8, nVols * 2) }, (_, i) => sha(`pack-${seed}-${i}`));
  for (const p of packs) put('packs', p, 100 * H);
  const vols: Vol[] = [];
  const reached: string[] = [];
  for (let v = 0; v < nVols; v++) {
    const id = `vol${String(v).padStart(3, '0')}`;
    const chunked = v % 4 !== 3;
    const deleted = v % 7 === 6;
    const vol: Vol = { id, ageKey: `2026-01-01T00:${String(v).padStart(2, '0')}:00.000Z|${id}`, deleted, chunked, roots: [] };
    const src = v % 3 === 2 ? vols[v - 2] : undefined;
    for (let c = 0; c < 3; c++) {
      const segs: string[] = [];
      // A fork's snapshots name its source's latest segments: it shares every block of them.
      if (src) segs.push(...src.roots[src.roots.length - 1]!.segments);
      const seg = sha(`seg-${seed}-${v}-${c}`);
      const blocks: string[] = [];
      for (let b = 0; b < blocksPerSeg; b++) {
        // A snapshot keeps most of the one before it; some blocks come from other volumes.
        const prev = c > 0 ? maps.get(sha(`seg-${seed}-${v}-${c - 1}`))![b] : undefined;
        const r = rnd();
        const blk = prev && r < 0.6 ? prev : reached.length && r < 0.75 ? reached[Math.floor(rnd() * reached.length)]! : sha(`blk-${seed}-${v}-${c}-${b}`);
        blocks.push(blk);
        reached.push(blk);
        if (chunked && !recipes.has(blk) && !store.has(okey('blocks', blk)) && rnd() < 0.8) {
          recipes.set(blk, [packs[Math.floor(rnd() * packs.length)]!, packs[Math.floor(rnd() * packs.length)]!]);
          put('recipes', blk, 100 * H);
        } else if (!recipes.has(blk)) put('blocks', blk, rnd() < 0.5 ? 100 * H : H);
      }
      maps.set(seg, blocks);
      put('maps', seg, 100 * H);
      segs.push(seg);
      const page = sha(`idx-${seed}-${v}-${c}`);
      put('idx', page, 100 * H);
      vol.roots.push({ key: `root-${id}-${c}`, segments: segs, pages: [page] });
    }
    if (chunked && !deleted) vol.head = { commitId: `root-${id}-2`, logicalBytes: 1_000_000 + v, fork: !!src };
    if (!deleted) vol.logicalBytes = 5_000_000 + v;
    vols.push(vol);
  }
  // Garbage: old (reclaimable) and young, of every kind.
  for (let i = 0; i < nVols * blocksPerSeg; i++) {
    const kind = ALL_KINDS[i % ALL_KINDS.length]!;
    put(kind, sha(`stray-${seed}-${i}`), i % 3 === 0 ? H : 100 * H);
  }
  // Trash: live shas (restored), old dead (deleted), young dead (kept).
  for (const s of reached.filter((_, i) => i % 13 === 0)) {
    const kind: ObjKind = recipes.has(s) ? 'recipes' : 'blocks';
    store.set(tkey(kind, s), { size: 10, mtimeMs: NOW - 100 * H });
  }
  for (let i = 0; i < nVols * 3; i++) store.set(tkey(ALL_KINDS[i % ALL_KINDS.length]!, sha(`trash-${seed}-${i}`)), { size: 10, mtimeMs: NOW - (i % 2 ? 100 : 10) * H });
  const held = Array.from({ length: 5 }, (_, i) => sha(`held-${seed}-${i}`));
  for (const s of held) put('blocks', s, 100 * H);
  return { vols, maps, recipes, store, held };
}

const clone = (w: World): World => ({ ...w, store: new Map([...w.store].map(([k, v]) => [k, { ...v }])) });
const snapshot = (w: World) => [...w.store].map(([k, o]) => `${k} ${o.size} ${o.mtimeMs}`).sort();

type Faults = { failAfterLists?: number; failAfterRecipeReads?: number };

function fakeIO(w: World, progress: { p: SweepProgress | null }, faults: Faults = {}): SweepIO {
  let lists = 0;
  let recipeReads = 0;
  const reach = new Map<string, Buffer>();
  const heads = new Map<string, Buffer>();
  const list = async function* (prefix: string) {
    if (faults.failAfterLists !== undefined && ++lists > faults.failAfterLists) throw new Error('list page 503');
    for (const k of [...w.store.keys()].filter((k) => k.startsWith(prefix)).sort()) {
      const o = w.store.get(k);
      if (o) yield { key: k, size: o.size, mtimeMs: o.mtimeMs };
    }
  };
  // A chunk per pack the recipe names: raw 4096, stored 1000.
  const chunkTable = (packs: string[]) => {
    const b = Buffer.alloc(packs.length * CHUNK_REC);
    packs.forEach((p, i) => { b.writeUInt32LE(4096, i * CHUNK_REC); b.writeUInt32LE(1000, i * CHUNK_REC + 4); b.write(p, i * CHUNK_REC + 8, 32, 'hex'); });
    return b;
  };
  return {
    async *volumes() { for (let i = 0; i < w.vols.length; i += 4) yield w.vols.slice(i, i + 4); },
    async roots(v) { return (v as Vol).roots.map((r) => ({ imageKey: r.key, indexKey: r.key, commitId: r.key })) as SweepRoot[]; },
    async readRoot(r) {
      const root = w.vols.flatMap((v) => v.roots).find((x) => x.key === r.imageKey);
      return root ? { segments: root.segments, pages: root.pages } : null;
    },
    async readMap(s) { return w.maps.get(s) ?? null; },
    async readRecipe(s) {
      if (faults.failAfterRecipeReads !== undefined && ++recipeReads > faults.failAfterRecipeReads) throw new Error('recipe read 503');
      const packs = w.recipes.get(s);
      if (!packs) return null;
      return { packs: Buffer.concat(packs.map((p) => Buffer.from(p, 'hex'))), chunks: () => chunkTable(packs) };
    },
    async chunked() { return true; },
    async held() { return w.held; },
    async oldestIntentMs() { return null; },
    listObjects: (kind, shard) => list(`o/${kind}/${shard}`),
    listTrash: (kind, shard) => list(`o/trash/${kind}/${shard}`),
    objKey: okey,
    trashKey: tkey,
    async stat(k) { const o = w.store.get(k); return o ? { mtimeMs: o.mtimeMs } : null; },
    async copy(src, dst) { const o = w.store.get(src); if (o) w.store.set(dst, { ...o, mtimeMs: NOW }); },
    async del(k) { w.store.delete(k); },
    async loadProgress() { return progress.p; },
    async saveProgress(p) { progress.p = structuredClone(p); },
    async loadReach(v, dst) { const b = reach.get(v.id); if (!b) return false; await Bun.write(dst, b); return true; },
    async saveReach(v, src) { reach.set(v.id, Buffer.from(await Bun.file(src).arrayBuffer())); },
    async loadHead(v, dst) { const b = heads.get(v.id); if (!b) return false; await Bun.write(dst, b); return true; },
    async saveHead(v, src) { heads.set(v.id, Buffer.from(await Bun.file(src).arrayBuffer())); },
  };
}

const base = { now: NOW, trashMs: TRASH_MS, parallel: 4 };
/** What a run decided: bill, census and dedup figure, and the objects it moved. */
const decided = (o: SweepOutcome) => ({
  bill: new Map([...o.bill!].filter(([, b]) => b > 0).sort()),
  census: o.census,
  heads: o.heads,
  quarantined: o.quarantined, skippedRelive: o.skippedRelive, trashDeleted: o.trashDeleted, trashRestored: o.trashRestored, live: o.live, listed: o.listed,
});

/** The reference: one walk over every shard, nothing merged (the sweep before budgets). */
async function reference(w: World) {
  const got = clone(w);
  const out = await sweepSharded(fakeIO(got, { p: null }), { ...base, shards: 256, spillBudget: Infinity, compactBytes: Infinity });
  expect(out.walks).toBe(1);
  expect(out.complete).toBe(true);
  return { out, store: snapshot(got) };
}

describe('a bounded spill decides what one walk decides', () => {
  const W = world(11, 24, 40);
  let ref: Awaited<ReturnType<typeof reference>>;

  test('the dataset exercises every rule', async () => {
    ref = await reference(W);
    expect(ref.out.quarantined).toBeGreaterThan(0);
    expect(ref.out.trashRestored).toBeGreaterThan(0);
    expect(ref.out.trashDeleted).toBeGreaterThan(0);
    expect(ref.out.recipeReads).toBeGreaterThan(0);
    expect(ref.out.heads?.all.volumes).toBeGreaterThan(0);
    // Packs are billed: shared packs are owned by the oldest volume reaching any block naming them.
    expect(ref.out.census?.kinds.packs?.billed).toBeGreaterThan(0);
    expect(ref.out.bill!.size).toBeGreaterThan(5);
  }, 60_000);

  for (const c of [
    { name: 'a budget a few shards fit, measured as it walks', opts: { spillBudget: 4_000 } },
    { name: 'a one-byte budget: a walk per shard', opts: { spillBudget: 1 } },
    { name: '16 shards, a tiny budget, passes of one shard', opts: { shards: 16, spillBudget: 2_000, passBytes: 1 } },
    { name: 'merged block spills (tiny merge threshold) and passes of a few hundred bytes', opts: { spillBudget: 50_000, compactBytes: 36 * 4, passBytes: 400 } },
  ]) {
    test(c.name, async () => {
      ref ??= await reference(W);
      const got = clone(W);
      const out = await sweepSharded(fakeIO(got, { p: null }), { ...base, shards: 256, ...c.opts });
      expect(out.complete).toBe(true);
      expect(out.walks).toBeGreaterThan(1);
      expect(decided(out)).toEqual(decided(ref.out));
      expect(snapshot(got)).toEqual(ref.store);
    }, 120_000);
  }

  test('merging the block spills keeps it to one record per block', async () => {
    ref ??= await reference(W);
    const got = clone(W);
    const out = await sweepSharded(fakeIO(got, { p: null }), { ...base, shards: 256, spillBudget: Infinity, compactBytes: 36 * 2 });
    expect(decided(out)).toEqual(decided(ref.out));
    expect(snapshot(got)).toEqual(ref.store);
    // The reference's block spill holds a record per (volume, block); merged, fewer (what the last flush
    // added after the last merge is still to merge).
    expect(out.blockSpillBytes).toBeLessThan(ref.out.blockSpillBytes * 0.7);
  }, 60_000);

  test('a walk sized from the last measure: the second call starts with groups that fit', async () => {
    ref ??= await reference(W);
    const got = clone(W);
    const progress: { p: SweepProgress | null } = { p: null };
    // A first call that stops after its first pass leaves the measure in its progress.
    const a = await sweepSharded(fakeIO(got, progress), { ...base, shards: 256, spillBudget: 3_000, sliceMs: 0 });
    expect(a.complete).toBe(false);
    expect(progress.p!.spillPerShard).toBeGreaterThan(0);
    const b = await sweepSharded(fakeIO(got, progress), { ...base, shards: 256, spillBudget: 3_000 });
    expect(b.complete).toBe(true);
    expect(b.resumed).toBe(true);
    // Every walk's group was sized to fit: none past the budget by more than a shard.
    expect(b.peakSpillBytes).toBeLessThan(3_000 + 2 * progress.p!.spillPerShard!);
    expect(decided(b)).toEqual(decided(ref.out));
    expect(snapshot(got)).toEqual(ref.store);
  }, 120_000);

  for (const c of [
    { name: 'a list that fails mid-pass', fault: (): Faults => ({ failAfterLists: 400 }) },
    // Recipes are read again by every walk: this fails in the middle of the fourth.
    { name: 'a recipe read that fails mid-walk', fault: (): Faults => ({ failAfterRecipeReads: ref.out.recipeReads * 3 + 7 }) },
  ]) {
    test(`stopped by ${c.name} and resumed, it decides the same`, async () => {
      ref ??= await reference(W);
      const got = clone(W);
      const progress: { p: SweepProgress | null } = { p: null };
      const opts = { ...base, shards: 256, spillBudget: 2_000 };
      await expect(sweepSharded(fakeIO(got, progress, c.fault()), opts)).rejects.toThrow();
      // Some shards finished and were kept; the bill is not published.
      const doneBefore = progress.p!.done.length;
      expect(doneBefore).toBeGreaterThan(0);
      expect(doneBefore).toBeLessThan(256);
      const out = await sweepSharded(fakeIO(got, progress), opts);
      expect(out.resumed).toBe(true);
      expect(out.complete).toBe(true);
      // The same bill, dedup figure and objects. What the stopped pass had moved to the trash before it
      // stopped is not listed again, so the counts of the resumed run (as before budgets) are not the reference's.
      const [a, b] = [decided(out), decided(ref.out)];
      expect(a.bill).toEqual(b.bill);
      expect(a.heads).toEqual(b.heads);
      expect(a.census!.billed).toBe(b.census!.billed);
      for (const k of Object.keys(b.census!.kinds) as ObjKind[]) expect(a.census!.kinds[k]!.billed).toBe(b.census!.kinds[k]!.billed);
      expect(snapshot(got)).toEqual(ref.store);
    }, 120_000);
  }

  test('sliced to one pass a call, it gets there and decides the same', async () => {
    ref ??= await reference(W);
    const got = clone(W);
    const progress: { p: SweepProgress | null } = { p: null };
    let out: SweepOutcome | null = null;
    let calls = 0;
    while (!out?.complete) {
      out = await sweepSharded(fakeIO(got, progress), { ...base, shards: 16, spillBudget: 3_000, sliceMs: 0 });
      expect(++calls).toBeLessThan(40);
    }
    expect(calls).toBeGreaterThan(1);
    expect(decided(out)).toEqual(decided(ref.out));
    expect(snapshot(got)).toEqual(ref.store);
  }, 120_000);
});

describe('an org that cannot finish says where', () => {
  test('a disk floor hit in a later walk names the walk and the scratch, keeps the walks before it, and deletes nothing after', async () => {
    const W = world(5, 16, 30);
    const got = clone(W);
    const progress: { p: SweepProgress | null } = { p: null };
    const dir = await mkdtemp(join(tmpdir(), 'bounded-spill-'));
    const GiB = 2 ** 30;
    let opened = 0;
    // Spill.open reads the free space once a walk: the third walk's opens under the floor.
    const err = await sweepSharded(fakeIO(got, progress), {
      ...base, shards: 16, spillBudget: 1, tmpDir: dir,
      spillDisk: { minFreeBytes: 4 * GiB, checkBytes: 2 ** 40, freeBytes: async () => (++opened > 4 ? GiB : 13 * GiB) },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(SweepAbort);
    expect(err.message).toMatch(/^walk \d+ \(shards [0-9a-f]\.\.[0-9a-f], \d+ of \d+ left; \d+\/16 done\), spill [\d.]+ GiB of a [\d.]+ GiB budget, chunked blocks [\d.]+ GiB: spill stopped at the disk floor/);
    expect(progress.p!.done.length).toBeGreaterThan(0);
    expect(await readdir(dir)).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  }, 60_000);
});
