// Format 2 in the block sweep (vol/sweep.ts): a chunked volume's blocks are
// recipes whose packs it reaches too, resolved from a listing every run (a
// recipe may be stored again with other packs), and packs the sweep deletes
// leave the chunk catalog. sweepChunkedReach.test.ts holds the rest.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { recipePacksRaw } from './format';
import { CHUNK_REC } from './format';
import { HeadChunks, sweepSharded, type SweepIO, type SweepProgress, type SweepRoot, type SweepVolume } from './sweep';
import type { ObjKind } from './s3';

const H = 3_600_000;
const NOW = Date.UTC(2026, 9, 18, 12, 0, 0);
const TRASH_MS = 48 * H;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const okey = (kind: ObjKind, s: string) => `o/${kind}/${s.slice(0, 2)}/${s}`;
const tkey = (kind: ObjKind, s: string) => `o/trash/${kind}/${s}`;

type Obj = { size: number; mtimeMs: number };
type World = {
  vols: Array<SweepVolume & { segs: string[]; pages: string[] }>;
  maps: Map<string, string[]>;
  recipes: Map<string, string[]>; // block sha -> its recipe's packs
  store: Map<string, Obj>;
  chunkedOrg: boolean;
};

function fakeIO(w: World, seen: { recipeReads: string[]; forgotten: string[]; saved: string[] }): SweepIO {
  const list = async function* (prefix: string) {
    for (const k of [...w.store.keys()].filter((k) => k.startsWith(prefix)).sort()) {
      const o = w.store.get(k);
      if (o) yield { key: k, size: o.size, mtimeMs: o.mtimeMs };
    }
  };
  const progress: { p: SweepProgress | null } = { p: null };
  const reach = new Map<string, Buffer>();
  return {
    async *volumes() { yield w.vols; },
    async roots(v) {
      return [{ imageKey: `root-${v.id}`, indexKey: `root-${v.id}`, commitId: `vc_${v.id}` }] as SweepRoot[];
    },
    async readRoot(r) {
      const v = w.vols.find((x) => `root-${x.id}` === r.imageKey)!;
      return { segments: v.segs, pages: v.pages };
    },
    async readMap(s) { return w.maps.get(s) ?? null; },
    async readRecipe(s) {
      seen.recipeReads.push(s);
      const packs = w.recipes.get(s);
      return packs ? Buffer.concat(packs.map((p) => Buffer.from(p, 'hex'))) : null;
    },
    async chunked() { return w.chunkedOrg; },
    async forgetPacks(shas) { seen.forgotten.push(...shas); },
    async held() { return []; },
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
    async loadReach(v, dst) {
      const b = reach.get(v.id);
      if (!b) return false;
      await Bun.write(dst, b);
      return true;
    },
    async saveReach(v, src) { seen.saved.push(v.id); reach.set(v.id, Buffer.from(await Bun.file(src).arrayBuffer())); },
  };
}

/**
 * Volume A is format 2: blocks b1, b2 are recipes (packs p1+p2, p2), b3 a
 * whole block. Volume B is format 1: block b4. Strays: an old pack and an old
 * recipe nothing names (reclaimed), a young pack (kept), an old pack in trash
 * (deleted, and dropped from the catalog).
 */
