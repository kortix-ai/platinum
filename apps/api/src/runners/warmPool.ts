// Runners: the warm pool. Ready runner VMs started ahead of demand, so a job
// is picked up by a runner that is already registered and waiting, not one
// that is created, booted and registered after the job is queued.
//
// A warm VM is an ordinary runner VM (runners/controller.ts spawn): the same
// template, size, sticky disk, caches and registration, made by the same
// spawn. The only differences are why it starts (spawn_why 'warm': no job is
// waiting for it yet), that it never spills from runners.host_pool to the
// general fleet, and how long it may wait idle (idleMinutes, not IDLE_TTL_MS).
// GitHub gives it the next job of its pool like any idle runner, and the next
// pass starts its replacement.
//
// Which VMs: runners.warm_pool (config.ts RunnerWarmPool) lists, per org, a
// count per label. Each of the org's pools (runner scope and label, as the
// controller counts demand) that ran a job of that label in the last
// activeMinutes keeps that many unbound VMs on top of its queued jobs. A pool
// that has been quiet that long keeps none: its idle VMs go as surplus.
//
// Room: queued jobs come first, and warm VMs share the org's runner cap and
// the spawn rate limits with them. A refill starts only while the hosts the
// org's runners are placed on (runners.host_pool, else the general fleet)
// keep reserveSlots slots of the label's size free beyond it, so warm VMs
// never take the last room another org's queued job needs.
//
// Billing: a warm VM is billed to its org like any idle runner VM, per second
// it exists. That is why the list is per org, and why a quiet pool keeps none.

import { and, desc, eq, gt, inArray, max, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { K, RUNNER_WARM_POOL_DEFAULT, cfgJson, validateRunnerWarmPool, type RunnerWarmPool } from '../config';
import { GENERAL_POOL } from '../hostPools';
import { cpuAllocRatio, hostHealthGate, hostRunnerKindGate, ramAllocRatioSql } from '../scheduler';
import { DEFAULT_RUNTIME } from '../runtimes';
import { runnerJobs, runnerRepos } from './schema';
import { sameRepo } from './jobs';

/** runners.warm_pool with every field present; an invalid stored value reads as the default (off). */
export function warmPoolConfig(): RunnerWarmPool {
  let v: Partial<RunnerWarmPool> | undefined;
  try { v = cfgJson<Partial<RunnerWarmPool>>(K.RUNNERS_WARM_POOL); } catch { v = undefined; }
  if (!v || validateRunnerWarmPool(v) !== null) return RUNNER_WARM_POOL_DEFAULT;
  return { ...RUNNER_WARM_POOL_DEFAULT, ...v };
}

/** The warm VMs the org asks for per label (counts above 0 only); empty when the pool is off or the org is not listed. */
export function warmWanted(orgId: string, cfg = warmPoolConfig()): Map<string, number> {
  if (!cfg.on) return new Map();
  return new Map(Object.entries(cfg.orgs[orgId] ?? {}).filter(([, n]) => n > 0));
}

/**
 * The org's repositories (by their runner_repos name) that ran a job of one
 * of these labels since `since`, per label, the most recent first: the pools
 * that keep warm VMs, and the repository a pool's warm VM is started for.
 */
export async function activeRepos(orgId: string, labels: string[], enabled: string[], since: Date): Promise<Array<{ repo: string; label: string; last: Date }>> {
  if (!labels.length || !enabled.length) return [];
  const last = max(runnerJobs.createdAt);
  const rows = await db.select({ repo: runnerRepos.fullName, label: runnerJobs.label, last })
    .from(runnerJobs).innerJoin(runnerRepos, and(eq(runnerRepos.orgId, runnerJobs.orgId), sameRepo(runnerJobs))).where(and(
      eq(runnerJobs.orgId, orgId), inArray(runnerJobs.label, labels), inArray(runnerRepos.fullName, enabled), gt(runnerJobs.createdAt, since),
    )).groupBy(runnerRepos.fullName, runnerJobs.label).orderBy(desc(last));
  return rows.map((r) => ({ repo: r.repo, label: r.label, last: r.last ?? since }));
}

type SlotProbe = (pool: string | null, vcpu: number, ramMb: number) => Promise<number>;

/**
 * How many more VMs of this shape the hosts of `pool` (null: the general
 * fleet) can take now, by the scheduler's own admission numbers: ready hosts
 * with a fresh heartbeat that pass the placement health gate, each one's CPU
 * and RAM allowance (scaled by the allocation ratios) less what is allocated.
 * An upper bound, as GET /v1/capacity is: disk and template gates still apply.
 */
const hostSlots: SlotProbe = async (pool, vcpu, ramMb) => {
  const rows = await db.execute(sql`
    SELECT COALESCE(SUM(GREATEST(0, LEAST(
             floor((cpu_total * ${cpuAllocRatio()}::float8 - cpu_allocated) / ${vcpu}::float8),
             floor((ram_total_mb * ${ramAllocRatioSql()} - ram_allocated_mb) / ${ramMb}::float8)))), 0) AS slots
      FROM hosts
     WHERE state = 'ready' AND pool = ${pool ?? GENERAL_POOL}
       AND extract(epoch from now() - last_heartbeat) < 30
       AND ${hostHealthGate()} AND ${hostRunnerKindGate(DEFAULT_RUNTIME)}`) as any[];
  return Math.max(0, Math.floor(Number(rows[0]?.slots ?? 0)));
};
let slotProbe: SlotProbe = hostSlots;
export const freeSlots: SlotProbe = (pool, vcpu, ramMb) => slotProbe(pool, vcpu, ramMb);

/** Tests: answer freeSlots with `probe` (null: the hosts table again). */
export function setSlotProbeForTest(probe: SlotProbe | null): void { slotProbe = probe ?? hostSlots; }
