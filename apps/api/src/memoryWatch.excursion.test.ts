// THE EXCURSION THE SELF-WATCH COULD NOT SEE.
//
// Measured cgroup trace of one control plane, one second apart:
//
//     0.23 -> 0.98 -> 2.43 -> 3.96 -> 5.45 GB    (~1.3 GB/s)
//
// then OOM-killed against MemoryMax=6G. The self-watch sampled every 30 s and
// arms its handover at 3.00 GB, so it crossed the arm line between second 2 and
// second 3 of a five-second event. No threshold can be tuned to catch that: the
// loop was asleep for the whole thing. It then reported
// `rss=0.17 GB ... level=ok growth=-7MB/min` sixteen seconds before death, and
// systemd claimed a 245.3M peak for a unit the kernel killed at anon-rss
// 6,276,844 kB. Both numbers were, in their own terms, correct.
//
// These cases replay that exact trace through the sampling arithmetic at both
// cadences and assert what each one can and cannot know.

import { expect, test, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  observeSample, memorySnapshot, __resetMemoryWatch,
  SAMPLE_INTERVAL_MS, REPORT_INTERVAL_MS, EXCURSION_BYTES_PER_S,
  growthRateMbPerMin, memoryExcursionMessage, shouldReportMemoryExcursion, excursionDelivery,
} from './memoryWatch';
import { SUSTAIN_SAMPLES } from './selfHeal';

const GB = 1024 ** 3;
/** The measured trace, one point per second. */
const EXCURSION_GB = [0.23, 0.98, 2.43, 3.96, 5.45];

const SAVED = process.env.PT_MEM_SAMPLE_MS;
beforeEach(() => { __resetMemoryWatch(); delete process.env.PT_MEM_SAMPLE_MS; });
afterEach(() => { if (SAVED === undefined) delete process.env.PT_MEM_SAMPLE_MS; else process.env.PT_MEM_SAMPLE_MS = SAVED; });

test('the sample cadence is fast enough to see a four-second event', () => {
  // The whole event lasts four seconds. A sampler whose interval is not shorter
  // than that cannot observe its shape whatever its thresholds are.
  expect(SAMPLE_INTERVAL_MS()).toBeLessThanOrEqual(1_000);
  expect(SAMPLE_INTERVAL_MS() * 2).toBeLessThan(4_000);
  // …while the journal cadence is unchanged, so log volume and the documented
  // ten-sample / five-minute growth window are what they were.
  expect(REPORT_INTERVAL_MS).toBe(30_000);
});

test('one-second sampling observes the climb; thirty-second sampling does not', () => {
  // FAST. Replay the trace at 1 s.
  const t0 = 1_000_000;
  const rates: number[] = [];
  let sawExcursion = false;
  for (let i = 0; i < EXCURSION_GB.length; i++) {
    const r = observeSample(EXCURSION_GB[i] * GB, t0 + i * 1_000);
    if (r.bytesPerS !== null) rates.push(r.bytesPerS);
    if (r.excursion) sawExcursion = true;
  }
  expect(sawExcursion).toBe(true);
  expect(memorySnapshot().excursions).toBe(4);
  // ~1.3 GB/s, the number the incident is named for.
  const fastest = Math.max(...rates);
  expect(fastest / GB).toBeGreaterThan(1.2);
  expect(memorySnapshot().peakBytes).toBeCloseTo(5.45 * GB, -6);

  // SLOW. The same process watched every 30 s sees one point before the event
  // and one after the process is already gone — in practice, the 0.23 GB point
  // and nothing else. Nothing in that single sample is above any threshold.
  __resetMemoryWatch();
  const only = observeSample(0.23 * GB, t0);
  expect(only.excursion).toBe(false);
  expect(only.bytesPerS).toBeNull();
  expect(memorySnapshot().excursions).toBe(0);
  // …and 30 s later the process no longer exists, which is why no threshold
  // tuning could have helped: the loop was asleep for the entire excursion.
});

