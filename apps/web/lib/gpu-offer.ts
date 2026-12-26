// What the New sandbox form may offer in GPU mode, from GET /v1/gpu/capacity and the org's GPU limit (pool.gpus of
// GET /v1/auth/orgs/quota). Every field may be missing: an answer that did not arrive never blocks a create the server
// would take, it only shows less. The server checks access, the limit and the free GPUs again.

import { COMPUTE, HOURS_PER_MONTH, STORAGE } from './pricing';
import { gpuModel, gpuName } from './gpu';

export type GpuCapacity = {
  gpuTotal?: number;
  gpuFree?: number;
  models?: { type: string; free: number; price_usd_hour?: number | null }[];
};
export type GpuPool = { used: number; cap?: number | null };

/** One choice. `type` null: any model, for a server that does not list them; it is sent without a gpu_type. */
export type GpuLine = { type: string | null; name: string; vramGb: number | null; free: number | null; usdHour: number | null; max: number };
export type GpuOffer = { loading: boolean; lines: GpuLine[]; cap: number | null; left: number | null; message: string };
export type GpuPick = { type: string | null; count: number };

/** The most GPUs one sandbox can have (CreateBody.gpus). */
const MAX_PER_SANDBOX = 8;
export const GPU_COUNTS = [1, 2, 4, 8];

/** `capacity`: undefined while it loads, null when it could not be read. */
export function gpuOffer(capacity: GpuCapacity | null | undefined, pool?: GpuPool | null): GpuOffer {
  const cap = Number(pool?.cap) > 0 ? Number(pool!.cap) : null;
  const left = cap == null ? null : Math.max(0, cap - (Number(pool!.used) || 0));
  if (capacity === undefined) return { loading: true, lines: [], cap, left, message: '' };
  const line = (type: string | null, name: string, free: number | null, usd?: number | null): GpuLine => ({
    type, name, free, vramGb: gpuModel(type)?.vramGb ?? null, usdHour: Number(usd) > 0 ? Number(usd) : null,
    max: Math.min(MAX_PER_SANDBOX, left ?? MAX_PER_SANDBOX, free ?? MAX_PER_SANDBOX),
  });
  const free = typeof capacity?.gpuFree === 'number' ? capacity.gpuFree : null;
  // With no model to name, "Any GPU" stands for what is there: a server that lists none, or hosts that mix models.
  const none = capacity?.gpuTotal === 0 || (!!capacity?.models && !free);
  const lines = capacity?.models?.length ? capacity.models.map((m) => line(m.type, gpuName(m.type), Math.max(0, m.free), m.price_usd_hour))
    : none ? [] : [line(null, 'Any GPU', free)];
  const message = left === 0 ? `Your organization is using all ${cap} of its GPUs. Stop a GPU sandbox to free one.`
    : !lines.length ? 'No GPUs are offered right now.'
    : lines.every((l) => l.free === 0) ? 'Every GPU is in use right now. Try again in a few minutes.' : '';
  return { loading: false, lines, cap, left, message };
}

/** The pick as far as the offer allows it: a model that is sold out gives way to the first that is not. Null: nothing to pick. */
export function gpuPicked(offer: GpuOffer, pick: GpuPick): { line: GpuLine; count: number } | null {
  const line = offer.lines.find((l) => l.type === pick.type && l.max > 0) ?? offer.lines.find((l) => l.max > 0);
  return line ? { line, count: Math.max(1, Math.min(pick.count, line.max)) } : null;
}

type Size = { cpu: number; ramMb: number; diskGb: number };

/** The size to start a sandbox of `count` GPUs from, never under what its template asks for. */
export const gpuSize = (count: number, min: Size): Size => ({
  cpu: Math.max(4 * count, min.cpu), ramMb: Math.max(16384 * count, min.ramMb), diskGb: Math.max(Math.min(100, 40 + 20 * (count - 1)), min.diskGb),
});

/** List price of one running hour: vCPU, memory and disk (lib/pricing.ts), and the GPUs on top. NaN while a field holds no number. */
export const hourUsd = (s: Size, gpuUsdHour = 0, gpus = 0) =>
  s.cpu * COMPUTE[0].usd + (s.ramMb / 1024) * COMPUTE[1].usd + (s.diskGb * STORAGE[0].usd) / HOURS_PER_MONTH + gpuUsdHour * gpus;

/** Images with the CUDA driver: ours (cuda, cuda-pytorch-...) and an org's own with cuda as a word of its name. */
const CUDA = /(^|[^a-z])cuda/i;
/** The templates GPU mode offers, the ready-made PyTorch one first. */
export const cudaTemplates = <T extends { name: string }>(all: T[]): T[] => {
  const ours = (t: T) => t.name.startsWith('cuda-pytorch');
  const cuda = all.filter((t) => CUDA.test(t.name));
  return [...cuda.filter(ours), ...cuda.filter((t) => !ours(t))];
};
