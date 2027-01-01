// THE SCORE: euros per SELLABLE slot-month, the same capacity rule the control
// plane places with.
//
// A slot is what Platinum sells: 1 vCPU + 2048 MB RAM (+ a disk share).
//
//   cpu slots  = physical cores × PT_CPU_OVERCOMMIT (5) × overcommit.cpu_alloc_ratio (1.0)
//                host-agent hostVCPUTotal(): /proc/cpuinfo processors × 5, and
//                hosts boot with nosmt (01-bootstrap.sh), so processors = cores.
//                Prod EPYC 8434P (48c/96t) reports cpu_total 240 = 48 × 5.
//   ram slots  = MemTotal × overcommit.ram_alloc_ratio (1.3 in prod) / 2048 MB
//                MemTotal = nominal GiB × 1024 × 0.982 (prod 384 GB host: ram_total_mb 386303)
//   disk slots = (SSD capacity − host reserve) / disk per slot. HDD does not
//                count: /var/platinum/data is the reflink XFS volume on NVMe.
//   slots      = min(cpu, ram, disk)
//
//   €/slot     = (monthly + setup / amortizeMonths) / slots × penalty
//   penalty    = product of: SATA SSD only ×1.25, old CPU ×1.5, no ECC ×1.10,
//                Intel hybrid (E-cores) ×1.10, slow cores ×(1 / per-core perf)
//                when slower than the baseline core (cpu.ts corePerf, an
//                estimate), slow DDR4 (2133/2400) ×1.05.
//
// Baseline: the prod eu-west host, Scaleway EM-I520E-NVME (EPYC 8434P 48c/96t,
// 384 GB, 2 × 3.84 TB NVMe), €606/month. Its setup fee is sunk, so the
// baseline carries none; every offer carries its own amortized setup.

import { corePerf, hybridCpu, oldCpu } from './cpu';
import { sumDisk, type Offer } from './types';

export type ScoreParams = {
  vcpuPerCore: number;       // PT_CPU_OVERCOMMIT
  cpuAllocRatio: number;     // overcommit.cpu_alloc_ratio
  ramAllocRatio: number;     // overcommit.ram_alloc_ratio
  memTotalFactor: number;    // MemTotal / nominal
  ramPerSlotMb: number;
  diskPerSlotGb: number;
  diskReserveGb: number;     // OS slice, templates, CAS chunk cache
  amortizeMonths: number;
  baseline: { name: string; cores: number; ramGb: number; nvmeGb: number; monthlyEur: number; ecc: boolean };
};

export const DEFAULT_PARAMS: ScoreParams = {
  vcpuPerCore: 5,
  cpuAllocRatio: 1.0,
  ramAllocRatio: 1.3,
  memTotalFactor: 386303 / (384 * 1024),
  ramPerSlotMb: 2048,
  diskPerSlotGb: 20,
  diskReserveGb: 500,
  amortizeMonths: 12,
  baseline: { name: 'Scaleway EM-I520E-NVME (prod eu-west)', cores: 48, ramGb: 384, nvmeGb: 7680, monthlyEur: 606, ecc: true },
};

export type Score = {
  slots: number;
  cpuSlots: number;
  ramSlots: number;
  diskSlots: number;
  bottleneck: 'cpu' | 'ram' | 'disk' | 'unknown';
  effectiveMonthlyEur: number;
  eurPerSlot: number | null;      // before penalties
  adjEurPerSlot: number | null;   // after penalties: the ranking key
  penalty: number;
  penalties: string[];
  beatsBaselinePct: number | null; // > 0 = cheaper per sellable slot than the baseline
  disqualified: string | null;
};

type Shape = { cores: number | null; ramGb: number; ssdGb: number; sataOnly: boolean };