test('the excursion threshold does not fire on the fastest healthy climb', () => {
  // The fastest sustained climb ever recorded outside an excursion is
  // 266 MB/min = ~4.4 MB/s. Healthy sawtooth is far below that.
  const t0 = 2_000_000;
  observeSample(0.25 * GB, t0);
  for (let i = 1; i <= 60; i++) {
    const r = observeSample((0.25 * GB) + i * 4.4 * 1024 ** 2, t0 + i * 1_000);
    expect(r.excursion).toBe(false);
  }
  expect(memorySnapshot().excursions).toBe(0);
  expect(EXCURSION_BYTES_PER_S / 1024 ** 2).toBeGreaterThan(4.4 * 10);
});

test('the peak never falls, so an instantaneous gauge cannot read healthy alone', () => {
  const t0 = 3_000_000;
  observeSample(0.23 * GB, t0);
  observeSample(5.45 * GB, t0 + 1_000);
  // A later idle sample. This is the reading that was logged sixteen seconds
  // before the kill; on its own it says `level=ok`.
  observeSample(0.17 * GB, t0 + 2_000);
  const s = memorySnapshot();
  expect(s.usedBytes).toBeCloseTo(0.17 * GB, -6);   // the honest instantaneous value
  expect(s.peakBytes).toBeCloseTo(5.45 * GB, -6);   // and the honest whole story
  expect(s.fastestBytesPerS / GB).toBeGreaterThan(5);
});

test('a gauge reports its own staleness', () => {
  // Nothing sampled yet: -1, not 0. A zero would read as "sampled just now and
  // found nothing", which is the shape of a monitor that reports healthy because
  // it is not looking.
  expect(memorySnapshot().ageMs).toBe(-1);
  expect(memorySnapshot().peakAgeMs).toBe(-1);
  observeSample(1 * GB, Date.now());
  expect(memorySnapshot().ageMs).toBeGreaterThanOrEqual(0);
  expect(memorySnapshot().ageMs).toBeLessThan(1_000);
});

test('faster sampling does not arm the handover sooner', () => {
  // SUSTAIN_SAMPLES is stated in units of the 30-second sample this loop used to
  // take. Counting one-second samples would satisfy "two consecutive samples"
  // after two seconds — a single spike — which is precisely what it exists to
  // refuse. The loop converts a DURATION back into that sample count; this is
  // that arithmetic, and it must reproduce the old instants exactly.
  const count = (overForMs: number) => Math.floor(overForMs / REPORT_INTERVAL_MS) + 1;
  expect(count(0)).toBe(1);                       // first observation over the line
  expect(count(1_000)).toBe(1);                   // one second later: still 1
  expect(count(29_999)).toBe(1);
  expect(count(30_000)).toBe(SUSTAIN_SAMPLES);    // one report interval: arms, as before
  expect(count(60_000)).toBe(3);
  // The property, stated directly: a two-second spike must not arm.
  expect(count(2_000)).toBeLessThan(SUSTAIN_SAMPLES);
});

test('the five-minute growth window is still five minutes', () => {
  // Feeding one-second samples into the ten-sample window would quietly turn a
  // documented five-minute rate into a ten-second one — and a ten-second rate
  // over a sawtooth is noise presented as a trend.
  const t0 = 4_000_000;
  const at30s = Array.from({ length: 10 }, (_, i) => ({ t: t0 + i * REPORT_INTERVAL_MS, used: (0.25 + i * 0.1) * GB }));
  const spanMin = (at30s[9].t - at30s[0].t) / 60_000;
  expect(spanMin).toBeCloseTo(4.5, 1);            // 9 gaps x 30 s
  const rate = growthRateMbPerMin(at30s)!;
  expect(rate).toBeCloseTo((0.9 * GB) / 1024 ** 2 / spanMin, 0);
});

