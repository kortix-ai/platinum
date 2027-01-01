// The sharded block sweep must decide exactly what the whole-org sweep decided:
// a shard that disagrees either deletes a live block or bills the wrong volume.
// Checked against a direct whole-org computation over a synthetic org, for every
// shard layout, plus the memory bound that is the point of sharding.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attributeUniqueBytes, sweepCandidates, type Listed } from './gc';
import { MapCache, MAX_RUN_AGE_MS, reapDeadSpills, sweepSharded, trashAction, SweepAbort, UNREADABLE_MAX, COPY_DEFER_MAX, type SweepIO, type SweepProgress, type SweepRoot, type SweepVolume } from './sweep';
import { listObjects, type ObjKind, type VolS3 } from './s3';

const H = 3_600_000;
const NOW = Date.UTC(2026, 8, 24, 12, 0, 0);
const TRASH_MS = 48 * H;
const KINDS: ObjKind[] = ['blocks', 'maps', 'idx'];
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

type Obj = { size: number; mtimeMs: number };
type Vol = SweepVolume & { roots: Array<{ key: string; segments: string[]; pages: string[] }> };
type World = {
  vols: Vol[];
  maps: Map<string, string[]>;
  store: Map<string, Obj>;
  /** Keys a deduping writer claims between the sweep's list and its re-stat. */
  claimed: Set<string>;
  held: string[];
  oldestIntentMs: number | null;
};

const okey = (kind: ObjKind, s: string) => `o/${kind}/${s.slice(0, 2)}/${s}`;
const tkey = (kind: ObjKind, s: string) => `o/trash/${kind}/${s}`;

/** A seeded synthetic org: volumes, forks sharing blocks, deleted volumes, stray and trashed objects. */
function world(seed: number, nVols: number, blocksPerSeg: number): World {
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
  const store = new Map<string, Obj>();
  const maps = new Map<string, string[]>();
  const put = (kind: ObjKind, s: string, age: number) => store.set(okey(kind, s), { size: 1 + Math.floor(rnd() * 4096), mtimeMs: NOW - age });
  const claimed = new Set<string>();
  const shared: string[] = [];
  const vols: Vol[] = [];
  for (let v = 0; v < nVols; v++) {
    const id = `vol${String(v).padStart(3, '0')}`;
    const vol: Vol = { id, ageKey: `2026-01-01T00:00:${String(v).padStart(2, '0')}.000Z|${id}`, deleted: v % 5 === 4, roots: [] };
    for (let c = 0; c < 3; c++) {
      const segs: string[] = [];
      for (let s = 0; s < 2; s++) {
        const seg = sha(`seg-${seed}-${v}-${c}-${s}`);
        const blocks: string[] = [];
        for (let b = 0; b < blocksPerSeg; b++) {
          // Forks share: a third of the blocks come from earlier volumes.
          const blk = shared.length && rnd() < 0.33 ? shared[Math.floor(rnd() * shared.length)]! : sha(`blk-${seed}-${v}-${c}-${s}-${b}`);
          blocks.push(blk);
          shared.push(blk);
          put('blocks', blk, rnd() < 0.5 ? 100 * H : H);
        }
        maps.set(seg, blocks);
        // A deleted volume may have lost a map already: lenient, counted.
        if (!(vol.deleted && c === 0 && s === 0)) put('maps', seg, 100 * H);
        else maps.delete(seg);
        segs.push(seg);
      }
      const pages = [sha(`idx-${seed}-${v}-${c}`)];
      put('idx', pages[0]!, 100 * H);
      vol.roots.push({ key: `root-${id}-${c}`, segments: segs, pages });
    }
    vols.push(vol);
  }
  // Unreferenced objects: old (reclaimable), young (inside the window),
  // between the window and the oldest intent, and claimed mid-sweep.
  for (let i = 0; i < nVols * blocksPerSeg; i++) {
    const s = sha(`stray-${seed}-${i}`);
    const kind = KINDS[i % 3]!;
    const r = i % 7;
    put(kind, s, r === 0 ? H : r === 1 ? 60 * H : 100 * H);
    if (r === 2) claimed.add(okey(kind, s));
  }
  // Trash: live shas (restored), old dead (deleted), young dead (kept).
  const liveSample = shared.filter((_, i) => i % 11 === 0);
  for (const s of liveSample) store.set(tkey('blocks', s), { size: 10, mtimeMs: NOW - 100 * H });
  for (const s of liveSample.slice(0, 3)) store.delete(okey('blocks', s));
  for (let i = 0; i < nVols * 3; i++) store.set(tkey(KINDS[i % 3]!, sha(`trash-${seed}-${i}`)), { size: 10, mtimeMs: NOW - (i % 2 ? 100 : 10) * H });
  // Held metadata and pending blocks: live though nothing reaches them.
  const held = Array.from({ length: 5 }, (_, i) => sha(`held-${seed}-${i}`));
  for (const s of held) put('blocks', s, 100 * H);
  return { vols, maps, store, claimed, held, oldestIntentMs: NOW - 70 * H };
}

const clone = (w: World): World => ({ ...w, store: new Map([...w.store].map(([k, v]) => [k, { ...v }])) });

