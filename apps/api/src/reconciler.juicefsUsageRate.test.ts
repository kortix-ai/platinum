// Usage sampling is one host command per volume, and the command queue is PER
// HOST — so this path's cost scales linearly with volume count and saturates
// the queue long before the filesystem notices.
//
// Measured on a tenant holding ~155 volumes: 141 `volume.juicefs_usage`
// commands in 3.3 minutes (~43/min) against 29 `volume.juicefs_delete` in the
// same window, while deletes through the public API crawled at 6.0/min. The
// fixed 15-minute interval was the whole policy, so the RATE was whatever the
// volume count made it.
//
// Run: `bun test src/reconciler.juicefsUsageRate.test.ts`
import { test, expect, describe } from 'bun:test';
import {
  juicefsUsageSamplingPlan, JUICEFS_USAGE_SAMPLES_PER_MINUTE,
  deferJuicefsUsageSample, juicefsUsageSampleDeferred, __resetJuicefsUsageBackoff,
} from './reconciler';

/** Steady-state dispatch rate: every volume sampled once per interval. */
const commandsPerMinute = (volumes: number) =>
  volumes / juicefsUsageSamplingPlan(volumes).intervalMinutes;

describe('the sampling rate is bounded at every fleet size', () => {
  test('a small fleet keeps the 15-minute floor', () => {
    expect(juicefsUsageSamplingPlan(0).intervalMinutes).toBe(15);
    expect(juicefsUsageSamplingPlan(10).intervalMinutes).toBe(15);
    // 90 volumes / 6 per minute = 15, the point where the budget takes over.
    expect(juicefsUsageSamplingPlan(90).intervalMinutes).toBe(15);
  });

  test('the per-host command rate stays at the budget at 100, 1,000 and 10,000 volumes', () => {
    for (const volumes of [100, 1_000, 10_000]) {
      expect(commandsPerMinute(volumes)).toBeLessThanOrEqual(JUICEFS_USAGE_SAMPLES_PER_MINUTE);
    }
    // And the intervals those budgets imply, stated rather than implied.
    expect(juicefsUsageSamplingPlan(100).intervalMinutes).toBe(17);
    expect(juicefsUsageSamplingPlan(1_000).intervalMinutes).toBe(167);
    expect(juicefsUsageSamplingPlan(10_000).intervalMinutes).toBe(1_667);
  });

  test('the measured fleet drops from ~43/min to the budget', () => {
    expect(juicefsUsageSamplingPlan(155).intervalMinutes).toBe(26);
    expect(commandsPerMinute(155)).toBeLessThanOrEqual(JUICEFS_USAGE_SAMPLES_PER_MINUTE);
  });

  test('one cycle can never dispatch a burst', () => {
    for (const volumes of [0, 100, 1_000, 10_000]) {
      expect(juicefsUsageSamplingPlan(volumes).perCycleLimit).toBe(1);
    }
  });

  test('a nonsense count cannot disable the floor', () => {
    for (const bad of [-1, NaN, Infinity]) {
      expect(juicefsUsageSamplingPlan(bad as number).intervalMinutes).toBeGreaterThanOrEqual(15);
      expect(juicefsUsageSamplingPlan(bad as number).perCycleLimit).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('a failed sample backs off instead of re-firing every cycle', () => {
  // The failure path clears juicefsUsageOperationId and deliberately leaves
  // usage_reconciled_at alone — it is public and means "last COMPLETED
  // reconciliation". That left a volume whose sample keeps failing eligible
  // again on the very next 10-second cycle, for ever.
  test('a deferred volume is skipped until its backoff expires', () => {
    __resetJuicefsUsageBackoff();
    const t0 = 1_000_000;
    expect(juicefsUsageSampleDeferred('vol_a', t0)).toBe(false);
    deferJuicefsUsageSample('vol_a', t0);
    expect(juicefsUsageSampleDeferred('vol_a', t0 + 10_000)).toBe(true);
    expect(juicefsUsageSampleDeferred('vol_a', t0 + 16 * 60_000)).toBe(false);
    // Expiry is also a cleanup: the entry does not accumulate for ever.
    expect(juicefsUsageSampleDeferred('vol_a', t0 + 16 * 60_000)).toBe(false);
  });

  test('the backoff is per volume', () => {
    __resetJuicefsUsageBackoff();
    deferJuicefsUsageSample('vol_a', 0);
    expect(juicefsUsageSampleDeferred('vol_b', 0)).toBe(false);
  });
});
