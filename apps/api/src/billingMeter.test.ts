// The meter was extracted from two hand-synchronised copies (buildSampleRows in
// billing.ts, buildRows in billingFinalize.ts). A refactor of a pricing formula
// is only safe if it is EXACTLY equivalent, and "the suite still passes" does
// not show that — the suite's fixtures are a handful of whole-second values.
//
// So this is a differential test: the pre-extraction expressions are reproduced
// verbatim below, and the meter must agree with them bit for bit across a wide
// randomised input space plus every edge case the old code had a branch for.
// If anyone ever "simplifies" the rounding or the /3600, this goes red.
import { test, expect, describe } from 'bun:test';
import {
  MAX_SAMPLE_SECS, num, boundedSecs, computeSampleSecs,
  meterCpuSecs, meterRamGibSecs, meterStorageGibSecs,
  meterCpuMicros, meterRamMicros, meterStorageMicros, microsForClass,
  MAX_SAMPLE_REQUESTS, meterRequestDelta, meterRequestMicros,
  type SamplePrices, type MeterShape,
  parkedFloorMs,
  archivedSettleSecs, ARCHIVED_SETTLE_SECS, ARCHIVED_SETTLE_SECS_UNBOUNDED, MAX_ARREARS_SECS_DEFAULT, catchUpCapSecs,
} from './billingMeter';

// ── the ORIGINAL expressions, copied verbatim from the pre-extraction code ──
const oldNum = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const oldCpuQty     = (secs: number, s: MeterShape) => secs * oldNum(s.cpu);
const oldCpuMicros  = (q: number, p: SamplePrices) => q * p.cpu;
const oldRamQty     = (secs: number, s: MeterShape) => Math.round(secs * oldNum(s.ramMb) / 1024);
const oldRamMicros  = (q: number, p: SamplePrices) => q * p.ram;
const oldStorQty    = (secs: number, s: MeterShape) => secs * oldNum(s.diskGb);
const oldStorMicros = (q: number, p: SamplePrices) => q * p.storage / 3600;
const oldBounded = (fromMs: number, toMs: number) => {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0;
  const secs = Math.floor((toMs - fromMs) / 1000);
  if (!Number.isFinite(secs)) return 0;
  return Math.min(Math.max(secs, 0), 900);
};

// Deterministic PRNG so a failure is reproducible from the seed alone.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x100000000; };
}

const SHAPES: MeterShape[] = [
  { cpu: 1, ramMb: 256, diskGb: 1 },          // the floors
  { cpu: 1, ramMb: 512, diskGb: 2 },
  { cpu: 2, ramMb: 2048, diskGb: 4 },
  { cpu: 2, ramMb: 4096, diskGb: 20 },
  { cpu: 4, ramMb: 8192, diskGb: 100 },
  { cpu: 8, ramMb: 16384, diskGb: 500 },
  { cpu: 3, ramMb: 3000, diskGb: 7 },         // deliberately non-power-of-two RAM
  { cpu: 1, ramMb: 1, diskGb: 1 },            // rounds RAM to 0 below 512s
  { cpu: 0, ramMb: 0, diskGb: 0 },            // all-zero
  { cpu: null, ramMb: null, diskGb: null },   // all-null
];

const PRICES: SamplePrices[] = [
  { cpu: 14, ram: 4, storage: 110, requests: 0 },
  { cpu: 10, ram: 4, storage: 100, requests: 0 },
  { cpu: 0, ram: 0, storage: 0, requests: 0 },
  { cpu: 1, ram: 1, storage: 1, requests: 0 },
  { cpu: 999983, ram: 7919, storage: 104729, requests: 0 },  // primes, to catch reordered arithmetic
];

// Every second-count with a branch in the old code, plus the boundaries.
const EDGE_SECS = [0, 1, 2, 59, 60, 61, 511, 512, 513, 899, 900, 901, 3599, 3600, 86400];

test('cpu quantity and micros are bit-identical to the original expressions', () => {
  const r = rng(0xC0FFEE);
  const secsSet = [...EDGE_SECS, ...Array.from({ length: 400 }, () => Math.floor(r() * 1000))];
  for (const secs of secsSet) {
    for (const shape of SHAPES) {
      const q = meterCpuSecs(secs, shape);
      expect(q).toBe(oldCpuQty(secs, shape));
      for (const p of PRICES) expect(meterCpuMicros(q, p)).toBe(oldCpuMicros(q, p));
    }
  }
});

test('ram quantity keeps the exact original rounding', () => {
  const r = rng(0xBEEF);
  const secsSet = [...EDGE_SECS, ...Array.from({ length: 400 }, () => Math.floor(r() * 1000))];
  for (const secs of secsSet) {
    for (const shape of SHAPES) {
      const q = meterRamGibSecs(secs, shape);
      expect(q).toBe(oldRamQty(secs, shape));
      expect(Number.isInteger(q)).toBe(true);
      for (const p of PRICES) expect(meterRamMicros(q, p)).toBe(oldRamMicros(q, p));
    }
  }
});