function fakeIO(w: World, progress: { p: SweepProgress | null }, opts: { pageSize?: number; failAfterMapReads?: number; failAfterLists?: number } = {}): SweepIO & { mapReads: number } {
  let lists = 0;
  // The bucket's prefix index is fixture work, not the sweep's live set. Do
  // not copy and scan the whole org for each of its 1,536 shard listings.
  const byPrefix = new Map<string, Set<string>>();
  const bucketOf = (key: string) => key.startsWith('o/trash/')
    ? key.slice(0, key.lastIndexOf('/') + 3)
    : key.slice(0, key.lastIndexOf('/'));
  const index = (key: string) => {
    const prefix = bucketOf(key);
    let keys = byPrefix.get(prefix);
    if (!keys) byPrefix.set(prefix, keys = new Set());
    keys.add(key);
  };
  for (const key of w.store.keys()) index(key);
  const list = async function* (kind: ObjKind, shard: string, trash = false) {
    if (opts.failAfterLists !== undefined && ++lists > opts.failAfterLists) throw new Error('list page 503');
    const prefix = `o/${trash ? 'trash/' : ''}${kind}/${shard}`;
    const keys = shard.length === 2
      ? [...(byPrefix.get(prefix) ?? [])]
      : [...byPrefix].filter(([p]) => p.startsWith(prefix)).flatMap(([, keys]) => [...keys]);
    // Snapshot sorted keys at LIST entry, but still observe deletion before
    // each yield, as the original fixture did.
    for (const k of keys.sort()) {
      const o = w.store.get(k);
      if (o) yield { key: k, size: o.size, mtimeMs: o.mtimeMs };
    }
  };
  const io = {
    mapReads: 0,
    async *volumes() {
      const n = opts.pageSize ?? 3;
      for (let i = 0; i < w.vols.length; i += n) yield w.vols.slice(i, i + n);
    },
    async roots(v: SweepVolume) { return (v as Vol).roots.map((r) => ({ imageKey: r.key, indexKey: r.key })) as SweepRoot[]; },
    async readRoot(r: SweepRoot) {
      const root = w.vols.flatMap((v) => v.roots).find((x) => x.key === r.imageKey);
      return root ? { segments: root.segments, pages: root.pages } : null;
    },
    async readMap(s: string) {
      io.mapReads++;
      if (opts.failAfterMapReads !== undefined && io.mapReads > opts.failAfterMapReads) throw new Error('list page 503');
      return w.maps.get(s) ?? null;
    },
    async held() { return w.held; },
    async oldestIntentMs() { return w.oldestIntentMs; },
    listObjects: (kind: ObjKind, shard: string) => list(kind, shard),
    listTrash: (kind: ObjKind, shard: string) => list(kind, shard, true),
    objKey: okey,
    trashKey: tkey,
    async stat(k: string) {
      const o = w.store.get(k);
      // A claim (a dedup refresh) stamps the time it is made: the run's clock, not the listed time plus a tick.
      return o ? { mtimeMs: w.claimed.has(k) ? NOW : o.mtimeMs } : null;
    },
    async copy(src: string, dst: string) {
      const o = w.store.get(src);
      if (o) { w.store.set(dst, { ...o, mtimeMs: NOW }); index(dst); }
    },
    async del(k: string) { w.store.delete(k); byPrefix.get(bucketOf(k))?.delete(k); },
    async loadProgress() { return progress.p; },
    async saveProgress(p: SweepProgress) { progress.p = structuredClone(p); },
  };
  return io;
}

/** The whole-org sweep, computed directly: one live set, one listing. */
function wholeOrg(w: World) {
  const perVol = new Map<string, Set<string>>();
  let deletedMissing = 0;
  for (const v of w.vols) {
    const shas = new Set<string>();
    for (const r of v.roots) {
      for (const p of r.pages) shas.add(p);
      for (const seg of r.segments) {
        shas.add(seg);
        const blocks = w.maps.get(seg);
        if (!blocks) { deletedMissing++; continue; }
        for (const b of blocks) shas.add(b);
      }
    }
    perVol.set(v.id, shas);
  }
  const live = new Set<string>([...perVol.values()].flatMap((s) => [...s]));
  for (const s of w.held) live.add(s);
  const listed: Listed[] = [];
  const sizes = new Map<string, number>();
  for (const [key, o] of w.store) {
    const m = /^o\/(blocks|maps|idx)\/..\/(.+)$/.exec(key);
    if (!m) continue;
    listed.push({ key, sha: m[2]!, kind: m[1] as ObjKind, size: o.size, mtimeMs: o.mtimeMs });
    sizes.set(m[2]!, o.size);
  }
  const res = { live: live.size, listed: listed.length, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0, deletedMissing };
  const just = new Set<string>();
  for (const c of sweepCandidates(listed, live, NOW, { trashMs: TRASH_MS, oldestIntentMs: w.oldestIntentMs })) {
    const tk = tkey(c.kind, c.sha);
    w.store.set(tk, { ...w.store.get(c.key)!, mtimeMs: NOW });
    if (w.claimed.has(c.key)) { w.store.delete(tk); res.skippedRelive++; continue; }
    w.store.delete(c.key);
    just.add(tk);
    res.quarantined++;
  }
  for (const [key, o] of [...w.store]) {
    const m = /^o\/trash\/(blocks|maps|idx)\/(.+)$/.exec(key);
    if (!m) continue;
    const act = just.has(key) && !live.has(m[2]!) ? 'keep' : trashAction({ sha: m[2]!, mtimeMs: o.mtimeMs }, live, NOW, TRASH_MS);
    if (act === 'keep') continue;
    if (act === 'restore') {
      const orig = okey(m[1] as ObjKind, m[2]!);
      if (!w.store.has(orig)) w.store.set(orig, { ...o });
      res.trashRestored++;
    } else res.trashDeleted++;
    w.store.delete(key);
  }
  // Live volumes own first, oldest first; a deleted one owns only what no live volume reaches.
  const byOwnership = [...w.vols.filter((v) => !v.deleted), ...w.vols.filter((v) => v.deleted)];
  const bill = attributeUniqueBytes(byOwnership.map((v) => ({ id: v.id, shas: perVol.get(v.id)! })), sizes);
  return { res, bill: new Map([...bill].filter(([, b]) => b > 0)) };
}

const keys = (w: World) => [...w.store.keys()].sort();

test('a census resumed from progress that lacks one stays absent, saved or not', async () => {
  const progress: { p: SweepProgress | null } = { p: { now: NOW, shards: 16, done: [0, 1], bill: {}, counters: { live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0, deletedMissing: 0 } } };
  const io = fakeIO(clone(world(1, 4, 6)), progress);
  const a = await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 1, sliceMs: 0, parallel: 4 });
  expect(a.complete).toBe(false);
  expect(progress.p!.census).toBeUndefined();
  const b = await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 1, parallel: 4 });
  expect(b.complete).toBe(true);
  expect(b.census).toBeUndefined();
});

