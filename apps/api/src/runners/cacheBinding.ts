// Runners: the binding the host-side runner cache (apps/runner-cache) asks for.
//
// The cache runs on each host next to its runner VMs and sees a VM only as the
// address its requests come from on the sandbox bridge. This answers, for one
// host, "which runner VM is at this address, and what may it cache": the org
// it runs for (the tenancy), GitHub's id of the job's repository (the other
// half of it), and the job's event once its run is known (the write trust
// gate). Nothing here is asserted by the VM. Every fact is a row the control
// plane wrote: the sandbox's placement and address, the runner_vms row the
// controller made at spawn, and the job and run GitHub's webhooks recorded.
//
// The answer is the same shape as VmBinding in apps/runner-cache/src/auth.ts.

import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { runnerJobs, runnerRepos, runnerRuns, runnerVms } from './schema';
import type { RunnerCacheMode } from '../config';
import { eslintCacheMode } from './caches';

export type CacheBinding = {
  sandboxId: string;
  orgId: string;
  repoId: number;
  ownerId: number;
  repo: string;
  runnerName: string;
  /**
   * The VM's runner takes its repository's jobs alone (repository scope).
   * False: an organization's runner, which the host's git warm cache serves
   * only once `jobId` says which repository its job is of.
   */
  repoOnly: boolean;
  enriched: boolean;
  jobId: number | null;
  runId: number | null;
  event: string | null;
  headRepoId: number | null;
  sha: string | null;
  ref: string | null;
  defaultBranch: string | null;
  /** The ESLint result cache mode the repository is opted into (runners/caches.ts), or null: the host cache refuses /eslint/v1. */
  eslintCache: RunnerCacheMode | null;
};

/** A runner VM can have a job (and so a cache) in these states; not before it boots, not once it is being reaped. */
const CACHE_STATES = ['booting', 'idle', 'busy'];

/** An IPv4 address as the host saw it (an IPv4-mapped IPv6 one is unwrapped). */
export function guestIp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const ip = raw.trim().replace(/^::ffff:/i, '');
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  return m && m.slice(1).every((o) => Number(o) <= 255) ? ip : null;
}

/**
 * The runner VM at `ip` on `hostId`, or null: no running sandbox there, more
 * than one (an address the control plane is not sure of answers nothing), a
 * sandbox that is not a live runner VM, or a repository whose GitHub ids are
 * not known yet.
 */
export async function cacheBindingFor(hostId: string, ip: string): Promise<CacheBinding | null> {
  const placed = await db.select({ id: sandboxes.id, orgId: sandboxes.orgId }).from(sandboxes).where(and(
    eq(sandboxes.hostId, hostId), eq(sandboxes.internalIp, ip), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt),
  )).limit(2);
  if (placed.length !== 1) return null;
  const [vm] = await db.select().from(runnerVms).where(and(
    eq(runnerVms.sandboxId, placed[0]!.id), eq(runnerVms.orgId, placed[0]!.orgId), inArray(runnerVms.state, CACHE_STATES),
  )).limit(1);
  if (!vm) return null;

  // The job the runner took, recorded from GitHub's webhook: by the id the
  // controller saw, else by the runner's name (unique per VM). An org's runner
  // takes any of its repositories' jobs, so the job's repository, not the one
  // the VM was spawned for, is the one it caches for once the job is known.
  const [job] = await db.select({ id: runnerJobs.id, runId: runnerJobs.runId, repo: runnerJobs.repo, repoId: runnerJobs.repoId, headBranch: runnerJobs.headBranch, headSha: runnerJobs.headSha })
    .from(runnerJobs).where(and(
      eq(runnerJobs.orgId, vm.orgId),
      vm.jobId === null ? eq(runnerJobs.runnerName, vm.runnerName)
        : or(eq(runnerJobs.id, vm.jobId), eq(runnerJobs.runnerName, vm.runnerName)),
    ))
    .orderBy(vm.jobId === null ? desc(runnerJobs.createdAt) : sql`${runnerJobs.id} = ${vm.jobId} DESC`, desc(runnerJobs.createdAt))
    .limit(1);
  // The repository by GitHub's id the job (or VM) recorded: a name another
  // repository has taken since must not hand this VM that repository's cache.
  const repoName = job ? job.repo : vm.repo;
  const recordedId = job ? job.repoId : vm.repoId;
  const repoCols = { repoId: runnerRepos.repoId, ownerId: runnerRepos.ownerId, defaultBranch: runnerRepos.defaultBranch, ownerType: runnerRepos.ownerType, stickyDisk: runnerRepos.stickyDisk };
  const repoRow = (id: number | null, name: string) => db.select(repoCols).from(runnerRepos)
    .where(and(eq(runnerRepos.orgId, vm.orgId), id !== null ? eq(runnerRepos.repoId, id) : eq(runnerRepos.fullName, name))).limit(1);
  const [repo] = await repoRow(recordedId, repoName);
  if (!repo || repo.repoId === null || repo.ownerId === null) return null;
  // The scope the VM's runner registered with is its own repository's
  // (controller.ts runnerScope): an organization's unless the owner is a
  // user or the repository has a sticky disk. Not known: an organization's.
  const own = !job || (vm.repoId !== null ? vm.repoId === repo.repoId : vm.repo === repoName) ? repo : (await repoRow(vm.repoId, vm.repo))[0];
  const repoOnly = !!own && (own.stickyDisk || own.ownerType !== 'Organization');
  const [run] = job
    ? await db.select({ event: runnerRuns.event, headSha: runnerRuns.headSha, prNumber: runnerRuns.prNumber })
      .from(runnerRuns).where(and(eq(runnerRuns.orgId, vm.orgId), eq(runnerRuns.id, job.runId))).limit(1)
    : [];
  const event = run?.event ?? null;
  const ref = run?.prNumber != null && event?.startsWith('pull_request') ? `refs/pull/${run.prNumber}/merge`
    : job?.headBranch ? `refs/heads/${job.headBranch}` : null;
  return {
    sandboxId: vm.sandboxId, orgId: vm.orgId, repoId: repo.repoId, ownerId: repo.ownerId, repo: repoName, runnerName: vm.runnerName, repoOnly,
    // The write gate needs the event, which only the run carries.
    enriched: !!job && !!event,
    jobId: job?.id ?? null, runId: job?.runId ?? null, event,
    // Not recorded: every event allowed to write a shared scope runs on the
    // base repository's own refs (apps/runner-cache/src/scope.ts).
    headRepoId: null,
    sha: job?.headSha ?? run?.headSha ?? null, ref, defaultBranch: repo.defaultBranch ?? null,
    // By the repository the VM caches for now (its job's once known).
    eslintCache: eslintCacheMode({ repoId: repo.repoId, ownerId: repo.ownerId }),
  };
}
