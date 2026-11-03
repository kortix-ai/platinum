// CPU facts the vendors do not ship.
//
// The Hetzner auction feed has only a CPU name (its `CoreCount` is the socket
// count, 1 for an i7-7700). Platinum hosts boot with `nosmt`
// (infra/01-bootstrap.sh), so /proc/cpuinfo lists PHYSICAL cores and the
// host-agent advertises cpu_total = physical cores × PT_CPU_OVERCOMMIT (5).
// A host's capacity therefore depends on its core count, not its thread count.

export type CpuSpec = { cores: number; threads: number };

// Physical cores / threads per socket. Keys are normalized (see norm()).
const TABLE: Record<string, CpuSpec> = {
  'intel core i7-3770': { cores: 4, threads: 8 },
  'intel core i7-4770': { cores: 4, threads: 8 },
  'intel core i7-6700': { cores: 4, threads: 8 },
  'intel core i7-7700': { cores: 4, threads: 8 },
  'intel core i7-8700': { cores: 6, threads: 12 },
  'intel core i9-9900k': { cores: 8, threads: 16 },
  'intel core i5-12500': { cores: 6, threads: 12 },
  'intel core i5-13500': { cores: 14, threads: 20 },
  'intel core i9-12900k': { cores: 16, threads: 24 },
  'intel core i9-13900': { cores: 24, threads: 32 },
  'intel core i9-14900': { cores: 24, threads: 32 },
  'intel xeon e3-1245v2': { cores: 4, threads: 8 },
  'intel xeon e3-1270v3': { cores: 4, threads: 8 },
  'intel xeon e3-1271v3': { cores: 4, threads: 8 },
  'intel xeon e3-1275v5': { cores: 4, threads: 8 },
  'intel xeon e3-1275v6': { cores: 4, threads: 8 },
  'intel xeon e-2176g': { cores: 6, threads: 12 },
  'intel xeon e-2276g': { cores: 6, threads: 12 },
  'intel xeon e5-1650v2': { cores: 6, threads: 12 },
  'intel xeon e5-1650v3': { cores: 6, threads: 12 },
  'intel xeon e5-1650v4': { cores: 6, threads: 12 },
  'intel xeon e5-2680v4': { cores: 14, threads: 28 },
  'intel xeon w-2145': { cores: 8, threads: 16 },
  'intel xeon w-2245': { cores: 8, threads: 16 },
  'intel xeon w-2295': { cores: 18, threads: 36 },
  'amd ryzen 5 3600': { cores: 6, threads: 12 },
  'amd ryzen 5 5600x': { cores: 6, threads: 12 },
  'amd ryzen 7 1700x': { cores: 8, threads: 16 },
  'amd ryzen 7 pro 1700x': { cores: 8, threads: 16 },
  'amd ryzen 7 3700x': { cores: 8, threads: 16 },
  'amd ryzen 7 5800x': { cores: 8, threads: 16 },
  'amd ryzen 7 7700': { cores: 8, threads: 16 },
  'amd ryzen 9 3900': { cores: 12, threads: 24 },
  'amd ryzen 9 5900x': { cores: 12, threads: 24 },
  'amd ryzen 9 5950x': { cores: 16, threads: 32 },
  'amd ryzen 9 7900': { cores: 12, threads: 24 },
  'amd ryzen 9 7950x': { cores: 16, threads: 32 },
  'amd ryzen 9 7950x3d': { cores: 16, threads: 32 },
  'amd epyc 7401p': { cores: 24, threads: 48 },
  'amd epyc 7502p': { cores: 32, threads: 64 },
  'amd epyc 7443p': { cores: 24, threads: 48 },
  'amd epyc 9454p': { cores: 48, threads: 96 },
  'amd epyc 8434p': { cores: 48, threads: 96 },
};

const norm = (s: string) => s.toLowerCase().replace(/[™®]/g, '').replace(/\s+v(\d)/g, 'v$1').replace(/\s+/g, ' ').trim();

export function lookupCpu(name: string): CpuSpec | null {
  return TABLE[norm(name)] ?? null;
}