function world(chunkedOrg = true): World {
  const [b1, b2, b3, b4] = ['b1', 'b2', 'b3', 'b4'].map(sha);
  const [p1, p2, p7, p8, p9] = ['p1', 'p2', 'p7', 'p8', 'p9'].map(sha);
  const r9 = sha('r9');
  const segA = sha('segA'), segB = sha('segB');
  const store = new Map<string, Obj>();
  const old = { size: 1000, mtimeMs: NOW - 100 * H };
  for (const b of [b3, b4]) store.set(okey('blocks', b), { ...old });
  for (const r of [b1, b2, r9]) store.set(okey('recipes', r), { size: 300, mtimeMs: NOW - 100 * H });
  for (const p of [p1, p2, p9]) store.set(okey('packs', p), { size: 8000, mtimeMs: NOW - 100 * H });
  store.set(okey('packs', p8), { size: 8000, mtimeMs: NOW - H });
  store.set(tkey('packs', p7), { size: 8000, mtimeMs: NOW - 100 * H });
  for (const s of [segA, segB]) store.set(okey('maps', s), { ...old });
  return {
    vols: [
      { id: 'volA', ageKey: '1|volA', deleted: false, chunked: true, segs: [segA], pages: [] },
      { id: 'volB', ageKey: '2|volB', deleted: false, segs: [segB], pages: [] },
    ],
    maps: new Map([[segA, [b1, b2, b3]], [segB, [b4]]]),
    recipes: new Map([[b1, [p1, p2]], [b2, [p2]]]),
    store,
    chunkedOrg,
  };
}

const has = (w: World, kind: ObjKind, s: string) => w.store.has(okey(kind, s));

