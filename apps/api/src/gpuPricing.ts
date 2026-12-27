// What a GPU costs per hour, from the price table in config.ts BILLING_POLICY
// ('pricing.gpu_hour_micros').
import { cfgJson, K } from './config';
import { gpuModelsOf } from './gpuModels';
import { num, type GpuHourPrices, type GpuPriceVersion } from './billingMeter';

/**
 * One table by PCI id, which is what a sandbox's gpu_model holds, so a price is
 * looked up the same way in SQL as by billingMeter.ts gpuPriceFor. Whole
 * micros: the columns that freeze a price are bigint. A price that is not a
 * positive number is 0. Only models priced apart from the default are listed.
 */
function byPciId({ default: fallback, ...types }: Record<string, unknown>): GpuHourPrices {
  const price = (v: unknown) => Math.max(0, Math.round(num(v)));
  const base = price(fallback);
  const byId = new Map<string, number>();
  // Names first: the price of one board, by its id, wins over its name's.
  const isId = (type: string) => Number(type.includes(':'));
  for (const type of Object.keys(types).sort((a, b) => isId(a) - isId(b))) {
    for (const id of gpuModelsOf(type)) byId.set(id, price(types[type]));
  }
  return { ...Object.fromEntries([...byId].filter(([, p]) => p !== base)), default: base };
}

/** Every table with the instant it took effect, oldest first. One without a valid `from` never does. */
export function gpuPriceVersions(): GpuPriceVersion[] {
  return cfgJson<Array<{ from: string } & Record<string, unknown>>>(K.GPU_HOUR_PRICES)
    .map(({ from, ...table }) => ({ fromMs: Date.parse(from), prices: byPciId(table) }))
    .filter((v) => Number.isFinite(v.fromMs))
    .sort((a, b) => a.fromMs - b.fromMs);
}

/** The prices in force now. */
export const gpuHourPrices = (): GpuHourPrices =>
  gpuPriceVersions().findLast((v) => v.fromMs <= Date.now())?.prices ?? { default: 0 };
