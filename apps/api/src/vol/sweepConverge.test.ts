// A 10,000-volume org's sweep completes across a deploy every few hours.
//
// Prod 2026-10-30: the biggest org (9,841 volumes) had finished 80 of 256
// shards when its run passed 72 h from its start, and the resume window,
// counted from that start, threw the progress away while the run was still
// finishing shards. The window now counts from the last finished shard. Each
// simulated deploy here stops the run either in its walk (nothing new saved)
// or in a pass (the finished shards saved), six hours apart, so the run
// lasts far past 72 h and must still complete on its first clock, deleting
// exactly the garbage and billing every live volume.
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { DEFAULT_RESUME_MS, MAX_RUN_AGE_MS, sweepSharded, SweepAbort, type SweepIO, type SweepProgress, type SweepRoot, type SweepVolume } from './sweep';
import type { ObjKind } from './s3';

const H = 3_600_000;
const T0 = Date.UTC(2026, 9, 27, 19, 35, 0);
const TRASH_MS = 48 * H;
const VOLS = 10_000;
const GARBAGE = 3_000;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const okey = (kind: ObjKind, s: string) => `o/${kind}/${s.slice(0, 2)}/${s}`;
const tkey = (kind: ObjKind, s: string) => `o/trash/${kind}/${s.slice(0, 2)}/${s}`;

type Root = { segments: string[]; pages: string[] };
function org() {
  const store = new Map<string, { size: number; mtimeMs: number }>();
  const maps = new Map<string, string[]>();
  const roots = new Map<string, Root>();
  const vols: SweepVolume[] = [];
  const old = T0 - 100 * H;
  const shared = sha('shared-base-block');
  store.set(okey('blocks', shared), { size: 7, mtimeMs: old });
  const expectBill = new Map<string, number>();
  for (let v = 0; v < VOLS; v++) {
    const id = `vol${String(v).padStart(5, '0')}`;
    vols.push({ id, ageKey: `2026-01-01T00:00:00.000Z|${id}`, deleted: false });
    const own = sha(`blk-${v}`);
    const seg = sha(`seg-${v}`);
    const page = sha(`idx-${v}`);
    maps.set(seg, [own, shared]);
    store.set(okey('blocks', own), { size: 100, mtimeMs: old });
    store.set(okey('maps', seg), { size: 10, mtimeMs: old });
    store.set(okey('idx', page), { size: 1, mtimeMs: old });
    roots.set(`r-${id}`, { segments: [seg], pages: [page] });
    // The shared block bills to the oldest volume (vol00000).
    expectBill.set(id, 111 + (v === 0 ? 7 : 0));
  }
  const garbage = Array.from({ length: GARBAGE }, (_, i) => okey('blocks', sha(`garbage-${i}`)));
  for (const k of garbage) store.set(k, { size: 50, mtimeMs: old });
  return { store, maps, roots, vols, garbage, expectBill, shared };
}

function io(w: ReturnType<typeof org>, progress: { p: SweepProgress | null }, hooks: { onRoot?: () => void; onList?: () => void }): SweepIO {
  const byPrefix = new Map<string, Set<string>>();
  const pre = (k: string) => k.slice(0, k.lastIndexOf('/'));
  const index = (k: string) => { let s = byPrefix.get(pre(k)); if (!s) byPrefix.set(pre(k), s = new Set()); s.add(k); };
  for (const k of w.store.keys()) index(k);
  const list = async function* (prefix: string) {
    hooks.onList?.();
    for (const k of [...(byPrefix.get(prefix) ?? [])].sort()) {
      const o = w.store.get(k);
      if (o) yield { key: k, size: o.size, mtimeMs: o.mtimeMs };
    }
  };
  return {
    async *volumes() { for (let i = 0; i < w.vols.length; i += 500) yield w.vols.slice(i, i + 500); },
    async roots(v) { return [{ imageKey: `r-${v.id}`, indexKey: `r-${v.id}` }] as SweepRoot[]; },
    async readRoot(r) { hooks.onRoot?.(); return w.roots.get(r.imageKey) ?? null; },
    async readMap(s) { return w.maps.get(s) ?? null; },
    async held() { return []; },
    async oldestIntentMs() { return null; },
    listObjects: (kind, shard) => list(`o/${kind}/${shard}`),
    listTrash: (kind, shard) => list(`o/trash/${kind}/${shard}`),
    objKey: okey,
    trashKey: tkey,
    async stat(k) { const o = w.store.get(k); return o ? { mtimeMs: o.mtimeMs } : null; },
    async copy(src, dst) { const o = w.store.get(src); if (o) { w.store.set(dst, { ...o, mtimeMs: T0 }); index(dst); } },
    async del(k) { w.store.delete(k); byPrefix.get(pre(k))?.delete(k); },
    async loadProgress() { return progress.p; },
    async saveProgress(p) { progress.p = structuredClone(p); },
  };
}