describe('the sweep and format 2', () => {
  test('a chunked volume keeps its recipes and their packs; strays go', async () => {
    const w = world();
    const seen = { recipeReads: [] as string[], forgotten: [] as string[], saved: [] as string[] };
    const out = await sweepSharded(fakeIO(w, seen), { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, parallel: 4 });
    expect(out.complete).toBe(true);
    for (const b of ['b1', 'b2']) expect(has(w, 'recipes', sha(b))).toBe(true);
    for (const p of ['p1', 'p2']) expect(has(w, 'packs', sha(p))).toBe(true);
    for (const b of ['b3', 'b4']) expect(has(w, 'blocks', sha(b))).toBe(true);
    // The old stray pack and recipe are quarantined; the young pack stays.
    expect(has(w, 'packs', sha('p9'))).toBe(false);
    expect(w.store.has(tkey('packs', sha('p9')))).toBe(true);
    expect(has(w, 'recipes', sha('r9'))).toBe(false);
    expect(has(w, 'packs', sha('p8'))).toBe(true);
    // The old dead pack in trash is deleted and leaves the catalog, and the
    // stray pack quarantined leaves it too.
    expect(w.store.has(tkey('packs', sha('p7')))).toBe(false);
    expect(new Set(seen.forgotten)).toEqual(new Set([sha('p7'), sha('p9')]));
    // Recipes are read for the chunked volume's listed recipes only: b3 is
    // stored whole and costs no read.
    expect(new Set(seen.recipeReads)).toEqual(new Set([sha('b1'), sha('b2')]));
    expect(out.recipeReads).toBe(2);
    // The packs are billed to the volume that reaches them.
    expect(out.bill!.get('volA')).toBe(2 * 300 + 2 * 8000 + 1000 + 1000);
  });

  // The catalog drops a pack's rows when the sweep quarantines it, not a
  // trash window and a run later when the trash is emptied: no retained
  // recipe names it, and a writer the catalog sends to it copies the whole
  // pack back from the trash (on prod 2026-11-05, 1.9% of the catalog's rows
  // named a pack in the trash). A pack a writer claims while it is listed is
  // not quarantined and keeps its rows; a dry run forgets nothing.
  test('a pack leaves the catalog when it is quarantined; one a writer claimed meanwhile keeps its rows', async () => {
    const w = world();
    // p6 is old and named by nothing, as p9 is, but a writer claims it (its
    // LastModified moves) between the listing and the quarantine's re-stat.
    const p6 = sha('p6');
    w.store.set(okey('packs', p6), { size: 8000, mtimeMs: NOW - 100 * H });
    const seen = { recipeReads: [] as string[], forgotten: [] as string[], saved: [] as string[] };
    const io = fakeIO(w, seen);
    const before = [...w.store.keys()].sort();
    await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, parallel: 4, dryRun: true });
    expect(seen.forgotten).toEqual([]);
    expect([...w.store.keys()].sort()).toEqual(before);

    const copy = io.copy.bind(io);
    io.copy = async (src, dst) => {
      await copy(src, dst);
      if (src === okey('packs', p6)) w.store.set(src, { size: 8000, mtimeMs: NOW });
    };
    await io.saveProgress(null as unknown as SweepProgress);
    const out = await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, parallel: 4 });
    expect(out.complete).toBe(true);
    expect(out.skippedRelive).toBe(1);
    expect(has(w, 'packs', p6)).toBe(true);
    expect(w.store.has(tkey('packs', p6))).toBe(false);
    expect(has(w, 'packs', sha('p9'))).toBe(false);
    expect(w.store.has(tkey('packs', sha('p9')))).toBe(true);
    // p9 in the trash, p7 out of it: both forgotten in this run. p6
    // (claimed), p8 (young) and p1, p2 (named) keep their rows.
    expect(new Set(seen.forgotten)).toEqual(new Set([sha('p7'), sha('p9')]));
  });

  test('a recipe stored again with other packs is followed, though the volume\'s reach is recorded', async () => {
    const w = world();
    const seen = { recipeReads: [] as string[], forgotten: [] as string[], saved: [] as string[] };
    const io = fakeIO(w, seen);
    await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 });
    // Both volumes' reach is recorded (the chunked one's without packs).
    expect(seen.saved.sort()).toEqual(['volA', 'volB']);
    // A later commit of the same block b1 stored its recipe again over
    // packs p5 (fresh) and p3 (old, claimed long ago by its first writer).
    const p5 = sha('p5'), p3 = sha('p3');
    w.recipes.set(sha('b1'), [p5, p3]);
    w.store.set(okey('packs', p5), { size: 8000, mtimeMs: NOW + 50 * H });
    w.store.set(okey('packs', p3), { size: 8000, mtimeMs: NOW - 100 * H });
    seen.recipeReads.length = 0;
    // The next day's run: the caller dropped the finished run's progress once it was billed (gc.ts).
    await io.saveProgress(null as unknown as SweepProgress);
    await sweepSharded(io, { now: NOW + 51 * H, trashMs: TRASH_MS, shards: 16, parallel: 4 });
    expect(seen.recipeReads).toContain(sha('b1'));
    expect(has(w, 'packs', p5)).toBe(true);
    expect(has(w, 'packs', p3)).toBe(true);
    // p1 is named by nothing now (b2 keeps p2): it is reclaimed.
    expect(has(w, 'packs', sha('p1'))).toBe(false);
    expect(has(w, 'packs', sha('p2'))).toBe(true);
  });

  // A commit acknowledged before its chunk write: the head's map names block
  // b5, whose recipe is not stored yet (the control plane holds b5 pending).
  // A run in that window reclaims nothing b5 needs, and the claim the write
  // makes of a pack the sweep already quarantined (the base commit that held
  // p1 had expired) restores it, so the next run, which lists the recipe,
  // keeps it.
  test('a sweep between the ack and the recipe never costs the late recipe a pack', async () => {
    const w = world();
    const b5 = sha('b5'), p10 = sha('p10');
    w.maps.set(sha('segA'), [sha('b1'), sha('b2'), sha('b3'), b5]);
    // The base commit's recipes are gone from reach: p1 is named by nothing.
    w.recipes.delete(sha('b1'));
    w.store.delete(okey('recipes', sha('b1')));
    const seen = { recipeReads: [] as string[], forgotten: [] as string[], saved: [] as string[] };
    const io = fakeIO(w, seen);
    io.held = async () => new Set([b5]);
    await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, parallel: 4 });
    // Pending b5 has no recipe and no block object to lose; p1 is quarantined.
    expect(has(w, 'packs', sha('p1'))).toBe(false);
    expect(w.store.has(tkey('packs', sha('p1')))).toBe(true);
    // The write: its claim restores p1 from trash (fresh mtime), it stores
    // p10, and only then its recipe for b5.
    const trashed = w.store.get(tkey('packs', sha('p1')))!;
    w.store.set(okey('packs', sha('p1')), { ...trashed, mtimeMs: NOW + 1 * H });
    w.store.set(okey('packs', p10), { size: 8000, mtimeMs: NOW + 1 * H });
    w.recipes.set(b5, [sha('p1'), p10]);
    w.store.set(okey('recipes', b5), { size: 300, mtimeMs: NOW + 1 * H });
    await io.saveProgress(null as unknown as SweepProgress);
    io.held = async () => new Set();
    await sweepSharded(io, { now: NOW + 26 * H, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, parallel: 4 });
    expect(has(w, 'packs', sha('p1'))).toBe(true);
    expect(has(w, 'packs', p10)).toBe(true);
    expect(has(w, 'recipes', b5)).toBe(true);
  });

  test('an org that never had a format 2 volume lists no recipes or packs', async () => {
    const w = world(false);
    w.vols[0]!.chunked = false;
    const seen = { recipeReads: [] as string[], forgotten: [] as string[], saved: [] as string[] };
    await sweepSharded(fakeIO(w, seen), { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 });
    expect(seen.recipeReads).toEqual([]);
    // Untouched: the sweep did not look.
    expect(has(w, 'packs', sha('p9'))).toBe(true);
    expect(w.store.has(tkey('packs', sha('p7')))).toBe(true);
  });

  test.each(['error', 'listed-but-missing'])('a recipe read %s aborts the sweep before it deletes anything', async (failure) => {
    const w = world();
    const before = [...w.store.keys()].sort();
    const seen = { recipeReads: [] as string[], forgotten: [] as string[], saved: [] as string[] };
    const io = fakeIO(w, seen);
    io.readRecipe = async () => { if (failure === 'error') throw new Error('GET 503'); return null; };
    await expect(sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 })).rejects.toThrow(failure === 'error' ? 'GET 503' : 'listed recipe');
    expect([...w.store.keys()].sort()).toEqual(before);
  });
});

