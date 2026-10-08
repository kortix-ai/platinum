// The sharded block sweep must decide exactly what the whole-org sweep decided:
// a shard that disagrees either deletes a live block or bills the wrong volume.
// Checked against a direct whole-org computation over a synthetic org, for every
// shard layout, plus the memory bound that is the point of sharding.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { attributeUniqueBytes, sweepCandidates, type Listed } from './gc';
import { MapCache, sweepSharded, trashAction, SweepAbort, type SweepIO, type SweepProgress, type SweepRoot, type SweepVolume } from './sweep';
import type { ObjKind } from './s3';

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

function fakeIO(w: World, progress: { p: SweepProgress | null }, opts: { pageSize?: number; failAfterMapReads?: number } = {}): SweepIO & { mapReads: number } {
  const list = async function* (prefix: string) {
    for (const k of [...w.store.keys()].filter((k) => k.startsWith(prefix)).sort()) {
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
    listObjects: (kind: ObjKind, shard: string) => list(`o/${kind}/${shard}`),
    listTrash: (kind: ObjKind, shard: string) => list(`o/trash/${kind}/${shard}`),
    objKey: okey,
    trashKey: tkey,
    async stat(k: string) {
      const o = w.store.get(k);
      return o ? { mtimeMs: w.claimed.has(k) ? o.mtimeMs + 1 : o.mtimeMs } : null;
    },
    async copy(src: string, dst: string) { const o = w.store.get(src); if (o) w.store.set(dst, { ...o, mtimeMs: NOW }); },
    async del(k: string) { w.store.delete(k); },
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
        const { bill, complete, resumed, now, peakLive, peakMapCache, mapReads, ...counters } = out;
        expect(counters).toEqual(ref.res);
        expect(complete).toBe(true);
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
  // This exercises the full synthetic object set twice; the invariant is
  // retained memory, not laptop-speed completion on a shared CI CPU.
  }, 30_000);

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
    // Enough map reads for the first pass's walk, not the second's.
    const perWalk = base.vols.reduce((n, v) => n + new Set(v.roots.flatMap((r) => r.segments)).size, 0);
    const opts = { now: NOW, trashMs: TRASH_MS, shards: 16, shardsPerPass: 4, mapCacheShas: 0, parallel: 1 };
    await expect(sweepSharded(fakeIO(got, progress, { failAfterMapReads: perWalk + 1 }), opts)).rejects.toThrow('503');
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

  test('a missing map of a live volume aborts before any shard deletes', async () => {
    const base = world(5, 6, 10);
    base.maps.delete(base.vols[0]!.roots[1]!.segments[0]!);
    const got = clone(base);
    await expect(sweepSharded(fakeIO(got, { p: null }), { now: NOW, trashMs: TRASH_MS, shards: 256, shardsPerPass: 16 })).rejects.toBeInstanceOf(SweepAbort);
    expect(keys(got)).toEqual(keys(base));
  });

  test('stale progress from an older run is not resumed', async () => {
    const progress = { p: { now: NOW - 30 * H, shards: 16, done: [0, 1, 2], bill: { vol000: 999 }, counters: { live: 1, listed: 1, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0, deletedMissing: 0 } } as SweepProgress };
    const out = await sweepSharded(fakeIO(world(2, 6, 10), progress), { now: NOW, trashMs: TRASH_MS, shards: 16 });
    expect(out.resumed).toBe(false);
    expect(out.now).toBe(NOW);
  });
});
