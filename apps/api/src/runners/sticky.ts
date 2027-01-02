// Runners: sticky disks. A repository's runner VMs get a disk that persists
// between jobs (node_modules, build caches, Docker's data root): a volume per
// (org, repository, key), mounted at MOUNT_PATH before the VM boots.
//
// No job ever writes the disk itself. Each runner VM mounts its own fork of
// the disk's current version (a lease), so two jobs of one repository at once
// never share a writable copy, and neither can corrupt the version the next
// job starts from. Once the VM is gone and its fork is no longer mounted, the
// sweep (settleSticky) decides:
//
//   promote  the fork becomes the disk's next version when its job succeeded,
//            the job is of the disk's own repository, it ran code already on
//            the repository's default branch (a trusted event on that branch:
//            every job of the repository, the default branch's included,
//            starts from this disk), the VM shut the disk down cleanly (the image's
//            run-job.sh writes CLEAN_STOP at the disk's root once the job's
//            writes are flushed: a fork without a fresh one is a VM cut off
//            mid-write), and the current version does not outrank it
//            (replaceRefusal(), a compare-and-swap under the disk row's lock):
//            among the jobs of one commit the last to finish wins, whole,
//            unless its VM forked an older version before that commit's first
//            run started (an idle VM an earlier push left); a copy of another
//            commit replaces only an earlier run's version,
//            and never from an older fork than that version's, so an
//            overlapping older push or a VM that held an old fork never rolls
//            the disk back. Copies never merge, so a version is always
//            exactly what one successful job left.
//   discard  anything else: a failed or cancelled job, a job of another
//            repository, a pull request or other untrusted event, a job on
//            another branch or of a repository whose default branch is not
//            known, a copy the current version outranks.
//
// The replaced version is discarded too. Every volume a disk owns is one
// lease's, so the lease row is also how a volume is deleted: state
// `discarding`, retried until the volume layer confirms (a delete is refused
// while a mount still holds the volume).
//
// The volumes are ordinary volumes of the org (vol/service.ts): made with the
// type a new volume gets, forked the way the volume API forks, counted against
// the org's volume limits. Every lookup is by (org, id), so a lease can only
// ever name a volume of its own org, and a disk of one org is never mounted by
// another's VM.
//
// A disk is its repository's by GitHub's repository id: a rename keeps it
// (the disk takes the new name), and a new repository at an old one's name
// never mounts the old one's data, which is parked under another name
// instead. A disk from before ids is claimed by the repository of its name
// only when it was made after that repository's row; a repository whose id
// is not known yet never mounts a disk recorded for an id.
//
// Nothing about a sticky disk may fail a job: leaseFor answers null on any
// failure and the VM boots without a disk; the mount it returns is optional.
//
// The controller (runners/controller.ts) calls leaseFor before the sandbox
// create and puts `volumes` in the create body, bindLease once the sandbox
// exists, dropLease when the create failed for good, and settleSticky once a
// pass per org.

