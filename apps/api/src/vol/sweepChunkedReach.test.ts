// Format 2 in the block sweep with recorded reach: a chunked volume's record
// holds its immutable shas only, and its blocks are resolved to packs from a
// fresh listing of recipes/ and trash/recipes/ every call (vol/sweep.ts).
//
// `reference` is the sweep's semantics before records covered chunked
// volumes: every root walked, every chunked block's recipe read (the org's
// copy first, then the trash's) and its packs owned by the volume that reached
// it. Every test here holds the sweep to it, byte for byte: what is kept,
// quarantined, restored and deleted, and the bill.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { rootId, sweepSharded, type SweepIO, type SweepOutcome, type SweepProgress, type SweepRoot, type SweepVolume } from './sweep';
import type { ObjKind } from './s3';

const H = 3_600_000;
const T0 = Date.UTC(2026, 9, 18, 12, 0, 0);
const TRASH_MS = 48 * H;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
/** A sha whose leading byte is `lead` (two hex digits). */
function shaIn(lead: string, tag: string): string {
  for (let i = 0; ; i++) { const s = sha(`${tag}:${i}`); if (s.startsWith(lead)) return s; }
}
const okey = (kind: ObjKind, s: string) => `o/${kind}/${s.slice(0, 2)}/${s}`;
const tkey = (kind: ObjKind, s: string) => `o/trash/${kind}/${s}`;
const KINDS: ObjKind[] = ['blocks', 'maps', 'idx'];
const CHUNK_KINDS: ObjKind[] = ['recipes', 'packs'];

type Obj = { size: number; mtimeMs: number; packs?: string[] };
type Root = { id: string; segs: string[]; pages: string[] };
type Vol = SweepVolume & { roots: Root[] };
type World = {
  vols: Vol[];
  /** Segment contents (immutable); readable while maps/<seg> or its trash copy exists. */
  maps: Map<string, string[]>;
  store: Map<string, Obj>;
  held: string[];
  /** Has (or had) a format 2 volume. */
  chunkedOrg: boolean;
};
type Seen = { gets: string[]; lists: string[]; saved: string[] };

const clone = (w: World): World => ({
  vols: w.vols.map((v) => ({ ...v, roots: v.roots.map((r) => ({ ...r, segs: [...r.segs], pages: [...r.pages] })) })),
  maps: new Map(w.maps), store: new Map([...w.store].map(([k, o]) => [k, { ...o, packs: o.packs && [...o.packs] }])),
  held: [...w.held], chunkedOrg: w.chunkedOrg,
});

/**
 * The org as the sweep sees it. Reach records and progress live in the
 * closure, so one fake carries them from call to call like the bucket and
 * Postgres do. `hooks.afterRecipeList` runs once a resolve listing is taken.
 */
