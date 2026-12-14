// Runners: everything a workflow can put in `runs-on:`, the machine each label
// gets, and what a minute of it costs. Pure: no config, no DB; prices are
// passed in.
//
// A label is <prefix>-<N>vcpu-ubuntu-<release>[-arm][-priority], e.g.
// platinum-4vcpu-ubuntu-2404 or platinum-8vcpu-ubuntu-2204-arm.
//
// `-priority` asks for the same machine from a pool of its own that the org's
// spawns serve before any other (vm.ts planSpawns): for the few short jobs a
// release waits on (deploy, smoke, promotion, host roll), which otherwise
// queue behind every CI job of the same label. GitHub hands a new runner any
// queued job its labels match, so only a label of their own lets the
// controller start a machine for those jobs and no other.

import {
  meterCpuMicros, meterCpuSecs, meterRamGibSecs, meterRamMicros, meterStorageGibSecs, meterStorageMicros, type SamplePrices,
} from '../billingMeter';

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

/**
 * What one minute of a runner VM of this size is billed, in µ$. A runner VM
 * is an ordinary sandbox of the org, so this is the sandbox meter's own
 * arithmetic (billingMeter.ts) over 60 seconds of this shape at `prices`
 * (billingFinalize.ts quotedPrices, the pricing.* config): compute and memory
 * while it runs, disk from create to delete.
 */
export function minuteMicros(size: Size, prices: SamplePrices): { cpu: number; memory: number; disk: number; total: number } {
  const shape = { cpu: size.vcpu, ramMb: size.ramMb, diskGb: size.diskGb };
  const cpu = meterCpuMicros(meterCpuSecs(60, shape), prices);
  const memory = meterRamMicros(meterRamGibSecs(60, shape), prices);
  const disk = meterStorageMicros(meterStorageGibSecs(60, shape), prices);
  return { cpu, memory, disk, total: cpu + memory + disk };
}

/** µ$ to USD, to the nano-dollar: drops float noise (and nothing a bill could show). */
export const usdOf = (micros: number) => Math.round(micros * 1000) / 1e9;

/** USD a minute of a runner VM of `vcpu` is billed at `prices`. */
export const pricePerMinute = (vcpu: Vcpu, prices: SamplePrices) => usdOf(minuteMicros(sizeFor(vcpu), prices).total);

/**
 * How the catalog price becomes a bill, for the catalog response: what one
 * per-minute number cannot say. `diskBilled` is whether disk is metered at all
 * (prices.storage > 0).
 */
export function billingNote(diskBilled: boolean): string {
  return 'Billed as an ordinary sandbox of this size: per second the runner VM exists, with no minimum and no rounding up. ' +
    'Compute and memory are billed while it runs, so boot and the wait for its job count as well as the job itself. ' +
    (diskBilled ? 'Disk is billed at the VM\'s full size (the free disk shown plus the runner image) until the VM is deleted. ' : '') +
    'Network egress is billed separately at the egress rate. ' +
    'The GitHub-hosted price is the published list price per job minute, for comparison.';
}

export type Label = { label: string; vcpu: Vcpu; image: string; os: string; arch: Arch; size: Size; priority: boolean };

const LABEL_RE = new RegExp(`^(${PREFIXES.join('|')})-(\\d+)vcpu-ubuntu-(\\d{4})(-arm)?(-priority)?$`);

/** The machine a `runs-on` label asks for, or null when it is not one of ours. */
export function parseLabel(label: string): Label | null {
  const m = LABEL_RE.exec(label);
  if (!m) return null;
  const vcpu = Number(m[2]) as Vcpu;
  const image = m[3]! + (m[4] ?? '');
  const img = IMAGES[image];
  if (!VCPUS.includes(vcpu) || !img) return null;
  return { label, vcpu, image, os: img.os, arch: img.arch, size: sizeFor(vcpu), priority: m[5] === '-priority' };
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

/** The catalog row GET /v1/runners/labels answers with, priced at `prices` (the live pricing.* config). */
export function catalogEntry(l: Label, limits: SpecLimits, prices: SamplePrices, templateReady = true) {
  const reason = unavailable(l, limits, templateReady);
  const m = minuteMicros(l.size, prices);
  return {
    label: l.label, vcpu: l.vcpu, memory_gb: l.size.ramMb / 1024, disk_gb: freeDiskGb(l.vcpu),
    os: l.os, arch: l.arch,
    price_per_minute_usd: usdOf(m.total),
    price_breakdown_per_minute_usd: { cpu: usdOf(m.cpu), memory: usdOf(m.memory), disk: usdOf(m.disk) },
    billed_disk_gb: l.size.diskGb,
    hosted_price_per_minute_usd: HOSTED_PRICE_PER_MIN[l.vcpu],
    available: reason === null, unavailable_reason: reason,
  };
}

/** The images this region builds: the x64 ones (runners/images/pipeline.ts). */
export const BUILDABLE = Object.keys(IMAGES).filter((i) => IMAGES[i]!.arch === 'x64');
