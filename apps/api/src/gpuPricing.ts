// What a GPU costs per hour, from the price table in config.ts BILLING_POLICY
// ('pricing.gpu_hour_micros').
import { cfgJson, K } from './config';
import { gpuModelsOf, hostGpus } from './gpuModels';
import { gpuPriceFor, num, type GpuHourPrices } from './billingMeter';

/**
 * The table by PCI id, which is what a sandbox's gpu_model holds, so a price is
 * looked up the same way in SQL as by billingMeter.ts gpuPriceFor. Whole
 * micros: the columns that freeze a price are bigint. A price that is not a
 * positive number is 0. Only models priced apart from the default are listed.
 */
export function gpuHourPrices(): GpuHourPrices {
  const { default: fallback, ...types } = cfgJson<Record<string, unknown>>(K.GPU_HOUR_PRICES);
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

/** One GPU model of GET /v1/gpu/capacity. */
export type GpuCapacityModel = { type: string; total: number; allocated: number; free: number; price_usd_hour: number | null };

/**
 * The GPUs of these hosts by the type a create can ask for, each with what one costs per hour on top of vCPU, RAM and
 * disk; null = not charged. A host of several types is left out: no gpu_type is placed there (gpuModels.ts
 * gpuTypeGate). Boards of one type that are priced apart are a line each.
 */
export function gpuCapacityModels(hosts: Array<{ gpus: unknown; gpu_total: number; gpu_allocated: number }>): GpuCapacityModel[] {
  const prices = { cpu: 0, ram: 0, storage: 0, gpuHour: gpuHourPrices() };
  const lines = new Map<string, GpuCapacityModel>();
  for (const h of hosts) {
    const gpus = hostGpus(h) ?? [];
    const type = gpus[0]?.type;
    if (!type || gpus.some((g) => g.type !== type)) continue;
    // Two boards of one type on one host: the start stamps neither, so they cost the default.
    const micros = gpuPriceFor(gpus.every((g) => g.model === gpus[0]!.model) ? gpus[0]!.model : null, prices);
    const key = `${type} ${micros}`;
    const line = lines.get(key) ?? { type, total: 0, allocated: 0, free: 0, price_usd_hour: micros > 0 ? micros / 1e6 : null };
    line.total += h.gpu_total;
    line.allocated += h.gpu_allocated;
    // Per host, not from the sums: one that quarantined a GPU in use has fewer than it has booked.
    line.free += Math.max(h.gpu_total - h.gpu_allocated, 0);
    lines.set(key, line);
  }
  return [...lines.values()].sort((a, b) => a.type.localeCompare(b.type) || num(a.price_usd_hour) - num(b.price_usd_hour));
}