test('storage keeps the /3600 divisor exactly, including the float result', () => {
  const r = rng(0xD15EA5E);
  const secsSet = [...EDGE_SECS, ...Array.from({ length: 400 }, () => Math.floor(r() * 100000))];
  for (const secs of secsSet) {
    for (const shape of SHAPES) {
      const q = meterStorageGibSecs(secs, shape);
      expect(q).toBe(oldStorQty(secs, shape));
      for (const p of PRICES) expect(meterStorageMicros(q, p)).toBe(oldStorMicros(q, p));
    }
  }
});

test('boundedSecs matches the original clamp on every edge', () => {
  const cases: Array<[number, number]> = [
    [0, 0], [0, 999], [0, 1000], [0, 1001], [1000, 0],
    [0, MAX_SAMPLE_SECS * 1000], [0, MAX_SAMPLE_SECS * 1000 + 1], [0, 1e12],
    [NaN, 0], [0, NaN], [Infinity, 0], [0, Infinity], [-Infinity, Infinity],
  ];
  for (const [a, b] of cases) expect(boundedSecs(a, b)).toBe(oldBounded(a, b));
  const r = rng(7);
  for (let i = 0; i < 500; i++) {
    const a = Math.floor(r() * 2e12), b = a + Math.floor(r() * 2_000_000) - 500_000;
    expect(boundedSecs(a, b)).toBe(oldBounded(a, b));
  }
});

test('the 900s clamp is never exceeded, in either direction', () => {
  expect(boundedSecs(0, 1e15)).toBe(MAX_SAMPLE_SECS);
  expect(boundedSecs(1e15, 0)).toBe(0);
  expect(computeSampleSecs({ sampledAtMs: 1e15, anchorMs: 0, createdAtMs: 0,
                             startedAtMs: null, kind: 'compute' })).toBe(MAX_SAMPLE_SECS);
});

test('compute clamps to startedAt; storage deliberately does not', () => {
  const base = { sampledAtMs: 100_000, createdAtMs: 0, anchorMs: 0 };
  // A box started 60s before the sample: compute may bill only those 60s.
  expect(computeSampleSecs({ ...base, startedAtMs: 40_000, kind: 'compute' })).toBe(60);
  // Storage ignores startedAt — a stopped rootfs still occupies the disk.
  expect(computeSampleSecs({ ...base, startedAtMs: 40_000, kind: 'storage' })).toBe(100);
});

test('a null anchor falls back to createdAt', () => {
  expect(computeSampleSecs({ sampledAtMs: 60_000, anchorMs: null, createdAtMs: 0,
                             startedAtMs: null, kind: 'compute' })).toBe(60);
});

test('non-finite inputs never produce NaN money', () => {
  for (const bad of [NaN, Infinity, -Infinity, undefined, null, 'x', {}] as any[]) {
    expect(num(bad)).toBe(bad === 'x' || typeof bad === 'object' && bad !== null ? 0 : (Number.isFinite(Number(bad ?? 0)) ? Number(bad ?? 0) : 0));
    const shape: MeterShape = { cpu: bad, ramMb: bad, diskGb: bad };
    expect(Number.isFinite(meterCpuSecs(10, shape))).toBe(true);
    expect(Number.isFinite(meterRamGibSecs(10, shape))).toBe(true);
    expect(Number.isFinite(meterStorageGibSecs(10, shape))).toBe(true);
  }
});

// The /3600 is the single most expensive thing to forget: omitting it overstates
// storage revenue by exactly 3600x.
test('microsForClass applies the storage divisor and only to storage', () => {
  const p: SamplePrices = { cpu: 14, ram: 4, storage: 110, requests: 0 };
  expect(microsForClass('cpu', 100, p)).toBe(100 * 14);
  expect(microsForClass('ram_gib', 100, p)).toBe(100 * 4);
  expect(microsForClass('storage', 3600, p)).toBe(110);          // one GiB-hour
  expect(microsForClass('storage', 100, p)).toBe(100 * 110 / 3600);
});

// 'ram_mb' is the legacy class that trips a x10 branch in the readers. New code
// must never emit it, and a silent 0 or a silent x10 would both be money bugs.
test('the legacy ram_mb class is refused, not guessed', () => {
  const p: SamplePrices = { cpu: 1, ram: 1, storage: 1, requests: 0 };
  expect(() => microsForClass('ram_mb', 100, p)).toThrow(/ram_mb/);
  expect(() => microsForClass('', 1, p)).toThrow();
});

// ── requests: a cumulative counter, not a rate ──────────────────────────────
// Every other unit here is a rate over an interval, so the quantity is derived
// from TIME. Requests are a counter that lives in the cell and only ever goes
// up — until the cell is destroyed and recreated, when it starts again at zero.
// That reset is the whole risk: `now - prev` is NEGATIVE across it, and a
// negative row is a credit. A sandbox that restarts often would be paid to serve
// traffic.
test('requests: a normal reading bills the difference', () => {
  expect(meterRequestDelta(100, 175)).toBe(75);
  expect(meterRequestDelta(0, 5)).toBe(5);
});

