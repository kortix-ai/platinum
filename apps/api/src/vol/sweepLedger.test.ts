// The incremental sweep's ledger (vol/sweepLedger.ts) against a model: random
// volumes commit, fork, expire commits and are deleted, recipes are written
// again over other packs, and after every run what the ledger counts is
// exactly what a full walk of the retained roots reaches. So nothing a live
// volume needs is ever a candidate, and nothing dead stays counted.
import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { SweepLedger, type LedgerRoot, type LedgerKind } from './sweepLedger';

const h = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return (n: number) => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n; };
}

type Commit = { key: string; slots: string[][]; pages: string[] };

function world(seed: number, opts: { tellRewrites: boolean }) {
  const r = rng(seed);
  const segs = new Map<string, string[]>();
  const recipes = new Map<string, string[]>();
  let nextBlock = 0, nextPack = 0, nextPage = 0, nextCommit = 0;
  const segOf = (blocks: string[]) => { const s = 's' + h(blocks.join(',')); segs.set(s, blocks); return s; };
  const newBlock = () => {
    const b = `b${nextBlock++}`;
    // Format 2 for most blocks: a recipe over one to three packs, some shared.
    if (r(4) > 0) recipes.set(b, Array.from({ length: 1 + r(3) }, () => (r(3) === 0 && nextPack > 0 ? `p${r(nextPack)}` : `p${nextPack++}`)));
    return b;
  };
  const pool: string[] = [];
  const io = {
    segmentBlocks: async (s: string) => segs.get(s)!,
    recipePacks: async (b: string) => recipes.get(b) ?? null,
  };
  const volumes = new Map<string, Commit[]>(); // retained commits, oldest first
  const rootOf = (c: Commit): LedgerRoot => ({ key: c.key, segments: c.slots.map((bl) => (bl.every((b) => b === '') ? null : segOf(bl.filter((b) => b !== '')))), pages: c.pages });
  const SLOTS = 6, PER = 8, KEEP = 3;
  function commit(prev: Commit | null, rewritten: string[]): Commit {
    const slots = prev ? prev.slots.map((s) => [...s]) : Array.from({ length: SLOTS }, () => Array(PER).fill(''));
    for (let k = 0; k < 1 + r(6); k++) {
      const i = r(SLOTS), j = r(PER);
      const what = r(10);
      if (what < 5) slots[i]![j] = newBlock();
      else if (what < 8 && pool.length) slots[i]![j] = pool[r(pool.length)]!; // dedup against any block ever written
      else if (what < 9) slots[i]![j] = '';
      else if (slots[i]![j] && recipes.has(slots[i]![j]!)) {
        // The same bytes stored again over other packs: no segment changes.
        const b = slots[i]![j]!;
        recipes.set(b, [`p${nextPack++}`, ...(r(2) ? [`p${r(nextPack)}`] : [])]);
        rewritten.push(b);
      }
      if (slots[i]![j]) pool.push(slots[i]![j]!);
    }
    const pages = [...(prev?.pages.filter(() => r(3) > 0) ?? []), ...Array.from({ length: 1 + r(2) }, () => `g${nextPage++}`)];
    return { key: `c${nextCommit++}`, slots, pages };
  }
  const oracle = () => {
    const live: Record<LedgerKind, Set<string>> = { segment: new Set(), block: new Set(), page: new Set(), pack: new Set() };
    for (const cs of volumes.values()) for (const c of cs) {
      const root = rootOf(c);
      for (const p of root.pages) live.page.add(p);
      for (const s of root.segments) {
        if (!s) continue;
        live.segment.add(s);
        for (const b of segs.get(s)!) { live.block.add(b); for (const p of recipes.get(b) ?? []) live.pack.add(p); }
      }
    }
    return live;
  };
  return { r, io, volumes, rootOf, commit, oracle, opts };
}

