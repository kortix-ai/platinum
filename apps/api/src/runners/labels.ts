// Runners: everything a workflow can put in `runs-on:`, the machine each label
// gets, and what a minute of it costs. Pure: no config, no DB.
//
// A label is <prefix>-<N>vcpu-ubuntu-<release>[-arm], e.g.
// platinum-4vcpu-ubuntu-2404 or platinum-8vcpu-ubuntu-2204-arm.

export const LABEL_PREFIX = 'platinum';
// Legacy label prefix: workflows written before the canonical one keep working.
const LEGACY_LABEL_PREFIX = 'vulcan';
const PREFIXES = [LABEL_PREFIX, LEGACY_LABEL_PREFIX] as const;

export const VCPUS = [2, 4, 8, 16, 32] as const;
export type Vcpu = (typeof VCPUS)[number];

export type Arch = 'x64' | 'arm64';
/** OS images by key: the Ubuntu release, with `-arm` for arm64. */
export const IMAGES: Record<string, { os: string; arch: Arch }> = {
  '2404': { os: 'Ubuntu 24.04', arch: 'x64' },
  '2204': { os: 'Ubuntu 22.04', arch: 'x64' },
  '2404-arm': { os: 'Ubuntu 24.04', arch: 'arm64' },
  '2204-arm': { os: 'Ubuntu 22.04', arch: 'arm64' },
};

// USD per vCPU-minute, billed per second of a job.
export const VCPU_MINUTE_USD = 0.0008;
export const PRICE_PER_MIN = Object.fromEntries(VCPUS.map((v) => [v, round6(v * VCPU_MINUTE_USD)])) as Record<Vcpu, number>;
// GitHub-hosted Linux x64 list prices per minute (checked 2026-10-26): the
// 2-vCPU standard runner, then the 4- to 32-core larger runners. Shown beside
// ours as the reference.
export const HOSTED_PRICE_PER_MIN: Record<Vcpu, number> = { 2: 0.006, 4: 0.012, 8: 0.022, 16: 0.042, 32: 0.082 };

// Root disk the runner image itself takes, rounded up (GitHub's toolchain plus
// pre-warmed downloads). Raise it when the image grows.
export const IMAGE_DISK_GB = 11;
/** Extra disk beyond the job's free space, so the runner's own logs survive a job that fills the disk. */
export const RUNNER_RESERVE_GB = 3;
/** Free disk a job starts with: 14 GB per 2 vCPU (GitHub's 2-vCPU runner leaves 14 GB), 150 GB at most. */
export const freeDiskGb = (vcpu: Vcpu) => Math.min(14 * (vcpu / 2), 150);

export type Size = { vcpu: Vcpu; ramMb: number; diskGb: number };
export const sizeFor = (vcpu: Vcpu): Size => ({
  vcpu,
  ramMb: vcpu * 4096,
  // The image on top of the free space, so the free space is what a job gets;
  // +5% for the blocks ext4 reserves for root (jobs run as `runner`).
  diskGb: Math.ceil((IMAGE_DISK_GB + freeDiskGb(vcpu) + RUNNER_RESERVE_GB) * 1.05),
});

export type Label = { label: string; vcpu: Vcpu; image: string; os: string; arch: Arch; size: Size };

const LABEL_RE = new RegExp(`^(${PREFIXES.join('|')})-(\\d+)vcpu-ubuntu-(\\d{4})(-arm)?$`);

/** The machine a `runs-on` label asks for, or null when it is not one of ours. */
export function parseLabel(label: string): Label | null {
  const m = LABEL_RE.exec(label);
  if (!m) return null;
  const vcpu = Number(m[2]) as Vcpu;
  const image = m[3]! + (m[4] ?? '');
  const img = IMAGES[image];
  if (!VCPUS.includes(vcpu) || !img) return null;
  return { label, vcpu, image, os: img.os, arch: img.arch, size: sizeFor(vcpu) };
}

/** The labels advertised, in the canonical spelling: x64 first, newest release first, then by size. */
export const CANONICAL_LABELS: string[] = Object.keys(IMAGES)
  .sort((a, b) => Number(a.endsWith('-arm')) - Number(b.endsWith('-arm')) || Number(b.slice(0, 4)) - Number(a.slice(0, 4)))
  .flatMap((img) => VCPUS.map((v) => `${LABEL_PREFIX}-${v}vcpu-ubuntu-${img}`));

/** The per-sandbox caps a runner VM has to fit (config.ts orgSpecLimits). */
export type SpecLimits = { maxCpu: number; maxRamMb: number; maxDiskGb: number };

/**
 * Why a label's jobs cannot get a machine for this org, or null: `long` for
 * the catalog and a run's detail, `short` for a row of the run list. Platinum
 * hosts are x64 only, so arm64 labels wait rather than land on x64; a size
 * past the org's per-sandbox caps waits too, and so does an image whose
 * runner template is not built on this deployment (`templateReady` false).
 */
export function whyUnavailable(l: Label, limits: SpecLimits, templateReady = true): { short: string; long: string } | null {
  if (l.arch === 'arm64') return { short: 'No arm64 machines', long: 'no arm64 machines: the job stays queued' };
  if (!templateReady) return { short: 'Image not built', long: `no ${l.os} runner template is built on this deployment: the job stays queued` };
  const over = (long: string) => ({ short: 'Over the machine limit', long });
  if (l.size.vcpu > limits.maxCpu) return over(`${l.vcpu} vCPU is over this org's ${limits.maxCpu} vCPU per-machine limit: the job stays queued`);
  if (l.size.ramMb > limits.maxRamMb) return over(`${l.size.ramMb / 1024} GB of memory is over this org's ${Math.floor(limits.maxRamMb / 1024)} GB per-machine limit: the job stays queued`);
  if (l.size.diskGb > limits.maxDiskGb) return over(`${l.size.diskGb} GB of disk is over this org's ${limits.maxDiskGb} GB per-machine limit: the job stays queued`);
  return null;
}

export const unavailable = (l: Label, limits: SpecLimits, templateReady = true): string | null =>
  whyUnavailable(l, limits, templateReady)?.long ?? null;

/** The catalog row GET /v1/runners/labels answers with. */
export function catalogEntry(l: Label, limits: SpecLimits, templateReady = true) {
  const reason = unavailable(l, limits, templateReady);
  return {
    label: l.label, vcpu: l.vcpu, memory_gb: l.size.ramMb / 1024, disk_gb: freeDiskGb(l.vcpu),
    os: l.os, arch: l.arch,
    price_per_minute_usd: PRICE_PER_MIN[l.vcpu], hosted_price_per_minute_usd: HOSTED_PRICE_PER_MIN[l.vcpu],
    available: reason === null, unavailable_reason: reason,
  };
}

function round6(n: number): number { return Math.round(n * 1e6) / 1e6; }
