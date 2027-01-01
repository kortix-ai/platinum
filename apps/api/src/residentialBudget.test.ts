// The residential spend ceiling (residentialBudget.ts), the pure half: what it
// sums, how often, and when it says exhausted. The DB half (the real
// sandbox_egress_hourly sum, the refused grants and the 503) is in
// residentialProvider.int.test.ts.
//
// Run: cd apps/api && bun test src/residentialBudget.test.ts
import { expect, test } from 'bun:test';
import { GB, RESIDENTIAL_BUDGET_CACHE_MS, ResidentialBudget, type SumResidentialBytes } from './residentialBudget';

const H = 3_600_000;
const DEC_1 = Date.UTC(2026, 11, 1);

/** A fake hourly table: bytes per hour start. */
function table(rows: Record<number, number>) {
  const calls: Array<[number, number | null]> = [];
  const sum: SumResidentialBytes = async (from, to) => {
    calls.push([from.getTime(), to ? to.getTime() : null]);
    return Object.entries(rows)
      .filter(([h]) => Number(h) >= from.getTime() && (to === null || Number(h) < to.getTime()))
      .reduce((a, [, b]) => a + b, 0);
  };
  return { rows, calls, sum };
}

test('every provider\'s metered bytes this UTC month, against the cap; at the cap it is exhausted and pages once', async () => {
  let now = DEC_1 + 30 * H + 20 * 60_000;
  const t = table({ [DEC_1 - H]: 9 * GB, [DEC_1]: 0.4 * GB, [DEC_1 + 29 * H]: 0.3 * GB, [DEC_1 + 30 * H]: 0.2 * GB });
  const pages: string[] = [];
  const b = new ResidentialBudget(t.sum, () => now, () => 1, (l) => pages.push(l));
  // November's 9 GB is not this month's.
  expect(await b.state()).toEqual({ capGb: 1, usedBytes: 0.9 * GB, exhausted: false });
  t.rows[DEC_1 + 30 * H] = 0.35 * GB;
  now += RESIDENTIAL_BUDGET_CACHE_MS;
  const s = await b.state();
  expect(s.exhausted).toBe(true);
  expect(s.usedBytes).toBeCloseTo(1.05 * GB, 0);
  now += RESIDENTIAL_BUDGET_CACHE_MS;
  await b.state();
  expect(pages.length).toBe(1);
  expect(pages[0]).toContain('residential.monthly_cap_gb (1)');
});

test('closed hours are summed once; each refresh reads only the open hour; a reading is reused for a minute', async () => {
  let now = DEC_1 + 5 * H + 30 * 60_000;
  const t = table({ [DEC_1]: 1, [DEC_1 + 4 * H]: 2, [DEC_1 + 5 * H]: 4 });
  const b = new ResidentialBudget(t.sum, () => now, () => 100);
  expect((await b.state()).usedBytes).toBe(7);
  expect(t.calls).toEqual([[DEC_1, DEC_1 + 5 * H], [DEC_1 + 5 * H, null]]);
  now += RESIDENTIAL_BUDGET_CACHE_MS - 1;
  await b.state();
  expect(t.calls.length).toBe(2);
  // Past the hour and its grace: hour 5 joins the closed sum, and only hour 6 is read open.
  now = DEC_1 + 6 * H + 11 * 60_000;
  t.rows[DEC_1 + 6 * H] = 8;
  expect((await b.state()).usedBytes).toBe(15);
  expect(t.calls.slice(2)).toEqual([[DEC_1 + 5 * H, DEC_1 + 6 * H], [DEC_1 + 6 * H, null]]);
});

test('a new month starts from zero', async () => {
  let now = DEC_1 - 2 * H;
  const t = table({ [DEC_1 - 3 * H]: 5 * GB, [DEC_1 + H]: 1 });
  const b = new ResidentialBudget(t.sum, () => now, () => 1);
  expect((await b.state()).exhausted).toBe(true);
  now = DEC_1 + 2 * H;
  expect(await b.state()).toEqual({ capGb: 1, usedBytes: 1, exhausted: false });
});

test('0 is no cap and reads nothing', async () => {
  const t = table({ [DEC_1]: 1e15 });
  const b = new ResidentialBudget(t.sum, () => DEC_1 + H, () => 0);
  expect((await b.state()).exhausted).toBe(false);
  expect(t.calls).toEqual([]);
});

test('an unknown spend is not a zero spend: the first read failing throws; later, the last reading stands', async () => {
  let now = DEC_1 + H;
  let fail = true;
  const sum: SumResidentialBytes = async () => { if (fail) throw new Error('db down'); return 2 * GB; };
  const b = new ResidentialBudget(sum, () => now, () => 1);
  await expect(b.state()).rejects.toThrow('db down');
  fail = false;
  expect((await b.state()).exhausted).toBe(true);
  fail = true;
  now += RESIDENTIAL_BUDGET_CACHE_MS;
  expect((await b.state()).exhausted).toBe(true);
});