// ── source guard ────────────────────────────────────────────────────────────
// The arithmetic above is only worth anything if the LOOP runs at the fast
// cadence. Pin the sleep by source: this is the single line that decided whether
// a four-second event was observable at all, and it was `Bun.sleep(30_000)`.
test('the sample loop sleeps for less than the measured excursion', () => {
  const SRC = readFileSync(join(import.meta.dir, 'memoryWatch.ts'), 'utf8');
  const i = SRC.indexOf('export function startMemoryWatch');
  expect(i, 'startMemoryWatch must still exist').toBeGreaterThan(-1);
  const loop = SRC.slice(i);
  const sleeps = [...loop.matchAll(/Bun\.sleep\(\s*([0-9_]+)\s*\)/g)].map((m) => Number(m[1].replace(/_/g, '')));
  // A literal 30_000 ms sleep is the defect: the excursion begins and ends
  // inside one of them.
  for (const ms of sleeps) {
    expect(ms, `the sample loop sleeps ${ms} ms — longer than the 4 s excursion it must observe`).toBeLessThan(4_000);
  }
  // And the interval must come from the tunable, not be re-hardcoded.
  expect(loop).toContain('Bun.sleep(SAMPLE_INTERVAL_MS())');
});


test('a delayed sample reports the actual interval used to compute its rate', () => {
  observeSample(1 * GB, 1_000_000);
  const sample = observeSample(2 * GB, 1_002_500);
  expect(sample.sampleIntervalMs).toBe(2500);
  expect(sample.bytesPerS).toBe(GB / 2.5);
  const message = memoryExcursionMessage({ usedBytes: 2 * GB, limitBytes: 7 * GB,
    peakBytes: 3.28 * GB, bytesPerSecond: sample.bytesPerS!, sampleIntervalMs: sample.sampleIntervalMs! });
  expect(message).toContain('410 MB/s');
  expect(message).toContain('measured 2500 ms');
  expect(message).toContain('cause is not established');
  expect(message).not.toContain('Expect the cgroup kill');
  expect(message).not.toContain('request churn, not object lifetime');
});

test('the first sample has no measured interval or growth rate', () => {
  expect(observeSample(GB, 1_000_000)).toEqual({bytesPerS: null, excursion: false, sampleIntervalMs: null});
});


test('the recovered morning excursions remain local diagnostics without external notification events', () => {
  // Incident-time cgroup readings from one PID; each next report was lower.
  const recoveredGiB = [1.72, 0.95, 0.93, 1.43, 1.59, 1.75, 1.92, 2.08, 1.65,
    2.47, 2.40, 1.46, 1.80, 2.16, 2.55, 2.99, 2.50, 3.28, 2.02, 2.73, 3.44];
  for (const used of recoveredGiB) {
    expect(shouldReportMemoryExcursion({ usedBytes: used * GB, limitBytes: 7 * GB })).toBe(false);
  }
});

test('rapid growth escalates at the handover line and still pages on the historic OOM trace', () => {
  expect(shouldReportMemoryExcursion({ usedBytes: 3.5 * GB, limitBytes: 7 * GB })).toBe(true);
  // No extra 30-second wait for the sustained-pressure handover gate.
  const severities = EXCURSION_GB.map((used) => shouldReportMemoryExcursion({ usedBytes: used * GB, limitBytes: 6 * GB }));
  expect(severities).toEqual([false, false, false, true, true]);
  for (const limitBytes of [0, Infinity, NaN]) {
    expect(shouldReportMemoryExcursion({ usedBytes: 2 * GB, limitBytes })).toBe(true);
  }
});


test('a muted spike does not delay a dangerous excursion one second later', () => {
  const now = 1_000_000;
  expect(excursionDelivery({ usedBytes: 2 * GB, limitBytes: 7 * GB, now, lastLogAt: 0, lastAlertAt: 0 }))
    .toEqual({ log: true, alert: false });
  expect(excursionDelivery({ usedBytes: 4 * GB, limitBytes: 7 * GB, now: now + 1000, lastLogAt: now, lastAlertAt: 0 }))
    .toEqual({ log: false, alert: true });
  expect(excursionDelivery({ usedBytes: 5 * GB, limitBytes: 7 * GB, now: now + 2000, lastLogAt: now, lastAlertAt: now + 1000 }))
    .toEqual({ log: false, alert: false });
});
