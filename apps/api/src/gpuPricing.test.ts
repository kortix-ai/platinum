import { afterEach, describe, expect, test } from 'bun:test';
import { gpuPriceFor, gpuPriceSpan, meterGpuMicros } from './billingMeter';
import { __resetPolicyForTest, __setPolicyForTest, cfgJson, K } from './config';
import { GPU_TYPE_NAMES, gpuModelsOf } from './gpuModels';
import { gpuCapacityModels, gpuHourPrices, gpuPriceVersions } from './gpuPricing';

const H100 = '10de:2330', H100_PCIE = '10de:2331', UNNAMED = '10de:ffff';
const EPOCH = new Date(0).toISOString();
const priced = (table: Record<string, unknown>) => {
  __setPolicyForTest(K.GPU_HOUR_PRICES, [{ from: EPOCH, ...table }]);
  return { cpu: 1, ram: 1, storage: 1, requests: 0, gpuHour: gpuHourPrices() };
};
afterEach(__resetPolicyForTest);

describe('the shipped table', () => {
  // The pull request that sets the first price changes this test, and docs/billing.md, which says GPUs are not charged.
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

  test('a name is priced as itself too, for a host with several boards of it', () => {
    const p = priced({ default: 9, h100: 5, [H100_PCIE]: 7, l4: 3 });
    expect(['h100', H100, H100_PCIE, '10de:27b8'].map((m) => gpuPriceFor(m, p))).toEqual([5, 5, 7, 3]);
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
    expect(gpuPriceFor(H100, {})).toBe(0);
  });
});

describe('a table that cannot be dated is refused, not left out', () => {
  const read = (...from: unknown[]) => { __setPolicyForTest(K.GPU_HOUR_PRICES, from.map((f) => ({ from: f, default: 1 }))); return () => gpuPriceVersions(); };

  test('a from that is not a full UTC instant', () => {
    for (const bad of ['soon', '', undefined, '2026-11-01', '2026-11-01T00:00:00', '2026-11-01T00:00:00+05:30', '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z']) {
      expect(read(EPOCH, bad)).toThrow('is not a UTC instant');
    }
    expect(read(EPOCH, '2026-11-01T00:00:00Z')()).toHaveLength(2);
  });

  test('two tables from one instant, or out of order', () => {
    for (const next of ['2026-11-01T00:00:00Z', '2026-11-01T00:00:00.000Z', '2026-10-31T23:59:59Z']) {
      expect(read('2026-11-01T00:00:00Z', next)).toThrow('is not later than');
    }
  });

  test('config.ts checks its own when it loads', async () => {
    expect(await Bun.file(new URL('./config.ts', import.meta.url)).text()).toContain("'pricing.gpu_hour_micros': checkedGpuPrices([");
  });
});

describe('a price change', () => {
  const T = Date.parse('2026-11-01T00:00:00Z');
  const change = (afterMs: number) => {
    __setPolicyForTest(K.GPU_HOUR_PRICES, [
      { from: EPOCH, default: 10 }, { from: new Date(T + afterMs).toISOString(), default: 20 }]);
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

describe('the models of GET /v1/gpu/capacity', () => {
  const host = (gpu_total: number, gpu_allocated: number, ...models: string[]) =>
    ({ gpu_total, gpu_allocated, gpus: models.map((model, i) => ({ bdf: `0000:0${i}:00.0`, model, state: 'free' })) });

  const MIXED = [H100, H100_PCIE, H100, H100_PCIE];
  const costs = (hosts: ReturnType<typeof host>[]) =>
    gpuCapacityModels(hosts).map((m) => [m.type, m.total, m.price_usd_hour, m.price_usd_hour_min, m.price_usd_hour_max]);

  test('adds up the hosts of a type; its price is 0 while it is not charged', () => {
    const hosts = [host(4, 1, H100, H100), host(2, 0, H100_PCIE), host(1, 2, UNNAMED)];
    const free = { price_usd_hour: 0, price_usd_hour_min: 0, price_usd_hour_max: 0 };
    expect(gpuCapacityModels(hosts)).toEqual([
      { type: UNNAMED, total: 1, allocated: 2, free: 0, ...free },
      { type: 'h100', total: 6, allocated: 1, free: 5, ...free }]);
    priced({ default: 0, h100: 2_500_000 });
    expect(costs(hosts)).toEqual([[UNNAMED, 1, 0, 0, 0], ['h100', 6, 2.5, 2.5, 2.5]]);
  });

  test('boards of one type at different prices are one row with the lowest and the highest, and no single price', () => {
    priced({ default: 0, h100: 2_500_000, [H100_PCIE]: 2_000_000 });
    for (const hosts of [[host(4, 0, H100), host(2, 0, H100_PCIE)], [host(2, 0, H100_PCIE), host(4, 0, H100)]]) {
      expect(costs(hosts)).toEqual([['h100', 6, null, 2, 2.5]]);
    }
    expect(costs([host(2, 0, H100_PCIE)])).toEqual([['h100', 2, 2, 2, 2]]); // only what is there
  });

  test('a host with several boards of one type costs what the name does', () => {
    priced({ default: 9_000_000, h100: 2_500_000, [H100_PCIE]: 2_000_000 });
    expect(costs([host(4, 0, ...MIXED)])).toEqual([['h100', 4, 2.5, 2.5, 2.5]]);
    expect(gpuPriceFor('h100', { gpuHour: gpuHourPrices() })).toBe(2_500_000);
  });

  test('a host of two types is left out, as no gpu_type is placed on it; so is one that lists none', () => {
    expect(gpuCapacityModels([host(2, 0, H100, UNNAMED), host(2, 0), { gpu_total: 2, gpu_allocated: 0, gpus: null }])).toEqual([]);
  });
});