function fakeIO(w: World, seen: Seen, hooks: { afterRecipeList?: () => void; listFails?: boolean } = {}) {
  const list = async function* (prefix: string, kind: ObjKind, shard: string) {
    seen.lists.push(`${prefix}|${shard}`);
    if (hooks.listFails && kind === 'recipes' && shard.length === 1) throw new Error('LIST 503');
    const keys = [...w.store.keys()].filter((k) => k.startsWith(prefix)).sort();
    if (kind === 'recipes' && shard.length === 1 && hooks.afterRecipeList) { const h = hooks.afterRecipeList; hooks.afterRecipeList = undefined; h(); }
    for (const k of keys) {
      const o = w.store.get(k);
      if (o) yield { key: k, size: o.size, mtimeMs: o.mtimeMs };
    }
  };
  const progress: { p: SweepProgress | null } = { p: null };
  const reach = new Map<string, Buffer>();
  const io: SweepIO & { progress: typeof progress; reach: typeof reach } = {
    progress, reach,
    async *volumes() { yield w.vols.map(({ roots: _r, ...v }) => v); },
    async roots(v) {
      return w.vols.find((x) => x.id === v.id)!.roots.map((r): SweepRoot => ({ imageKey: `root-${r.id}`, indexKey: `root-${r.id}`, commitId: r.id, imageSha: sha(r.id) }));
    },
    async readRoot(r) {
      for (const v of w.vols) for (const x of v.roots) if (`root-${x.id}` === r.imageKey) return { segments: x.segs, pages: x.pages };
      return null;
    },
    async readMap(s) { return w.store.has(okey('maps', s)) || w.store.has(tkey('maps', s)) ? w.maps.get(s) ?? null : null; },
    async readRecipe(s) {
      seen.gets.push(s);
      const o = w.store.get(okey('recipes', s)) ?? w.store.get(tkey('recipes', s));
      return o?.packs ? Buffer.concat(o.packs.map((p) => Buffer.from(p, 'hex'))) : null;
    },
    async chunked() { return w.chunkedOrg; },
    async held() { return w.held; },
    async oldestIntentMs() { return null; },
    listObjects: (kind, shard) => list(`o/${kind}/${shard}`, kind, shard),
    listTrash: (kind, shard) => list(`o/trash/${kind}/${shard}`, kind, shard),
    objKey: okey,
    trashKey: tkey,
    async stat(k) { const o = w.store.get(k); return o ? { mtimeMs: o.mtimeMs } : null; },
    async copy(src, dst) { const o = w.store.get(src); if (o) w.store.set(dst, { ...o, mtimeMs: clock.now }); },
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
    async dropReach(v) { reach.delete(v.id); },
  };
  return io;
}
/** The fake's copy() stamps the run's wall clock, as the bucket would. */
const clock = { now: T0 };

/** The sweep before this change, as a model: what it keeps, moves and bills. */
function reference(w: World, now: number, trashMs: number): { store: Map<string, Obj>; bill: Map<string, number> } {
  const ages: string[] = w.vols.map((v) => (v.deleted ? '~' : '') + v.ageKey);
  const live = new Map<string, number>();
  const NONE = -1;
  const reachOne = (s: string, owner: number) => {
    const cur = live.get(s);
    if (cur === undefined || (owner !== NONE && (cur === NONE || ages[owner]! < ages[cur]!))) live.set(s, owner);
  };
  const recipeOf = (b: string) => (w.store.get(okey('recipes', b)) ?? w.store.get(tkey('recipes', b)))?.packs;
  w.vols.forEach((v, i) => {
    for (const r of v.roots) {
      for (const p of r.pages) reachOne(p, i);
      for (const s of r.segs) {
        reachOne(s, i);
        const blocks = w.store.has(okey('maps', s)) || w.store.has(tkey('maps', s)) ? w.maps.get(s) : undefined;
        if (!blocks) { if (!v.deleted) throw new Error(`model: live volume ${v.id} lost maps/${s}`); continue; }
        for (const b of blocks) {
          reachOne(b, i);
          if (v.chunked && w.chunkedOrg) for (const p of recipeOf(b) ?? []) reachOne(p, i);
        }
      }
    }
  });
  for (const h of w.held) reachOne(h, NONE);
  const kinds = w.chunkedOrg ? [...KINDS, ...CHUNK_KINDS] : KINDS;
  const store = new Map([...w.store].map(([k, o]) => [k, { ...o }]));
  // A sha's billed size is that of the last kind listed with it (the sweep
  // keeps one size per sha in a shard).
  const sizes = new Map<string, number>();
  const moved = new Set<string>();
  for (const kind of kinds) {
    for (const [k, o] of w.store) {
      if (!k.startsWith(`o/${kind}/`)) continue;
      const s = k.slice(k.lastIndexOf('/') + 1);
      const owner = live.get(s);
      sizes.set(s, o.size);
      if (owner === undefined && o.mtimeMs < now - trashMs) {
        store.set(tkey(kind, s), { ...o, mtimeMs: clock.now });
        store.delete(k);
        moved.add(tkey(kind, s));
      }
    }
    for (const [k, o] of w.store) {
      if (!k.startsWith(`o/trash/${kind}/`) || moved.has(k)) continue;
      const s = k.slice(k.lastIndexOf('/') + 1);
      if (live.has(s)) {
        if (!store.has(okey(kind, s))) store.set(okey(kind, s), { ...o, mtimeMs: clock.now });
        store.delete(k);
      } else if (o.mtimeMs < now - trashMs) store.delete(k);
    }
  }
  const bill = new Map<string, number>();
  for (const [s, size] of sizes) {
    const owner = live.get(s);
    if (owner !== undefined && owner !== NONE) bill.set(w.vols[owner]!.id, (bill.get(w.vols[owner]!.id) ?? 0) + size);
  }
  for (const [id, b] of bill) if (b <= 0) bill.delete(id);
  return { store, bill };
}

