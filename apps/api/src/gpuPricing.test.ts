import { afterEach, describe, expect, test } from 'bun:test';
import { gpuPriceFor, gpuPriceSpan, meterGpuMicros } from './billingMeter';
import { __resetPolicyForTest, __setPolicyForTest, cfgJson, K } from './config';
import { GPU_TYPE_NAMES, gpuModelsOf } from './gpuModels';
import { gpuHourPrices, gpuPriceVersions } from './gpuPricing';

const H100 = '10de:2330', H100_PCIE = '10de:2331', UNNAMED = '10de:ffff';
const EPOCH = new Date(0).toISOString();
const priced = (table: Record<string, unknown>) => {
  __setPolicyForTest(K.GPU_HOUR_PRICES, [{ from: EPOCH, ...table }]);
  return { cpu: 1, ram: 1, storage: 1, requests: 0, gpuHour: gpuHourPrices() };
};
afterEach(__resetPolicyForTest);

describe('the shipped table', () => {
  const tables = cfgJson<Array<{ from: string; default: number } & Record<string, number | string>>>(K.GPU_HOUR_PRICES);

  test('lists every named model and prices none', () => {
    for (const { from, default: fallback, ...types } of tables) {
      expect(Object.keys(types).sort()).toEqual([...GPU_TYPE_NAMES].sort());
      expect(new Set([fallback, ...Object.values(types)])).toEqual(new Set([0]));
    }
    expect(gpuHourPrices()).toEqual({ default: 0 });
  });

  test('every table says when it takes effect, each later than the one before', () => {
    const from = tables.map((t) => Date.parse(t.from));
    expect(from.every(Number.isFinite)).toBe(true);
    expect(from).toEqual([...new Set(from)].sort((a, b) => a - b));
    expect(gpuPriceVersions()).toHaveLength(tables.length);
  });
});

describe('the price of a model', () => {
  test('a name prices each of its boards; anything else is the default', () => {
    const p = priced({ default: 500_000, h100: 2_000_000, t4: 0 });
    for (const id of gpuModelsOf('h100')) expect(gpuPriceFor(id, p)).toBe(2_000_000);
    expect(gpuPriceFor('10de:1eb8', p)).toBe(0); // listed at 0 is free, not the default
    for (const model of [UNNAMED, null, undefined, '', 'default', 'constructor', '__proto__']) expect(gpuPriceFor(model, p)).toBe(500_000);
  });

  test('a price by PCI id wins over its name, whichever is listed first', () => {
    for (const table of [{ default: 0, [H100_PCIE]: 7, h100: 9 }, { default: 0, h100: 9, [H100_PCIE]: 7 }]) {
      const p = priced(table);
      expect([gpuPriceFor(H100, p), gpuPriceFor(H100_PCIE, p)]).toEqual([9, 7]);
    }
  });

  test('what is not a positive number of whole micros never reaches a bill', () => {
    const p = priced({ default: Number.NaN, h100: -5, a100: 'x', l4: 1.6 });
    expect(p.gpuHour).toEqual({ default: 0, '10de:27b8': 2 });
    expect(gpuPriceFor(H100, { cpu: 1, ram: 1, storage: 1, requests: 0 })).toBe(0);
  });
});

describe('a price change', () => {
  const T = Date.parse('2026-11-01T00:00:00Z');
  const change = (afterMs: number) => {
    __setPolicyForTest(K.GPU_HOUR_PRICES, [
      { from: new Date(T + afterMs).toISOString(), default: 20 }, { from: EPOCH, default: 10 }, { from: 'soon', default: 99 }]);
    return { cpu: 1, ram: 1, storage: 1, requests: 0, gpuVersions: gpuPriceVersions() };
  };
  const span = (gpus: number, afterMs: number, baseMs: number, endMs: number) => {
    const s = gpuPriceSpan({ gpus }, change(afterMs), T + baseMs, T + endMs);
    return [s.endMs - T, s.prices.gpuHour?.default];
  };

  test('an interval stops at it, on a whole second, at the old price', () => {
    expect(span(1, 30_000, 0, 60_000)).toEqual([30_000, 10]);
    expect(span(1, 30_001, 0, 60_000)).toEqual([31_000, 10]); // the second that started before it
    expect(span(1, 30_000, 250, 60_000)).toEqual([30_250, 10]);
  });

  test('time from it on is at the new price, and one outside the interval splits nothing', () => {
    expect(span(1, 30_000, 30_000, 60_000)).toEqual([60_000, 20]);
    expect(span(1, 60_000, 0, 60_000)).toEqual([60_000, 10]);
    expect(span(1, 59_500, 0, 60_000)).toEqual([60_000, 10]);
    expect(span(0, 30_000, 0, 60_000)[0]).toBe(60_000); // no GPUs
  });
});

test('micros are per GPU-hour', () => {
  expect(meterGpuMicros(3600, 2_000_000)).toBe(2_000_000);
  expect(meterGpuMicros(2 * 60, 3_000_000)).toBe(100_000);
  expect(meterGpuMicros(3600, 0)).toBe(0);
});
