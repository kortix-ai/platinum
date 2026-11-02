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
import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { MAX_RUN_AGE_MS, sweepSharded, SweepAbort, type SweepIO, type SweepProgress, type SweepRoot, type SweepVolume } from './sweep';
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
      out = await sweepSharded(sweepIO, { now: clock, trashMs: TRASH_MS, parallel: 16, alive, kindParallel: 1 });
      if (out.complete) break;
    } catch (e) {
      if (!(e instanceof SweepAbort)) throw e;
    }
    clock += 6 * H;
  }
  expect(out?.complete).toBe(true);
  // Far past the old window from its start, and every deploy resumed the same run.
  expect(clock - T0).toBeGreaterThan(72 * H);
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

test('saved progress resumes on its own clock for its whole MAX_RUN_AGE_MS, savedAt or not, then starts over and says so', async () => {
  // Uninterrupted, for the bill a resumed run must equal.
  const ref = org();
  const whole = await sweepSharded(io(ref, { p: null }, {}), { now: T0, trashMs: TRASH_MS, parallel: 16 });
  expect(whole.complete).toBe(true);

  const w = org();
  // Garbage that is past the trash window by the real clock 100 h on, but
  // not by the run's own clock: a resumed run must keep it.
  const young = Array.from({ length: 50 }, (_, i) => okey('blocks', sha(`young-${i}`)));
  for (const k of young) w.store.set(k, { size: 50, mtimeMs: T0 - 47 * H });
  const progress: { p: SweepProgress | null } = { p: null };
  let lists = 0;
  let stopAfter = Infinity;
  const listed: string[] = [];
  const sweepIO = io(w, progress, { onList: () => { lists++; } });
  const orig = sweepIO.listObjects;
  sweepIO.listObjects = (kind, shard) => { listed.push(shard); return orig(kind, shard); };
  const alive = () => { if (lists >= stopAfter) throw new SweepAbort('paused'); };
  // Stopped in its third pass (16 shards a pass, six listings a shard).
  stopAfter = 2 * 16 * 6 + 20;
  expect(await sweepSharded(sweepIO, { now: T0, trashMs: TRASH_MS, parallel: 16, alive }).catch((e) => e)).toBeInstanceOf(SweepAbort);
  const saved = structuredClone(progress.p!);
  expect(saved.done.length).toBeGreaterThanOrEqual(32);
  // Saved before savedAt was kept (prod's row): no window counts from it.
  delete progress.p!.savedAt;

  // 100 h later (past the old 72 h window from the run's start): resumed.
  stopAfter = Infinity;
  listed.length = 0;
  const warn = spyOn(console, 'warn');
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const out = await sweepSharded(sweepIO, { now: T0 + 100 * H, trashMs: TRASH_MS, parallel: 16, alive, label: 'org_x' });
  const warned = warn.mock.calls.map((c) => String(c[0]));
  const logged = log.mock.calls.map((c) => String(c[0]));
  warn.mockRestore();
  log.mockRestore();
  // Where it is, how fast, and when it would start over.
  expect(logged.some((l) => l.startsWith('[vol-gc] sweep org_x: walk done, ') && l.includes(`(resumed, run clock ${new Date(T0).toISOString()})`))).toBe(true);
  const passes = logged.filter((l) => / shards, \d+\/h, ETA ~/.test(l));
  expect(passes.length).toBeGreaterThan(0);
  expect(passes.at(-1)).toContain('256/256 shards');
  expect(passes.at(-1)).toContain(`starts over at ${new Date(T0 + MAX_RUN_AGE_MS).toISOString()} if unfinished`);
  expect(passes.at(-1)).toMatch(/live set \d+, rss \d+ MB$/);
  expect(out.complete).toBe(true);
  expect(out.resumed).toBe(true);
  expect(out.now).toBe(T0);
  expect(warned.some((l) => l.includes('discarding progress'))).toBe(false);
  const doneShards = new Set(saved.done.map((i) => i.toString(16).padStart(2, '0')));
  for (const s of listed) expect(doneShards.has(s)).toBe(false);
  // Nothing younger than the trash window before the run's clock was touched.
  for (const k of young) expect(w.store.has(k)).toBe(true);
  for (const k of w.garbage) expect(w.store.has(k)).toBe(false);
  expect(out.bill!.size).toBe(whole.bill!.size);
  for (const [id, bytes] of whole.bill!) expect(out.bill!.get(id)).toBe(bytes);

  // Older than MAX_RUN_AGE_MS: a fresh run at the new clock, and a line that says why.
  progress.p = { ...saved };
  const late = T0 + MAX_RUN_AGE_MS + 1;
  stopAfter = 1;
  lists = 0;
  const warn2 = spyOn(console, 'warn');
  expect(await sweepSharded(sweepIO, { now: late, trashMs: TRASH_MS, alive, label: 'org_x' }).catch((e) => e)).toBeInstanceOf(SweepAbort);
  const warned2 = warn2.mock.calls.map((c) => String(c[0]));
  warn2.mockRestore();
  expect(progress.p!.now).toBe(late);
  expect(progress.p!.done).toEqual([]);
  expect(warned2.some((l) => l.includes(`sweep org_x: discarding progress of ${saved.done.length}/256 shards`) && l.includes('older than MAX_RUN_AGE_MS'))).toBe(true);
}, 600_000);

// A shard's kinds listed and swept side by side reclaim exactly what serial
// kinds do, and bill the same bytes.
test('kinds swept in parallel quarantine the same objects and bill the same as serial kinds', async () => {
  const run = async (kindParallel: number) => {
    const w = org();
    const progress: { p: SweepProgress | null } = { p: null };
    const out = await sweepSharded(io(w, progress, {}), { now: T0 + 72 * H, trashMs: TRASH_MS, parallel: 16, kindParallel });
    return { out, store: [...w.store.keys()].sort() };
  };
  const serial = await run(1);
  const par = await run(3);
  expect(par.out.complete).toBe(true);
  expect(par.out.quarantined).toBe(serial.out.quarantined);
  expect(par.out.listed).toBe(serial.out.listed);
  expect([...par.out.bill!].sort()).toEqual([...serial.out.bill!].sort());
  expect(par.store).toEqual(serial.store);
}, 60_000); // a two-runner CI box takes ~5 s here, bun's default limit (failed 5010 and 5080 ms on #2466)
