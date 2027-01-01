// The incremental sweep (vol/sweepIncremental.ts) against the full sweep
// (vol/sweep.ts sweepSharded), the oracle. Random format 2 volumes commit,
// dedup against any block ever written, store recipes again over other
// packs, fork, expire commits by retention and are purged; each commit's
// record of the recipes it wrote lands at once, late, never (a writer that
// crashed between the commit and its record) or says it cannot tell. Every
// few hours of model time both sweeps judge the same bucket: everything the
// incremental one quarantines, the full one quarantines too, and nothing a
// retained root reaches (through the recipes as they are now) is ever gone.
// The incremental run itself crashes part way now and then and starts again
// from its last saved state. Two controls show the test can fail: the same
// histories with the records ignored, or with a missing record taken as
// "nothing written", each sweep a live pack.
import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { sweepSharded, type SweepIO, type SweepProgress, type SweepVolume } from './sweep';
import { cloneIncState, newIncState, RECORD_SETTLE_MS, sweepIncremental, type IncRoot, type IncState, type IncrementalIO } from './sweepIncremental';
import type { ObjKind } from './s3';

const H = 3_600_000;
const TRASH_MS = 48 * H;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const okey = (kind: ObjKind, s: string) => `o/${kind}/${s}`;
const tkey = (kind: ObjKind, s: string) => `o/trash/${kind}/${s}`;

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return (n: number) => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n; };
}

type Commit = { id: string; slots: string[][]; pages: string[]; createdAtMs: number; kind: string };
type Vol = { id: string; ageKey: string; commits: Commit[] };
type Obj = { size: number; mtimeMs: number };

type Mode = 'records' | 'ignore-records' | 'missing-is-empty';

