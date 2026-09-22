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
  juicefsUsageBatchSamplingPlan, JUICEFS_USAGE_BATCH_MAX_ENTRIES,
  JUICEFS_USAGE_BATCH_DISPATCHES_PER_MINUTE, juicefsUsageBatchDispatchDue,
  __resetJuicefsUsageBatchSpacing, safeJuicefsUsageBatchEntry,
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

// Bounding the RATE fixed the crowding by paying for it in staleness: the
// interval grows with the volume count, and past about a thousand volumes a
// sample is hours old, which is not evidence anyone should price from. One
// command carrying many volumes is what breaks that trade -- the same command
// budget moves 32x the samples.
describe('the batched plan', () => {
  const batchedCommandsPerMinute = (volumes: number) => {
    const plan = juicefsUsageBatchSamplingPlan(volumes);
    return volumes / plan.maxEntries / plan.intervalMinutes;
  };

  test('the command rate stays inside its budget at every scale', () => {
    for (const volumes of [100, 1_000, 10_000, 100_000]) {
      expect(batchedCommandsPerMinute(volumes),
        `${volumes} volumes exceeded the batch command budget`)
        .toBeLessThanOrEqual(JUICEFS_USAGE_BATCH_DISPATCHES_PER_MINUTE + 0.001);
    }
  });

  test('staleness collapses against the per-volume plan at the scale that hurt', () => {
    // The whole point of the change, as a number: 1,000 volumes went from a
    // 2h47m interval to well under half an hour.
    expect(juicefsUsageSamplingPlan(1_000).intervalMinutes).toBe(167);
    expect(juicefsUsageBatchSamplingPlan(1_000).intervalMinutes).toBeLessThanOrEqual(20);
    // And it never regresses below the floor that protects a SMALL fleet from
    // being sampled pointlessly often.
    expect(juicefsUsageBatchSamplingPlan(1).intervalMinutes).toBe(15);
    expect(juicefsUsageBatchSamplingPlan(0).intervalMinutes).toBe(15);
  });

  test('a batch never exceeds its entry bound, whatever the count says', () => {
    for (const volumes of [0, 1, 10_000, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(juicefsUsageBatchSamplingPlan(volumes).maxEntries).toBe(JUICEFS_USAGE_BATCH_MAX_ENTRIES);
      expect(juicefsUsageBatchSamplingPlan(volumes).intervalMinutes).toBeGreaterThanOrEqual(15);
    }
  });

  test('one host cannot be dispatched to faster than its spacing', () => {
    __resetJuicefsUsageBatchSpacing();
    const t0 = 1_000_000;
    expect(juicefsUsageBatchDispatchDue('host_a', t0)).toBe(true);
    expect(juicefsUsageBatchDispatchDue('host_a', t0 + 1_000)).toBe(false);
    // A different host is independent: spacing is per host, not global.
    expect(juicefsUsageBatchDispatchDue('host_b', t0 + 1_000)).toBe(true);
    const spacingMs = 60_000 / JUICEFS_USAGE_BATCH_DISPATCHES_PER_MINUTE;
    expect(juicefsUsageBatchDispatchDue('host_a', t0 + spacingMs + 1)).toBe(true);
  });
});

// A result entry is matched to its row by operation id AND volume id together.
// Either alone would let one row's reading be written onto another row's
// volume, which is the one way a shared command can corrupt a sibling.
describe('a batch entry is bound to exactly its own operation row', () => {
  const row = { id: 'jfop_1', volume_id: 'vol_1', expected: { volumeGeneration: 3 } };
  const good = {
    operationId: 'jfop_1', volumeId: 'vol_1', status: 'sampled', volumeGeneration: 3,
    logicalBytes: 10, inodes: 2, quotaBytes: 100, inodeQuota: 50,
  };

  test('the matching sampled entry is accepted', () => {
    expect(safeJuicefsUsageBatchEntry({ entries: [good] }, row))
      .toEqual({ logicalBytes: 10, inodes: 2, quotaBytes: 100, inodeQuota: 50 });
  });

  test('a sibling entry is never applied to this row', () => {
    // Right volume, wrong operation -- and the reverse.
    expect(safeJuicefsUsageBatchEntry({ entries: [{ ...good, operationId: 'jfop_2' }] }, row)).toBeNull();
    expect(safeJuicefsUsageBatchEntry({ entries: [{ ...good, volumeId: 'vol_2' }] }, row)).toBeNull();
  });

  test('a non-reading is never a reading', () => {
    for (const status of ['failed', 'skipped', 'sampled_maybe', '', undefined]) {
      expect(safeJuicefsUsageBatchEntry({ entries: [{ ...good, status }] }, row)).toBeNull();
    }
    expect(safeJuicefsUsageBatchEntry({ entries: [] }, row)).toBeNull();
    expect(safeJuicefsUsageBatchEntry({}, row)).toBeNull();
    expect(safeJuicefsUsageBatchEntry(null, row)).toBeNull();
  });

  test('a generation that moved under the batch is refused', () => {
    expect(safeJuicefsUsageBatchEntry({ entries: [{ ...good, volumeGeneration: 4 }] }, row)).toBeNull();
  });

  test('every number must be a safe non-negative integer', () => {
    for (const field of ['logicalBytes', 'inodes', 'quotaBytes', 'inodeQuota']) {
      for (const bad of [-1, 1.5, Number.NaN, 'many', null, Number.MAX_SAFE_INTEGER + 2]) {
        expect(safeJuicefsUsageBatchEntry({ entries: [{ ...good, [field]: bad }] }, row),
          `${field}=${String(bad)} was accepted as a reading`).toBeNull();
      }
    }
  });
});
