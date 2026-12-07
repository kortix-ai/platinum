import { test, expect, beforeEach } from 'bun:test';
import { billingCycleGauges, refreshBillingCycleGauges, refreshBillingCycleGaugesIfDue, __resetBillingCycleGauges } from './billingCycleGauges';

beforeEach(() => __resetBillingCycleGauges());

const exOf = (row: Record<string, unknown> | (() => never)) => ({
  execute: async () => (typeof row === 'function' ? row() : [row]),
});

test('a process that does not run the sampler reports nothing', () => {
  expect(billingCycleGauges()).toBeNull();
});

test('the sampler process reports 0 until its first read', () => {
  __resetBillingCycleGauges({ samplerHere: true });
  expect(billingCycleGauges()).toEqual({ microsLastHour: '0', oldestUnsettledStorageS: 0 });
});

test('the storage age grows with wall-clock from the read, clamped and rounded at scrape time', async () => {
  __resetBillingCycleGauges({ samplerHere: true });
  let t = 1_000_000;
  const now = () => t;
  // Archived credit can put the effective watermark in the future: negative raw.
  await refreshBillingCycleGauges(exOf({ billing_micros_last_hour: '123456789012345678', storage_age_raw_s: -10.4 }), now);
  expect(billingCycleGauges(now)).toEqual({ microsLastHour: '123456789012345678', oldestUnsettledStorageS: 0 });
  t += 30_000;
  expect(billingCycleGauges(now)!.oldestUnsettledStorageS).toBe(20); // -10.4 + 30 = 19.6
});

test('no qualifying watermark reads 0, as COALESCE did', async () => {
  __resetBillingCycleGauges({ samplerHere: true });
  await refreshBillingCycleGauges(exOf({ billing_micros_last_hour: '5', storage_age_raw_s: null }));
  expect(billingCycleGauges()).toEqual({ microsLastHour: '5', oldestUnsettledStorageS: 0 });
});

test('a failed read keeps the previous values', async () => {
  __resetBillingCycleGauges({ samplerHere: true });
  let t = 0;
  const now = () => t;
  await refreshBillingCycleGauges(exOf({ billing_micros_last_hour: '9', storage_age_raw_s: 100 }), now);
  t = 60_000;
  await refreshBillingCycleGauges(exOf(() => { throw new Error('db down'); }), now);
  expect(billingCycleGauges(now)).toEqual({ microsLastHour: '9', oldestUnsettledStorageS: 160 });
});

test('a read still running is joined, not doubled', async () => {
  __resetBillingCycleGauges({ samplerHere: true });
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const ex = { execute: async () => { calls++; await gate; return [{ billing_micros_last_hour: '1', storage_age_raw_s: 1 }]; } };
  const a = refreshBillingCycleGauges(ex);
  const b = refreshBillingCycleGauges(ex);
  release();
  await Promise.all([a, b]);
  expect(calls).toBe(1);
});

// The billing loop calls the IfDue form every 60 s cycle; the ~22 s read (prod 2026-12-07) runs at most every
// GAUGES_REFRESH_MS. The first call always reads; a failed read still counts (a failing read is not retried per cycle).
test('the sampler re-reads the gauges at most once per GAUGES_REFRESH_MS', async () => {
  __resetBillingCycleGauges({ samplerHere: true });
  let reads = 0;
  const ex = { execute: async () => { reads++; return [{ billing_micros_last_hour: String(reads), storage_age_raw_s: 1 }]; } };
  let t = 1_000_000;
  const now = () => t;
  await refreshBillingCycleGaugesIfDue(ex, now);
  expect(reads).toBe(1);
  for (const step of [60_000, 60_000, 60_000, 60_000]) {          // four more 60 s cycles: 4 min after the read
    t += step;
    expect(refreshBillingCycleGaugesIfDue(ex, now)).toBeNull();
  }
  expect(reads).toBe(1);
  t += 60_000;                                                      // 5 min after the read
  await refreshBillingCycleGaugesIfDue(ex, now);
  expect(reads).toBe(2);
  expect(billingCycleGauges(now)?.microsLastHour).toBe('2');
});