class World {
  r: (n: number) => number;
  now = Date.UTC(2026, 10, 1);
  store = new Map<string, Obj>();
  recipes = new Map<string, string[]>(); // block -> packs (format 2); absent: stored whole
  maps = new Map<string, string[]>();
  vols = new Map<string, Vol>();
  records = new Map<string, string[] | null>();
  lateRecords: Array<{ at: number; commit: string; blocks: string[] }> = [];
  pool: string[] = [];
  packs: string[] = [];
  n = 0;
  constructor(seed: number) { this.r = rng(seed); }
  id(p: string) { return sha(`${p}${this.n++}`); }
  touch(kind: ObjKind, s: string, size = 100) {
    const k = okey(kind, s);
    const o = this.store.get(k);
    if (o) o.mtimeMs = this.now; else this.store.set(k, { size, mtimeMs: this.now });
  }
  /** A recipe for b over one to three packs, new or claimed. */
  writeRecipe(b: string) {
    const packs = Array.from({ length: 1 + this.r(3) }, () => {
      if (this.packs.length && this.r(2) === 0) {
        const p = this.packs[this.r(this.packs.length)]!;
        if (this.store.has(okey('packs', p))) { this.touch('packs', p); return p; }
      }
      const p = this.id('p');
      this.packs.push(p);
      this.touch('packs', p, 8000);
      return p;
    });
    this.recipes.set(b, packs);
    this.touch('recipes', b);
  }
  /** A block written (new), or a dedup hit on one written before. */
  block(wrote: string[]): string {
    if (this.pool.length && this.r(3) === 0) {
      const b = this.pool[this.r(this.pool.length)]!;
      const k = this.recipes.has(b) ? okey('recipes', b) : okey('blocks', b);
      if (this.store.has(k)) {
        // Claimed: the object and, for a recipe, the packs it names.
        this.touch(this.recipes.has(b) ? 'recipes' : 'blocks', b);
        for (const p of this.recipes.get(b) ?? []) if (this.store.has(okey('packs', p))) this.touch('packs', p); else { this.writeRecipe(b); wrote.push(b); break; }
        return b;
      }
      // Gone (swept): stored again.
      if (this.recipes.has(b)) { this.writeRecipe(b); wrote.push(b); } else this.touch('blocks', b, 1000);
      return b;
    }
    const b = this.id('b');
    if (this.r(4) > 0) { this.writeRecipe(b); wrote.push(b); } else this.touch('blocks', b, 1000);
    this.pool.push(b);
    return b;
  }
  segOf(blocks: string[]): string | null {
    const bs = blocks.filter((b) => b);
    if (!bs.length) return null;
    const s = sha(`seg:${blocks.join(',')}`);
    this.maps.set(s, blocks.map((b) => b || '0'.repeat(64)));
    this.touch('maps', s, 500);
    return s;
  }
  commit(v: Vol, prev: Commit | null, kind = 'fast') {
    const SLOTS = 4, PER = 6;
    const slots = prev ? prev.slots.map((s) => [...s]) : Array.from({ length: SLOTS }, () => Array(PER).fill(''));
    const wrote: string[] = [];
    if (kind !== 'fork') {
      for (let k = 0; k < 1 + this.r(5); k++) {
        const i = this.r(SLOTS), j = this.r(PER), what = this.r(10);
        if (what < 6) slots[i]![j] = this.block(wrote);
        else if (what < 7) slots[i]![j] = '';
        else if (slots[i]![j] && this.recipes.has(slots[i]![j]!)) {
          // The same bytes stored again over other packs: no segment changes.
          this.writeRecipe(slots[i]![j]!);
          wrote.push(slots[i]![j]!);
        }
      }
    }
    const pages = kind === 'fork' ? [...(prev?.pages ?? [])] : [...(prev?.pages.filter(() => this.r(3) > 0) ?? []), this.id('g')];
    for (const g of pages) if (kind !== 'fork') this.touch('idx', g, 200);
    if (kind !== 'fork') for (const s of slots) this.segOf(s);
    const c: Commit = { id: this.id('c').slice(0, 20), slots, pages, createdAtMs: this.now, kind };
    v.commits.push(c);
    while (v.commits.length > 3) v.commits.shift();
    if (kind === 'fork') return;
    // Its record: at once, late, never, or "cannot say".
    const fate = this.r(10);
    if (fate < 7) this.records.set(c.id, wrote);
    else if (fate < 8) this.lateRecords.push({ at: this.now + RECORD_SETTLE_MS + H * (1 + this.r(6)), commit: c.id, blocks: wrote });
    else if (fate < 9) this.records.set(c.id, null);
  }
  step() {
    this.now += 3 * H;
    for (const l of this.lateRecords.filter((l) => l.at <= this.now)) this.records.set(l.commit, l.blocks);
    this.lateRecords = this.lateRecords.filter((l) => l.at > this.now);
    for (let k = 0; k < 1 + this.r(3); k++) {
      const ids = [...this.vols.keys()];
      if (!ids.length || this.r(6) === 0) {
        const id = `v${this.n++}`;
        const v: Vol = { id, ageKey: `${String(this.n).padStart(6, '0')}|${id}`, commits: [] };
        this.vols.set(id, v);
        if (ids.length && this.r(2) === 0) {
          const src = this.vols.get(ids[this.r(ids.length)]!)!;
          const head = src.commits.at(-1);
          if (head) { this.commit(v, head, 'fork'); continue; }
        }
        this.commit(v, null);
      } else {
        const v = this.vols.get(ids[this.r(ids.length)]!)!;
        this.commit(v, v.commits.at(-1) ?? null);
      }
    }
    if (this.vols.size > 3 && this.r(8) === 0) this.vols.delete([...this.vols.keys()][this.r(this.vols.size)]!);
  }
  segsOf(c: Commit) { return c.slots.map((s) => (s.some((b) => b) ? sha(`seg:${s.join(',')}`) : null)); }
  /** What the retained roots reach now, through the recipes as they are now. */
  reach(): Map<string, ObjKind> {
    const out = new Map<string, ObjKind>();
    for (const v of this.vols.values()) for (const c of v.commits) {
      for (const g of c.pages) out.set(g, 'idx');
      for (const s of this.segsOf(c)) {
        if (!s) continue;
        out.set(s, 'maps');
        for (const b of this.maps.get(s)!) {
          if (/^0+$/.test(b)) continue;
          if (this.recipes.has(b)) { out.set(b, 'recipes'); for (const p of this.recipes.get(b)!) out.set(p, 'packs'); } else out.set(b, 'blocks');
        }
      }
    }
    return out;
  }
  sweepVolumes(): SweepVolume[] {
    return [...this.vols.values()].map((v) => ({ id: v.id, ageKey: v.ageKey, deleted: false, chunked: true }));
  }
  roots(v: SweepVolume): IncRoot[] {
    return (this.vols.get(v.id)?.commits ?? []).map((c) => ({ imageKey: `img/${c.id}`, indexKey: `idx/${c.id}`, commitId: c.id, createdAtMs: c.createdAtMs, kind: c.kind }));
  }
  commitOf(key: string): Commit | undefined {
    for (const v of this.vols.values()) for (const c of v.commits) if (key === `img/${c.id}`) return c;
    return undefined;
  }
  packsRaw(b: string) {
    const p = this.recipes.get(b);
    return p && this.store.has(okey('recipes', b)) ? Buffer.concat(p.map((x) => Buffer.from(x, 'hex'))) : null;
  }
  baseIO(store: Map<string, Obj>) {
    const w = this;
    return {
      async *volumes() { yield w.sweepVolumes(); },
      readRoot: async (r: { imageKey: string }) => { const c = w.commitOf(r.imageKey); return c ? { segments: w.segsOf(c), pages: c.pages } : null; },
      readMap: async (s: string) => w.maps.get(s) ?? null,
      held: async () => [] as string[],
      oldestIntentMs: async () => null,
      objKey: okey,
      trashKey: tkey,
      stat: async (k: string) => { const o = store.get(k); return o ? { mtimeMs: o.mtimeMs } : null; },
      copy: async (src: string, dst: string) => { const o = store.get(src); if (o) store.set(dst, { ...o, mtimeMs: w.now }); },
      del: async (k: string) => { store.delete(k); },
    };
  }
  fullIO(store: Map<string, Obj>): SweepIO {
    const w = this;
    const list = async function* (prefix: string) {
      for (const k of [...store.keys()].filter((k) => k.startsWith(prefix)).sort()) {
        const o = store.get(k);
        if (o) yield { key: k, size: o.size, mtimeMs: o.mtimeMs };
      }
    };
    const progress: { p: SweepProgress | null } = { p: null };
    return {
      ...this.baseIO(store),
      roots: async (v) => w.roots(v),
      readRecipe: async (b) => w.packsRaw(b),
      chunked: async () => true,
      listObjects: (kind, shard) => list(`o/${kind}/${shard}`),
      listTrash: (kind, shard) => list(`o/trash/${kind}/${shard}`),
      loadProgress: async () => progress.p,
      saveProgress: async (p) => { progress.p = structuredClone(p); },
    };
  }
  incIO(store: Map<string, Obj>, mode: Mode, crashAfter = Infinity): IncrementalIO {
    const w = this;
    let calls = 0;
    const tick = () => { if (++calls > crashAfter) throw new Error('injected: the run died'); };
    const base = this.baseIO(store);
    return {
      ...base,
      readMap: async (s) => { tick(); return base.readMap(s); },
      roots: async (v) => { tick(); return w.roots(v); },
      readRecipe: async (b) => { tick(); return w.packsRaw(b); },
      recipeWrites: async (ids) => {
        tick();
        const out = new Map<string, string[] | null>();
        for (const id of ids) {
          if (mode === 'ignore-records') { out.set(id, []); continue; }
          if (w.records.has(id)) out.set(id, w.records.get(id)!);
          else if (mode === 'missing-is-empty') out.set(id, []);
        }
        return out;
      },
    };
  }
}