describe('recipePacksRaw', () => {
  test('reads the pack table of a recipe as volimg encodes it', () => {
    const packs = [sha('pa'), sha('pb')];
    const b = Buffer.alloc(12 + 32 * 2 + 4 + 4);
    b.write('PTVR', 0, 'latin1');
    b.writeUInt16LE(1, 4);
    b.writeUInt16LE(0, 6);
    b.writeUInt32LE(2, 8);
    Buffer.from(packs[0]!, 'hex').copy(b, 12);
    Buffer.from(packs[1]!, 'hex').copy(b, 44);
    // nChunks = 0, nSpans = 0 follow.
    const got = recipePacksRaw(b);
    expect(got.toString('hex')).toBe(packs.join(''));
  });

  test('refuses what is not a recipe', () => {
    expect(() => recipePacksRaw(Buffer.from('PTVM....'))).toThrow();
    const b = Buffer.alloc(12);
    b.write('PTVR', 0, 'latin1');
    b.writeUInt16LE(1, 4);
    b.writeUInt32LE(5, 8); // five packs, none there
    expect(() => recipePacksRaw(b)).toThrow('truncated');
  });
});

describe('the dedup figure never changes or stops the sweep', () => {
  const keys = (w: World) => [...w.store.keys()].sort();
  const run = async (faults: { chunks?: boolean; segment?: boolean } | null) => {
    const w = world();
    if (faults) w.vols[0]!.head = { commitId: 'vc_volA', logicalBytes: 3 << 20, fork: false };
    const seen = { recipeReads: [] as string[], forgotten: [] as string[], saved: [] as string[] };
    const io = fakeIO(w, seen);
    const readRecipe = io.readRecipe!;
    // A chunk table that will not parse: only the figure asks for it.
    io.readRecipe = async (s) => {
      const packs = await readRecipe(s) as Uint8Array | null;
      return packs && { packs, chunks: () => { if (faults?.chunks) throw new Error('recipe: truncated'); return Buffer.alloc(0); } };
    };
    // A segment that fails after the walk read it: only the head's read sees it.
    const readMap = io.readMap.bind(io);
    let reads = 0;
    io.readMap = async (s) => { if (faults?.segment && s === sha('segA') && reads++ > 0) throw new Error('torn'); return readMap(s); };
    const out = await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, parallel: 4, mapCacheShas: 0 });
    return { w, out };
  };

  test('a corrupt chunk table or segment in the figure\'s path: the same live set, deletes and bill', async () => {
    const base = await run(null);
    expect(base.out.heads!.own.volumes).toBe(0);
    for (const faults of [{ chunks: true }, { segment: true }, { chunks: true, segment: true }]) {
      const got = await run(faults);
      expect(got.out.complete).toBe(true);
      expect(keys(got.w)).toEqual(keys(base.w));
      expect(got.out.bill).toEqual(base.out.bill);
      expect(got.out.quarantined).toBe(base.out.quarantined);
      if (faults.segment) expect(got.out.heads!.own.volumes).toBe(0); // left out, not failed
      else expect(got.out.heads!.own).toEqual({ volumes: 1, logical: 3 << 20, raw: 3 << 20, stored: 3 << 20 }); // b1, b2 counted whole, b3 whole
    }
  });
});