test('a 10k-volume org completes across a deploy every 6 h, stopped mid-walk and mid-shard, past 72 h from its start', async () => {
  const w = org();
  const progress: { p: SweepProgress | null } = { p: null };
  let stop = false;
  let roots = 0;
  let lists = 0;
  let trigger: { roots?: number; lists?: number } = {};
  const sweepIO = io(w, progress, {
    onRoot: () => { if (trigger.roots !== undefined && ++roots >= trigger.roots) stop = true; },
    onList: () => { if (trigger.lists !== undefined && ++lists >= trigger.lists) stop = true; },
  });
  const alive = () => { if (stop) throw new SweepAbort('the control plane is shutting down'); };
  let clock = T0;
  let deploys = 0;
  let out: Awaited<ReturnType<typeof sweepSharded>> | null = null;
  for (; deploys < 80; deploys++) {
    stop = false; roots = 0; lists = 0;
    // Odd deploys land in the walk, a third of the way through it; even ones
    // in the third pass (16 shards a pass, six listings a shard: three kinds
    // and their trash).
    trigger = deploys % 2 ? { roots: Math.floor(VOLS / 3) } : { lists: 2 * 16 * 6 + 20 };
    try {
      out = await sweepSharded(sweepIO, { now: clock, trashMs: TRASH_MS, parallel: 16, alive });
      if (out.complete) break;
    } catch (e) {
      if (!(e instanceof SweepAbort)) throw e;
    }
    clock += 6 * H;
  }
  expect(out?.complete).toBe(true);
  // Far past the old window from its start, and every deploy resumed the same run.
  expect(clock - T0).toBeGreaterThan(DEFAULT_RESUME_MS);
  expect(clock - T0).toBeLessThan(MAX_RUN_AGE_MS);
  expect(out!.now).toBe(T0);
  expect(out!.resumed).toBe(true);
  // About two passes a productive deploy, a walk lost every other one.
  expect(deploys).toBeGreaterThan(10);
  for (const k of w.garbage) expect(w.store.has(k)).toBe(false);
  for (const [, r] of w.roots) for (const p of r.pages) expect(w.store.has(okey('idx', p))).toBe(true);
  for (const [seg, blocks] of w.maps) {
    expect(w.store.has(okey('maps', seg))).toBe(true);
    for (const b of blocks) expect(w.store.has(okey('blocks', b))).toBe(true);
  }
  expect(out!.quarantined).toBe(GARBAGE);
  expect(out!.bill!.size).toBe(VOLS);
  for (const [id, bytes] of w.expectBill) expect(out!.bill!.get(id)).toBe(bytes);
}, 600_000);

test('a run that finishes no shard for the resume window starts over; one older than MAX_RUN_AGE_MS does however it advances', async () => {
  const w = org();
  const base: SweepProgress = { now: T0, savedAt: T0, shards: 256, done: [0, 1, 2], bill: {}, counters: { live: 0, listed: 0, quarantined: 0, skippedRelive: 0, trashDeleted: 0, trashRestored: 0, deletedMissing: 0 } };
  const run = async (p: SweepProgress, now: number) => {
    const progress = { p: structuredClone(p) };
    let n = 0;
    // Stop at the first listing: only the resume decision matters here.
    const sweepIO = io(w, progress, { onList: () => { n++; } });
    const out = await sweepSharded(sweepIO, { now, trashMs: TRASH_MS, alive: () => { if (n) throw new SweepAbort('stop'); } }).catch((e) => e);
    expect(out).toBeInstanceOf(SweepAbort);
    return progress.p!;
  };
  // Advancing: last shard 2 h ago, run 80 h old. Resumed on its clock.
  const kept = await run({ ...base, savedAt: T0 + 78 * H }, T0 + 80 * H);
  expect(kept.now).toBe(T0);
  expect(kept.done).toEqual([0, 1, 2]);
  // Nothing finished for 73 h: a fresh run at the new clock.
  const stale = await run({ ...base, savedAt: T0 + H }, T0 + 74 * H);
  expect(stale.now).toBe(T0 + 74 * H);
  expect(stale.done).toEqual([]);
  // Saved before savedAt existed: counted from the run's start, as before.
  const legacy = { ...base } as SweepProgress;
  delete legacy.savedAt;
  expect((await run(legacy, T0 + 73 * H)).now).toBe(T0 + 73 * H);
  // A week old, advancing or not: starts over.
  const ancient = await run({ ...base, savedAt: T0 + MAX_RUN_AGE_MS - H }, T0 + MAX_RUN_AGE_MS + H);
  expect(ancient.now).toBe(T0 + MAX_RUN_AGE_MS + H);
}, 120_000);
