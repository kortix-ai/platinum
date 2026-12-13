// Shared volumes in the block sweep (vol/sweep.ts): a shared volume stores
// its chunks in its org's store in format 2 (a recipe per chunk, keyed by the
// chunk's sha256), so what it reaches is the chunks its metadata service
// names (io.sharedReach, vol/sharedfsReach.ts), resolved to packs as a
// chunked volume's blocks are. Objects a block volume also reaches are billed
// to the block volume; a reach that cannot be read aborts the sweep.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { sweepSharded, type SweepIO, type SweepProgress, type SweepRoot, type SweepVolume } from './sweep';
import { sharedfsReach } from './sharedfsReach';
import type { ObjKind } from './s3';

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 22, 12, 0, 0);
const TRASH_MS = 48 * H;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const okey = (kind: ObjKind, s: string) => `o/${kind}/${s.slice(0, 2)}/${s}`;
const tkey = (kind: ObjKind, s: string) => `o/trash/${kind}/${s}`;
type Obj = { size: number; mtimeMs: number };

/**
 * Block volume B (format 2) reaches chunk c1 (recipe -> pack p1). Shared
 * volume S reaches c1 and c2 (recipe -> packs p1, p2). Strays: recipe c9 and
 * pack p9, old and named by nobody.
 */
function world() {
  const [c1, c2, c9] = ['c1', 'c2', 'c9'].map(sha);
  const [p1, p2, p9] = ['p1', 'p2', 'p9'].map(sha);
  const segB = sha('segB');
  const store = new Map<string, Obj>();
  const old = (size: number) => ({ size, mtimeMs: NOW - 100 * H });
  for (const r of [c1, c2, c9]) store.set(okey('recipes', r), old(300));
  for (const p of [p1, p2, p9]) store.set(okey('packs', p), old(8000));
  store.set(okey('maps', segB), old(100));
  const recipes = new Map([[c1, [p1]], [c2, [p1, p2]]]);
  const vols: SweepVolume[] = [
    // S is older than B, but ranked after it (gc.ts: shared volumes' ageKey)
    { id: 'volS', ageKey: '~~1|volS', deleted: false, chunked: true, sharedfs: true },
    { id: 'volB', ageKey: '2|volB', deleted: false, chunked: true },
  ];
  return { c1, c2, c9, p1, p2, p9, segB, store, recipes, vols };
}

function fakeIO(w: ReturnType<typeof world>, reach: (v: SweepVolume) => AsyncIterable<Buffer>): SweepIO {
  const list = async function* (prefix: string) {
    for (const k of [...w.store.keys()].filter((k) => k.startsWith(prefix)).sort()) {
      const o = w.store.get(k);
      if (o) yield { key: k, size: o.size, mtimeMs: o.mtimeMs };
    }
  };
  const progress: { p: SweepProgress | null } = { p: null };
  return {
    async *volumes() { yield w.vols; },
    async roots(v) {
      if (v.sharedfs) return [];
      return [{ imageKey: `root-${v.id}`, indexKey: `root-${v.id}`, commitId: `vc_${v.id}` }] as SweepRoot[];
    },
    async readRoot() { return { segments: [w.segB], pages: [] }; },
    async readMap(s) { return s === w.segB ? [w.c1] : null; },
    async readRecipe(s) {
      const packs = w.recipes.get(s);
      return packs ? Buffer.concat(packs.map((p) => Buffer.from(p, 'hex'))) : null;
    },
    async chunked() { return true; },
    sharedReach: reach,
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
  };
}

const lines = (shas: string[], end = true) => new Response(shas.join('\n') + (end ? '\nend\n' : '\n'));