test('requests: a counter that RESET bills the new reading, never a negative', () => {
  // 1000 -> 5 is a cell that was destroyed and recreated. Those 5 requests
  // happened and nothing has been billed for them.
  expect(meterRequestDelta(1000, 5)).toBe(5);
  // The property that matters, over the whole space: never below zero.
  for (let prev = 0; prev < 200; prev += 7) {
    for (let now = 0; now < 200; now += 3) {
      expect(meterRequestDelta(prev, now)).toBeGreaterThanOrEqual(0);
    }
  }
});

test('requests: a first reading with no previous sample bills the whole count', () => {
  expect(meterRequestDelta(null, 42)).toBe(42);
  expect(meterRequestDelta(undefined, 42)).toBe(42);
});

test('requests: an unchanged counter bills nothing, so a quiet cell is free', () => {
  expect(meterRequestDelta(500, 500)).toBe(0);
  expect(meterRequestDelta(null, 0)).toBe(0);
  expect(meterRequestDelta(10, null)).toBe(0);
});

test('requests: a nonsense counter is capped rather than charged', () => {
  expect(meterRequestDelta(0, Number.MAX_SAFE_INTEGER)).toBe(MAX_SAMPLE_REQUESTS);
  expect(meterRequestDelta(null, 1e15)).toBe(MAX_SAMPLE_REQUESTS);
  // NaN and Infinity are broken readings, not quantities. Both bill ZERO rather
  // than the cap: num() rejects anything non-finite by the same rule that keeps
  // a NaN price from becoming NaN money, and the cap is for a number that is
  // merely absurd. A test asserting the cap here was wrong about its own code —
  // billing nothing for a broken reading is the safer answer and the real one.
  expect(meterRequestDelta(0, NaN)).toBe(0);
  expect(meterRequestDelta(0, Infinity)).toBe(0);
  expect(meterRequestDelta(0, 'not a number')).toBe(0);
});

test('requests: fractional readings are floored, never rounded up into money', () => {
  expect(meterRequestDelta(0, 9.99)).toBe(9);
  expect(meterRequestDelta(1.9, 10.9)).toBe(9);
});

test('requests price is per request — microsForClass must not apply the storage /3600', () => {
  const prices: SamplePrices = { cpu: 10, ram: 4, storage: 90, requests: 7 };
  expect(microsForClass('requests', 100, prices)).toBe(700);
  expect(meterRequestMicros(100, prices)).toBe(700);
  // The distinction that costs 3600x if it is ever collapsed.
  expect(microsForClass('requests', 3600, prices)).not.toBe(microsForClass('storage', 3600, prices));
});

describe('parkedFloorMs', () => {
  test('the later of the resume epoch and billable_since; absent values impose nothing', () => {
    expect(parkedFloorMs(null, null)).toBeNull();
    expect(parkedFloorMs(1_000, null)).toBe(1_000);
    expect(parkedFloorMs(null, 2_000)).toBe(2_000);
    expect(parkedFloorMs(3_000, 2_000)).toBe(3_000);
    expect(parkedFloorMs(1_000, 2_000)).toBe(2_000);
    expect(parkedFloorMs(Number.NaN, 2_000)).toBe(2_000);
    expect(parkedFloorMs(1_000, Number.NaN)).toBe(1_000);
  });
});

describe('archivedSettleSecs: the archived cadence never reaches a line a settlement is cut at', () => {
  test('hourly at the default arrears bound (prod: billing.max_arrears_secs unset = 24 h)', () => {
    expect(ARCHIVED_SETTLE_SECS).toBe(3600);
    expect(archivedSettleSecs(MAX_ARREARS_SECS_DEFAULT)).toBe(3600);
  });

  test('an hourly settlement is one complete settlement: inside the catch-up cap and far from the write-off', () => {
    const s = archivedSettleSecs(MAX_ARREARS_SECS_DEFAULT);
    // A cycle can run 12 minutes late (prod 2026-10-28); the interval it settles is then cadence + 720 s.
    expect(s + 720).toBeLessThanOrEqual(catchUpCapSecs(MAX_ARREARS_SECS_DEFAULT));
    expect(s * 2).toBeLessThanOrEqual(MAX_ARREARS_SECS_DEFAULT);
  });

  test('held to half a lowered arrears bound, so a late cycle is never written off', () => {
    expect(archivedSettleSecs(3600)).toBe(1800);
    expect(archivedSettleSecs(1000)).toBe(500);
    expect(archivedSettleSecs(30)).toBe(60);
    for (const a of [120, 900, 1800, 7200, 86_400, 604_800]) {
      expect(archivedSettleSecs(a) * 2).toBeLessThanOrEqual(Math.max(a, 120));
    }
  });

  test('with the arrears bound disabled catch-up is capped at MAX_SAMPLE_SECS, so the old 600 s applies', () => {
    expect(ARCHIVED_SETTLE_SECS_UNBOUNDED).toBe(600);
    expect(archivedSettleSecs(0)).toBe(600);
    expect(archivedSettleSecs(-1)).toBe(600);
    expect(archivedSettleSecs(Number.NaN)).toBe(600);
    expect(archivedSettleSecs(0)).toBeLessThan(MAX_SAMPLE_SECS);
  });
});