async function run(seed: number, tellRewrites: boolean) {
  const w = world(seed, { tellRewrites });
  const ledger = new SweepLedger(w.io);
  let work = 0, walk = 0;
  for (let round = 0; round < 60; round++) {
    const added: LedgerRoot[] = [], removed: string[] = [], rewritten: string[] = [];
    // A few commits, a fork or a new volume, an expiry by retention, a delete.
    for (let k = 0; k < 1 + w.r(4); k++) {
      const ids = [...w.volumes.keys()];
      const v = ids.length && w.r(5) > 0 ? ids[w.r(ids.length)]! : `v${round}_${k}`;
      const cs = w.volumes.get(v) ?? [];
      let prev = cs.at(-1) ?? null;
      if (!cs.length && ids.length && w.r(2) === 0) prev = w.volumes.get(ids[w.r(ids.length)]!)!.at(-1) ?? null; // a fork
      const c = w.commit(prev, rewritten);
      cs.push(c);
      w.volumes.set(v, cs);
      added.push(w.rootOf(c));
      while (cs.length > 3) removed.push(cs.shift()!.key);
    }
    if (w.volumes.size > 2 && w.r(4) === 0) {
      const ids = [...w.volumes.keys()];
      const v = ids[w.r(ids.length)]!;
      for (const c of w.volumes.get(v)!) removed.push(c.key);
      w.volumes.delete(v);
    }
    const done = await ledger.apply(added, removed, tellRewrites ? rewritten : [], round);
    work += done.blocksTouched + done.recipesRead + done.segmentsTouched + done.pagesTouched;
    const live = w.oracle();
    for (const s of live.segment) walk += 1 + 8; // what a full run reads: every segment and its blocks...
    walk += live.block.size + live.page.size; // ...every block's recipe and every page
    for (const kind of ['segment', 'block', 'page', 'pack'] as LedgerKind[]) {
      const got = ledger.live(kind);
      const missing = [...live[kind]].filter((x) => !got.has(x));
      const extra = [...got].filter((x) => !live[kind].has(x));
      if (missing.length || extra.length) return { ok: false, round, kind, missing, extra, work, walk };
      // Never a candidate while live.
      for (const c of ledger.candidates(round)) if (c.kind === kind && live[kind].has(c.sha)) return { ok: false, round, kind, missing: [c.sha], extra: [], work, walk };
    }
    ledger.forget(ledger.candidates(round - 2));
  }
  return { ok: true, round: 60, kind: '', missing: [], extra: [], work, walk };
}

test('the ledger counts exactly what the retained roots reach, run after run', async () => {
  let work = 0, walk = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const got = await run(seed, true);
    if (!got.ok) throw new Error(`seed ${seed} round ${got.round}: ${got.kind} missing ${got.missing.slice(0, 3)} extra ${got.extra.slice(0, 3)}`);
    work += got.work; walk += got.walk;
  }
  console.log(`[sweep ledger] 40 runs of 60 rounds: ${work} objects touched by the ledger, ${walk} by full walks (${(walk / work).toFixed(1)}x)`);
  expect(work).toBeLessThan(walk);
});

test('without the rewritten recipes the packs drift: a live pack could be swept', async () => {
  let drifted = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const got = await run(seed, false);
    if (!got.ok) { expect(got.kind).toBe('pack'); drifted++; }
  }
  expect(drifted).toBeGreaterThan(0);
});

// PT_LEDGER_BENCH=<TiB>: one volume of that size (a segment of 4096 blocks
// per 4 GiB, every block held), 3 commits retained, 20 one-block commits: the
// ledger's work per run against what a full run reads.
test.skipIf(!process.env.PT_LEDGER_BENCH)('ledger work per one-block commit on a large volume', async () => {
  const tib = Number(process.env.PT_LEDGER_BENCH);
  const nSeg = tib * 256, PER = 4096;
  const segs = new Map<string, string[]>();
  let nb = 0;
  const io = { segmentBlocks: async (s: string) => segs.get(s)!, recipePacks: async (b: string) => [`p${b.slice(1, -2)}`] };
  const slots: string[][] = Array.from({ length: nSeg }, () => Array.from({ length: PER }, () => `b${nb++}`));
  const segOf = (i: number) => { const s = `s${i}_${h(slots[i]!.slice(0, 4).join() + slots[i]!.length + slots[i]![PER - 1] + nb)}`; segs.set(s, slots[i]!); return s; };
  let names = slots.map((_, i) => segOf(i));
  const ledger = new SweepLedger(io);
  let t0 = performance.now();
  await ledger.apply([{ key: 'c0', segments: names, pages: [] }], [], [], 0);
  console.log(`[ledger bench] ${tib} TiB: first count of ${nb} blocks in ${(performance.now() - t0).toFixed(0)} ms`);
  const kept = ['c0'];
  let worst = 0, worstMs = 0;
  for (let c = 1; c <= 20; c++) {
    const i = c % nSeg;
    slots[i] = [...slots[i]!];
    slots[i]![c] = `b${nb++}`;
    names = [...names];
    names[i] = segOf(i);
    kept.push(`c${c}`);
    const removed = kept.length > 3 ? [kept.shift()!] : [];
    t0 = performance.now();
    const w = await ledger.apply([{ key: `c${c}`, segments: names, pages: [] }], removed, [], c);
    worstMs = Math.max(worstMs, performance.now() - t0);
    worst = Math.max(worst, w.blocksTouched + w.recipesRead + w.segmentsTouched);
  }
  console.log(`[ledger bench] ${tib} TiB, one-block commits: at most ${worst} objects touched and ${worstMs.toFixed(1)} ms a run; a full run reads ${nb} blocks' reach and their recipes (${2 * nb})`);
}, 600_000);
