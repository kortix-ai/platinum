// The live set decides what the sweep DELETES. It must never lose a live SHA.
//
// PROD 2026-08-15. The live set was `new Set<string>()`. At 5,462,413 live
// chunks that is ~765 MB of JS strings before hash-table overhead. The sweep
// reached rss=3.02 GB at 15:46:04Z and selfHeal's HANDOVER_FRACTION (0.50 of
// the 6 GB cgroup limit) swapped the colour out from under it — 3h46m of work
// discarded, lease expired, ~363 GiB left unreclaimed.
//
// THE CLASS: two limits for one resource. The sweep's own stand-down is 4.5 GiB
// (memAbortPolicy, 0.75 x 6 GB), so it was built expecting headroom the 3.0 GB
// handover would never let it have. A stand-down logs why and releases the
// lease; a handover just kills the work. The stricter mechanism silently won,
// and the guard protecting the CP defeated the job it was protecting.
//
// The repair is to make the sweep fit, not to raise the handover — the handover
// exists to swap before the 6 GB cgroup kill, and an OOM loses in-flight work
// without draining.
//
// What these tests defend is the ONE property that makes a lossy prefix safe:
// a live chunk's own prefix is always present, so has() can never return false
// for something live. A collision can only make an ORPHAN look live (kept —
// less reclaim), never make a live chunk look orphaned (deleted — data loss).
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect } from 'bun:test';
import { ShaPrefixSet } from './casGC';

function sha(seed: number): string {
  // Deterministic 64-char lowercase hex, well spread in the FIRST 16 chars —
  // a generator that varied only the tail would make every prefix identical
  // and the differential test below would pass while proving nothing.
  //
  // The length matters as much as the spread: an earlier version of this
  // emitted 32 chars, every SHA failed the 64-char check, and the whole suite
  // exercised the malformed-input fallback while appearing to pass. Only the
  // memory assertion caught it. Hence the explicit length check below.
  let h = '';
  let x = seed >>> 0;
  for (let i = 0; i < 32; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    h += (x >>> 24).toString(16).padStart(2, '0');
  }
  return h;
}

test('the fixture itself produces real 64-char hex', () => {
  // Load-bearing. If this drifts, every other test in the file silently moves
  // to the string fallback and stops testing the prefix path at all.
  for (const seed of [0, 1, 7, 12345, 999999]) {
    const h = sha(seed);
    expect(h).toHaveLength(64);
    expect(/^[0-9a-f]{64}$/.test(h)).toBe(true);
  }
  expect(sha(1)).not.toBe(sha(2));
  expect(sha(1).slice(0, 16)).not.toBe(sha(2).slice(0, 16));
});

test('NO LIVE SHA IS EVER LOST — differential against the real Set', () => {
  // The property the sweep's correctness rests on. Every SHA added must be
  // found; if this ever fails, live chunks get deleted as orphans.
  const ref = new Set<string>();
  const s = new ShaPrefixSet();
  for (let i = 0; i < 200_000; i++) { const h = sha(i); ref.add(h); s.add(h); }
  s.seal();
  expect(s.size).toBe(ref.size);
  for (const h of ref) {
    if (!s.has(h)) throw new Error(`live SHA ${h} reported absent — it would be DELETED`);
  }
});

test('SHAs never added are reported absent (so orphans are actually collected)', () => {
  // The other half: if has() said true for everything the sweep would reclaim
  // nothing and the disk would fill. A handful of false positives is allowed by
  // design (collisions keep an orphan); a systematic one is not.
  const s = new ShaPrefixSet();
  for (let i = 0; i < 100_000; i++) s.add(sha(i));
  s.seal();
  let falsePositives = 0;
  for (let i = 1_000_000; i < 1_100_000; i++) if (s.has(sha(i))) falsePositives++;
  // 64-bit prefixes over 100 k entries: expected collisions ~5e-10. Anything
  // above single digits means the prefix is not being computed from the SHA.
  expect(falsePositives).toBeLessThan(5);
});

test('duplicate SHAs collapse — size is DISTINCT, as Set.size was', () => {
  // liveChunks is reported from size and feeds the "live chunk set empty"
  // refusal. If duplicates inflated it, a nearly-empty live set could look
  // populated and the sweep would delete against it.
  const s = new ShaPrefixSet();
  for (let round = 0; round < 5; round++) for (let i = 0; i < 1000; i++) s.add(sha(i));
  s.seal();
  expect(s.size).toBe(1000);
});

