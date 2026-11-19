// Which hosts can restore a memory snapshot taken on which.
//
// cloud-hypervisor refuses a --restore whose snapshot names a CPU feature the
// destination does not offer (CpuidCheckCompatibility). The CPUID it compares is
// generated from the host's KVM_GET_SUPPORTED_CPUID, which depends on the
// running KERNEL as well as the silicon: hosts.family (vendor + microarch) is
// necessary, not sufficient.
//
// Rig 2026-11-02: two AMD EPYC 4245P hosts, same microcode, same CH. The one on
// kernel 6.8.0-139 no longer offers RDSEED (leaf 7 EBX bit 18; newer kernels turn
// it off on Zen 5 for its erratum), the one on 6.8.0-88 does. A stop-snap taken
// on the older-kernel host and re-placed onto the newer one died in VmRestore:
//   Detected incompatible CPUID entry: leaf=0x7 (subleaf=0x0), register='EBX',
//   compatible_check='BitwiseSubset', source VM feature='0xf1bf07ab',
//   destination VM feature'0xf1bb07ab'.
// (CH then dies with SIGSYS on its way out, which is what the host logged.)
//
// Each host reports the registers CH checks (hosts.metadata.cpuFeatures, from
// host-agent cpu_features.go). A memory resume is held to hosts whose registers
// cover the source's. A host that reports none (an agent from before the
// report) is not judged: placement there is what it was before.
import { sql, type SQL } from 'drizzle-orm';

/** "0x7.0.ebx" -> register value. */
export type CpuFeatures = Record<string, number>;

// CH v52 CpuidFeatureEntry::checked_feature_entry_list. BitwiseSubset: every
// bit the source has, the destination must have.
const SUBSET_KEYS = [
  '0x1.0.ecx', '0x1.0.edx',
  '0x7.0.ebx', '0x7.0.ecx', '0x7.0.edx',
  '0x7.1.eax',
  '0x80000001.0.ecx', '0x80000001.0.edx',
  '0x40000001.0.eax', '0x40000001.0.ebx', '0x40000001.0.ecx', '0x40000001.0.edx',
] as const;
// NumNotGreater: the highest leaf-7 subleaf and the highest KVM leaf.
const NOT_GREATER_KEYS = ['0x7.0.eax', '0x40000000.0.eax'] as const;
const KNOWN = new Set<string>([...SUBSET_KEYS, ...NOT_GREATER_KEYS]);

/** The bits newer kernels have taken away; named in refusals so a log says why. */
const NAMED_BITS: Record<string, Record<number, string>> = {
  '0x7.0.ebx': { 18: 'rdseed', 11: 'rtm', 4: 'hle' },
  '0x7.0.edx': { 11: 'rtm_always_abort' },
};

const isReg = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;

/** The CPU features a host reported, or null when it reported none (or garbage). */
export function cpuFeaturesOf(metadata: unknown): CpuFeatures | null {
  const raw = (metadata as any)?.cpuFeatures;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: CpuFeatures = {};
  for (const [k, v] of Object.entries(raw)) {
    if (KNOWN.has(k) && isReg(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * What `tgt` lacks that a snapshot taken on `src` needs: [] when nothing,
 * null when either side is unknown. A register the target does not report
 * reads as zero (it reported others, so its kernel offered none of that leaf).
 */
export function cpuFeaturesMissing(src: CpuFeatures | null, tgt: CpuFeatures | null): string[] | null {
  if (!src || !tgt) return null;
  const missing: string[] = [];
  for (const k of SUBSET_KEYS) {
    const need = src[k];
    if (need === undefined) continue;
    const lack = (need & ~(tgt[k] ?? 0)) >>> 0;
    if (!lack) continue;
    const bits: string[] = [];
    for (let b = 0; b < 32; b++) if (lack & (1 << b)) bits.push(NAMED_BITS[k]?.[b] ? `${b} (${NAMED_BITS[k]![b]})` : String(b));
    missing.push(`${k} bit${bits.length > 1 ? 's' : ''} ${bits.join(', ')}`);
  }
  for (const k of NOT_GREATER_KEYS) {
    const need = src[k];
    if (need !== undefined && need > (tgt[k] ?? 0)) missing.push(`${k} ${need} > ${tgt[k] ?? 0}`);
  }
  return missing;
}

type HostLike = { id: string; metadata?: unknown };

/** Null when a memory snapshot taken on `src` can restore on `tgt` (or either is unknown), else why not. */
export function cpuFeaturesCompatReason(src: HostLike, tgt: HostLike): string | null {
  const missing = cpuFeaturesMissing(cpuFeaturesOf(src.metadata), cpuFeaturesOf(tgt.metadata));
  if (!missing?.length) return null;
  const kernel = (h: HostLike) => String((h.metadata as any)?.kernelRelease ?? 'unknown');
  return `CPU-feature mismatch: a memory snapshot taken on ${src.id} (kernel ${kernel(src)}) needs CPUID `
    + `${missing.join('; ')}, which ${tgt.id} (kernel ${kernel(tgt)}) does not offer; cloud-hypervisor would `
    + `refuse the restore (CpuidCheckCompatibility).`;
}

/**
 * SQL predicate over a hosts.metadata column: true for a host that can restore a
 * snapshot whose source reported `src`, or that reports no features. `true`
 * when `src` is null.
 */
export function cpuFeaturesGate(src: CpuFeatures | null, metadata: SQL): SQL {
  if (!src) return sql`true`;
  const reg = (k: string) => sql`COALESCE((${metadata}->'cpuFeatures'->>${k})::bigint, 0)`;
  const clauses: SQL[] = [];
  for (const k of SUBSET_KEYS) {
    const v = src[k];
    if (v) clauses.push(sql`(${reg(k)} & ${v}::bigint) = ${v}::bigint`);
  }
  for (const k of NOT_GREATER_KEYS) {
    const v = src[k];
    if (v) clauses.push(sql`${reg(k)} >= ${v}::bigint`);
  }
  if (!clauses.length) return sql`true`;
  return sql`(jsonb_typeof(${metadata}->'cpuFeatures') IS DISTINCT FROM 'object' OR (${sql.join(clauses, sql` AND `)}))`;
}
