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
// keep reserveSlots slots of the label's size free beyond it and beyond every
// VM already on its way, whatever its label or org (vm.ts planWarm).
//
// Billing: a warm VM is billed to its org like any idle runner VM, per second
// it exists. That is why the list is per org, and why a quiet pool keeps none.

import { and, desc, eq, gt, inArray, max, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { K, RUNNER_WARM_POOL_DEFAULT, cfgJson, validateRunnerWarmPool, type RunnerWarmPool } from '../config';
import { GENERAL_POOL } from '../hostPools';
import { cpuAllocRatio, hostHealthGate, hostRunnerKindGate, ramAllocRatioSql } from '../scheduler';
import { DEFAULT_RUNTIME } from '../runtimes';
import { regionScope } from '../regionSql';
import { runnerJobs, runnerRepos, runnerVms } from './schema';
import { runnerPool } from './image';
import { parseLabel } from './labels';
import type { Room } from './vm';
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

type RoomProbe = (pool: string | null) => Promise<Room[]>;

/**
 * What each host of `pool` (null: the general fleet) can take now, by the
 * scheduler's own admission numbers: ready hosts with a fresh heartbeat that
 * pass the placement health gate, each one's CPU and RAM allowance (scaled by
 * the allocation ratios) less what is allocated. An upper bound, as GET
 * /v1/capacity is: disk and template gates still apply.
 */
const readHosts: RoomProbe = async (pool) => {
  const rows = await db.execute(sql`
    SELECT cpu_total * ${cpuAllocRatio()}::float8 - cpu_allocated AS vcpu,
           ram_total_mb * ${ramAllocRatioSql()} - ram_allocated_mb AS ram_mb
      FROM hosts
     WHERE state = 'ready' AND pool = ${pool ?? GENERAL_POOL} AND ${regionScope(sql`region`)}
       AND extract(epoch from now() - last_heartbeat) < 30
       AND ${hostHealthGate()} AND ${hostRunnerKindGate(DEFAULT_RUNTIME)}`) as any[];
  return rows.map((r) => ({ vcpu: Math.max(0, Number(r.vcpu)), ramMb: Math.max(0, Number(r.ram_mb)) }));
};
let probe: RoomProbe = readHosts;
export const hostRoom: RoomProbe = (pool) => probe(pool);

/** Tests: answer hostRoom with `p` (null: the hosts table again). */
export function setRoomProbeForTest(p: RoomProbe | null): void { probe = p ?? readHosts; }

/**
 * The size of every runner VM being created that may land on `pool`, of any org (null, the
 * general fleet, takes what another pool has no room for, so all of them): its host may not
 * count it yet, and the org passes before this one may just have started it.
 * One that is counted already is taken twice for that moment, so a warm VM
 * waits for the next pass rather than taking a queued job's room.
 */
export async function roomBeingTaken(pool: string | null): Promise<Room[]> {
  const rows = await db.select({ orgId: runnerVms.orgId, label: runnerVms.label }).from(runnerVms).where(eq(runnerVms.state, 'creating'));
  return rows.filter((r) => pool === null || runnerPool(r.orgId) === pool).flatMap((r) => { const l = parseLabel(r.label); return l ? [{ vcpu: l.size.vcpu, ramMb: l.size.ramMb }] : []; });
}
