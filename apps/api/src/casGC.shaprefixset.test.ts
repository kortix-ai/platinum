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
  // The regression that killed the sweep was memory, so measure it — but
  // measure the STRUCTURE, not the process. The first two versions of this test
  // compared RSS deltas of a Set<string> against this, and RSS is whatever the
  // allocator and the collector happened to be doing in that millisecond: CI
  // 2026-09-17 read 15 MiB vs 42 MiB (a 2.8x win) and failed a 3x bar on a
  // change that never touched this file. The backing array's length is the
  // number the sweep's memory budget actually pays, and it is deterministic.
  const N = 300_000;
  const s = new ShaPrefixSet();
  for (let i = 0; i < N; i++) s.add(sha(i));
  s.seal();
  expect(s.size).toBe(N);
  // 8 B/SHA in a power-of-two backing array, so up to 4x slack right after a
  // growth step (300 k lands in 2^20 slots = 28 B/SHA). Still a fraction of the
  // ~140 B/SHA the Set cost, and a revert to per-SHA strings has no 8-byte slot
  // to report at all.
  const perSha = s.byteLength / N;
  if (perSha > 32) {
    throw new Error(`ShaPrefixSet holds ${perSha.toFixed(1)} B/SHA for ${N} SHAs — the memory win is gone`);
  }
  // Order of magnitude vs the Set it replaced, stated as the ratio the sweep
  // relies on: 5.46 M SHAs (prod's live set) at this cost fit in ~85 MiB.
  // 5.46 M SHAs (prod's live set) → 2^23 slots = 64 MiB, versus ~760 MiB as strings.
  expect(s.byteLength * (5_460_000 / N)).toBeLessThan(512 * 1024 * 1024);
});

// 30 s: its 2.1 M SHA-256 fixtures take 5.9 s on the CI controller, past bun's 5 s default.
test('the set never holds a doubled buffer: ~1.125x the distinct count, not up to 4x', () => {
  // PROD 2026-10-20: the buffer doubled whenever a compaction left it over half
  // full, so just past 2^27 distinct SHAs it asked for 4 GiB while the 2 GiB
  // it copied from was still alive — 7.58 GiB of a 10 GiB cgroup, five nights
  // running. Same shape, scaled down: just past a power of two, with every
  // SHA referenced twice, the way manifests repeat their base layers.
  const N = (1 << 20) + 1000;
  const s = new ShaPrefixSet();
  for (let r = 0; r < 2; r++) for (let i = 0; i < N; i++) s.add(sha(i));
  s.seal();
  expect(s.size).toBe(N);
  // Exact array + 1/8 slack + the pending batch (1/8 of the set, power of two).
  expect(s.byteLength).toBeLessThan(N * 8 * 1.5);
  for (let i = 0; i < N; i += 997) expect(s.has(sha(i))).toBe(true);
  const p = s.sortedPrefixes();
  for (let i = 1; i < p.length; i++) if (p[i]! <= p[i - 1]!) throw new Error(`not strictly ascending at ${i}`);
}, 30_000);

test('merging into the set between seals keeps every earlier SHA', () => {
  // revalidate() adds to a sealed set and re-seals; the in-place merge from the
  // back must not overwrite what is already there.
  const s = new ShaPrefixSet();
  for (let i = 0; i < 200_000; i += 2) s.add(sha(i));
  s.seal();
  for (let i = 1; i < 200_000; i += 2) s.add(sha(i));
  s.seal();
  expect(s.size).toBe(200_000);
  for (let i = 0; i < 200_000; i++) if (!s.has(sha(i))) throw new Error(`lost ${i}`);
});

test('sortedPrefixes() are the first 16 hex chars as a u64, the L2 liveset format', () => {
  const s = new ShaPrefixSet();
  const shas = [sha(3), sha(1), 'ffffffffffffffff' + sha(9).slice(16), '0000000000000001' + sha(8).slice(16)];
  for (const h of shas) s.add(h);
  s.seal();
  const want = shas.map((h) => BigInt('0x' + h.slice(0, 16))).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  expect([...s.sortedPrefixes()]).toEqual(want);
});
