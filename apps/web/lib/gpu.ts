// How the dashboard writes a GPU model. The API names one by its type ('h100') or, for a card nobody named, by
// its PCI id ('10de:2330'): apps/api/src/gpuModels.ts, which gpuModels.web.test.ts beside it holds this table to.
// An id or type that is not here still shows, as the API wrote it.

export type GpuModel = { name: string; vramGb: number; ids: readonly string[] };

export const GPU_MODELS: Record<string, GpuModel> = {
  t4: { name: 'T4', vramGb: 16, ids: ['10de:1eb8'] },
  a10: { name: 'A10', vramGb: 24, ids: ['10de:2236'] },
  a40: { name: 'A40', vramGb: 48, ids: ['10de:2235'] },
  a100: { name: 'A100', vramGb: 40, ids: ['10de:20b0', '10de:20b1', '10de:20f1'] },
  'a100-80gb': { name: 'A100', vramGb: 80, ids: ['10de:20b2', '10de:20b5'] },
  h100: { name: 'H100', vramGb: 80, ids: ['10de:2330', '10de:2331'] },
  h200: { name: 'H200', vramGb: 141, ids: ['10de:2335', '10de:233b'] },
  l4: { name: 'L4', vramGb: 24, ids: ['10de:27b8'] },
  l40: { name: 'L40', vramGb: 48, ids: ['10de:26b5'] },
  l40s: { name: 'L40S', vramGb: 48, ids: ['10de:26b9'] },
  'rtx-3090': { name: 'RTX 3090', vramGb: 24, ids: ['10de:2204'] },
  'rtx-4090': { name: 'RTX 4090', vramGb: 24, ids: ['10de:2684'] },
  'rtx-5090': { name: 'RTX 5090', vramGb: 32, ids: ['10de:2b85'] },
  'rtx-a6000': { name: 'RTX A6000', vramGb: 48, ids: ['10de:2230'] },
  'rtx-6000-ada': { name: 'RTX 6000 Ada', vramGb: 48, ids: ['10de:26b1'] },
  'rtx-pro-4500': { name: 'RTX PRO 4500', vramGb: 32, ids: ['10de:2c31', '10de:2c3a'] },
  'rtx-pro-6000': { name: 'RTX PRO 6000', vramGb: 96, ids: ['10de:2bb1', '10de:2bb4', '10de:2bb5'] },
};

/** The model a type or PCI id stands for, or null when this table does not know it. */
export const gpuModel = (type: string | null | undefined): GpuModel | null => {
  const t = (type ?? '').toLowerCase();
  if (Object.hasOwn(GPU_MODELS, t)) return GPU_MODELS[t];
  return Object.values(GPU_MODELS).find((m) => m.ids.includes(t)) ?? null;
};

/** 'H100'; a model not in the table reads as the API wrote it; no model at all reads 'GPU'. */
export const gpuName = (type: string | null | undefined) => gpuModel(type)?.name ?? (type ? type.toUpperCase() : 'GPU');

export type GpuRow = { gpus?: number | null; gpu_model?: string | null; gpuType?: string | null };

/** A sandbox's GPUs in one line: the model it started on (gpu_model), else the one it asked for, else just the count. */
export const gpuText = (s: GpuRow) => (Number(s.gpus) > 0 ? `${s.gpus}× ${gpuName(s.gpu_model || s.gpuType)}` : '');

/** What GET /v1/billing/usage says of GPU time, in its three answers: the roll-up's own line, a row a sandbox, a point a day. */
export type GpuUsage = {
  units?: number;
  bySandbox?: { truncated?: boolean; by_sandbox?: { gpu_seconds?: number; gpu_cost_usd?: number }[] } | null;
  points?: { gpu_seconds?: number }[] | null;
};

/**
 * An org's GPU-seconds, and whether there may be more. The roll-up's line counts every sandbox but only time that had a
 * price; the rows count all time but stop at the costliest 200 sandboxes. `partial`: the rows were cut off and GPU
 * time without a price is about, so what the other sandboxes used is not known.
 */
export function gpuTotal({ units = 0, bySandbox, points }: GpuUsage) {
  const sum = (list: { gpu_seconds?: number }[] | null | undefined) => (list ?? []).reduce((a, r) => a + (r.gpu_seconds || 0), 0);
  const rows = bySandbox?.by_sandbox ?? [];
  const [listed, daily] = [sum(rows), sum(points)];
  const wholeOrg = Math.max(units, daily);
  const unpriced = rows.some((r) => (r.gpu_seconds ?? 0) > 0 && !r.gpu_cost_usd);
  // Each row is rounded to a second.
  const partial = !bySandbox || (!!bySandbox.truncated && (listed > wholeOrg + rows.length || (unpriced && daily <= units)));
  return { seconds: Math.max(wholeOrg, listed), partial };
}