describe('the dedup figure\'s chunk count', () => {
  const recs = (from: number, n: number, own: boolean) => {
    const b = Buffer.alloc(n * CHUNK_REC);
    for (let i = 0; i < n; i++) {
      b.writeUInt32LE(8192 + ((from + i) % 31) * 8192, i * CHUNK_REC);
      b.writeUInt32LE(Math.floor((8192 + ((from + i) % 31) * 8192) / 3), i * CHUNK_REC + 4);
      Buffer.from(sha(`c${from + i}`), 'hex').copy(b, i * CHUNK_REC + 8);
    }
    return { b, own };
  };
  const exact = (from: number, n: number) => { let t = 0; for (let i = 0; i < n; i++) t += 8192 + ((from + i) % 31) * 8192; return t; };
  const exactStored = (from: number, n: number) => { let t = 0; for (let i = 0; i < n; i++) t += Math.floor((8192 + ((from + i) % 31) * 8192) / 3); return t; };

  test('exact below the cap: each chunk once, owned when any non-fork head references it', () => {
    const h = new HeadChunks();
    h.add(recs(0, 1000, true).b, true);
    h.add(recs(500, 1000, false).b, false); // 500 shared, 500 only a fork's
    h.add(recs(0, 1000, true).b, true); // again: no change
    expect(h.level).toBe(0);
    expect(h.raw()).toEqual([exact(0, 1000), exact(0, 1500)]);
    // The stored share of each distinct chunk is counted once, like its raw bytes.
    expect(h.totals().stored).toEqual([exactStored(0, 1000), exactStored(0, 1500)]);
  });

  test('a chunk at the format maximum keeps its raw and stored bytes apart', () => {
    const h = new HeadChunks();
    const b = Buffer.alloc(CHUNK_REC);
    b.writeUInt32LE(4 << 20, 0);
    b.writeUInt32LE(4 << 20, 4); // stored share clamps under 2^22
    Buffer.from(sha('big'), 'hex').copy(b, 8);
    h.add(b, true);
    expect(h.totals().raw).toEqual([4 << 20, 4 << 20]);
    expect(h.totals().stored).toEqual([(1 << 22) - 1, (1 << 22) - 1]);
  });

  // 1.2 M records, each a sha256 built here: real CPU work (~2-5 s on a
  // loaded CI runner), so bun's default 5 s timed it out (PR #2707 run
  // 41894060187). The bound is generous; what is asserted is unchanged.
  test('past the cap, a hash sample within 1% of the exact bytes', () => {
    const h = new HeadChunks();
    const n = 1_200_000;
    for (let at = 0; at < n; at += 100_000) h.add(recs(at, 100_000, true).b, true);
    expect(h.level).toBeGreaterThan(0);
    const [own, all] = h.raw();
    expect(own).toBe(all);
    expect(Math.abs(all / exact(0, n) - 1)).toBeLessThan(0.01);
  }, 60_000);
});