// A CPU generation Platinum should not buy. Cloud Hypervisor + KVM run on any
// VT-x/AMD-V CPU, so this is not a hard incompatibility. The reasons are cost
// per slot and fleet health:
// - pre-Zen2 AMD (Ryzen 1xxx/2xxx, EPYC 7xx1 Naples) and pre-Cascade-Lake Intel
//   (Core gen <= 9, Xeon E3/E5 v1-v6, E-21xx, Skylake-W/SP) lose 10-30% to the
//   L1TF/MDS mitigations that 01-bootstrap.sh forces on (l1tf=full, mds=full);
// - most of them are 4-8 core desktop parts with no ECC.
// - every distinct microarchitecture is its own snapshot-compat family
//   (vendor-microarch-region): a lone old host cannot take resumes from the rest.
export function oldCpu(name: string): string | null {
  const n = norm(name);
  if (/ryzen \d( pro)? [12]\d{3}/.test(n)) return 'pre-Zen2 Ryzen';
  if (/epyc 7\d\d1/.test(n)) return 'EPYC Naples (Zen1)';
  if (/opteron/.test(n)) return 'Opteron';
  if (/core i\d-([2-9])\d{3}/.test(n)) return 'Intel Core gen <= 9';
  if (/xeon e3-|xeon e5-|xeon[- ]e[- ]2[12]\d\d/.test(n)) return 'Xeon E3/E5/E-2100/E-2200 (pre-Cascade Lake)';
  if (/xeon w-21\d\d/.test(n)) return 'Skylake-W';
  if (/xeon (silver|gold|bronze|platinum) \d1\d\d/.test(n)) return 'Skylake-SP';
  return null;
}

// Intel hybrid parts: P-cores + E-cores. With nosmt every core counts as one
// vCPU source, but an E-core does ~60% of a P-core's work. An Intel part whose
// thread count is below 2 × cores has E-cores (i5-13500 14c/20t, Ultra 7 265 20c/20t).
export function hybridCpu(name: string, cores: number | null, threads: number | null): boolean {
  if (!/intel/i.test(name) || !cores || !threads) return false;
  return threads < cores * 2;
}

// PER-CORE PERFORMANCE relative to the baseline core (AMD EPYC 8434P, Zen 4c
// "Siena", 2.5-3.1 GHz) = 1.0. Platinum sells 5 vCPU per physical core on every
// host, so a slower core means every vCPU sold on it does less work: the
// customer gets a worse sandbox for the same slot. ESTIMATES by
// microarchitecture and clock class (public SPECrate-per-core and PassMark
// single-thread ratios, rounded to 0.05), not measured on our workload. Match
// is first-wins, most specific first.
const PERF: Array<[RegExp, number, string]> = [
  // Dense "c" parts first: more, smaller, lower-clocked cores per socket.
  [/epyc (turin )?9(645|745|825|845|965)[fp]?\b/, 1.05, 'Zen 5c (dense Turin)'],
  [/epyc (bergamo )?97\d4[fp]?\b/, 1.0, 'Zen 4c (Bergamo)'],
  [/epyc (turin )?9\d\d5[fp]?\b|ryzen \d 9\d\d\d/, 1.25, 'Zen 5'],
  [/epyc (genoa )?9\d\d4[fp]?\b|ryzen \d 7\d\d\d/, 1.15, 'Zen 4'],
  [/epyc 8\d\d4/, 1.0, 'Zen 4c (Siena)'],
  [/epyc 7\d\d3|ryzen \d 5\d\d\d/, 0.9, 'Zen 3'],
  [/epyc 7\d\d2|ryzen \d 3\d\d\d/, 0.8, 'Zen 2'],
  [/epyc 7\d\d1|ryzen \d( pro)? [12]\d\d\d/, 0.65, 'Zen 1'],
  [/xeon 6\d{3}[pe]|xeon (gold|platinum) 6\d{3}p/, 1.1, 'Xeon 6 (Granite Rapids)'],
  [/core ultra/, 1.1, 'Arrow Lake (P-cores)'],
  [/xeon (silver|gold|platinum) \d5\d\d|xeon (silver|gold|platinum) \d4\d\d/, 0.95, 'Sapphire/Emerald Rapids'],
  [/xeon (silver|gold|platinum) \d3\d\d/, 0.85, 'Ice Lake'],
  [/xeon silver \d2\d\d/, 0.65, 'Cascade Lake Silver (2.1-2.4 GHz)'],
  [/xeon (gold|platinum) \d2\d\d|xeon w-22\d\d/, 0.7, 'Cascade Lake'],
  [/core i\d-1[234]\d{3}/, 0.95, 'Alder/Raptor Lake'],
  [/xeon e-2[23]\d\d|core i\d-[6-9]\d{3}|xeon w-21\d\d|xeon (silver|gold|platinum) \d1\d\d/, 0.65, 'Skylake family'],
  [/xeon e5-\d+v4|xeon e5-\d+ v4/, 0.55, 'Broadwell'],
  [/xeon e[35]-|core i\d-[2-5]\d{3}/, 0.5, 'Haswell or older'],
];

/** Estimated per-core performance vs the baseline core, or null when unknown. */
export function corePerf(name: string): { factor: number; family: string } | null {
  const n = norm(name);
  for (const [re, factor, family] of PERF) if (re.test(n)) return { factor, family };
  return null;
}
