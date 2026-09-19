import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  decideMemoryShed,
  updateMemoryShedLatch,
  memoryShedEngaged,
  isShedableWrite,
  countMemoryShed,
  memoryAdmissionCounters,
  __resetMemoryAdmissionForTest,
  engageFraction,
  releaseFraction,
} from './memoryAdmission';

const LIMIT = 7 * 1024 ** 3; // 7 GiB, the prod MemoryMax
const gib = (n: number) => n * 1024 ** 3;

const ENV_KEYS = [
  'PT_MEM_SHED_ENABLED',
  'PT_MEM_SHED_ENGAGE_FRACTION',
  'PT_MEM_SHED_RELEASE_FRACTION',
];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  __resetMemoryAdmissionForTest();
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  __resetMemoryAdmissionForTest();
});

describe('decideMemoryShed — hysteresis', () => {
  it('engages at/above the engage fraction (0.72 → 5.04 GiB)', () => {
    expect(decideMemoryShed({ usedBytes: gib(5.1), limitBytes: LIMIT, engaged: false })).toBe(true);
    expect(decideMemoryShed({ usedBytes: gib(5.04), limitBytes: LIMIT, engaged: false })).toBe(true);
  });

  it('stays DISENGAGED below engage while not yet engaged (no flap into the band)', () => {
    // 4.5 GiB = 0.64: above release (0.57) but below engage (0.72). Not engaged → stays off.
    expect(decideMemoryShed({ usedBytes: gib(4.5), limitBytes: LIMIT, engaged: false })).toBe(false);
  });

  it('HOLDS engaged through the hysteresis band until release', () => {
    // Once engaged, 4.5 GiB (in the band) keeps it engaged.
    expect(decideMemoryShed({ usedBytes: gib(4.5), limitBytes: LIMIT, engaged: true })).toBe(true);
  });

  it('releases only once below the release fraction (0.57 → 3.99 GiB)', () => {
    expect(decideMemoryShed({ usedBytes: gib(4.0), limitBytes: LIMIT, engaged: true })).toBe(true);   // 0.571 → still held
    expect(decideMemoryShed({ usedBytes: gib(3.9), limitBytes: LIMIT, engaged: true })).toBe(false);  // 0.557 → released
  });

  it('never fires on the healthy sawtooth (peaks ~3.9 GiB, handover line 3.5 GiB)', () => {
    for (const g of [1.1, 2.3, 3.4, 3.9]) {
      expect(decideMemoryShed({ usedBytes: gib(g), limitBytes: LIMIT, engaged: false })).toBe(false);
    }
  });

  it('an excursion inside the band trips a sample early; below release it does NOT', () => {
    // In-band excursion (fast climb already elevated) → engage now.
    expect(decideMemoryShed({ usedBytes: gib(4.5), limitBytes: LIMIT, engaged: false, excursion: true })).toBe(true);
    // But an excursion below the release line is still just the sawtooth — no engage.
    expect(decideMemoryShed({ usedBytes: gib(2.0), limitBytes: LIMIT, engaged: false, excursion: true })).toBe(false);
  });
});

describe('decideMemoryShed — unbounded / bad limit fails safe (no shed)', () => {
  it('does not shed with no cgroup limit (0 or Infinity)', () => {
    expect(decideMemoryShed({ usedBytes: gib(100), limitBytes: 0, engaged: true })).toBe(false);
    expect(decideMemoryShed({ usedBytes: gib(100), limitBytes: Infinity, engaged: true })).toBe(false);
  });
  it('does not shed on a non-finite / negative used reading', () => {
    expect(decideMemoryShed({ usedBytes: NaN, limitBytes: LIMIT, engaged: true })).toBe(false);
    expect(decideMemoryShed({ usedBytes: -1, limitBytes: LIMIT, engaged: true })).toBe(false);
  });
});