// Format 3: a locator (locs/<segsha>) lives exactly while its map segment is reached.
describe('the sweep and format 3 locators', () => {
  const seen = () => ({ recipeReads: [] as string[], forgotten: [] as string[], saved: [] as string[] });
  const opts = { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 };
  const segA = sha('segA'), segB = sha('segB');
  const orphan = sha('segZ'); // a segment no root reaches

  test('a reached segment keeps its locator, and the locator is billed beside the segment', async () => {
    const base = world();
    const baseOut = await sweepSharded(fakeIO(base, seen()), opts);
    const w = world();
    w.store.set(okey('locs', segA), { size: 700, mtimeMs: NOW - 100 * H });
    const out = await sweepSharded(fakeIO(w, seen()), opts);
    expect(out.complete).toBe(true);
    expect(has(w, 'locs', segA)).toBe(true);
    expect(has(w, 'maps', segA)).toBe(true);
    // volA bills blocks + maps + locs + recipes + packs; the locator adds to the map's size, not replaces it.
    expect(out.bill!.get('volA')).toBe(baseOut.bill!.get('volA')! + 700);
    expect(out.bill!.get('volA')).toBe(1000 + 1000 + 700 + 2 * 300 + 2 * 8000) // b3 + map + locator + recipes + packs;
    expect(out.bill!.get('volB')).toBe(baseOut.bill!.get('volB')!);
  });

  test('an unreached old locator is quarantined and deleted a window later; a young one is kept', async () => {
    const w = world();
    w.store.set(okey('locs', orphan), { size: 700, mtimeMs: NOW - 100 * H });
    const young = sha('segY');
    w.store.set(okey('locs', young), { size: 700, mtimeMs: NOW - H });
    const io = fakeIO(w, seen());
    await sweepSharded(io, opts);
    expect(has(w, 'locs', orphan)).toBe(false);
    expect(w.store.has(tkey('locs', orphan))).toBe(true);
    expect(has(w, 'locs', young)).toBe(true);
    await io.saveProgress(null as unknown as SweepProgress);
    await sweepSharded(io, { ...opts, now: NOW + TRASH_MS + H });
    expect(w.store.has(tkey('locs', orphan))).toBe(false);
    expect(has(w, 'locs', orphan)).toBe(false);
  });

  test('a locator in trash whose segment is live again is restored', async () => {
    const w = world();
    w.store.set(tkey('locs', segA), { size: 700, mtimeMs: NOW - 100 * H });
    const out = await sweepSharded(fakeIO(w, seen()), opts);
    expect(out.complete).toBe(true);
    expect(has(w, 'locs', segA)).toBe(true);
    expect(w.store.has(tkey('locs', segA))).toBe(false);
  });

  test('an org with no format 2 or 3 volume never lists locators', async () => {
    const w = world(false);
    w.vols[0]!.chunked = false;
    w.store.set(okey('locs', orphan), { size: 700, mtimeMs: NOW - 100 * H });
    w.store.set(tkey('locs', sha('segT')), { size: 700, mtimeMs: NOW - 100 * H });
    await sweepSharded(fakeIO(w, seen()), opts);
    expect(has(w, 'locs', orphan)).toBe(true);
    expect(w.store.has(tkey('locs', sha('segT')))).toBe(true);
  });

  test('format 1 billing is exactly blocks + maps', async () => {
    const w = world(false);
    w.vols[0]!.chunked = false;
    w.maps.set(segA, [sha('b3')]);
    const out = await sweepSharded(fakeIO(w, seen()), opts);
    expect(out.bill!.get('volA')).toBe(1000 + 1000); // b3 + segA map
    expect(out.bill!.get('volB')).toBe(1000 + 1000); // b4 + segB map
  });
});