describe('sharded sweep equals the whole-org sweep', () => {
  const layouts: Array<{ shards: number; perPass: number; cache: number }> = [
    { shards: 1, perPass: 1, cache: 1_000_000 },
    { shards: 16, perPass: 1, cache: 1_000_000 },
    { shards: 16, perPass: 4, cache: 10 },
    { shards: 256, perPass: 1, cache: 50 },
    { shards: 256, perPass: 16, cache: 1_000_000 },
    { shards: 256, perPass: 256, cache: 0 },
  ];
  for (const seed of [1, 7, 42]) {
    for (const l of layouts) {
      test(`seed ${seed}: ${l.shards} shards, ${l.perPass} per pass, map cache ${l.cache}`, async () => {
        const base = world(seed, 12, 20);
        const want = clone(base);
        const ref = wholeOrg(want);
        const got = clone(base);
        const out = await sweepSharded(fakeIO(got, { p: null }), { now: NOW, trashMs: TRASH_MS, shards: l.shards, shardsPerPass: l.perPass, mapCacheShas: l.cache, parallel: 4 });
        expect(keys(got)).toEqual(keys(want));
        const { bill, census, complete, resumed, now, peakLive, peakMapCache, peakReachBytes, mapReads, recipeReads, rootReads, reachHits, recipeListed, wholeBlocks, cblkRecords, resolveMs, walks, peakSpillBytes, blockSpillBytes, ...counters } = out;
        expect(counters).toEqual(ref.res);
        expect(complete).toBe(true);
        // The census adds up to the bill whatever the layout.
        expect(Object.values(census!.kinds).reduce((n, k) => n + k!.billed, 0)).toBe(census!.billed);
        expect(census!.billed).toBe([...bill!.values()].reduce((n, b) => n + b, 0));
        expect(new Map([...bill!].filter(([, b]) => b > 0))).toEqual(ref.bill);
        // Sanity: the dataset exercises every rule.
        expect(ref.res.quarantined).toBeGreaterThan(0);
        expect(ref.res.skippedRelive).toBeGreaterThan(0);
        expect(ref.res.trashRestored).toBeGreaterThan(0);
        expect(ref.res.trashDeleted).toBeGreaterThan(0);
        expect(ref.res.deletedMissing).toBeGreaterThan(0);
      });
    }
  }
});