const quarantinedBy = (before: Map<string, Obj>, after: Map<string, Obj>) =>
  new Set([...before.keys()].filter((k) => !k.startsWith('o/trash/') && !after.has(k)));

async function history(seed: number, mode: Mode, rounds = 70) {
  const w = new World(seed);
  let state: IncState = newIncState(w.incIO(w.store, mode));
  const tot = { inc: 0, full: 0, fallbacks: 0, records: 0, crashes: 0, work: 0, walk: 0 };
  for (let round = 0; round < rounds; round++) {
    w.step();
    // A run that dies part way is thrown away: the next starts from the saved state.
    if (w.r(10) === 0) {
      const scratch = cloneIncState(state, w.incIO(w.store, mode, w.r(40)));
      const copy = new Map([...w.store].map(([k, o]) => [k, { ...o }]));
      try { await sweepIncremental(w.incIO(copy, mode, w.r(40)), scratch, { now: w.now, trashMs: TRASH_MS }); } catch { tot.crashes++; }
    }
    // The oracle: the full sweep, on a copy of the same bucket at the same time.
    const fullStore = new Map([...w.store].map(([k, o]) => [k, { ...o }]));
    await sweepSharded(w.fullIO(fullStore), { now: w.now, trashMs: TRASH_MS, shards: 16, shardsPerPass: 16, parallel: 4 });
    const fullQ = quarantinedBy(w.store, fullStore);
    const before = new Map([...w.store].map(([k, o]) => [k, { ...o }]));
    const next = cloneIncState(state, w.incIO(w.store, mode));
    const work = await sweepIncremental(w.incIO(w.store, mode), next, { now: w.now, trashMs: TRASH_MS });
    state = next;
    const incQ = quarantinedBy(before, w.store);
    tot.inc += incQ.size; tot.full += fullQ.size; tot.fallbacks += work.fallbacks; tot.records += work.recordsApplied;
    tot.work += work.blocksTouched + work.recipesRead + work.segmentsTouched + work.pagesTouched;
    tot.walk += [...w.reach().values()].filter((k) => k !== 'packs').length;
    for (const k of incQ) if (!fullQ.has(k)) return { ok: false as const, round, why: `the incremental sweep quarantined ${k}, which the full sweep keeps`, tot };
    for (const [s, kind] of w.reach()) if (!w.store.has(okey(kind, s))) return { ok: false as const, round, why: `${kind}/${s.slice(0, 12)} is reached and gone`, tot };
    // The backstop, now and then, for real.
    if (round % 12 === 11) await sweepSharded(w.fullIO(w.store), { now: w.now, trashMs: TRASH_MS, shards: 16, shardsPerPass: 16, parallel: 4 });
  }
  return { ok: true as const, round: rounds, why: '', tot };
}

