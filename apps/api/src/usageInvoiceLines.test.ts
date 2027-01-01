// The lines of a monthly usage statement. Pure functions, no mocks.
import { test, expect } from 'bun:test';
import {
  BALANCE_LINE, OTHER_LINE, fmtQty, mergeUsage, microsToCents, monthKey, monthLabel, monthRange,
  nextMonth, parseMonth, previousMonth, statementLines, usageMicros,
} from './usageInvoiceLines';

// One org's November 2026 shape, as getOrgPeriodUsage reports it per region
// (units: vCPU-seconds, GiB-seconds, GiB-hours for volumes, bytes, seconds).
const US = {
  'sandbox.uptime/cpu': { units: 24_032_702, micros: 216_300_000 },
  'sandbox.uptime/ram_gib': { units: 49_316_784, micros: 147_950_000 },
  'sandbox.uptime/storage': { units: 8_611_574_293, micros: 101_530_000 },
  'volume.storage/volume': { units: 8_910.6, micros: 740_000 },
  'template.build/build_seconds': { units: 12_338, micros: 370_000 },
  'sandbox.egress/egress_bytes': { units: 6_261_251_189, micros: 230_000 },
  'sandbox.create/1vcpu_4096mb_8gb': { units: 326, micros: 0 },
  'sandbox.requests/requests': { units: 159_123, micros: 0 },
};
const EU = {
  'sandbox.uptime/storage': { units: 10_451_929_016, micros: 104_870_000 },
  'sandbox.uptime/ram_gib': { units: 189_672, micros: 570_000 },
  'sandbox.uptime/cpu': { units: 47_418, micros: 420_000 },
  'inference.tokens/input_mtok': { units: 1_450_812, micros: 390_000 },
  'inference.tokens/cached_input_mtok': { units: 35_365_420, micros: 270_000 },
  'inference.tokens/output_mtok': { units: 236_344, micros: 270_000 },
  'volume.storage/volume': { units: 162.6, micros: 10_000 },
};

test('both regions add up into one line per resource, with quantities in words', () => {
  const { lines, usage_cents } = statementLines(mergeUsage([US, EU]));
  expect(lines.map((l) => [l.description, l.amount_cents])).toEqual([
    ['Compute: 6,689 vCPU-hours', 21672],
    ['Sandbox disk: 7,254 GiB-months', 20640],
    ['Memory: 13,752 GiB-hours', 14852],
    ['AI inference: 37,052,576 tokens', 93],
    ['Volumes: 12.4 GiB-months', 75],
    ['Template builds: 206 build-minutes', 37],
    ['Network egress: 5.8 GiB', 23],
    [BALANCE_LINE, -57392],
  ]);
  expect(usage_cents).toBe(57392);
});

test('GPU time is a line of its own once it is charged, and none before', () => {
  const cpu = { 'sandbox.uptime/cpu': { units: 36_000, micros: 324_000 } };
  const gpu = { 'sandbox.uptime/gpu': { units: 45_000, micros: 25_000_000 } };
  expect(statementLines({ ...cpu, ...gpu }).lines.map((l) => [l.description, l.amount_cents])).toEqual([
    ['GPU compute: 12.5 GPU-hours', 2500], ['Compute: 10 vCPU-hours', 32], [BALANCE_LINE, -2532]]);
  expect(statementLines(cpu).lines).toHaveLength(2);
});

test('the statement always totals exactly $0, whatever the rounding', () => {
  // Three lines of 0.5 cent + a whole: per-line rounding, then the balance line
  // is minus what was PRINTED, so the PDF adds up to the cent.
  const u = {
    'sandbox.uptime/cpu': { units: 3600, micros: 15_000 },
    'sandbox.uptime/ram_gib': { units: 3600, micros: 15_000 },
    'sandbox.egress/egress_bytes': { units: 1, micros: 15_000 },
    'template.build/build_seconds': { units: 60, micros: 1_004_999 },
  };
  const { lines } = statementLines(u);
  expect(lines.reduce((s, l) => s + l.amount_cents, 0)).toBe(0);
  expect(lines.at(-1)!.description).toBe(BALANCE_LINE);
});

test('a line under a cent folds into "Other usage", and an unknown meter lands there too', () => {
  const u = {
    'sandbox.uptime/cpu': { units: 36_000, micros: 900_000 },
    'sandbox.egress/egress_bytes': { units: 10, micros: 4_000 },           // 0.4 cent
    'browser.captcha_solve/solve': { units: 3, micros: 4_000 },            // 0.4 cent
    'some.new_meter/x': { units: 1, micros: 4_000 },                       // unknown
  };
  const { lines } = statementLines(u);
  expect(lines.map((l) => l.description)).toEqual(['Compute: 10 vCPU-hours', OTHER_LINE, BALANCE_LINE]);
  expect(lines[1].amount_cents).toBe(1);                                   // 1.2 cents together
  expect(lines[1].keys.sort()).toEqual(['browser.captcha_solve/solve', 'sandbox.egress/egress_bytes', 'some.new_meter/x']);
});

test('free events (creates, requests) never print a $0.00 line', () => {
  const { lines, usage_cents } = statementLines({
    'sandbox.create/1vcpu_1024mb_10gb': { units: 5, micros: 0 },
    'sandbox.requests/requests': { units: 100, micros: 0 },
  });
  expect(lines).toEqual([]);
  expect(usage_cents).toBe(0);
});

test('merging tolerates missing and non-finite values', () => {
  const m = mergeUsage([{ a: { units: 1, micros: 2 } }, { a: { units: NaN as any, micros: 3 } }, undefined as any]);
  expect(m).toEqual({ a: { units: 1, micros: 5 } });
  expect(usageMicros(m)).toBe(5);
});

test('quantities and cents print the way a price list does', () => {
  expect(fmtQty(6688.9)).toBe('6,689');
  expect(fmtQty(12.43)).toBe('12.4');
  expect(fmtQty(0.237)).toBe('0.24');
  expect(microsToCents(5_000)).toBe(1);
  expect(microsToCents(4_999)).toBe(0);
});

test('months: parse, step and name in UTC', () => {
  const nov = parseMonth('2026-11')!;
  expect(nov).toBe(Date.UTC(2026, 10, 1));
  expect(parseMonth('2026-13')).toBeNull();
  expect(parseMonth('26-11')).toBeNull();
  expect(parseMonth(202611 as any)).toBeNull();
  expect(nextMonth(nov)).toBe(Date.UTC(2026, 11, 1));
  expect(previousMonth(Date.UTC(2026, 11, 14, 15))).toBe(nov);
  expect(previousMonth(Date.UTC(2027, 0, 1))).toBe(Date.UTC(2026, 11, 1));
  expect(monthKey(nov)).toBe('2026-11');
  expect(monthLabel(nov)).toBe('November 2026');
  expect(monthRange(nov)).toBe('2026-11-01 to 2026-11-30 (UTC)');
});

test('a negative amount (an adjustment) is counted, never dropped', () => {
  const { lines, usage_cents } = statementLines({
    'sandbox.uptime/cpu': { units: 36_000, micros: 900_000 },
    'some.adjustment/x': { units: 0, micros: -100_000 },
  });
  expect(lines.map((l) => [l.description, l.amount_cents])).toEqual([
    ['Compute: 10 vCPU-hours', 90], [OTHER_LINE, -10], [BALANCE_LINE, -80],
  ]);
  expect(usage_cents).toBe(80);
  expect(lines.reduce((s, l) => s + l.amount_cents, 0)).toBe(0);
});
