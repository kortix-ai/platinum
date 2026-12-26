import { afterEach, describe, expect, test } from 'bun:test';
import { gpuPriceFor, meterGpuMicros } from './billingMeter';
import { __resetPolicyForTest, __setPolicyForTest, cfgJson, K } from './config';
import { GPU_TYPE_NAMES, gpuModelsOf } from './gpuModels';
import { gpuCapacityModels, gpuHourPrices } from './gpuPricing';

const H100 = '10de:2330', H100_PCIE = '10de:2331', UNNAMED = '10de:ffff';
const priced = (table: Record<string, unknown>) => {
  __setPolicyForTest(K.GPU_HOUR_PRICES, table);
  return { cpu: 1, ram: 1, storage: 1, requests: 0, gpuHour: gpuHourPrices() };
};
afterEach(__resetPolicyForTest);

describe('the shipped table', () => {
  // The pull request that sets the first price changes this test, and docs/billing.md, which says GPUs are not charged.
  test('lists every named model and prices none', () => {
    const { default: fallback, ...types } = cfgJson<Record<string, number>>(K.GPU_HOUR_PRICES);
    expect(Object.keys(types).sort()).toEqual([...GPU_TYPE_NAMES].sort());
    expect(new Set([fallback, ...Object.values(types)])).toEqual(new Set([0]));
    expect(gpuHourPrices()).toEqual({ default: 0 });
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

test('micros are per GPU-hour', () => {
  expect(meterGpuMicros(3600, 2_000_000)).toBe(2_000_000);
  expect(meterGpuMicros(2 * 60, 3_000_000)).toBe(100_000);
  expect(meterGpuMicros(3600, 0)).toBe(0);
});

describe('the models of GET /v1/gpu/capacity', () => {
  const host = (gpu_total: number, gpu_allocated: number, ...models: string[]) =>
    ({ gpu_total, gpu_allocated, gpus: models.map((model, i) => ({ bdf: `0000:0${i}:00.0`, model, state: 'free' })) });

  test('adds up the hosts of a type; its price is null while it is 0', () => {
    const hosts = [host(4, 1, H100, H100), host(2, 0, H100_PCIE), host(1, 2, UNNAMED)];
    expect(gpuCapacityModels(hosts)).toEqual([
      { type: UNNAMED, total: 1, allocated: 2, free: 0, price_usd_hour: null },
      { type: 'h100', total: 6, allocated: 1, free: 5, price_usd_hour: null }]);
    priced({ default: 0, h100: 2_500_000 });
    expect(gpuCapacityModels(hosts).map((m) => [m.type, m.price_usd_hour])).toEqual([[UNNAMED, null], ['h100', 2.5]]);
  });

  test('a board priced apart from its name is a line of its own', () => {
    priced({ default: 0, h100: 2_500_000, [H100_PCIE]: 2_000_000 });
    expect(gpuCapacityModels([host(4, 0, H100), host(2, 0, H100_PCIE)]).map((m) => [m.type, m.total, m.price_usd_hour]))
      .toEqual([['h100', 2, 2], ['h100', 4, 2.5]]);
  });

  test('a host of two types is left out, as no gpu_type is placed on it; so is one that lists none', () => {
    expect(gpuCapacityModels([host(2, 0, H100, UNNAMED), host(2, 0), { gpu_total: 2, gpu_allocated: 0, gpus: null }])).toEqual([]);
  });
});