const norm = (m: Map<string, Obj>) => [...m].map(([k, o]) => `${k} ${o.size} ${o.mtimeMs} ${(o.packs ?? []).join(',')}`).sort();
const billOf = (out: SweepOutcome) => new Map([...out.bill!].filter(([, b]) => b > 0));

/** Calls the sweep until its run completes (sliceMs 0: one pass a call, resumed by the next). */
async function sweepToEnd(io: ReturnType<typeof fakeIO>, now: number, o: { shards?: number; perPass?: number; sliced?: boolean; mapCacheShas?: number } = {}): Promise<SweepOutcome[]> {
  const outs: SweepOutcome[] = [];
  for (let i = 0; i < 300; i++) {
    const out = await sweepSharded(io, {
      now, trashMs: TRASH_MS, shards: o.shards ?? 16, shardsPerPass: o.perPass ?? 4, parallel: 4,
      // These tiny synthetic worlds test reach semantics, not production disk
      // capacity. Keep a real floor, but do not require 4 GiB free on CI's
      // temp filesystem. sweep.test.ts covers the production floor separately.
      spillDisk: { minFreeBytes: 2 ** 20 },
      mapCacheShas: o.mapCacheShas, ...(o.sliced ? { sliceMs: 0 } : {}),
    });
    outs.push(out);
    if (out.complete) {
      // As gc.ts does once the run is billed.
      io.progress.p = null;
      return outs;
    }
  }
  throw new Error('sweep never completed');
}

/** One chunked volume over `n` blocks, each with a recipe of one old pack unless `whole`. */
function bigWorld(n: number, opts: { whole?: boolean; vols?: number } = {}): World {
  const old = T0 - 100 * H;
  const store = new Map<string, Obj>();
  const blocks = Array.from({ length: n }, (_, i) => sha(`blk${i}`));
  const seg = sha('seg-big');
  store.set(okey('maps', seg), { size: 10, mtimeMs: old });
  for (const [i, b] of blocks.entries()) {
    store.set(okey('blocks', b), { size: 100, mtimeMs: old });
    if (opts.whole) continue;
    const p = sha(`pk${i % 97}`);
    store.set(okey('recipes', b), { size: 30, mtimeMs: old, packs: [p] });
    store.set(okey('packs', p), { size: 1000, mtimeMs: old });
  }
  return {
    vols: Array.from({ length: opts.vols ?? 1 }, (_, i) => ({ id: `v${i}`, ageKey: `${i}|v${i}`, deleted: false, chunked: true, roots: [{ id: `v${i}-c0`, segs: [seg], pages: [] }] })),
    maps: new Map([[seg, blocks]]), store, held: [], chunkedOrg: true,
  };
}

const newSeen = (): Seen => ({ gets: [], lists: [], saved: [] });