describe('decideMemoryShed — misconfiguration cannot invert the band', () => {
  it('clamps engage up to release when both are valid but inverted', () => {
    // Both in range, but engage < release. Without the Math.max guard the band
    // would be inverted; with it, engage is raised to release (0.85 → 5.95 GiB).
    process.env.PT_MEM_SHED_ENGAGE_FRACTION = '0.51';
    process.env.PT_MEM_SHED_RELEASE_FRACTION = '0.85';
    expect(decideMemoryShed({ usedBytes: gib(6.0), limitBytes: LIMIT, engaged: false })).toBe(true);  // 0.857 >= 0.85
    expect(decideMemoryShed({ usedBytes: gib(5.0), limitBytes: LIMIT, engaged: false })).toBe(false); // 0.714 < 0.85
  });
  it('ignores out-of-range env and uses the default fraction', () => {
    process.env.PT_MEM_SHED_ENGAGE_FRACTION = '1.5';
    expect(engageFraction()).toBeCloseTo(0.72, 5);
    process.env.PT_MEM_SHED_RELEASE_FRACTION = 'nonsense';
    expect(releaseFraction()).toBeCloseTo(0.57, 5);
  });
});

describe('updateMemoryShedLatch — single-writer latch + transitions', () => {
  it('reports exactly one transition per engage and per release', () => {
    expect(memoryShedEngaged()).toBe(false);
    // climb past engage
    expect(updateMemoryShedLatch({ usedBytes: gib(5.2), limitBytes: LIMIT })).toBe('engaged');
    expect(memoryShedEngaged()).toBe(true);
    // stay engaged in the band → no new transition
    expect(updateMemoryShedLatch({ usedBytes: gib(4.4), limitBytes: LIMIT })).toBe(null);
    expect(memoryShedEngaged()).toBe(true);
    // fall below release
    expect(updateMemoryShedLatch({ usedBytes: gib(3.8), limitBytes: LIMIT })).toBe('released');
    expect(memoryShedEngaged()).toBe(false);
    expect(memoryAdmissionCounters().engagements).toBe(1);
  });

  it('counts distinct episodes', () => {
    updateMemoryShedLatch({ usedBytes: gib(5.2), limitBytes: LIMIT });
    updateMemoryShedLatch({ usedBytes: gib(3.0), limitBytes: LIMIT });
    updateMemoryShedLatch({ usedBytes: gib(5.5), limitBytes: LIMIT });
    expect(memoryAdmissionCounters().engagements).toBe(2);
  });
});

describe('master switch', () => {
  it('PT_MEM_SHED_ENABLED=0 disarms: never engaged, and releases if already latched', () => {
    updateMemoryShedLatch({ usedBytes: gib(5.5), limitBytes: LIMIT });
    expect(memoryShedEngaged()).toBe(true);
    process.env.PT_MEM_SHED_ENABLED = '0';
    // memoryShedEngaged reads the switch directly → false immediately
    expect(memoryShedEngaged()).toBe(false);
    // and the next latch update forces a release transition
    expect(updateMemoryShedLatch({ usedBytes: gib(6.0), limitBytes: LIMIT })).toBe('released');
  });
  it('a typo in the switch fails SAFE (armed), not open', () => {
    process.env.PT_MEM_SHED_ENABLED = 'yepp';
    expect(updateMemoryShedLatch({ usedBytes: gib(5.5), limitBytes: LIMIT })).toBe('engaged');
    expect(memoryShedEngaged()).toBe(true);
  });
});

describe('isShedableWrite — only body-bearing customer writes', () => {
  it('sheds customer POST/PUT/PATCH under /v1', () => {
    expect(isShedableWrite('POST', '/v1/sandboxes')).toBe(true);
    expect(isShedableWrite('PUT', '/v1/sandboxes/sbx_1/files')).toBe(true);
    expect(isShedableWrite('patch', '/v1/sandboxes/sbx_1')).toBe(true);
  });
  it('never sheds reads or non-body methods', () => {
    for (const m of ['GET', 'HEAD', 'DELETE', 'OPTIONS']) {
      expect(isShedableWrite(m, '/v1/sandboxes/sbx_1/files')).toBe(false);
    }
  });
  it('never sheds fleet control or liveness, even as POST', () => {
    expect(isShedableWrite('POST', '/health')).toBe(false);
    expect(isShedableWrite('POST', '/metrics')).toBe(false);
    expect(isShedableWrite('POST', '/internal/hosts/host_1/heartbeat')).toBe(false);
    expect(isShedableWrite('POST', '/internal/hosts/host_1/commands/poll')).toBe(false);
  });
});

describe('countMemoryShed — metric counter', () => {
  it('increments the shed counter', () => {
    expect(memoryAdmissionCounters().sheds).toBe(0);
    countMemoryShed(); countMemoryShed();
    expect(memoryAdmissionCounters().sheds).toBe(2);
  });
});