test('the buffer compacts instead of growing without bound', () => {
  // CAS manifests share chunks heavily — that is the whole point — so chunk
  // REFERENCES vastly exceed distinct chunks. Appending every reference without
  // compaction would reintroduce the memory blow-up this class exists to fix.
  const s = new ShaPrefixSet();
  for (let round = 0; round < 400; round++) for (let i = 0; i < 1000; i++) s.add(sha(i));
  s.seal();
  expect(s.size).toBe(1000); // 400,000 adds, 1,000 distinct
});

test('malformed SHAs keep exact Set parity instead of being dropped', () => {
  // A SHA that is not 64 lowercase hex chars cannot be prefixed. Dropping it
  // would mean a chunk key that matches it is unmatched — i.e. a live chunk
  // deleted. It goes to a string fallback instead.
  const s = new ShaPrefixSet();
  for (const odd of ['', 'zzzz', 'abc', 'A'.repeat(64), 'f'.repeat(63), 'f'.repeat(65)]) s.add(odd);
  s.add(sha(1));
  s.seal();
  for (const odd of ['', 'zzzz', 'abc', 'A'.repeat(64), 'f'.repeat(63), 'f'.repeat(65)]) {
    if (!s.has(odd)) throw new Error(`malformed SHA ${JSON.stringify(odd)} lost — a live chunk would be deleted`);
  }
  expect(s.has(sha(1))).toBe(true);
  expect(s.has(sha(2))).toBe(false);
});

test('uppercase hex is matched, not silently treated as a different chunk', () => {
  const s = new ShaPrefixSet();
  const lower = sha(7);
  s.add(lower);
  s.seal();
  // Same bytes, different case in the prefix region → same prefix.
  expect(s.has(lower.slice(0, 16).toUpperCase() + lower.slice(16))).toBe(true);
});

test('has() BEFORE seal() throws instead of calling everything an orphan', () => {
  // The failure this guards is catastrophic and silent: an unsorted buffer
  // makes binary search miss almost everything, so every live chunk reads as an
  // orphan and the sweep deletes the entire store. Fail loudly instead.
  const s = new ShaPrefixSet();
  s.add(sha(1));
  expect(() => s.has(sha(1))).toThrow(/before seal/);
});

test('an add() after seal() re-arms the guard', () => {
  // Sealing once then mutating would leave a sorted-looking set with an
  // unsorted tail — the same catastrophic miss, harder to spot.
  const s = new ShaPrefixSet();
  s.add(sha(1));
  s.seal();
  expect(s.has(sha(1))).toBe(true);
  s.add(sha(2));
  expect(() => s.has(sha(1))).toThrow(/before seal/);
  s.seal();
  expect(s.has(sha(1))).toBe(true);
  expect(s.has(sha(2))).toBe(true);
});

test('empty set answers false and reports size 0', () => {
  // `live.size === 0` is the "refusing to sweep" refusal. It must still work.
  const s = new ShaPrefixSet();
  s.seal();
  expect(s.size).toBe(0);
  expect(s.has(sha(1))).toBe(false);
});

test('the whole point: it costs a fraction of what the Set did', () => {
  // The regression that killed the sweep was memory, so measure it. Measure
  // BOTH structures with the same generator so the generator's own allocation
  // cancels — an absolute ceiling would mostly be measuring the fixture, which
  // is how the first version of this test misled me.
  const N = 300_000;
  const rss = () => process.memoryUsage().rss;

  const b0 = rss();
  const ref = new Set<string>();
  for (let i = 0; i < N; i++) ref.add(sha(i));
  const setCost = rss() - b0;

  const b1 = rss();
  const s = new ShaPrefixSet();
  for (let i = 0; i < N; i++) s.add(sha(i));
  s.seal();
  const prefixCost = rss() - b1;

  expect(s.size).toBe(N);
  expect(ref.size).toBe(N);
  // 8 B/SHA vs ~140 B/SHA. Demand only a 3x win so this is not flaky under a
  // GC that happens to run mid-measurement; a revert to per-SHA strings would
  // land at ~1x and fail loudly.
  if (prefixCost >= setCost / 3) {
    throw new Error(`ShaPrefixSet used ${prefixCost >> 20} MiB vs Set ${setCost >> 20} MiB — the memory win is gone`);
  }
});