describe('memory bound', () => {
  test('the live set held at once is one pass\'s slice, and the map cache stays under its cap', async () => {
    const w = world(3, 40, 200);
    const out = await sweepSharded(fakeIO(w, { p: null }), { now: NOW, trashMs: TRASH_MS, shards: 256, shardsPerPass: 16, mapCacheShas: 5_000, parallel: 8 });
    // 16 of 256 shards per pass: about a sixteenth of the live set, with slack for skew.
    expect(out.peakLive).toBeLessThan(out.live / 16 * 1.5);
    expect(out.peakMapCache).toBeLessThanOrEqual(5_000);
    const whole = await sweepSharded(fakeIO(world(3, 40, 200), { p: null }), { now: NOW, trashMs: TRASH_MS, shards: 1, parallel: 8, dryRun: true });
    expect(whole.peakLive).toBe(whole.live);
  }, 30_000);

  test('the reach phase holds a bounded number of bytes for 8 volumes of ~140k objects each, and records and merges lose no sha', async () => {
    // Each volume: S map segments, root 0 and root 1 (root 1 rewrites the
    // last 64 blocks of every segment); disjoint across volumes. Shas are
    // injective in (kind, volume, segment, index) within their first 16 bytes
    // (the live set's key, LIVE_KEY), and spread over shards.
    const V = 8, S = 34, SEG = 4096;
    const put = (b: Buffer, at: number, k: number, v: number, s: number, i: number) => {
      let x = Math.imul(k * 31 + v, 0x9e3779b1) ^ Math.imul(s * 8191 + i, 0x85ebca6b);
      x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) ^ (x >>> 12);
      b.writeUInt32BE(x >>> 0, at);
      b.writeUInt16BE(k, at + 4); b.writeUInt16BE(v, at + 6); b.writeUInt16BE(s, at + 8); b.writeUInt16BE(i, at + 10);
      b.fill(7, at + 12, at + 32);
    };
    const hex = (k: number, v: number, s: number, i: number) => { const b = Buffer.alloc(32); put(b, 0, k, v, s, i); return b.toString('hex'); };
    // Block i of segment s as root r sees it: root r > 0 owns its last 64.
    const blk = (v: number, s: number, i: number, r: number) => (r > 0 && i >= SEG - 64 ? hex(10 + r, v, s, i) : hex(1, v, s, i));
    const segOf = new Map<string, [number, number, number]>();
    const seg = (v: number, s: number, r: number) => { const h = hex(5, v, s, r); segOf.set(h, [v, s, r]); return h; };
    const rootsOf = new Map<string, number[]>(Array.from({ length: V }, (_, v) => [`vol${v}`, [0, 1]]));
    const dir = await mkdtemp(join(tmpdir(), 'pt-sweep-rec-'));
    const store = new Map<string, Obj>();
    const OLD = NOW - 100 * H;
    // A sample of what is reached (base and root 1's own blocks, maps,
    // pages) and garbage, all old enough to reclaim.
    for (let v = 0; v < V; v++) {
      for (const s of [0, 17, 33]) {
        store.set(okey('blocks', blk(v, s, 5, 0)), { size: 1, mtimeMs: OLD });
        store.set(okey('blocks', blk(v, s, SEG - 1, 1)), { size: 1, mtimeMs: OLD });
        store.set(okey('maps', seg(v, s, 1)), { size: 1, mtimeMs: OLD });
        store.set(okey('blocks', hex(99, v, s, 0)), { size: 1, mtimeMs: OLD });
      }
      store.set(okey('idx', hex(6, v, 0, 1)), { size: 1, mtimeMs: OLD });
    }
    let reads = 0;
    const io: SweepIO = {
      async *volumes() { yield Array.from({ length: V }, (_, v) => ({ id: `vol${v}`, ageKey: `a${v}`, deleted: false })); },
      async roots(v) { return rootsOf.get(v.id)!.map((r) => ({ imageKey: `${v.id}/${r}`, indexKey: `${v.id}/${r}` })); },
      async readRoot(r) {
        reads++;
        const [id, rr] = r.imageKey.split('/');
        const v = Number(id!.slice(3)), ri = Number(rr);
        return { segments: Array.from({ length: S }, (_, s) => seg(v, s, ri)), pages: [hex(6, v, 0, ri)] };
      },
      async readMap(sha) {
        const [v, s, r] = segOf.get(sha)!;
        const b = Buffer.allocUnsafe(SEG * 32);
        for (let i = 0; i < SEG; i++) {
          if (r > 0 && i >= SEG - 64) put(b, i * 32, 10 + r, v, s, i);
          else put(b, i * 32, 1, v, s, i);
        }
        return b;
      },
      async held() { return []; },
      async oldestIntentMs() { return null; },
      listObjects: async function* (kind, shard) {
        for (const [k, o] of [...store].sort()) if (k.startsWith(`o/${kind}/${shard}`)) yield { key: k, size: o.size, mtimeMs: o.mtimeMs };
      },
      listTrash: async function* () {},
      objKey: okey,
      trashKey: tkey,
      async stat(k) { const o = store.get(k); return o ? { mtimeMs: o.mtimeMs } : null; },
      async copy(src, dst) { const o = store.get(src); if (o) store.set(dst, { ...o, mtimeMs: NOW }); },
      async del(k) { store.delete(k); },
      async loadProgress() { return null; },
      async saveProgress() {},
      async loadReach(v, dst) { const f = join(dir, v.id); if (!(await Bun.file(f).exists())) return false; await Bun.write(dst, Bun.file(f)); return true; },
      async saveReach(v, src) { await Bun.write(join(dir, v.id), Bun.file(src)); },
    };
    const opts = { now: NOW, trashMs: TRASH_MS, parallel: 32 };
    const perVol = S * (SEG + 64) + 2 * S + 2;
    const has = (kind: ObjKind, s: string) => store.has(okey(kind, s));
    try {
      // Cold: every volume walked, several runs each, merged.
      const cold = await sweepSharded(io, opts);
      expect(cold.live).toBe(V * perVol);
      expect(reads).toBe(V * 2);
      // 8 volumes' working sets, map reads in flight, the map cache and the
      // spill: a fixed bound however many objects the volumes reach.
      expect(cold.peakReachBytes).toBeLessThan(112 << 20);
      expect(cold.quarantined).toBe(V * 3);
      for (let v = 0; v < V; v++) {
        expect(has('blocks', blk(v, 17, 5, 0))).toBe(true);
        expect(has('blocks', blk(v, 17, SEG - 1, 1))).toBe(true);
        expect(has('maps', seg(v, 17, 1))).toBe(true);
        expect(has('blocks', hex(99, v, 17, 0))).toBe(false);
      }
      // Unchanged: the records are the reach.
      reads = 0;
      const warm = await sweepSharded(io, { ...opts, now: NOW + 1000 });
      expect([warm.live, warm.reachHits, reads]).toEqual([V * perVol, V, 0]);
      // Volume 0 gains root 2 (walked alone, merged with its record); volume
      // 1 loses root 1 (walked again): what only root 1 reached goes.
      rootsOf.set('vol0', [0, 1, 2]);
      store.set(okey('blocks', blk(0, 17, SEG - 1, 2)), { size: 1, mtimeMs: OLD });
      rootsOf.set('vol1', [0]);
      reads = 0;
      const changed = await sweepSharded(io, { ...opts, now: NOW + 2000 });
      expect([changed.live, changed.reachHits, reads]).toEqual([V * perVol, V - 2, 2]);
      expect(has('blocks', blk(0, 17, SEG - 1, 1))).toBe(true);
      expect(has('blocks', blk(0, 17, SEG - 1, 2))).toBe(true);
      expect(has('blocks', blk(0, 17, 5, 0))).toBe(true);
      expect(has('blocks', blk(1, 17, SEG - 1, 1))).toBe(false);
      expect(has('maps', seg(1, 17, 1))).toBe(false);
      expect(has('blocks', blk(1, 17, 5, 0))).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 60_000);

  test('MapCache evicts least recently used first and never exceeds its cap', () => {
    const c = new MapCache(5);
    c.set('a', ['1', '2']);
    c.set('b', ['3', '4']);
    c.get('a');
    c.set('c', ['5', '6']);
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')).toEqual(['1', '2']);
    expect(c.size).toBeLessThanOrEqual(5);
    c.set('huge', ['1', '2', '3', '4', '5', '6']);
    expect(c.get('huge')).toBeUndefined();
  });
});

describe('fail closed, resume', () => {
  test('an abort mid-sweep keeps finished shards, deletes nothing in the rest, and a rerun resumes to the whole-org result', async () => {
    const base = world(9, 12, 20);
    const want = clone(base);
    const ref = wholeOrg(want);
    const got = clone(base);
    const progress = { p: null as SweepProgress | null };
    // Enough listings for the first pass's four shards (three kinds and their
    // trash each), not the second's.
    const opts = { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, mapCacheShas: 0, parallel: 1 };
    await expect(sweepSharded(fakeIO(got, progress, { failAfterLists: 4 * 6 }), opts)).rejects.toThrow('503');
    expect(progress.p!.done).toEqual([0, 1, 2, 3]);
    // Shards not done are untouched.
    for (const k of keys(base)) {
      const s = k.slice(k.lastIndexOf('/') + 1);
      if (parseInt(s[0]!, 16) >= 4) expect(got.store.has(k)).toBe(true);
    }
    // A later run (a restart) resumes at the first run's clock and finishes.
    const out = await sweepSharded(fakeIO(got, progress), { ...opts, now: NOW + H });
    expect(out.resumed).toBe(true);
    expect(out.now).toBe(NOW);
    expect(keys(got)).toEqual(keys(want));
    expect(new Map([...out.bill!].filter(([, b]) => b > 0))).toEqual(ref.bill);
    expect(out.quarantined).toBe(ref.res.quarantined);
  });

  test('a listing truncated without a token aborts the sweep and deletes nothing', async () => {
    const base = world(5, 6, 10);
    const got = clone(base);
    const io = fakeIO(got, { p: null });
    const s3 = { cfg: {} as any, client: { list: async () => ({ contents: [], isTruncated: true }) } } as VolS3;
    io.listObjects = (_kind, shard) => listObjects(s3, `o/${shard}`);
    await expect(sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, mapCacheShas: 0, parallel: 1 })).rejects.toThrow('no continuation token');
    expect(keys(got)).toEqual(keys(base));
  });

  test('a missing map of a live volume holds every delete, and the org is still walked and billed', async () => {
    const base = world(5, 6, 10);
    const seg = base.vols[0]!.roots[1]!.segments[0]!;
    const segBlocks = base.maps.get(seg)!;
    base.maps.delete(seg);
    const got = clone(base);
    const dir = await mkdtemp(join(tmpdir(), 'held-reach-'));
    const withReach = () => {
      const io = fakeIO(got, { p: null });
      io.loadReach = async (v, dst) => { const f = join(dir, v.id); if (!(await Bun.file(f).exists())) return false; await Bun.write(dst, Bun.file(f)); return true; };
      io.saveReach = async (v, src) => { await Bun.write(join(dir, v.id), Bun.file(src)); };
      return io;
    };
    const opts = { now: NOW, trashMs: TRASH_MS, shards: 256, shardsPerPass: 16 };
    try {
      const out = await sweepSharded(withReach(), opts);
      expect(out.complete).toBe(true);
      // The reason names the volume and the root that reference it, ahead of the sha.
      expect(out.held).toBe(`volume ${base.vols[0]!.id} root ${base.vols[0]!.roots[1]!.key}: maps/${seg} is referenced but missing`);
      expect(out.brokenRoots).toEqual([{ volumeId: base.vols[0]!.id, commitId: base.vols[0]!.roots[1]!.key, segment: seg, held: true }]);
      expect(keys(got)).toEqual(keys(base));
      expect(out.quarantined).toBe(0);
      expect(out.kept).toBeGreaterThan(0);
      // Billed as a whole-org run bills, for every volume (the caller leaves the broken one's out).
      expect(out.bill).not.toBeNull();
      for (const v of base.vols.filter((x) => !x.deleted).slice(1)) expect(out.bill!.get(v.id)).toBeGreaterThan(0);
      expect(out.census).toBeUndefined();
      // The broken volume's walk is never recorded: the next run walks it, and holds, again.
      const again = await sweepSharded(withReach(), { ...opts, now: NOW + H });
      expect(again.held).toBe(out.held);
      expect(keys(got)).toEqual(keys(base));
      // Repaired, the next run deletes again.
      got.maps.set(seg, segBlocks);
      const fixed = await sweepSharded(withReach(), { ...opts, now: NOW + 2 * H });
      expect(fixed.held).toBeUndefined();
      expect(fixed.quarantined).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a live volume whose commit root is gone holds every delete; a deleted volume\'s is skipped', async () => {
    const base = world(5, 6, 10);
    const got = clone(base);
    const io = fakeIO(got, { p: null });
    const gone = base.vols[0]!.roots[0]!.key;
    const readRoot = io.readRoot.bind(io);
    io.readRoot = async (r) => (r.imageKey === gone ? null : readRoot(r));
    const out = await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4 });
    expect(out.complete).toBe(true);
    expect(out.held).toBe(`volume ${base.vols[0]!.id}: commit root missing: ${gone}`);
    expect(keys(got)).toEqual(keys(base));
  });

  describe('a retained old version naming a missing map segment', () => {
    // vol000 (live): roots c0, c1, c2, the head c2; every commit a day old.
    const setup = (missingIn: number[]) => {
      const base = world(5, 6, 10);
      const v = base.vols[0]!;
      v.headCommitId = 'c2';
      const seg = sha('gone-seg');
      // The missing segment names blocks nothing else names, old enough to reclaim.
      const only = [sha('only-1'), sha('only-2')];
      for (const b of only) base.store.set(okey('blocks', b), { size: 7, mtimeMs: NOW - 100 * H });
      base.store.set(okey('maps', seg), { size: 7, mtimeMs: NOW - 100 * H });
      for (const i of missingIn) v.roots[i]!.segments.push(seg);
      const got = clone(base);
      const io = fakeIO(got, { p: null });
      io.roots = async (x: SweepVolume) => (x as Vol).roots.map((r, i) => ({ imageKey: r.key, indexKey: r.key, ...(x.id === v.id ? { commitId: `c${i}`, createdAtMs: NOW - 24 * H } : {}) })) as SweepRoot[];
      // No read finds it (the store keeps the segment's object, but its bytes are gone everywhere a read looks).
      const readMap = io.readMap.bind(io);
      io.readMap = async (s: string) => (s === seg ? null : readMap(s));
      return { base, got, io, v, seg, only };
    };
    const opts = { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, parallel: 1 };

    test('fences only itself: the org is swept, the root\'s other blocks are kept, the outcome names it', async () => {
      const { base, got, io, v, seg, only } = setup([1]);
      const out = await sweepSharded(io, opts);
      expect(out.complete).toBe(true);
      expect(out.brokenRoots).toEqual([{ volumeId: v.id, commitId: 'c1', segment: seg }]);
      expect(out.quarantined).toBeGreaterThan(0);
      // Everything any readable root reaches is still where it was: c1's own
      // pages and other segments included, and the missing segment's sha.
      for (const r of base.vols.filter((x) => !x.deleted).flatMap((x) => x.roots)) {
        for (const s of [...r.pages, ...r.segments, ...r.segments.flatMap((g) => (g === seg ? [] : base.maps.get(g) ?? []))]) {
          for (const kind of KINDS) if (base.store.has(okey(kind, s))) expect(got.store.has(okey(kind, s))).toBe(true);
        }
      }
      // What only the missing segment named is reclaimed like any garbage.
      for (const b of only) expect(got.store.has(okey('blocks', b))).toBe(false);
    });

    test('the head naming it holds the org\'s deletes, nothing deleted', async () => {
      const { base, got, io, v, seg } = setup([2]);
      const out = await sweepSharded(io, opts);
      expect(out.held).toBe(`volume ${v.id} root c2: maps/${seg} is referenced but missing`);
      expect(out.brokenRoots).toEqual([{ volumeId: v.id, commitId: 'c2', segment: seg, held: true }]);
      expect(keys(got)).toEqual(keys(base));
    });

    test('a segment fenced by an old version and named by the head too aborts, whichever reads it first', async () => {
      for (const order of [[1, 2], [2, 1]]) {
        const { base, got, io, v } = setup([1, 2]);
        const roots = io.roots.bind(io);
        io.roots = async (x: SweepVolume) => { const rs = await roots(x); return x.id === v.id ? [rs[0]!, ...order.map((i) => rs[i]!)] : rs; };
        const out = await sweepSharded(io, opts);
        expect(out.held).toContain('is referenced but missing');
        expect(out.brokenRoots!.every((b) => b.held)).toBe(true);
        expect(keys(got)).toEqual(keys(base));
      }
    });

    test('a volume whose head is not known holds the org\'s deletes', async () => {
      const { base, got, io, v } = setup([1]);
      v.headCommitId = undefined;
      const out = await sweepSharded(io, opts);
      expect(out.held).toContain('is referenced but missing');
      expect(keys(got)).toEqual(keys(base));
    });
  });

  test('a progress save that fails does not stop the saves after it', async () => {
    const base = world(9, 12, 20);
    const got = clone(base);
    const progress = { p: null as SweepProgress | null };
    const io = fakeIO(got, progress, { failAfterLists: 8 * 6 });
    let saves = 0;
    const save = io.saveProgress.bind(io);
    // The second shard's save meets a dropped connection; the rest land.
    io.saveProgress = async (p) => { if (++saves === 3) throw new Error('write CONNECTION_ENDED'); await save(p); };
    const opts = { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, mapCacheShas: 0, parallel: 1, shardParallel: 1 };
    await expect(sweepSharded(io, opts)).rejects.toThrow('503');
    expect(progress.p!.done).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  test('progress of a run older than MAX_RUN_AGE_MS is not resumed', async () => {
    const progress = { p: { now: NOW - MAX_RUN_AGE_MS - H, shards: 16, done: [0, 1, 2], bill: { vol000: 999 }, counters: { live: 1, listed: 1, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0, deletedMissing: 0 } } as SweepProgress };
    const out = await sweepSharded(fakeIO(world(2, 6, 10), progress), { now: NOW, trashMs: TRASH_MS, shards: 16 });
    expect(out.resumed).toBe(false);
    expect(out.now).toBe(NOW);
  });
});

describe('a spill left by a sweep that died mid-run is removed by the next sweep', () => {
  test('dead owners, this process\'s unopened spills and pre-pid spills older than it go; live ones stay', async () => {
    const base = await mkdtemp(join(tmpdir(), 'reap-'));
    try {
      const dead = 2 ** 22 + 12345; // above any default pid_max on the test hosts
      const mk = async (name: string, ageMs = 0) => {
        await mkdir(join(base, name));
        await writeFile(join(base, name, 'pass-0'), 'x');
        if (ageMs) { const t = new Date(Date.now() - ageMs); await utimes(join(base, name), t, t); }
      };
      await mk(`pt-vol-sweep-${dead}-abc123`);
      await mk(`pt-vol-sweep-${process.pid}-mine01`);
      await mk(`pt-vol-sweep-${process.pid}-7-left01`);   // this pid, a close that failed
      await mk(`pt-vol-sweep-${process.ppid}-parent`);
      await mk('pt-vol-sweep-gikO9n', 3600_000);   // legacy, older than this process
      await mk('pt-vol-sweep-fresh1');             // legacy, newer than this process
      await mk('unrelated-dir', 3600_000);
      const bootMs = Date.now() - 60_000;
      const reaped = await reapDeadSpills(base, process.pid, bootMs, new Set([join(base, `pt-vol-sweep-${process.pid}-mine01`)]));
      expect(reaped.sort()).toEqual([`pt-vol-sweep-${dead}-abc123`, `pt-vol-sweep-${process.pid}-7-left01`, 'pt-vol-sweep-gikO9n'].sort());
      expect((await readdir(base)).sort()).toEqual(
        [`pt-vol-sweep-${process.pid}-mine01`, `pt-vol-sweep-${process.ppid}-parent`, 'pt-vol-sweep-fresh1', 'unrelated-dir'].sort());
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test('a missing base is not an error', async () => {
    expect(await reapDeadSpills(join(tmpdir(), 'does-not-exist-' + process.pid))).toEqual([]);
  });
});

// Prod 2026-11-06: a _platform dry run spilled past the 13 GB free on the CP's
// root disk and stopped only on ENOSPC, with the disk already full.
describe('a spill stops at its disk floor', () => {
  const GiB = 2 ** 30;
  // Real files, up to two whole sweeps: 3 s on a quiet runner, past bun's default
  // 5 s on a loaded one (Dev 5629d0193, 2026-11-06).
  const SPILL_TEST_MS = 60_000;
  // One pass and ~5 MB of records: buffers of ~1.2 MB fill during the walk. A
  // smaller walk flushes only at seal, and would not exercise the mid-walk stop.
  const run = async (spillDisk: { minFreeBytes?: number; checkBytes?: number; freeBytes?: (d: string) => Promise<number> }) => {
    const got = clone(world(3, 120, 200));
    const before = [...got.store.keys()].sort();
    const base = await mkdtemp(join(tmpdir(), 'spill-floor-'));
    const attempt = sweepSharded(fakeIO(got, { p: null }), { now: NOW, trashMs: TRASH_MS, shards: 1, shardsPerPass: 1, parallel: 4, tmpDir: base, spillDisk });
    return { got, before, base, attempt };
  };

  test('a disk already under the floor starts no walk and writes no spill', async () => {
    const { got, before, base, attempt } = await run({ minFreeBytes: 4 * GiB, freeBytes: async () => GiB });
    await expect(attempt).rejects.toThrow('spill stopped at the disk floor: 1.0 GiB free');
    expect([...got.store.keys()].sort()).toEqual(before);
    expect(await readdir(base)).toEqual([]);
    await rm(base, { recursive: true, force: true });
  }, SPILL_TEST_MS);

  test('a disk that falls under it mid-walk stops the sweep, deletes nothing and removes the spill', async () => {
    let reads = 0;
    const { got, before, base, attempt } = await run({
      minFreeBytes: 4 * GiB, checkBytes: 1, freeBytes: async () => (++reads > 1 ? GiB : 13 * GiB),
    });
    await expect(attempt).rejects.toBeInstanceOf(SweepAbort);
    expect(reads).toBeGreaterThan(1);
    expect([...got.store.keys()].sort()).toEqual(before);
    expect(await readdir(base)).toEqual([]);
    await rm(base, { recursive: true, force: true });
  }, SPILL_TEST_MS);

  // Prod 2026-11-14 03:09: statfs answered slowly under I/O pressure, writes went on meanwhile, and a 4 GiB floor
  // stopped the spill at 0.3 GiB free on the CP's root disk. Bytes queued since the last read count against it.
  test('a free-space read that never moves still stops the spill once what it queued since would cross the floor', async () => {
    let reads = 0;
    const { got, before, base, attempt } = await run({
      minFreeBytes: 4 * GiB, freeBytes: async () => { reads++; return 4 * GiB + 2 ** 20; },   // 1 MiB above, never updated
    });
    await expect(attempt).rejects.toThrow('estimated: last read less');
    expect(reads).toBeGreaterThan(0);
    expect([...got.store.keys()].sort()).toEqual(before);
    expect(await readdir(base)).toEqual([]);
    await rm(base, { recursive: true, force: true });
  }, SPILL_TEST_MS);

  test('above the floor a sweep decides what it decided without one', async () => {
    const { got, base, attempt } = await run({ minFreeBytes: GiB, checkBytes: 1, freeBytes: async () => 13 * GiB });
    const out = await attempt;
    const plain = clone(world(3, 120, 200));
    const ref = await sweepSharded(fakeIO(plain, { p: null }), { now: NOW, trashMs: TRASH_MS, shards: 1, shardsPerPass: 1, parallel: 4 });
    expect(out.complete).toBe(true);
    expect([...got.store.keys()].sort()).toEqual([...plain.store.keys()].sort());
    expect(out.quarantined).toBe(ref.quarantined);
    await rm(base, { recursive: true, force: true });
  }, SPILL_TEST_MS);

  test('the spill goes to the candidate with the most free space, after every candidate\'s leftovers are removed', async () => {
    const a = await mkdtemp(join(tmpdir(), 'spill-a-'));
    const b = await mkdtemp(join(tmpdir(), 'spill-b-'));
    const prev = process.env.STATE_DIRECTORY;
    process.env.STATE_DIRECTORY = `${a}:${b}`;
    try {
      const dead = 2 ** 22 + 4321;
      await mkdir(join(a, `pt-vol-sweep-${dead}-x`));
      await writeFile(join(a, `pt-vol-sweep-${dead}-x`, 'pass-0'), 'x');
      await mkdir(join(b, `pt-vol-sweep-${process.pid}-9-y`));
      const seen = new Set<string>();
      const kept: string[][] = [];
      const got = clone(world(3, 120, 200));
      const plain = clone(world(3, 120, 200));
      const out = await sweepSharded(fakeIO(got, { p: null }), {
        now: NOW, trashMs: TRASH_MS, shards: 1, shardsPerPass: 1, parallel: 4,
        spillDisk: { checkBytes: 1, minFreeBytes: GiB, freeBytes: async (d) => {
          seen.add(d);
          if (d === b) kept.push(await readdir(b));
          return d === b ? 20 * GiB : 5 * GiB;
        } },
      });
      const ref = await sweepSharded(fakeIO(plain, { p: null }), { now: NOW, trashMs: TRASH_MS, shards: 1, shardsPerPass: 1, parallel: 4, tmpDir: a });
      expect(out.complete).toBe(true);
      expect(out.quarantined).toBe(ref.quarantined);
      expect([...got.store.keys()].sort()).toEqual([...plain.store.keys()].sort());
      expect(seen.has(a) && seen.has(b)).toBe(true);
      // Mid-walk reads are of b, which held this sweep's spill and nothing else.
      expect(kept.some((names) => names.length === 1 && names[0]!.startsWith(`pt-vol-sweep-${process.pid}-`) && names[0] !== `pt-vol-sweep-${process.pid}-9-y`)).toBe(true);
      expect(await readdir(a)).toEqual([]);
      expect(await readdir(b)).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.STATE_DIRECTORY; else process.env.STATE_DIRECTORY = prev;
      await rm(a, { recursive: true, force: true });
      await rm(b, { recursive: true, force: true });
    }
  }, SPILL_TEST_MS);

  test('free space it cannot read does not stop a sweep', async () => {
    const { base, attempt } = await run({ checkBytes: 1, freeBytes: async () => { throw new Error('statfs EIO'); } });
    expect((await attempt).complete).toBe(true);
    await rm(base, { recursive: true, force: true });
  }, SPILL_TEST_MS);
});

// 2026-11-09 Scaleway lost the bytes of Kortix's idx/d62a460b… (HEAD 25,412 bytes, every GET broke off empty).
// It was garbage, so the sweep tried to move it to trash every night; CopyObject answered 500 and the org's
// pass aborted on it, its bill unrefreshed and nothing reclaimed.
describe('a candidate whose bytes the store lost', () => {
  const opts = { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, mapCacheShas: 0, parallel: 1 };
  const candidatesOf = (base: World) => {
    const w = clone(base);
    wholeOrg(w);
    return keys(base).filter((k) => !k.startsWith('o/trash/') && !w.store.has(k));
  };
  const trashOf = (key: string) => {
    const m = /^o\/(blocks|maps|idx)\/..\/(.+)$/.exec(key)!;
    return tkey(m[1] as ObjKind, m[2]!);
  };
  const losing = (w: World, lost: Set<string>, unreadable?: (k: string) => Promise<boolean>) => {
    const io = fakeIO(w, { p: null });
    const copy = io.copy.bind(io);
    io.copy = async (src: string, dst: string) => {
      if (lost.has(src)) throw new Error('CopyObject HTTP 500: an unexpected error has occurred');
      return copy(src, dst);
    };
    if (unreadable) io.unreadable = unreadable;
    return io;
  };

  test('is left in place and counted, and the rest of the pass and the bill go on', async () => {
    const base = world(9, 12, 20);
    const [lost] = candidatesOf(base);
    expect(lost).toBeDefined();
    const want = clone(base);
    const ref = wholeOrg(want);
    const got = clone(base);
    const out = await sweepSharded(losing(got, new Set([lost!]), async (k) => k === lost), opts);
    expect(out.complete).toBe(true);
    expect(out.unreadable).toBe(1);
    expect(out.quarantined).toBe(ref.res.quarantined - 1);
    expect(got.store.has(lost!)).toBe(true);                      // nothing deleted without its copy
    expect(got.store.has(trashOf(lost!))).toBe(false);
    expect(keys(got)).toEqual([...keys(want).filter((k) => k !== trashOf(lost!)), lost!].sort());
    expect(new Map([...out.bill!].filter(([, b]) => b > 0))).toEqual(ref.bill);
  });

  test('any other copy failure still aborts, and so does an IO that cannot tell', async () => {
    const base = world(9, 12, 20);
    const [lost] = candidatesOf(base);
    for (const unreadable of [async () => false, async () => { throw new Error('HEAD 503'); }, undefined]) {
      const got = clone(base);
      await expect(sweepSharded(losing(got, new Set([lost!]), unreadable), opts)).rejects.toThrow('CopyObject HTTP 500');
      expect(got.store.has(lost!)).toBe(true);
    }
  });

  // 2026-12-07..15 9SXKPT: 29 of 36 maps under one key prefix answered HEAD but no GET. Past the cap the
  // org's whole sweep aborted, every night, so none of its volumes was measured.
  test(`more than UNREADABLE_MAX (${UNREADABLE_MAX}) in one run is the store failing: the run holds its deletes and still bills`, async () => {
    const base = world(9, 40, 20);
    const lost = new Set(candidatesOf(base).slice(0, UNREADABLE_MAX + 1));
    expect(lost.size).toBe(UNREADABLE_MAX + 1);
    const ref = wholeOrg(clone(base));
    const got = clone(base);
    // One kind at a time: kinds side by side may empty their trash before another kind's copies fail.
    const out = await sweepSharded(losing(got, lost, async (k) => lost.has(k)), { ...opts, shards: 1, shardsPerPass: 1, kindParallel: 1 });
    expect(out.complete).toBe(true);
    expect(out.held).toContain('the object store, not one object');
    expect(out.unreadable).toBe(UNREADABLE_MAX + 1);
    expect(out.quarantined).toBe(0);                              // the lost ones list first: nothing moved past them
    expect(out.kept).toBeGreaterThan(0);                          // the rest stays where it is
    expect(out.trashDeleted).toBe(0);
    expect(out.trashRestored).toBe(0);
    for (const k of lost) expect(got.store.has(k)).toBe(true);
    for (const k of keys(base)) expect(got.store.has(k) || (!k.startsWith('o/trash/') && got.store.has(trashOf(k)))).toBe(true);
    expect(new Map([...out.bill!].filter(([, b]) => b > 0))).toEqual(ref.bill);
    expect(out.heldVolumes).toBeUndefined();                      // the walk was whole: every volume is billed
  });

  test('a store hold first does not hide a live volume a later walk holds: heldVolumes names it', async () => {
    const base = world(9, 40, 20);
    const lost = new Set(candidatesOf(base).slice(0, UNREADABLE_MAX + 1));
    const v = base.vols[1]!;
    expect(v.deleted).toBe(false);
    const gone = v.roots[1]!.key;
    const got = clone(base);
    const io = losing(got, lost, async (k) => lost.has(k));
    // The root reads until the store has held, and is gone in every walk after.
    let failed = 0;
    const copy = io.copy.bind(io);
    io.copy = async (src: string, dst: string) => { try { return await copy(src, dst); } catch (e) { failed++; throw e; } };
    const readRoot = io.readRoot.bind(io);
    io.readRoot = async (r) => (r.imageKey === gone && failed > UNREADABLE_MAX ? null : readRoot(r));
    const out = await sweepSharded(io, { ...opts, shards: 16, shardsPerPass: 1, kindParallel: 1, spillBudget: 1 });
    expect(out.complete).toBe(true);
    expect(out.walks).toBeGreaterThan(1);
    expect(out.held).toContain('the object store, not one object'); // the reason held first
    expect(out.heldVolumes).toEqual([v.id]);                         // what gc.ts leaves unbilled
  });
});

// 2026-11-15 05:26 9SXKPT: one recipe's CopyObject to trash answered 408 RequestTimeout ("Client connection
// timeout or client closed it") through every retry, and the org's whole pass aborted, nothing deleted.
describe('a candidate whose copy fails only for now', () => {
  const opts = { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, mapCacheShas: 0, parallel: 1 };
  const candidatesOf = (base: World) => {
    const w = clone(base);
    wholeOrg(w);
    return keys(base).filter((k) => !k.startsWith('o/trash/') && !w.store.has(k));
  };
  const trashOf = (key: string) => {
    const m = /^o\/(blocks|maps|idx)\/..\/(.+)$/.exec(key)!;
    return tkey(m[1] as ObjKind, m[2]!);
  };
  const timeout = 'CopyObject src -> dst: HTTP 408: <Error><Code>RequestTimeout</Code><Message>Client connection timeout or client closed it.</Message></Error>';
  const timingOut = (w: World, slow: Set<string>, transient?: (e: unknown) => boolean) => {
    const io = fakeIO(w, { p: null });
    const copy = io.copy.bind(io);
    io.copy = async (src: string, dst: string) => {
      if (slow.has(src)) throw new Error(timeout);
      return copy(src, dst);
    };
    io.unreadable = async () => false; // HEAD and a read answer: the bytes are there
    if (transient) io.transient = transient;
    return io;
  };
  const isTimeout = (e: unknown) => /RequestTimeout/.test((e as Error)?.message ?? '');

  test('is left in place for the next pass, and the rest of the pass and the bill go on', async () => {
    const base = world(9, 12, 20);
    const [slow] = candidatesOf(base);
    expect(slow).toBeDefined();
    const want = clone(base);
    const ref = wholeOrg(want);
    const got = clone(base);
    const out = await sweepSharded(timingOut(got, new Set([slow!]), isTimeout), opts);
    expect(out.complete).toBe(true);
    expect(out.copyDeferred).toBe(1);
    expect(out.unreadable ?? 0).toBe(0);
    expect(out.quarantined).toBe(ref.res.quarantined - 1);
    expect(got.store.has(slow!)).toBe(true);                      // nothing deleted without its copy
    expect(got.store.has(trashOf(slow!))).toBe(false);
    expect(keys(got)).toEqual([...keys(want).filter((k) => k !== trashOf(slow!)), slow!].sort());
    expect(new Map([...out.bill!].filter(([, b]) => b > 0))).toEqual(ref.bill);
  });

  test('the next pass moves it once the store answers', async () => {
    const base = world(9, 12, 20);
    const [slow] = candidatesOf(base);
    const got = clone(base);
    await sweepSharded(timingOut(got, new Set([slow!]), isTimeout), opts);
    const out = await sweepSharded(timingOut(got, new Set(), isTimeout), { ...opts, now: NOW + 1 });
    expect(out.complete).toBe(true);
    expect(out.copyDeferred ?? 0).toBe(0);
    expect(got.store.has(slow!)).toBe(false);
    expect(got.store.has(trashOf(slow!))).toBe(true);
  });

  test('a failure the IO does not call transient still aborts, and so does an IO without the hook', async () => {
    const base = world(9, 12, 20);
    const [slow] = candidatesOf(base);
    for (const transient of [() => false, undefined]) {
      const got = clone(base);
      await expect(sweepSharded(timingOut(got, new Set([slow!]), transient), opts)).rejects.toThrow('RequestTimeout');
      expect(got.store.has(slow!)).toBe(true);
    }
  });

  test(`more than COPY_DEFER_MAX (${COPY_DEFER_MAX}) in one run is the store failing: the run holds its deletes and still bills`, async () => {
    const base = world(9, 40, 20);
    const slow = new Set(candidatesOf(base).slice(0, COPY_DEFER_MAX + 1));
    expect(slow.size).toBe(COPY_DEFER_MAX + 1);
    const ref = wholeOrg(clone(base));
    const got = clone(base);
    const one = { ...opts, shards: 1, shardsPerPass: 1, kindParallel: 1 };
    const out = await sweepSharded(timingOut(got, slow, isTimeout), one);
    expect(out.complete).toBe(true);
    expect(out.held).toContain('the object store, not one object');
    expect(out.copyDeferred).toBe(COPY_DEFER_MAX + 1);
    expect(out.quarantined).toBe(0);
    expect(out.kept).toBeGreaterThan(0);
    expect(out.trashDeleted).toBe(0);
    expect(out.trashRestored).toBe(0);
    for (const k of slow) expect(got.store.has(k)).toBe(true);
    for (const k of keys(base)) expect(got.store.has(k) || (!k.startsWith('o/trash/') && got.store.has(trashOf(k)))).toBe(true);
    expect(new Map([...out.bill!].filter(([, b]) => b > 0))).toEqual(ref.bill);
    // Once the store answers, the next run moves them and empties the trash again.
    const next = await sweepSharded(timingOut(got, new Set(), isTimeout), { ...one, now: NOW + 1 });
    expect(next.complete).toBe(true);
    expect(next.held).toBeUndefined();
    for (const k of slow) { expect(got.store.has(k)).toBe(false); expect(got.store.has(trashOf(k))).toBe(true); }
    expect(next.trashDeleted).toBeGreaterThan(0);
  });
});
