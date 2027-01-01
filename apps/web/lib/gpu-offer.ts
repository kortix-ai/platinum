// What the New sandbox form may offer in GPU mode, from GET /v1/gpu/capacity and the org's limits (GET
// /v1/auth/orgs/quota). Nothing is offered until both have answered. A field an older server does not send, or an answer
// that failed, only shows less: the server checks access, the limits and the free GPUs again.

import { COMPUTE, HOURS_PER_MONTH, STORAGE } from './pricing';
import { gpuModel, gpuName } from './gpu';

export type GpuCapacity = {
  gpuTotal?: number;
  gpuFree?: number;
  /** price_usd_hour is null when boards of the type are priced apart: min and max say how far. 0 = not charged. */
  models?: { type: string; free: number; price_usd_hour?: number | null; price_usd_hour_min?: number; price_usd_hour_max?: number }[];
};
export type GpuPool = { used: number; cap?: number | null };
/** The biggest one sandbox may be on the org's plan: perSandbox of GET /v1/auth/orgs/quota. */
export type SandboxCaps = { maxCpu?: number | null; maxRamMb?: number | null; maxDiskGb?: number | null };
/** What GET /v1/auth/orgs/quota says about GPUs. A server may leave out either half. */
export type GpuQuota = { gpus?: GpuPool | null; perSandbox?: SandboxCaps | null };

/** A price per GPU-hour. Boards of one type can differ, and gpu_type does not say which one is meant. */
export type UsdRange = { min: number; max: number };
/** One choice. `type` null: any model, for a server that does not list them; it is sent without a gpu_type. */
export type GpuLine = { type: string | null; name: string; vramGb: number | null; free: number | null; usdHour: UsdRange | null; max: number };
export type GpuOffer = { loading: boolean; lines: GpuLine[]; cap: number | null; left: number | null; message: string };
export type GpuPick = { type: string | null; count: number };

/** The most GPUs one sandbox can have (CreateBody.gpus). */
const MAX_PER_SANDBOX = 8;
export const GPU_COUNTS = [1, 2, 4, 8];

/** One line per type: a create can only name the type, so rows of one type at different prices are one choice. */
function byType(models: NonNullable<GpuCapacity['models']>) {
  const types = new Map<string, { type: string; free: number; min: number; max: number }>();
  for (const m of models) {
    const t = types.get(m.type) ?? { type: m.type, free: 0, min: Infinity, max: 0 };
    t.free += Math.max(0, m.free);
    t.min = Math.min(t.min, m.price_usd_hour_min ?? m.price_usd_hour ?? 0);
    t.max = Math.max(t.max, m.price_usd_hour_max ?? m.price_usd_hour ?? 0);
    types.set(m.type, t);
  }
  return [...types.values()].map(({ type, free, min, max }) => ({ type, free, usd: max > 0 ? { min, max } : null }));
}

/** `capacity` and `quota`: undefined while they load, null when they could not be read (the server checks both again). */
export function gpuOffer(capacity: GpuCapacity | null | undefined, quota: GpuQuota | null | undefined): GpuOffer {
  if (capacity === undefined || quota === undefined) return { loading: true, lines: [], cap: null, left: null, message: '' };
  const pool = quota?.gpus;
  const cap = Number(pool?.cap) > 0 ? Number(pool!.cap) : null;
  const left = cap == null ? null : Math.max(0, cap - (Number(pool!.used) || 0));
  const line = (type: string | null, name: string, free: number | null, usdHour: UsdRange | null = null): GpuLine => ({
    type, name, free, usdHour, vramGb: gpuModel(type)?.vramGb ?? null,
    max: Math.min(MAX_PER_SANDBOX, left ?? MAX_PER_SANDBOX, free ?? MAX_PER_SANDBOX),
  });
  const free = typeof capacity?.gpuFree === 'number' ? capacity.gpuFree : null;
  // With no model to name, "Any GPU" stands for what is there: a server that lists none, or hosts that mix models.
  const none = capacity?.gpuTotal === 0 || (!!capacity?.models && !free);
  const lines = capacity?.models?.length ? byType(capacity.models).map((m) => line(m.type, gpuName(m.type), m.free, m.usd))
    : none ? [] : [line(null, 'Any GPU', free)];
  const message = left === 0 ? `Your organization is using all ${cap} of its GPUs. Stop a GPU sandbox to free one.`
    : !lines.length ? 'No GPUs are offered right now.'
    : lines.every((l) => l.free === 0) ? 'Every GPU is in use right now. Try again in a few minutes.' : '';
  return { loading: false, lines, cap, left, message };
}

/**
 * The pick as far as the offer allows it: a model that is sold out gives way to the first that is not, and a number
 * that is too many to the most of GPU_COUNTS that fits, so what is sent is always a button on screen. Null: nothing
 * to pick.
 */