test('the incremental sweep quarantines only what the full sweep would, record or not', async () => {
  const sum = { inc: 0, full: 0, fallbacks: 0, records: 0, crashes: 0, work: 0, walk: 0 };
  for (let seed = 1; seed <= 30; seed++) {
    const got = await history(seed, 'records');
    if (!got.ok) throw new Error(`seed ${seed} round ${got.round}: ${got.why}`);
    for (const k of Object.keys(sum) as Array<keyof typeof sum>) sum[k] += got.tot[k];
  }
  console.log(`[incremental sweep] 30 histories of 70 runs: quarantined ${sum.inc} (the full sweep ${sum.full}), ${sum.records} records applied, ${sum.fallbacks} volume fallbacks, ${sum.crashes} runs crashed; objects touched ${sum.work} against ${sum.walk} a full walk reads`);
  expect(sum.inc).toBeGreaterThan(0);
  expect(sum.fallbacks).toBeGreaterThan(0);
  expect(sum.records).toBeGreaterThan(0);
}, 600_000);

test('controls: ignoring the records, or taking a missing one as empty, sweeps live packs', async () => {
  for (const mode of ['ignore-records', 'missing-is-empty'] as Mode[]) {
    let failed = 0;
    for (let seed = 1; seed <= 30 && !failed; seed++) {
      const got = await history(seed, mode);
      if (!got.ok) { failed++; console.log(`[incremental sweep] control ${mode}: seed ${seed} round ${got.round}: ${got.why}`); }
    }
    expect(`${mode}: ${failed ? 'caught' : 'not caught'}`).toBe(`${mode}: caught`);
  }
}, 600_000);