export function capacity(s: Shape, p: ScoreParams = DEFAULT_PARAMS) {
  const cpuSlots = s.cores == null ? 0 : Math.floor(s.cores * p.vcpuPerCore * p.cpuAllocRatio);
  const ramSlots = Math.floor((s.ramGb * 1024 * p.memTotalFactor * p.ramAllocRatio) / p.ramPerSlotMb);
  const diskSlots = Math.max(0, Math.floor((s.ssdGb - p.diskReserveGb) / p.diskPerSlotGb));
  const slots = Math.min(cpuSlots, ramSlots, diskSlots);
  const bottleneck = s.cores == null ? 'unknown' : slots === cpuSlots ? 'cpu' : slots === ramSlots ? 'ram' : 'disk';
  return { cpuSlots, ramSlots, diskSlots, slots, bottleneck } as const;
}

export function baselineEurPerSlot(p: ScoreParams = DEFAULT_PARAMS): number {
  const b = p.baseline;
  const c = capacity({ cores: b.cores, ramGb: b.ramGb, ssdGb: b.nvmeGb, sataOnly: false }, p);
  return b.monthlyEur / c.slots;
}

export function scoreOffer(o: Offer, p: ScoreParams = DEFAULT_PARAMS): Score {
  const nvme = sumDisk(o, ['nvme']);
  const sata = sumDisk(o, ['sata']);
  const ssdGb = nvme + sata;
  const c = capacity({ cores: o.cpu.cores, ramGb: o.ramGb, ssdGb, sataOnly: nvme === 0 && sata > 0 }, p);
  const effectiveMonthlyEur = o.priceMonthlyEur + o.setupEur / p.amortizeMonths;

  const penalties: string[] = [];
  let penalty = 1;
  const add = (f: number, why: string) => { penalty *= f; penalties.push(`${why} ×${f}`); };
  if (nvme === 0 && sata > 0) add(1.25, 'SATA SSD only, no NVMe');
  const old = oldCpu(o.cpu.model);
  if (old) add(1.5, `old CPU: ${old}`);
  if (o.ecc === false) add(1.1, 'no ECC');
  if (hybridCpu(o.cpu.model, o.cpu.cores, o.cpu.threads)) add(1.1, 'Intel hybrid (E-cores)');
  // CPU quality: a vCPU on a slower core does less work for the same slot.
  // Faster cores earn no discount: we sell the same 5 vCPU per core either way.
  const perf = corePerf(o.cpu.model);
  if (perf && perf.factor < 1) add(Math.round((1 / perf.factor) * 100) / 100, `slower cores: ${perf.family} ≈${perf.factor} of baseline`);
  // OVH ids carry the RAM speed ("ram-192g-ecc-2400"); other vendors do not say.
  if (/ram-\d+g-[a-z-]*(2133|2400)\b/i.test(o.id)) add(1.05, 'slow DDR4 (2133/2400)');

  let disqualified: string | null = null;
  if (o.cpu.cores == null) disqualified = `unknown CPU core count: ${o.cpu.model}`;
  else if (ssdGb === 0) disqualified = 'no SSD: HDD only';
  else if (c.slots <= 0) disqualified = `0 slots (bottleneck ${c.bottleneck})`;

  const eurPerSlot = disqualified ? null : effectiveMonthlyEur / c.slots;
  const adjEurPerSlot = eurPerSlot == null ? null : eurPerSlot * penalty;
  const base = baselineEurPerSlot(p);
  const beatsBaselinePct = adjEurPerSlot == null ? null : ((base - adjEurPerSlot) / base) * 100;
  return { ...c, effectiveMonthlyEur, eurPerSlot, adjEurPerSlot, penalty, penalties, beatsBaselinePct, disqualified };
}

export type Ranked = { offer: Offer; score: Score };

// Best first. Disqualified and out-of-stock offers sort last.
export function rank(offers: Offer[], p: ScoreParams = DEFAULT_PARAMS): Ranked[] {
  return offers
    .map(offer => ({ offer, score: scoreOffer(offer, p) }))
    .sort((a, b) => {
      const ka = a.score.adjEurPerSlot ?? Infinity, kb = b.score.adjEurPerSlot ?? Infinity;
      if (a.offer.orderable !== b.offer.orderable) return a.offer.orderable ? -1 : 1;
      return ka - kb;
    });
}