describe('shared volumes in the block sweep', () => {
  test('a shared volume keeps the recipes and packs of what it reaches; block volumes are billed first', async () => {
    const w = world();
    const io = fakeIO(w, (v) => sharedfsReach(v.id, async () => lines([w.c1, w.c2])));
    const out = await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 });
    expect(out.complete).toBe(true);
    for (const c of [w.c1, w.c2]) expect(w.store.has(okey('recipes', c))).toBe(true);
    for (const p of [w.p1, w.p2]) expect(w.store.has(okey('packs', p))).toBe(true);
    expect(w.store.has(okey('recipes', w.c9))).toBe(false);
    expect(w.store.has(okey('packs', w.p9))).toBe(false);
    // c1 and p1 both volumes reach: the block volume's; c2 and p2 the shared one's
    expect(out.bill!.get('volB')).toBe(100 + 300 + 8000);
    expect(out.bill!.get('volS')).toBe(300 + 8000);
  });

  test('a shared drive retains both metadata chunks and the map of a legacy commit in expired trash', async () => {
    const w = world();
    w.vols = w.vols.filter((v) => v.sharedfs);
    w.store.set(tkey('maps', w.segB), w.store.get(okey('maps', w.segB))!);
    w.store.delete(okey('maps', w.segB));
    const io = fakeIO(w, (v) => sharedfsReach(v.id, async () => lines([w.c2])));
    io.roots = async () => [{ imageKey: 'legacy-image', indexKey: 'legacy-index', commitId: 'legacy' }];
    const out = await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4 });
    expect(out.complete).toBe(true);
    expect(w.store.has(okey('maps', w.segB))).toBe(true);
    expect(w.store.has(okey('recipes', w.c1))).toBe(true);
    expect(w.store.has(okey('recipes', w.c2))).toBe(true);
    expect(w.store.has(okey('recipes', w.c9))).toBe(false);
  });

  test('a reach cut short on every try aborts the sweep before it deletes anything', async () => {
    const w = world();
    const io = fakeIO(w, (v) => sharedfsReach(v.id, async () => lines([w.c1, w.c2], false)));
    await expect(sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4, sharedReachRetryMs: [0, 0, 0] })).rejects.toThrow('cut short');
    for (const k of [okey('recipes', w.c9), okey('packs', w.p9), okey('packs', w.p2)]) expect(w.store.has(k)).toBe(true);
  });

  test('a reach that cannot be fetched on any try aborts the sweep', async () => {
    const w = world();
    const io = fakeIO(w, (v) => sharedfsReach(v.id, async () => { throw new Error('connection refused'); }));
    await expect(sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4, sharedReachRetryMs: [0, 0, 0] })).rejects.toThrow('reach not read');
    expect(w.store.has(okey('packs', w.p9))).toBe(true);
  });

  test('a reach that fails or is cut short is read again; one read to its end completes the org', async () => {
    for (const first of ['throws', 'cut short', 'service error'] as const) {
      const w = world();
      let tries = 0;
      const io = fakeIO(w, (v) => sharedfsReach(v.id, async () => {
        tries++;
        if (tries === 1 && first === 'throws') throw new Error('the shared volume service could not complete the request; try again');
        if (tries === 1 && first === 'cut short') return lines([w.c1], false);
        if (tries < 3 && first === 'service error') throw new Error('503');
        return lines([w.c1, w.c2]);
      }));
      const out = await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4, sharedReachRetryMs: [0, 0, 0] });
      expect(out.complete).toBe(true);
      expect(tries).toBe(first === 'service error' ? 3 : 2);
      // c2 and p2, which only the shared volume reaches, kept: the partial first read was not the reach.
      for (const k of [okey('recipes', w.c2), okey('packs', w.p2), okey('packs', w.p1)]) expect(w.store.has(k)).toBe(true);
      expect(w.store.has(okey('packs', w.p9))).toBe(false);
    }
  });

  test('a reach is tried 1 + the number of waits times before the org aborts', async () => {
    const w = world();
    let tries = 0;
    const io = fakeIO(w, (v) => sharedfsReach(v.id, async () => { tries++; return lines([w.c1], false); }));
    await expect(sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4, sharedReachRetryMs: [0, 0, 0] })).rejects.toThrow('reach cut short (4 tries)');
    expect(tries).toBe(4);
    expect(w.store.has(okey('packs', w.p9))).toBe(true);
  });

  test('without the shared volume service (keep): nothing is deleted, the block volume is billed as usual', async () => {
    const w = world();
    // an old stray in the trash, past its window: a normal run deletes it
    w.store.set(tkey('packs', sha('gone')), { size: 10, mtimeMs: NOW - 100 * H });
    const before = new Set(w.store.keys());
    const io = fakeIO(w, () => { throw new Error('the shared reach must not be read in keep mode'); });
    const out = await sweepSharded(io, { now: NOW, trashMs: TRASH_MS, shards: 16, parallel: 4, keep: true });
    expect(out.complete).toBe(true);
    // c2 and p2 (only the shared volume reaches them) and the strays are all still there
    expect(new Set(w.store.keys())).toEqual(before);
    expect([out.quarantined, out.trashDeleted]).toEqual([0, 0]);
    expect(out.kept).toBe(4); // c2, c9, p2, p9: unreferenced to a walk without the shared volume
    expect(out.bill!.get('volB')).toBe(100 + 300 + 8000);
    expect(out.bill!.has('volS')).toBe(false);
    expect(out.census).toBeUndefined();
  });

  test('a reach is read in batches and checked line by line', async () => {
    const many = Array.from({ length: 10_000 }, (_, i) => sha(`x${i}`));
    let n = 0;
    for await (const b of sharedfsReach('v', async () => lines(many))) n += b.length / 32;
    expect(n).toBe(10_000);
    const bad = sharedfsReach('v', async () => new Response('zz\nend\n'));
    await expect((async () => { for await (const _ of bad) { /* drain */ } })()).rejects.toThrow('malformed');
  });
});