// PT_INC_BENCH=<TiB>[,<TiB>...]: one format 2 volume of that size (a map
// segment per 4 GiB, every 1 MiB block a recipe over one of its 256-block
// pack), three commits retained, and commits that change 1, 1,024 (1 GiB)
// and 16,384 (16 GiB) blocks spread over the image, each with its record and
// half of its blocks stored again under the same sha (recipe rewrites).
// Per run: what the incremental sweep touches and how long it takes, against
// what a full walk reads (every block and its recipe).
test.skipIf(!process.env.PT_INC_BENCH)('incremental sweep work per run against what changed', async () => {
  for (const tib of process.env.PT_INC_BENCH!.split(',').map(Number)) {
    const PER = 4096, nSeg = tib * 256;
    const segs = new Map<string, string[]>();
    let nb = 0;
    const packOf = (b: string) => { const p = Buffer.alloc(32); p.writeUInt32LE(Number(b.slice(1)) >>> 8, 0); p[31] = 1; return p; };
    let slots: string[][] = Array.from({ length: nSeg }, () => Array.from({ length: PER }, () => `b${nb++}`));
    let segNames: string[] = [];
    let gen = 0;
    const name = (i: number) => { const s = sha(`${tib}:${i}:${gen}`); segs.set(s, slots[i]!); return s; };
    segNames = slots.map((_, i) => name(i));
    type C = { id: string; segs: string[]; at: number };
    let now = Date.UTC(2026, 10, 1);
    const kept: C[] = [{ id: 'c0', segs: segNames, at: now - 30 * H }];
    const records = new Map<string, string[]>();
    let recipeReads = 0, mapReads = 0;
    const io: IncrementalIO = {
      async *volumes() { yield [{ id: 'v', ageKey: '1|v', deleted: false, chunked: true }]; },
      roots: async () => kept.map((c) => ({ imageKey: c.id, indexKey: c.id, commitId: c.id, createdAtMs: c.at, kind: 'fast' })),
      readRoot: async (r) => ({ segments: kept.find((c) => c.id === r.imageKey)!.segs, pages: [] }),
      readMap: async (s) => { mapReads++; return segs.get(s) ?? null; },
      readRecipe: async (b) => { recipeReads++; return packOf(b); },
      recipeWrites: async (ids) => new Map(ids.map((i) => [i, records.get(i) ?? []])),
      held: async () => [], oldestIntentMs: async () => null,
      objKey: okey, trashKey: tkey, stat: async () => null, copy: async () => {}, del: async () => {},
    };
    const state = newIncState(io);
    let t0 = performance.now();
    await sweepIncremental(io, state, { now, trashMs: TRASH_MS });
    console.log(`[inc sweep bench] ${tib} TiB: first run counts ${nb} blocks in ${((performance.now() - t0) / 1000).toFixed(1)} s (${mapReads} segments, ${recipeReads} recipes read): the one full walk`);
    let c = 0;
    for (const k of [1, 1024, 16384]) {
      // Settle: the commits a run applies were made RECORD_SETTLE_MS before it.
      for (let rep = 0; rep < 4; rep++) {
        c++;
        gen++;
        const dirty = new Set<number>();
        slots = [...slots];
        const rec: string[] = [];
        const touched = new Set<number>();
        for (let j = 0; j < k; j++) {
          const blk = Math.floor(Math.random() * nSeg * PER);
          if (dirty.has(blk)) continue;
          dirty.add(blk);
          const i = Math.floor(blk / PER);
          if (!touched.has(i)) { slots[i] = [...slots[i]!]; touched.add(i); }
          if (j % 2) rec.push(slots[i]![blk % PER]!); // stored again, same sha
          else { const b = `b${nb++}`; slots[i]![blk % PER] = b; rec.push(b); }
        }
        segNames = [...segNames];
        for (const i of touched) segNames[i] = name(i);
        now += 1 * H;
        kept.push({ id: `c${c}`, segs: segNames, at: now - RECORD_SETTLE_MS - H });
        records.set(`c${c}`, rec);
        while (kept.length > 3) kept.shift();
        mapReads = 0; recipeReads = 0;
        t0 = performance.now();
        const w = await sweepIncremental(io, state, { now, trashMs: TRASH_MS });
        const ms = performance.now() - t0;
        if (rep === 3) {
          console.log(`[inc sweep bench] ${tib} TiB, ${k} blocks changed (${touched.size} segments): ${ms.toFixed(0)} ms, ${mapReads} segments and ${recipeReads} recipes read, ${w.blocksTouched} block counts moved, ${w.segmentsTouched} segment refs; a full walk reads ${nb - 0} blocks and as many recipes`);
        }
      }
    }
  }
}, 3_600_000);
