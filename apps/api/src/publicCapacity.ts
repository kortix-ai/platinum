// GET /v1/capacity — what the scheduler would actually place, not raw hardware.
//
// The old answer summed ram_total_mb - ram_allocated_mb over every host row,
// and took maxOneHost from the same raw difference. The scheduler admits
// against ram_total_mb × its pool ratio (ramAllocRatioSql) (and cpu × its pool ratio, cpuAllocRatioSql), only on
// fresh, healthy, uncordoned general-pool hosts. So on dev (2026-10-16) the
// endpoint said maxOneHost 6967 MB while a 1 GB create was refused on both
// hosts for ram_allocation_limit — agents sizing work from it were told it
// fits, then got a 503. Caught by giga account.capacity_predicts_placement.
//
// Now every number comes from the scheduler's own predicates:
//   total       allocatable capacity of the ready general-pool hosts
//               (cpu and RAM scaled by their allocation ratios)
//   free        the sum of headroom on hosts that would take new work
//   maxOneHost  the largest such headroom — the biggest shape that can place
// Request-specific gates (template presence, kernel, volumes, secrets) are not
// knowable without a request, so this is an upper bound for a plain create.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { cpuAllocRatioSql, hostHealthGate, hostRunnerKindGate, ramAllocRatioSql } from './scheduler';
import { GENERAL_POOL } from './hostPools';
import { DEFAULT_RUNTIME } from './runtimes';

type Resource = { total: number; free: number; maxOneHost: number };
export type PublicCapacity = { cpu: Resource; ramMb: Resource; diskGb: Resource; gpu: Resource };

export async function publicCapacity(dbOrTx: { execute: (q: any) => Promise<any> } = db): Promise<PublicCapacity> {
  const rows = await dbOrTx.execute(sql`
    WITH h AS (
      SELECT
        cpu_total * ${cpuAllocRatioSql()}         AS cpu_cap,
        ram_total_mb * ${ramAllocRatioSql()} AS ram_cap,
        disk_total_gb::float8                     AS disk_cap,
        gpu_total::float8                         AS gpu_cap,
        GREATEST(cpu_total * ${cpuAllocRatioSql()} - cpu_allocated, 0)            AS cpu_room,
        GREATEST(ram_total_mb * ${ramAllocRatioSql()} - ram_allocated_mb, 0) AS ram_room,
        GREATEST(disk_total_gb - disk_allocated_gb, 0)::float8                    AS disk_room,
        GREATEST(gpu_total - gpu_allocated, 0)::float8                            AS gpu_room,
        (extract(epoch from now() - last_heartbeat) < 30
          AND ${hostHealthGate()}
          AND ${hostRunnerKindGate(DEFAULT_RUNTIME)}) AS takes_work
      FROM hosts
      WHERE state = 'ready' AND pool = ${GENERAL_POOL}
    )
    SELECT
      COALESCE(SUM(cpu_cap), 0)  AS cpu_total,  COALESCE(SUM(cpu_room)  FILTER (WHERE takes_work), 0) AS cpu_free,  COALESCE(MAX(cpu_room)  FILTER (WHERE takes_work), 0) AS cpu_max,
      COALESCE(SUM(ram_cap), 0)  AS ram_total,  COALESCE(SUM(ram_room)  FILTER (WHERE takes_work), 0) AS ram_free,  COALESCE(MAX(ram_room)  FILTER (WHERE takes_work), 0) AS ram_max,
      COALESCE(SUM(disk_cap), 0) AS disk_total, COALESCE(SUM(disk_room) FILTER (WHERE takes_work), 0) AS disk_free, COALESCE(MAX(disk_room) FILTER (WHERE takes_work), 0) AS disk_max,
      COALESCE(SUM(gpu_cap), 0)  AS gpu_total,  COALESCE(SUM(gpu_room)  FILTER (WHERE takes_work), 0) AS gpu_free,  COALESCE(MAX(gpu_room)  FILTER (WHERE takes_work), 0) AS gpu_max
    FROM h
  `);
  const r = (rows as any[])[0] ?? {};
  // Floored: the scheduler compares whole requests against these, so 7.6 vCPU
  // of headroom places a 7, never an 8.
  const n = (v: unknown) => Math.floor(Number(v ?? 0));
  const res = (k: string): Resource => ({ total: n(r[`${k}_total`]), free: n(r[`${k}_free`]), maxOneHost: n(r[`${k}_max`]) });
  return { cpu: res('cpu'), ramMb: res('ram'), diskGb: res('disk'), gpu: res('gpu') };
}