export function gpuPicked(offer: GpuOffer, pick: GpuPick): { line: GpuLine; count: number } | null {
  const line = offer.lines.find((l) => l.type === pick.type && l.max > 0) ?? offer.lines.find((l) => l.max > 0);
  return line ? { line, count: GPU_COUNTS.findLast((n) => n <= Math.min(pick.count, line.max)) ?? 1 } : null;
}

export type Size = { cpu: number; ramMb: number; diskGb: number };

/** The size of the image the API boots when a create with GPUs names none, and what it gets when no size is sent. */
export const GPU_IMAGE_MIN: Size = { cpu: 4, ramMb: 16384, diskGb: 40 };
/** The most a create with GPUs takes on any plan (CreateBody). */
const SCHEMA_MAX: Size = { cpu: 64, ramMb: 262144, diskGb: 100 };

/** The biggest GPU sandbox the plan allows. A cap the server did not send, or 0, is not a limit. */
export function gpuSizeMax(caps?: SandboxCaps | null): Size {
  const cap = (v: number | null | undefined, most: number) => (Number(v) > 0 ? Math.min(Number(v), most) : most);
  return { cpu: cap(caps?.maxCpu, SCHEMA_MAX.cpu), ramMb: cap(caps?.maxRamMb, SCHEMA_MAX.ramMb), diskGb: cap(caps?.maxDiskGb, SCHEMA_MAX.diskGb) };
}

/** A size that suits `count` GPUs: more with each one, up to the plan, never under what the image needs. */
export const gpuSuggestion = (count: number, min: Size, max: Size): Size => ({
  cpu: Math.max(Math.min(4 * count, max.cpu), min.cpu),
  ramMb: Math.max(Math.min(16384 * count, max.ramMb), min.ramMb),
  diskGb: Math.max(Math.min(40 + 20 * (count - 1), max.diskGb), min.diskGb),
});

const gib = (mb: number) => `${+(mb / 1024).toFixed(1)} GiB`;
const FIELDS: { key: keyof Size; name: string; text: (n: number) => string }[] = [
  { key: 'cpu', name: 'CPU', text: (n) => `${n} vCPU` },
  { key: 'ramMb', name: 'RAM', text: gib },
  { key: 'diskGb', name: 'Disk', text: (n) => `${n} GiB` },
];

/** Why the server would refuse this size, in words, or ''. */
export function gpuSizeProblem(size: Size, min: Size, max: Size): string {
  const over = FIELDS.filter((f) => min[f.key] > max[f.key]);
  if (over.length) {
    return `This image needs at least ${min.cpu} vCPU, ${gib(min.ramMb)} RAM and ${min.diskGb} GiB disk. Your plan allows `
      + over.map((f) => (f.key === 'cpu' ? f.text(max.cpu) : `${f.text(max[f.key])} ${f.name === 'RAM' ? 'RAM' : 'disk'}`)).join(' and ') + ' per sandbox, so it needs a bigger plan.';
  }
  for (const f of FIELDS) {
    const v = size[f.key];
    if (!Number.isInteger(v)) return `${f.name} must be a whole number.`;
    if (v < min[f.key]) return `${f.name} must be at least ${f.text(min[f.key])} for this image.`;
    if (v > max[f.key]) return `${f.name} can be at most ${f.text(max[f.key])} per sandbox on your plan.`;
  }
  return '';
}

/** List price of one running hour: vCPU, memory and disk (lib/pricing.ts). NaN while a field holds no number. */
export const hourUsd = (s: Size) => s.cpu * COMPUTE[0].usd + (s.ramMb / 1024) * COMPUTE[1].usd + (s.diskGb * STORAGE[0].usd) / HOURS_PER_MONTH;

/** The names of our own GPU images and trials of them (GPU_TEMPLATE_NAME in apps/api/src/gpuTemplate.ts). */
const GPU_IMAGE = /^(cuda|cuda-pytorch|(own-)?cuda-pytorch-[0-9][0-9.]*-[0-9a-f]{8})$/i;
export const isGpuImage = (name: string) => GPU_IMAGE.test(name);

/** Images with the CUDA driver: ours (cuda, cuda-pytorch-...) and an org's own with cuda as a word of its name. */
const CUDA = /(^|[^a-z])cuda/i;
/** The templates GPU mode offers, the ready-made PyTorch one first. */
export const cudaTemplates = <T extends { name: string }>(all: T[]): T[] => {
  const ours = (t: T) => t.name.startsWith('cuda-pytorch');
  const cuda = all.filter((t) => CUDA.test(t.name));
  return [...cuda.filter(ours), ...cuda.filter((t) => !ours(t))];
};