describe('chunked volumes: recorded reach, packs resolved from a listing', () => {
  test.each([false, true])('a pending index is re-read across trash retention (chunked=%s)', async (chunked) => {
    const w = bigWorld(1, { whole: !chunked });
    w.vols[0]!.chunked = chunked;
    w.chunkedOrg = chunked;
    const pendingId = w.vols[0]!.roots[0]!.id;
    w.vols[0]!.roots.push({ id: 'settled-root', segs: [...w.vols[0]!.roots[0]!.segs], pages: [] });
    const page = sha('old-base-page-reused-by-late-index');
    w.store.set(okey('idx', page), { size: 100, mtimeMs: T0 - 100 * H });
    const io = fakeIO(w, newSeen());
    const roots = io.roots;
    // Seed the pre-fix cache shape: it included the pending root's ID.
    // That flag is absent from rootId, so suppressing it writes exactly
    // the record that the earlier implementation would have written.
    await sweepToEnd(io, T0);
    expect(w.store.has(tkey('idx', page))).toBe(true);
    io.roots = async (v) => (await roots(v)).map((r) => ({ ...r, indexPending: r.commitId === pendingId }));
    // index.bin is uploaded but its DB report has not arrived. The reused
    // page is old; a stale reach cache must not erase it after trash grace.
    w.vols[0]!.roots[0]!.pages.push(page);
    const expected = reference(clone(w), T0 + 49 * H, TRASH_MS);
    const [out] = await sweepToEnd(io, T0 + 49 * H);
    expect(w.store.has(okey('idx', page))).toBe(true);
    expect(w.store.has(tkey('idx', page))).toBe(false);
    expect([out!.rootReads, out!.reachHits]).toEqual([2, 0]); // invalidates the pre-fix cache
    expect(billOf(out!)).toEqual(expected.bill); // shared SHAs are charged only once
    const [next] = await sweepToEnd(io, T0 + 50 * H);
    expect([next!.rootReads, next!.reachHits]).toEqual([1, 1]); // settled root still uses its cache
  });

  test('A1: a block shared by many volumes is read once, whatever the cache holds', async () => {
    const w = bigWorld(3000, { vols: 2 });
    const seen = newSeen();
    const [out] = await sweepToEnd(fakeIO(w, seen), T0, { mapCacheShas: 1000 });
    expect(out!.recipeReads).toBe(3000);
    expect(new Set(seen.gets).size).toBe(3000);
  });

  test('A2: a block stored whole costs no request', async () => {
    const w = bigWorld(2000, { whole: true });
    const seen = newSeen();
    const [out] = await sweepToEnd(fakeIO(w, seen), T0);
    expect(seen.gets.length).toBe(0);
    expect(out!.recipeReads).toBe(0);
    // Every distinct sha the volume reaches without a listed recipe: its blocks and its one segment.
    expect(out!.wholeBlocks).toBe(2001);
  });

  test('A3/A4: an unchanged chunked volume reads its record; one that gained a root walks only that root', async () => {
    const w = bigWorld(500);
    const seen = newSeen();
    const io = fakeIO(w, seen);
    const [first] = await sweepToEnd(io, T0);
    expect(seen.saved).toEqual(['v0']);
    const [second] = await sweepToEnd(io, T0 + H);
    expect([second!.rootReads, second!.mapReads, second!.reachHits]).toEqual([0, 0, 1]);
    expect(second!.live).toBe(first!.live);
    expect(billOf(second!)).toEqual(billOf(first!));
    // A new commit over one new block whose recipe names a fresh pack.
    const b = sha('new-block'), p = sha('new-pack'), seg = sha('new-seg');
    w.maps.set(seg, [b]);
    for (const [k, o] of [[okey('maps', seg), { size: 10, mtimeMs: T0 + 2 * H }], [okey('blocks', b), { size: 100, mtimeMs: T0 + 2 * H }],
      [okey('recipes', b), { size: 30, mtimeMs: T0 + 2 * H, packs: [p] }], [okey('packs', p), { size: 1000, mtimeMs: T0 + 2 * H }]] as Array<[string, Obj]>) w.store.set(k, { ...o });
    w.vols[0]!.roots.push({ id: 'v0-c1', segs: [seg], pages: [] });
    const [third] = await sweepToEnd(io, T0 + 3 * H);
    expect([third!.rootReads, third!.reachHits]).toEqual([1, 0]);
    // The segment, the block (its recipe has its sha) and the pack.
    expect(third!.live).toBe(first!.live + 3);
  });

  test('B1: a block in a done shard still protects its pack in a shard still to do', async () => {
    const old = T0 - 100 * H;
    const b = shaIn('00', 'b'), p = shaIn('ff', 'p'), seg = shaIn('01', 'seg');
    const w: World = {
      vols: [{ id: 'v', ageKey: '1|v', deleted: false, chunked: true, roots: [{ id: 'c', segs: [seg], pages: [] }] }],
      maps: new Map([[seg, [b]]]),
      store: new Map<string, Obj>([
        [okey('maps', seg), { size: 10, mtimeMs: old }], [okey('blocks', b), { size: 100, mtimeMs: old }],
        [okey('recipes', b), { size: 30, mtimeMs: old, packs: [p] }], [okey('packs', p), { size: 1000, mtimeMs: old }],
        [okey('packs', shaIn('fe', 'stray')), { size: 1000, mtimeMs: old }],
      ]),
      held: [], chunkedOrg: true,
    };
    const want = reference(clone(w), T0, TRASH_MS);
    const io = fakeIO(w, newSeen());
    // The first half of the run finished in an earlier call (as a lease loss leaves it), with its bill.
    io.progress.p = { now: T0, shards: 256, done: Array.from({ length: 128 }, (_, i) => i), bill: { v: 30 + 10 }, counters: { live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0, deletedMissing: 0 } };
    const outs = await sweepToEnd(io, T0, { shards: 256, perPass: 16, sliced: true });
    expect(w.store.has(okey('packs', p))).toBe(true);
    expect(w.store.has(tkey('packs', p))).toBe(false);
    expect(w.store.has(okey('packs', shaIn('fe', 'stray')))).toBe(false);
    expect(norm(w.store)).toEqual(norm(want.store));
    expect(billOf(outs.at(-1)!)).toEqual(want.bill);
  });

  test('B2: a recipe stored again over other packs is followed, through a recorded reach', async () => {
    const w = bigWorld(50);
    const io = fakeIO(w, newSeen());
    await sweepToEnd(io, T0);
    const b = sha('blk7');
    const oldPack = w.store.get(okey('recipes', b))!.packs![0]!;
    const fresh = sha('fresh-pack'), claimed = sha('claimed-pack');
    let now = T0 + 60 * H;
    w.store.set(okey('recipes', b), { size: 30, mtimeMs: now, packs: [fresh, claimed] });
    w.store.set(okey('packs', fresh), { size: 1000, mtimeMs: now });
    // An old pack a writer deduped against: claimed (its mtime refreshed).
    w.store.set(okey('packs', claimed), { size: 1000, mtimeMs: now });
    now += H;
    const want = reference(clone(w), now, TRASH_MS);
    const [out] = await sweepToEnd(io, now);
    expect(out!.reachHits).toBe(1);
    expect(w.store.has(okey('packs', fresh))).toBe(true);
    expect(w.store.has(okey('packs', claimed))).toBe(true);
    // blk7 named its pack alone among the 50 (pk7): it is reclaimed.
    expect(w.store.has(okey('packs', oldPack))).toBe(false);
    expect(norm(w.store)).toEqual(norm(want.store));
    expect(billOf(out!)).toEqual(want.bill);
  });

  test('B3: a recipe rewritten after the listing names young packs; the next run makes them live', async () => {
    const w = bigWorld(20);
    const b = sha('blk3'), p = sha('late-pack');
    const io = fakeIO(w, newSeen(), {
      afterRecipeList: () => {
        w.store.set(okey('recipes', b), { size: 30, mtimeMs: T0, packs: [p] });
        w.store.set(okey('packs', p), { size: 1000, mtimeMs: T0 });
      },
    });
    await sweepToEnd(io, T0);
    expect(w.store.has(okey('packs', p))).toBe(true);
    const now = T0 + 60 * H;
    const want = reference(clone(w), now, TRASH_MS);
    const [out] = await sweepToEnd(io, now);
    expect(w.store.has(okey('packs', p))).toBe(true);
    expect(norm(w.store)).toEqual(norm(want.store));
    expect(billOf(out!)).toEqual(want.bill);
  });

  test('B4: the org recipe wins over a different trash copy; a trash-only recipe still protects its packs', async () => {
    const old = T0 - 100 * H;
    const b1 = sha('tb1'), b2 = sha('tb2'), seg = sha('tseg');
    const [pOrg, pTrash, pOnly] = ['p-org', 'p-trash', 'p-only'].map(sha);
    const w: World = {
      vols: [{ id: 'v', ageKey: '1|v', deleted: false, chunked: true, roots: [{ id: 'c', segs: [seg], pages: [] }] }],
      maps: new Map([[seg, [b1, b2]]]),
      store: new Map<string, Obj>([
        [okey('maps', seg), { size: 10, mtimeMs: old }],
        [okey('recipes', b1), { size: 30, mtimeMs: old, packs: [pOrg] }], [tkey('recipes', b1), { size: 30, mtimeMs: old, packs: [pTrash] }],
        [tkey('recipes', b2), { size: 30, mtimeMs: old, packs: [pOnly] }],
        ...[pOrg, pTrash, pOnly].map((p) => [okey('packs', p), { size: 1000, mtimeMs: old }] as [string, Obj]),
      ]),
      held: [], chunkedOrg: true,
    };
    const want = reference(clone(w), T0, TRASH_MS);
    const [out] = await sweepToEnd(fakeIO(w, newSeen()), T0);
    expect(w.store.has(okey('packs', pOrg))).toBe(true);
    expect(w.store.has(okey('packs', pTrash))).toBe(false);
    expect(w.store.has(okey('packs', pOnly))).toBe(true);
    // The live trash-only recipe is restored.
    expect(w.store.has(okey('recipes', b2))).toBe(true);
    expect(norm(w.store)).toEqual(norm(want.store));
    expect(billOf(out!)).toEqual(want.bill);
  });

  test('B5: a chunked volume\'s record of the old kind (packs mixed in) is ignored', async () => {
    const w = bigWorld(30);
    const io = fakeIO(w, newSeen());
    const stale = sha('stale-pack');
    w.store.set(okey('packs', stale), { size: 1000, mtimeMs: T0 - 100 * H });
    // A version 2 record over the volume's current roots, naming the stale pack.
    const rid = rootId({ imageKey: 'root-v0-c0', indexKey: 'root-v0-c0', imageSha: sha('v0-c0') });
    const shas = [stale, sha('seg-big'), ...w.maps.get(sha('seg-big'))!].sort();
    const head = Buffer.alloc(12 + 16);
    head.writeUInt32LE(0x52565450, 0); head.writeUInt16LE(2, 4); head.writeUInt32LE(1, 8); head.write(rid, 12, 16, 'hex');
    const tail = Buffer.alloc(4); tail.writeUInt32LE(shas.length, 0);
    const body = Buffer.concat([head, ...shas.map((s) => Buffer.from(s, 'hex')), tail]);
    io.reach.set('v0', Buffer.concat([body, createHash('sha256').update(body).digest()]));
    const want = reference(clone(w), T0, TRASH_MS);
    const [out] = await sweepToEnd(io, T0);
    expect([out!.reachHits, out!.rootReads]).toEqual([0, 1]);
    expect(w.store.has(okey('packs', stale))).toBe(false);
    expect(norm(w.store)).toEqual(norm(want.store));
  });

  test('B9: a recipe listing that fails aborts before anything is deleted', async () => {
    const w = bigWorld(20);
    w.store.set(okey('packs', sha('stray')), { size: 1000, mtimeMs: T0 - 100 * H });
    const before = norm(w.store);
    await expect(sweepSharded(fakeIO(w, newSeen(), { listFails: true }), { now: T0, trashMs: TRASH_MS, shards: 16, parallel: 4 })).rejects.toThrow('LIST 503');
    expect(norm(w.store)).toEqual(before);
  });

  test('B10: a small org lists each recipe prefix once; an org without format 2 resolves nothing', async () => {
    const w = bigWorld(3);
    const seen = newSeen();
    // 256 shards: the passes list two-digit prefixes, the resolve one-digit ones.
    const [out] = await sweepToEnd(fakeIO(w, seen), T0, { shards: 256, perPass: 16 });
    const resolveLists = seen.lists.filter((l) => l.includes('recipes/') && /\|[0-9a-f]$/.test(l));
    expect(resolveLists.length).toBeGreaterThan(0);
    expect(resolveLists.length).toBeLessThanOrEqual(32);
    expect(seen.gets.length).toBe(3);
    expect(out!.recipeReads).toBe(3);

    const f1 = bigWorld(3, { whole: true });
    f1.chunkedOrg = false;
    f1.vols[0]!.chunked = false;
    const s1 = newSeen();
    const [o1] = await sweepToEnd(fakeIO(f1, s1), T0);
    expect(s1.lists.some((l) => l.includes('recipes'))).toBe(false);
    expect(s1.gets.length).toBe(0);
    expect(o1!.cblkRecords).toBe(0);
  });
});