import { and, desc, eq, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { db } from '../db/client';
import type { AuthCtx } from '../auth';
import { runnerJobs, runnerRepos, runnerRuns, runnerStickyDisks, runnerStickyLeases, runnerVms } from './schema';
import { sameRepo } from './jobs';

/** Where a runner VM finds its sticky disk. Volumes refuse mounts under /var. */
export const MOUNT_PATH = '/mnt/sticky';
/**
 * The clean-stop marker, at the disk's root (MOUNT_PATH/.clean-stop in the
 * VM): run-job.sh writes it last, after the job and after flushing the disk.
 * Only a fork carrying one written after its lease began is promoted.
 */
export const CLEAN_STOP = '.clean-stop';
/** The one key a repository's runners use: the VM boots before it knows its job, so the disk is chosen by repository. */
export const DEFAULT_KEY = 'default';
/** Forks alive at once per org (leases forking or leased): each is a volume against the org's limits. */
export const MAX_OPEN_LEASES = 20;
/** A fork still being made, or a lease no VM ever ended, this long after it began is given up. */
export const LEASE_STALE_MS = 15 * 60_000;
/** Discards tried per org per sweep. */
const DISCARD_BATCH = 50;
/**
 * The `repo` of a named cache's disk and copies (runners/apiCaches.ts: runner
 * VMs made through POST /v1/sandboxes {runner}). Never a GitHub repository's
 * name (those are owner/name), so the GitHub sweep and views below leave them
 * alone; the promotion and discard rules here are shared.
 */
export const API_CACHE_REPO = '@api';

/**
 * Events whose jobs run code that is already on a ref of the repository
 * itself: the set apps/runner-cache/src/scope.ts (TRUSTED_WRITE_EVENTS) lets
 * write a cache scope the default branch reads. Everything else (a pull
 * request's code, issue_comment, workflow_run, pull_request_target handling
 * someone else's content) never writes the disk.
 */
const TRUSTED_EVENTS = new Set(['push', 'schedule', 'workflow_dispatch', 'merge_group', 'repository_dispatch', 'release']);

export type LeaseState = 'forking' | 'leased' | 'current' | 'discarding' | 'discarded';

/** The volume calls a sticky disk needs, each scoped to one org. runners/stickyVolumes.ts is the real one. */
export interface StickyVolumes {
  /** A new empty volume named `name`, made at `sizeGiB` (a size class) when given, else the volume layer's size for a new volume. */
  create(orgId: string, name: string, sizeGiB?: number): Promise<{ id: string }>;
  /** A new volume named `name` from the head of `sourceId`, which must be the org's; grown to at least `sizeGiB` when given. */
  fork(orgId: string, sourceId: string, name: string, sizeGiB?: number): Promise<{ id: string }>;
  /** Delete the org's volume (by id or name): 'gone' once it is (or never was), 'busy' while a mount still holds it. */
  remove(orgId: string, idOrName: string): Promise<'gone' | 'busy'>;
  /** Whether a mount still holds the org's volume (its VM's last writes not saved yet). */
  mounted(orgId: string, id: string): Promise<boolean>;
  /** The modification time (unix ms) of the file at `path` (from the volume's root) in the org's volume's latest version; null when there is none. */
  fileMtime(orgId: string, id: string, path: string): Promise<number | null>;
}

/** The volume name a lease's fork has, known before the fork exists so one that outlives its caller is still found. */
export const leaseVolumeName = (leaseId: string) => `runner-sticky-${leaseId.toLowerCase().replace(/^rsl_/, '')}`;

const now = () => new Date();

export async function setLease(id: string, orgId: string, set: Partial<typeof runnerStickyLeases.$inferInsert>, from?: LeaseState[]) {
  const rows = await db.update(runnerStickyLeases).set({ ...set, updatedAt: now() })
    .where(and(eq(runnerStickyLeases.id, id), eq(runnerStickyLeases.orgId, orgId), from ? inArray(runnerStickyLeases.state, from) : undefined))
    .returning({ id: runnerStickyLeases.id });
  return rows.length > 0;
}

export type Lease = {
  leaseId: string; volumeId: string; mountPath: string;
  /** For the sandbox create body: an optional mount, so a disk that cannot mount never fails the create. */
  volumes: Record<string, { volume: string; required: false }>;
};

/**
 * A fork of the repository's sticky disk for the runner VM `runnerName`, or
 * null when the repository is not enabled or the fork cannot be made now.
 * Whether it has a sticky disk is the caller's to know (the controller reads
 * the setting once per pass), not read again here. Never throws.
 */
export async function leaseFor(
  orgId: string, which: string | { fullName: string; repoId: number | null }, runnerName: string, vols: StickyVolumes, key = DEFAULT_KEY,
): Promise<Lease | null> {
  const want = typeof which === 'string' ? { fullName: which, repoId: null } : which;
  const repo = want.fullName;
  let leaseId: string | null = null;
  try {
    // The VM's repository: by GitHub's id when the VM row has one, else by name.
    const [r] = await db.select({ fullName: runnerRepos.fullName, repoId: runnerRepos.repoId, addedAt: runnerRepos.addedAt }).from(runnerRepos).where(and(
      eq(runnerRepos.orgId, orgId), want.repoId != null ? eq(runnerRepos.repoId, want.repoId) : eq(runnerRepos.fullName, want.fullName),
      eq(runnerRepos.enabled, true),
    )).limit(1);
    if (!r) return null;
    const [{ open }] = await db.select({ open: sql<number>`count(*)::int` }).from(runnerStickyLeases)
      .where(and(eq(runnerStickyLeases.orgId, orgId), inArray(runnerStickyLeases.state, ['forking', 'leased'])));
    if (Number(open) >= MAX_OPEN_LEASES) {
      console.warn(`[runners] sticky disk: ${repo} boots without one, the org has ${open} job copies open`);
      return null;
    }
    const disk = await diskFor(orgId, r, key);
    if (!disk) {
      console.warn(`[runners] sticky disk: ${repo} boots without one, its repository id is not known and the disk at its name is recorded for one`);
      return null;
    }
    leaseId = `rsl_${ulid()}`;
    await db.insert(runnerStickyLeases).values({
      id: leaseId, orgId, diskId: disk.id, repo: r.fullName, repoId: r.repoId, key, baseGeneration: disk.generation, runnerName, state: 'forking',
    });
    const name = leaseVolumeName(leaseId);
    const vol = disk.volumeId ? await vols.fork(orgId, disk.volumeId, name) : await vols.create(orgId, name);
    if (!await setLease(leaseId, orgId, { volumeId: vol.id, state: 'leased' }, ['forking'])) {
      // Given up on while the fork was being made (a sweep past LEASE_STALE_MS): it is the sweep's to delete.
      return null;
    }
    return { leaseId, volumeId: vol.id, mountPath: MOUNT_PATH, volumes: { [MOUNT_PATH]: { volume: vol.id, required: false } } };
  } catch (e: any) {
    console.warn(`[runners] sticky disk for ${repo}: ${e?.message ?? e}; the VM boots without one`);
    if (leaseId) await setLease(leaseId, orgId, { state: 'discarding', reason: `fork failed: ${String(e?.message ?? e).slice(0, 200)}` }, ['forking']).catch(() => {});
    return null;
  }
}

type Disk = typeof runnerStickyDisks.$inferSelect;
/** The name a disk that is not its name's repository's is moved to: unique, since the disk id is. */
const parkedName = (d: Disk) => `${d.repo}~${d.id.toLowerCase().replace(/^rsd_/, '')}`;

/**
 * The repository's disk of `key`, made when it has none, touched as used. By
 * GitHub's repository id: the disk follows a rename (taking the name), and a
 * disk at the name that is another repository's (another id, or one from
 * before ids made before this repository's row) is parked under another name,
 * never mounted. A repository with no id yet takes only a disk with no id;
 * null when its name's disk is recorded for one.
 */
async function diskFor(orgId: string, r: { fullName: string; repoId: number | null; addedAt: Date }, key: string): Promise<Disk | null> {
  return db.transaction(async (tx: any) => {
    const t = now();
    if (r.repoId === null) {
      const [d] = await tx.insert(runnerStickyDisks).values({ id: `rsd_${ulid()}`, orgId, repo: r.fullName, key })
        .onConflictDoUpdate({
          target: [runnerStickyDisks.orgId, runnerStickyDisks.repo, runnerStickyDisks.key], set: { lastUsedAt: t },
          setWhere: isNull(runnerStickyDisks.repoId),
        }).returning();
      return d ?? null;
    }
    let [mine]: Disk[] = await tx.select().from(runnerStickyDisks).where(and(
      eq(runnerStickyDisks.orgId, orgId), eq(runnerStickyDisks.repoId, r.repoId), eq(runnerStickyDisks.key, key))).limit(1).for('update');
    const [atName]: Disk[] = await tx.select().from(runnerStickyDisks).where(and(
      eq(runnerStickyDisks.orgId, orgId), eq(runnerStickyDisks.repo, r.fullName), eq(runnerStickyDisks.key, key))).limit(1).for('update');
    if (atName && atName.id !== mine?.id) {
      if (!mine && atName.repoId === null && atName.createdAt.getTime() >= r.addedAt.getTime()) {
        // A disk from before ids, made for this repository: it takes the id.
        [mine] = await tx.update(runnerStickyDisks).set({ repoId: r.repoId }).where(eq(runnerStickyDisks.id, atName.id)).returning();
      } else {
        await tx.update(runnerStickyDisks).set({ repo: parkedName(atName) }).where(eq(runnerStickyDisks.id, atName.id));
        console.warn(`[runners] sticky disk ${atName.id} at ${r.fullName} is not repository ${r.repoId}'s: parked as ${parkedName(atName)}`);
      }
    }
    if (mine) {
      const [d] = await tx.update(runnerStickyDisks).set({ lastUsedAt: t, repo: r.fullName }).where(eq(runnerStickyDisks.id, mine.id)).returning();
      return d;
    }
    const [d] = await tx.insert(runnerStickyDisks).values({ id: `rsd_${ulid()}`, orgId, repo: r.fullName, repoId: r.repoId, key }).returning();
    return d;
  });
}

/** The sandbox the lease's fork is mounted in. */
export async function bindLease(orgId: string, leaseId: string, sandboxId: string): Promise<void> {
  await setLease(leaseId, orgId, { sandboxId }, ['leased']);
}

/** The VM never got the fork (its create failed for good): delete it now rather than at the stale timeout. */
export async function dropLease(orgId: string, leaseId: string, reason: string): Promise<void> {
  await setLease(leaseId, orgId, { state: 'discarding', reason: reason.slice(0, 300) }, ['forking', 'leased']);
}

type JobFacts = {
  repo: string; repoId?: number | null; conclusion: string | null; completedAt: Date | null; event: string | null;
  /** The commit the job ran (runner_jobs, else its run) and when its run was created; for replaceRefusal(). */
  headSha?: string | null; runAt?: Date | null;
  /** The branch the job ran on (runner_jobs, else its run), and the repository's default branch (runner_repos). */
  headBranch: string | null; defaultBranch: string | null;
};

/** Whether the job is of the lease's repository: by GitHub's id when both know it, else by name. Pure. */
const sameRepository = (lease: { repo: string; repoId?: number | null }, job: JobFacts) =>
  lease.repoId != null && job.repoId != null ? Number(lease.repoId) === Number(job.repoId) : job.repo.toLowerCase() === lease.repo.toLowerCase();

/** Why a finished job's copy may not become the disk's next version, or null when it may. Pure. */
export function refusal(lease: { repo: string; repoId?: number | null }, job: JobFacts | null): string | null {
  if (!job) return 'no job ran on the VM';
  if (job.conclusion !== 'success') return `the job ended ${job.conclusion ?? 'without a conclusion'}`;
  if (!sameRepository(lease, job)) return `the VM ran a job of ${job.repo}, not ${lease.repo}`;
  // The disk is what the default branch's next build starts from: only code
  // already on the default branch writes it. A pull request (a fork's on a
  // public repository, anyone with push access's on a private one) or a push
  // to any other branch would otherwise plant the Docker data root and build
  // cache the default branch then builds and ships from.
  if (!job.event) return 'the job\'s event is unknown';
  if (!TRUSTED_EVENTS.has(job.event)) return `a job of event ${job.event} may not write the disk`;
  if (!job.defaultBranch) return 'the repository\'s default branch is not known';
  if (job.headBranch !== job.defaultBranch) return `a job on ${job.headBranch ?? 'an unknown branch'}, not the default branch ${job.defaultBranch}`;
  return null;
}

/** Whether a copy from a job that finished at `finishedAt` may replace a version committed by a job that finished at `committedAt`. Pure. */
export const newerThan = (finishedAt: Date | null, committedAt: Date | null) =>
  committedAt === null || (finishedAt !== null && finishedAt.getTime() >= committedAt.getTime());

/** What the promotion rule compares, of a copy and of the disk's current version. */
export type Candidate = {
  /** The version the copy was forked from. */
  base: number;
  /** When its job finished. */
  finishedAt: Date | null;
  /** The commit its job ran, and when its run started (runner_runs.created_at: run_started_at, else created_at); null when not known. */
  sha: string | null; runAt: Date | null;
  /** When the copy was forked (its lease's created_at); a copy's only. */
  forkedAt?: Date | null;
};

/**
 * Why a copy may not replace the disk's current version, or null when it may.
 * Pure; `version` is null for a disk with no version (or none whose job is
 * known). A copy is a whole disk and copies never merge, so the rule picks
 * which one is kept, and never one older than the version:
 *
 *  - Of the same commit (the several jobs of one push all fork the disk):
 *    the one that finished last, whole. That is the push's slowest job, in
 *    this repository the image build, whose BuildKit state is the copy worth
 *    keeping. Its jobs may fork different versions (one of them promoted while
 *    others were starting), so a copy forked from an older version than the
 *    current one is still kept when it was forked once this commit's first
 *    run had started: it then holds this push's versions or the one before
 *    it. One forked before that (a VM an earlier push left idle, which then
 *    ran this push's job) can be any number of versions old, and is refused.
 *    Run times are GitHub's and fork times the database's: a skew between
 *    them can only refuse a copy, never keep an older one.
 *  - Of another commit: only one whose run started no earlier than the
 *    version's, and only a copy forked from no older a version than the
 *    current one was. An overlapping older push that finishes last, or a VM
 *    that held an old fork for a long time (a standby), never rolls the disk
 *    back.
 *  - Commit or push not known: the copy that finished last, forked from no
 *    older a version than the current one was.
 */
export function replaceRefusal(copy: Candidate, version: Candidate | null, committedAt: Date | null): string | null {
  if (!version) return newerThan(copy.finishedAt, committedAt) ? null : 'a job that finished later was kept';
  if (copy.sha && version.sha && copy.sha === version.sha) {
    if (copy.base < version.base) {
      const runs = [copy.runAt, version.runAt].filter((d): d is Date => d != null).map((d) => d.getTime());
      if (!copy.forkedAt || runs.length === 0 || copy.forkedAt.getTime() < Math.min(...runs)) {
        return `the copy is older than the disk's version: it was forked from generation ${copy.base} before this commit's first run started, the version from ${version.base}`;
      }
    }
    return newerThan(copy.finishedAt, committedAt) ? null : 'a job of the same commit that finished later was kept';
  }
  if (copy.base < version.base) {
    return `the copy is older than the disk's version: it was forked from generation ${copy.base}, the version from ${version.base}`;
  }
  if (copy.sha && version.sha && copy.runAt && version.runAt) {
    return copy.runAt.getTime() >= version.runAt.getTime() ? null
      : `the version is of a later run (${version.sha.slice(0, 12)}) than this copy's (${copy.sha.slice(0, 12)})`;
  }
  return newerThan(copy.finishedAt, committedAt) ? null : 'a job that finished later was kept';
}

/** Why the fork may not be promoted for want of a clean stop, or null when its VM stopped cleanly. Unreadable counts as not clean. */
export async function cleanStopRefusal(orgId: string, lease: { createdAt: Date; volumeId: string | null }, vols: StickyVolumes): Promise<string | null> {
  if (!lease.volumeId) return 'the copy is gone';
  try {
    const at = await vols.fileMtime(orgId, lease.volumeId, CLEAN_STOP);
    if (at === null) return `the VM did not stop cleanly (no ${MOUNT_PATH}/${CLEAN_STOP})`;
    // One the version it forked from carried is not this VM's.
    if (at < lease.createdAt.getTime()) return `the VM did not stop cleanly (${MOUNT_PATH}/${CLEAN_STOP} predates the copy)`;
    return null;
  } catch (e: any) {
    return `the clean-stop marker could not be read: ${String(e?.message ?? e).slice(0, 200)}`;
  }
}

/**
 * Make the lease's fork the disk's current version, unless the current one
 * outranks it (replaceRefusal()). The replaced version is discarded. A
 * compare-and-swap under the disk row's lock: concurrent sweeps promote one
 * disk one copy at a time, each against the version the last one left.
 */
export async function promote(orgId: string, leaseId: string, diskId: string, copy: Omit<Candidate, 'base'>): Promise<string | null> {
  return db.transaction(async (tx: any) => {
    const [disk] = await tx.select().from(runnerStickyDisks)
      .where(and(eq(runnerStickyDisks.id, diskId), eq(runnerStickyDisks.orgId, orgId))).limit(1).for('update');
    if (!disk) return 'the disk was deleted';
    const [lease] = await tx.select().from(runnerStickyLeases)
      .where(and(eq(runnerStickyLeases.id, leaseId), eq(runnerStickyLeases.orgId, orgId), eq(runnerStickyLeases.state, 'leased'))).limit(1).for('update');
    if (!lease?.volumeId) return 'the copy is gone';
    // The current version: its lease (what it was forked from) and its job.
    const [cur] = await tx.select({
      base: runnerStickyLeases.baseGeneration,
      sha: sql<string | null>`COALESCE(${runnerJobs.headSha}, ${runnerRuns.headSha})`, runAt: runnerRuns.createdAt,
    }).from(runnerStickyLeases)
      .leftJoin(runnerJobs, and(eq(runnerJobs.orgId, runnerStickyLeases.orgId), eq(runnerJobs.id, runnerStickyLeases.jobId)))
      .leftJoin(runnerRuns, and(eq(runnerRuns.orgId, runnerJobs.orgId), eq(runnerRuns.id, runnerJobs.runId)))
      .where(and(eq(runnerStickyLeases.orgId, orgId), eq(runnerStickyLeases.diskId, diskId), eq(runnerStickyLeases.state, 'current')))
      .limit(1).for('update', { of: runnerStickyLeases });
    const version: Candidate | null = cur ? { base: cur.base, finishedAt: disk.committedAt, sha: cur.sha ?? null, runAt: cur.runAt ?? null } : null;
    const why = replaceRefusal({ ...copy, base: lease.baseGeneration, forkedAt: lease.createdAt }, version, disk.committedAt);
    if (why) return why;
    const finishedAt = copy.finishedAt;
    const t = now();
    await tx.update(runnerStickyLeases).set({ state: 'discarding', reason: `replaced by ${leaseId}`, updatedAt: t })
      .where(and(eq(runnerStickyLeases.orgId, orgId), eq(runnerStickyLeases.diskId, diskId), eq(runnerStickyLeases.state, 'current')));
    await tx.update(runnerStickyLeases).set({ state: 'current', reason: null, updatedAt: t }).where(eq(runnerStickyLeases.id, leaseId));
    await tx.update(runnerStickyDisks).set({ volumeId: lease.volumeId, generation: disk.generation + 1, committedAt: finishedAt ?? t })
      .where(eq(runnerStickyDisks.id, diskId));
    return null;
  });
}

/**
 * One org's sweep: decide every lease whose VM is gone, give up stale ones,
 * and delete what is discarding. Each step is safe to repeat.
 */
export async function settleSticky(orgId: string, vols: StickyVolumes, at = Date.now()): Promise<{ promoted: number; discarded: number }> {
  let promoted = 0, discarded = 0;
  const stale = new Date(at - LEASE_STALE_MS);
  // A fork never finished (its caller died): whatever landed is deleted by name.
  await db.update(runnerStickyLeases).set({ state: 'discarding', reason: 'the fork never finished', updatedAt: now() })
    .where(and(eq(runnerStickyLeases.orgId, orgId), eq(runnerStickyLeases.state, 'forking'), lt(runnerStickyLeases.createdAt, stale)));

  const open = await db.select({ lease: runnerStickyLeases, vm: { state: runnerVms.state, jobId: runnerVms.jobId } })
    .from(runnerStickyLeases)
    .leftJoin(runnerVms, and(eq(runnerVms.orgId, runnerStickyLeases.orgId), eq(runnerVms.runnerName, runnerStickyLeases.runnerName)))
    .where(and(eq(runnerStickyLeases.orgId, orgId), eq(runnerStickyLeases.state, 'leased'), ne(runnerStickyLeases.repo, API_CACHE_REPO)));
  for (const { lease, vm } of open) {
    if (!vm) {
      if (lease.createdAt < stale) await setLease(lease.id, orgId, { state: 'discarding', reason: 'no runner VM has this copy' }, ['leased']);
      continue;
    }
    if (vm.state !== 'done' && vm.state !== 'failed') continue;
    // Its VM is deleted; the mount may still be saving its last writes.
    if (lease.volumeId && await vols.mounted(orgId, lease.volumeId)) continue;
    let job: JobFacts | null = null;
    if (vm.jobId !== null) {
      const [j] = await db.select({
        repo: runnerJobs.repo, repoId: sql<number | null>`COALESCE(${runnerJobs.repoId}, ${runnerRepos.repoId})`.mapWith(Number),
        conclusion: runnerJobs.conclusion, completedAt: runnerJobs.completedAt,
        event: runnerRuns.event,
        headSha: sql<string | null>`COALESCE(${runnerJobs.headSha}, ${runnerRuns.headSha})`, runAt: runnerRuns.createdAt,
        headBranch: sql<string | null>`COALESCE(${runnerJobs.headBranch}, ${runnerRuns.headBranch})`,
        defaultBranch: runnerRepos.defaultBranch,
      }).from(runnerJobs)
        .leftJoin(runnerRuns, and(eq(runnerRuns.orgId, runnerJobs.orgId), eq(runnerRuns.id, runnerJobs.runId)))
        .leftJoin(runnerRepos, and(eq(runnerRepos.orgId, runnerJobs.orgId), sameRepo(runnerJobs)))
        .where(and(eq(runnerJobs.orgId, orgId), eq(runnerJobs.id, vm.jobId))).limit(1);
      job = j ?? null;
    }
    await setLease(lease.id, orgId, { jobId: vm.jobId, conclusion: job?.conclusion ?? null }, ['leased']);
    let why = refusal(lease, job);
    if (!why && !lease.diskId) why = 'the disk was deleted';
    if (!why) why = await cleanStopRefusal(orgId, lease, vols);
    if (!why) why = await promote(orgId, lease.id, lease.diskId!, { finishedAt: job!.completedAt, sha: job!.headSha ?? null, runAt: job!.runAt ?? null });
    if (why) await setLease(lease.id, orgId, { state: 'discarding', reason: why }, ['leased']);
    else promoted++;
  }
  return { promoted, discarded: await drainDiscards(orgId, vols) };
}

/** Delete what the org's copies hold that is discarding (a sticky disk's or a named cache's): up to DISCARD_BATCH, oldest first. */
export async function drainDiscards(orgId: string, vols: StickyVolumes): Promise<number> {
  let discarded = 0;
  const trash = await db.select().from(runnerStickyLeases)
    .where(and(eq(runnerStickyLeases.orgId, orgId), eq(runnerStickyLeases.state, 'discarding')))
    .orderBy(runnerStickyLeases.updatedAt).limit(DISCARD_BATCH);
  for (const l of trash) {
    try {
      const r = await vols.remove(orgId, l.volumeId ?? leaseVolumeName(l.id));
      if (r === 'gone') { await setLease(l.id, orgId, { state: 'discarded' }, ['discarding']); discarded++; }
      else await setLease(l.id, orgId, { attempts: l.attempts + 1 }, ['discarding']);
    } catch (e: any) {
      await setLease(l.id, orgId, { attempts: l.attempts + 1 }, ['discarding']).catch(() => {});
      console.warn(`[runners] sticky copy ${l.id}: delete failed: ${e?.message ?? e}`);
    }
  }
  return discarded;
}

// ── what the dashboard reads and does ─────────────────────────────────────

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** The org's sticky disks and its most recent job copies. */
export async function stickyView(auth: AuthCtx) {
  const [disks, leases] = await Promise.all([
    db.select().from(runnerStickyDisks).where(and(eq(runnerStickyDisks.orgId, auth.orgId), ne(runnerStickyDisks.repo, API_CACHE_REPO)))
      .orderBy(desc(runnerStickyDisks.lastUsedAt)),
    db.select().from(runnerStickyLeases).where(and(eq(runnerStickyLeases.orgId, auth.orgId), ne(runnerStickyLeases.repo, API_CACHE_REPO)))
      .orderBy(desc(runnerStickyLeases.createdAt)).limit(50),
  ]);
  return {
    mount_path: MOUNT_PATH,
    disks: disks.map((d) => ({
      id: d.id, repo: d.repo, key: d.key, volume_id: d.volumeId, generation: d.generation,
      committed_at: iso(d.committedAt), last_used_at: d.lastUsedAt.toISOString(), created_at: d.createdAt.toISOString(),
    })),
    copies: leases.map((l) => ({
      id: l.id, disk_id: l.diskId, repo: l.repo, key: l.key, volume_id: l.volumeId, runner_name: l.runnerName, sandbox_id: l.sandboxId,
      job_id: l.jobId, conclusion: l.conclusion, state: l.state, reason: l.reason, base_generation: l.baseGeneration,
      created_at: l.createdAt.toISOString(), updated_at: l.updatedAt.toISOString(),
    })),
  };
}

/**
 * Delete one of the org's sticky disks: the next job starts cold. Its current
 * version is discarded by the sweep; copies still mounted are discarded when
 * their VM ends (their disk is gone). False when the org has no such disk.
 * A named API cache is a disk too, but not one stickyView lists: only
 * `namedCache` (apiCaches.ts deleteCache) deletes it, and it deletes no other.
 */
export async function deleteDisk(orgId: string, diskId: string, { namedCache = false } = {}): Promise<boolean> {
  return db.transaction(async (tx: any) => {
    const [d] = await tx.select({ id: runnerStickyDisks.id }).from(runnerStickyDisks)
      .where(and(eq(runnerStickyDisks.id, diskId), eq(runnerStickyDisks.orgId, orgId),
        (namedCache ? eq : ne)(runnerStickyDisks.repo, API_CACHE_REPO))).limit(1).for('update');
    if (!d) return false;
    await tx.update(runnerStickyLeases).set({ state: 'discarding', reason: 'the disk was deleted', updatedAt: now() })
      .where(and(eq(runnerStickyLeases.orgId, orgId), eq(runnerStickyLeases.diskId, diskId), eq(runnerStickyLeases.state, 'current')));
    await tx.delete(runnerStickyDisks).where(and(eq(runnerStickyDisks.id, diskId), eq(runnerStickyDisks.orgId, orgId)));
    return true;
  });
}
