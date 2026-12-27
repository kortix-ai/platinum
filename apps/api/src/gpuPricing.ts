// What a GPU costs per hour, from the price table in config.ts BILLING_POLICY
// ('pricing.gpu_hour_micros').
import { cfgJson, K } from './config';
import { gpuModelsOf, hostGpus } from './gpuModels';
import { checkedGpuPrices } from './gpuPriceTable';
import { gpuPriceFor, num, type GpuHourPrices, type GpuPriceVersion } from './billingMeter';

/**
 * One table by what a sandbox's gpu_model holds: a PCI id, or the name of a
 * type its host has several boards of. So a price is looked up the same way in SQL as by billingMeter.ts gpuPriceFor. Whole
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
    const ids = gpuModelsOf(type);
    for (const id of ids.length > 1 ? [type, ...ids] : ids) byId.set(id, price(types[type]));
  }
  return { ...Object.fromEntries([...byId].filter(([, p]) => p !== base)), default: base };
}

/** Every table with the instant it took effect, oldest first. */
export function gpuPriceVersions(): GpuPriceVersion[] {
  return checkedGpuPrices(cfgJson<Array<{ from: string } & Record<string, unknown>>>(K.GPU_HOUR_PRICES))
    .map(({ from, ...table }) => ({ fromMs: Date.parse(from), prices: byPciId(table) }));
}

/** The prices in force now. */
export const gpuHourPrices = (): GpuHourPrices =>
  gpuPriceVersions().findLast((v) => v.fromMs <= Date.now())?.prices ?? { default: 0 };

/**
 * One GPU model of GET /v1/gpu/capacity. Prices are USD per GPU-hour on top of vCPU, RAM and disk; 0 = not charged.
 * Boards of one type can be priced apart and a create cannot choose between them, so min and max are what it can
 * cost, and price_usd_hour is that price only when they are the same, else null.
 */
export type GpuCapacityModel = {
  type: string; total: number; allocated: number; free: number;
  price_usd_hour: number | null; price_usd_hour_min: number; price_usd_hour_max: number;
};

/** How many GPUs are free. Per host, not from the sums: one that quarantined a GPU in use has fewer than it has booked. */
export const gpusFree = (hosts: Array<{ gpu_total: number; gpu_allocated: number }>): number =>
  hosts.reduce((n, h) => n + Math.max(h.gpu_total - h.gpu_allocated, 0), 0);

/**
 * The GPUs of these hosts, once for each type a create can ask for. A host of several types is left out: no gpu_type
 * is placed there (gpuModels.ts gpuTypeGate).
 */
export function gpuCapacityModels(hosts: Array<{ gpus: unknown; gpu_total: number; gpu_allocated: number }>): GpuCapacityModel[] {
  const prices = { gpuHour: gpuHourPrices() };
  const models = new Map<string, GpuCapacityModel>();
  for (const h of hosts) {
    const gpus = hostGpus(h) ?? [];
    const type = gpus[0]?.type;
    if (!type || gpus.some((g) => g.type !== type)) continue;
    // What a start stamps there, and so what it costs (sandbox_stamp_gpu_model): the board, or the name of several.
    const board = gpus.every((g) => g.model === gpus[0]!.model) ? gpus[0]!.model : type;
    const usd = gpuPriceFor(board, prices) / 1e6;
    const m = models.get(type) ?? { type, total: 0, allocated: 0, free: 0, price_usd_hour: usd, price_usd_hour_min: usd, price_usd_hour_max: usd };
    m.total += h.gpu_total;
    m.allocated += h.gpu_allocated;
    m.free += gpusFree([h]);
    m.price_usd_hour_min = Math.min(m.price_usd_hour_min, usd);
    m.price_usd_hour_max = Math.max(m.price_usd_hour_max, usd);
    m.price_usd_hour = m.price_usd_hour_min === m.price_usd_hour_max ? usd : null;
    models.set(type, m);
  }
  return [...models.values()].sort((a, b) => a.type.localeCompare(b.type));
}