// ── B6/B7: random histories against the reference ──────────────────────────

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0x1_0000_0000; };
}

/**
 * Format 1 and format 2 volumes over shared blocks (some with recipes a
 * format 1 volume must not follow), held shas, then a random history: commits,
 * forks, recipes stored again, recipes quarantined, deletes, purges, the
 * clock, and runs cut into one pass a call.
 */
async function history(seed: number, steps: number): Promise<void> {
  const r = rng(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  let now = T0;
  let n = 0;
  const fresh = (tag: string) => sha(`${seed}:${tag}:${n++}`);
  const w: World = { vols: [], maps: new Map(), store: new Map(), held: [], chunkedOrg: false };
  const blocks: string[] = [];
  const packs: string[] = [];
  const put = (kind: ObjKind, s: string, o: Partial<Obj> = {}) => w.store.set(okey(kind, s), { size: 1 + Math.floor(r() * 1000), mtimeMs: now, ...o });
  const newRecipe = (b: string) => {
    const ps = Array.from({ length: 1 + Math.floor(r() * 3) }, () => {
      if (packs.length && r() < 0.5) {
        const p = pick(packs);
        // A writer reusing a pack claims it (or writes it again when gone).
        const o = w.store.get(okey('packs', p));
        if (o) o.mtimeMs = now; else put('packs', p);
        return p;
      }
      const p = fresh('pack'); packs.push(p); put('packs', p); return p;
    });
    put('recipes', b, { size: 40, packs: ps });
  };
  const commit = (v: Vol) => {
    const seg = fresh('seg');
    const bs = Array.from({ length: 1 + Math.floor(r() * 6) }, () => {
      if (blocks.length && r() < 0.5) {
        const b = pick(blocks);
        if (w.store.has(okey('blocks', b)) || w.store.has(okey('recipes', b))) {
          const o = w.store.get(okey('blocks', b)) ?? w.store.get(okey('recipes', b))!; o.mtimeMs = now;
        } else if (v.chunked && r() < 0.7) newRecipe(b); else put('blocks', b);
        return b;
      }
      const b = fresh('blk'); blocks.push(b);
      if (v.chunked && r() < 0.7) newRecipe(b); else put('blocks', b);
      return b;
    });
    w.maps.set(seg, bs); put('maps', seg);
    const pages = r() < 0.5 ? [fresh('page')] : [];
    for (const p of pages) put('idx', p);
    v.roots.push({ id: fresh('root'), segs: [seg], pages });
  };
  let made = 0;
  const addVol = (chunked: boolean): Vol => {
    const i = made++;
    const v: Vol = { id: `v${i}`, ageKey: `${String(i).padStart(3, '0')}`, deleted: false, chunked, roots: [] };
    if (chunked) w.chunkedOrg = true;
    w.vols.push(v);
    return v;
  };
  for (let i = 0; i < 3; i++) commit(addVol(r() < 0.6));
  commit(addVol(false));
  if (r() < 0.5) w.held.push(pick(blocks));
  const io = fakeIO(w, newSeen());
  const layout = pick([{ shards: 16, perPass: 4 }, { shards: 256, perPass: 64 }, { shards: 1, perPass: 1 }]);
  for (let step = 0; step < steps; step++) {
    const live = w.vols.filter((v) => !v.deleted);
    const op = r();
    if (op < 0.3 && live.length) commit(pick(live));
    else if (op < 0.4 && live.length) {
      const src = pick(live);
      const v = addVol(!!src.chunked);
      v.roots = src.roots.map((x) => ({ ...x, id: fresh('root') }));
    } else if (op < 0.5) {
      const withRecipe = blocks.filter((b) => w.store.has(okey('recipes', b)));
      if (withRecipe.length) newRecipe(pick(withRecipe));
    } else if (op < 0.58) {
      // A recipe an earlier run quarantined (whether or not it was right to).
      const withRecipe = blocks.filter((b) => w.store.has(okey('recipes', b)));
      if (withRecipe.length) {
        const b = pick(withRecipe);
        w.store.set(tkey('recipes', b), { ...w.store.get(okey('recipes', b))!, mtimeMs: now - Math.floor(r() * 100) * H });
        w.store.delete(okey('recipes', b));
      }
    } else if (op < 0.65 && live.length > 1) pick(live).deleted = true;
    else if (op < 0.72 && live.length) {
      const v = pick(live);
      if (v.roots.length > 1) v.roots.splice(Math.floor(r() * v.roots.length), 1);
    } else if (op < 0.76) {
      // A deleted volume past its window leaves the sweep's view.
      const gone = w.vols.findIndex((v) => v.deleted);
      if (gone >= 0) w.vols.splice(gone, 1);
    }
    now += Math.floor(r() * 40) * H;
    clock.now = now;
    const want = reference(clone(w), now, TRASH_MS);
    const outs = await sweepToEnd(io, now, { ...layout, sliced: r() < 0.4 });
    const label = `seed ${seed} step ${step}`;
    expect(`${label}\n${norm(w.store).join('\n')}`).toBe(`${label}\n${norm(want.store).join('\n')}`);
    expect([label, billOf(outs.at(-1)!)]).toEqual([label, want.bill]);
  }
}

describe('B6/B7: random histories match the sweep before records covered chunked volumes', () => {
  // SWEEP_PROP_SEEDS=500 (and SWEEP_PROP_FROM to split it) for a longer search.
  const seeds = Number(process.env.SWEEP_PROP_SEEDS ?? 40);
  const from = Number(process.env.SWEEP_PROP_FROM ?? 1);
  test(`${seeds} seeds from ${from}`, async () => {
    for (let seed = from; seed < from + seeds; seed++) await history(seed, 8);
    clock.now = T0;
  }, Math.max(120_000, seeds * 15_000));
});

// Prod 2026-11-21 06:11-06:16: pt-cp's root disk went from ~6 GB free to 0.75 GB with the sweep's spill dir at
// 12 GB, and the 4 GiB spill floor never stopped it: only Spill.write counted against the floor, while the sort's
// runs (ShaRun, `<spill>/v<n>-r<k>`) and the reach records it writes (ReachWriter, `<spill>/h<n>-new`) went to
// the same disk uncounted. This world writes ~588 kB through all three; the Spill buffers alone are ~396 kB.
describe('the spill floor counts every byte the sweep writes into its spill dir', () => {
  const F = 64 * 2 ** 30;
  const run = (margin: number) => sweepSharded(fakeIO(bigWorld(3000, { vols: 2 }), newSeen()), {
    now: T0, trashMs: TRASH_MS, shards: 16, shardsPerPass: 16, parallel: 4,
    // One read of the free space (the sweep's opening check), then the floor estimates from the bytes it counts.
    spillDisk: { minFreeBytes: F - margin, checkBytes: 2 ** 40, freeBytes: async () => F },
  });

  test('runs and reach records past the margin stop the sweep, as spill buffers do', async () => {
    await expect(run(500_000)).rejects.toThrow('spill stopped at the disk floor');
  }, 60_000);

  test('a margin above everything it writes lets it complete', async () => {
    const out = await run(64 * 2 ** 20);
    expect(out.complete).toBe(true);
  }, 60_000);
});
