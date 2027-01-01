// Runners: the safety poll. The webhook is how a job's moves arrive; this is
// what catches the ones that never did. Once a SAFETY_POLL_MS, on the region
// leader (runners/controller.ts), it reads GitHub for every job we still hold
// queued or in progress that no delivery has touched for POLL_AFTER_MS:
//
//   - grouped by run, one read of the run's jobs (every page: a matrix of more
//     than 100 jobs spans pages) records each job as GitHub reports it now
//     (runners/jobs.ts recordJob, via 'poll'): a missed in_progress binds its
//     VM, a missed completed (or a cancel) frees one. A job of the run we
//     never heard of, asking for a runner label, is recorded too while its
//     repository is enabled: a missed queued gets its runner.
//   - a job we hold that the run's latest attempt no longer lists is read on
//     its own.
//   - a ghost: a job GitHub still reads as queued that will never run, because
//     GitHub says its run completed or it has waited past GitHub's 24-hour queue
//     limit, is closed here as cancelled, so it stops counting as demand. A
//     job past the limit is closed without asking GitHub; a run's status is
//     read only for a job queued GHOST_CHECK_AFTER_MS or more, once per run.
//
// Rate-limit aware: every call made as an installation notes what GitHub says
// is left of its hour (runners/github.ts rateLow), and the poll leaves an
// installation alone while fewer than RATE_RESERVE calls remain, so it never
// spends the calls a job needs now (registering and removing runners). A 403
// or 429 rests the installation for a minute. At most RUNS_PER_POLL runs are
// read per poll, the ones read longest ago first.

import { and, asc, eq, inArray, lt } from 'drizzle-orm';
import { db } from '../db/client';
import { runnersOn } from '../config';
import { GitHubError } from '../github/client';
import { installationJob, installationRun, rateExhausted, rateLow, runJobs } from './github';
import { recordJob, runnerLabelOf, sameRepo, wakesController, type GhJob } from './jobs';
import { runnerInstallations, runnerJobs, runnerRepos } from './schema';
import { wakeRunners } from './wake';

/** How often the leader polls. */
export const SAFETY_POLL_MS = 60_000;
/** A job row a delivery touched more recently than this is left to the webhook. */
export const POLL_AFTER_MS = 30_000;
/** GitHub cancels a job no runner picks up within this; one older never runs. */
export const GH_QUEUE_LIMIT_MS = 24 * 60 * 60_000;
/** Only a job queued at least this long has its run's status read: a fresh one is almost always a real wait. */
export const GHOST_CHECK_AFTER_MS = 10 * 60_000;
/** A run the ghost check read as not completed is not read again for this long. */
const RUN_STATUS_TTL_MS = 5 * 60_000;
/** Calls left in an installation's hour below which the poll leaves it alone. */
export const RATE_RESERVE = 500;
/** Runs read per poll, every installation together. */
export const RUNS_PER_POLL = 200;
/** Job rows looked at per poll. */
const ROWS_PER_POLL = 5_000;
/** Jobs of one run read on their own (held here, not in the run's latest attempt) per poll. */
const SINGLE_READS_PER_RUN = 20;

/** When each run was read as not completed. A completed one is not kept: it may be re-run. */
const runWaiting = new Map<string, number>();
/** When each run was last read, so a poll that cannot read them all reads the others next. */
const lastPolled = new Map<string, number>();

export type PollSummary = { runs: number; recorded: number; closed: number; skipped: number; errors: number };

type Row = {
  orgId: string; id: number; runId: number; repo: string; repoId: number | null; name: string; label: string; status: string;
  createdAt: Date; installationId: number | null; enabled: boolean | null; suspendedAt: Date | null;
};

/** Forget the poll's in-process memory, as a fresh process would. */
export function resetSafetyPoll(): void { runWaiting.clear(); lastPolled.clear(); }

/** One poll. `leading` is checked before each run is read: a process that lost the lead stops. */
export async function safetyPoll(now = Date.now(), leading: () => boolean = () => true): Promise<PollSummary> {
  const sum: PollSummary = { runs: 0, recorded: 0, closed: 0, skipped: 0, errors: 0 };
  const rows: Row[] = await db.select({
    orgId: runnerJobs.orgId, id: runnerJobs.id, runId: runnerJobs.runId, repo: runnerJobs.repo, repoId: runnerJobs.repoId, name: runnerJobs.name,
    label: runnerJobs.label, status: runnerJobs.status, createdAt: runnerJobs.createdAt,
    installationId: runnerRepos.installationId, enabled: runnerRepos.enabled, suspendedAt: runnerInstallations.suspendedAt,
  }).from(runnerJobs)
    .leftJoin(runnerRepos, and(eq(runnerRepos.orgId, runnerJobs.orgId), sameRepo(runnerJobs)))
    .leftJoin(runnerInstallations, eq(runnerInstallations.installationId, runnerRepos.installationId))
    .where(and(inArray(runnerJobs.status, ['queued', 'in_progress']), lt(runnerJobs.updatedAt, new Date(now - POLL_AFTER_MS))))
    .orderBy(asc(runnerJobs.updatedAt)).limit(ROWS_PER_POLL);

  // Past GitHub's queue limit: it never runs, whatever GitHub's job API still says.
  const runs = new Map<string, Row[]>();
  for (const r of rows) {
    if (now - r.createdAt.getTime() > GH_QUEUE_LIMIT_MS) {
      if (await close(r, ghRowOf(r), 'queue limit', sum)) continue;
    }
    const k = runKey(r.orgId, r.repo, r.runId);
    runs.set(k, [...(runs.get(k) ?? []), r]);
  }

  const order = [...runs.entries()]
    .filter(([, rs]) => rs[0]!.installationId !== null && !rs[0]!.suspendedAt)
    .sort(([a], [b]) => (lastPolled.get(a) ?? 0) - (lastPolled.get(b) ?? 0))
    .slice(0, RUNS_PER_POLL);
  for (const [k, held] of order) {
    if (!leading()) break;
    const inst = held[0]!.installationId!;
    if (rateLow(inst, RATE_RESERVE, now)) { sum.skipped++; continue; }
    lastPolled.set(k, now);
    sum.runs++;
    try { await pollRun(inst, held, now, sum); }
    catch (e) { failed(e, inst, held[0]!.repo, held[0]!.runId, now, sum); }
  }
  for (const [k, at] of lastPolled) if (now - at > 10 * SAFETY_POLL_MS) lastPolled.delete(k);
  for (const [k, at] of runWaiting) if (now - at > RUN_STATUS_TTL_MS) runWaiting.delete(k);
  return sum;
}

const runKey = (orgId: string, repo: string, runId: number) => `${orgId}|${repo}|${runId}`;

/** One run: its jobs as GitHub reports them now, recorded; ghosts closed. */
async function pollRun(inst: number, held: Row[], now: number, sum: PollSummary): Promise<void> {
  const { orgId, repo, repoId, runId } = held[0]!;
  const mayAdmit = held[0]!.enabled === true && runnersOn();
  const ours = new Map(held.map((r) => [r.id, r]));
  const listed = new Set<number>();
  let over: boolean | null = null;                         // the run is completed: asked at most once, whatever comes back
  const seen = async (j: GhJob, row: Row | undefined) => {
    if (!runnerLabelOf(j.labels ?? [])) return;
    if (!row && !mayAdmit) return;
    const created = Date.parse(j.created_at ?? '') || row?.createdAt.getTime() || now;
    if (j.status === 'queued') {
      const ghost = now - created > GH_QUEUE_LIMIT_MS ? 'queue limit'
        : now - created >= GHOST_CHECK_AFTER_MS && (over ??= await runCompleted(inst, orgId, repo, runId, now, sum)) ? 'run completed' : null;
      if (ghost) { await close(row ?? { orgId, repo, repoId } as Row, j, ghost, sum); return; }
    }
    if (await record(orgId, repo, j, repoId)) sum.recorded++;
  };
  for (const j of await runJobs(inst, repo, runId)) {
    listed.add(j.id);
    await seen(j, ours.get(j.id));
  }
  // Held here but not in the run's latest attempt (a re-run replaced it): read on its own.
  let reads = 0;
  for (const r of held) {
    if (listed.has(r.id) || reads++ >= SINGLE_READS_PER_RUN) continue;
    if (rateLow(inst, 1, now)) break;                      // GitHub asked for a pause while the run was read
    let j: GhJob;
    try { j = await installationJob(inst, repo, r.id); }
    catch (e) {
      if (e instanceof GitHubError && e.status === 404) { await close(r, ghRowOf(r), 'gone at GitHub', sum); continue; }
      throw e;
    }
    await seen(j, r);
  }
}

/**
 * Whether GitHub says the run has completed. Our own row of the run is not asked: after a re-run it holds the
 * attempt before until a delivery moves it. A read that fails, for any reason, is reported and is no yes.
 */
async function runCompleted(inst: number, orgId: string, repo: string, runId: number, now: number, sum: PollSummary): Promise<boolean> {
  const k = runKey(orgId, repo, runId);
  if (now - (runWaiting.get(k) ?? 0) <= RUN_STATUS_TTL_MS) return false;
  try {
    if ((await installationRun(inst, repo, runId)).status === 'completed') return true;
    runWaiting.set(k, now);
  } catch (e) { failed(e, inst, repo, runId, now, sum); }
  return false;
}

/** Count and log a run GitHub could not be read about; a 403 or 429 rests its installation. */
function failed(e: unknown, inst: number, repo: string, runId: number, now: number, sum: PollSummary): void {
  if (e instanceof GitHubError && (e.status === 429 || e.status === 403)) rateExhausted(inst, now);
  sum.errors++;
  console.warn(`[runners] safety poll of ${repo} run ${runId}: ${(e as Error)?.message ?? e}`);
}

/** A held row as a GitHub job, for a close that asks GitHub nothing. */
const ghRowOf = (r: Row): GhJob => ({
  id: r.id, run_id: r.runId, name: r.name, status: r.status, conclusion: null, labels: [r.label], created_at: r.createdAt.toISOString(),
});

/** Close a job GitHub will never run: completed, cancelled. True when it is (it was ours to close). */
async function close(r: Pick<Row, 'orgId' | 'repo' | 'repoId'>, j: GhJob, why: string, sum: PollSummary): Promise<boolean> {
  const done: GhJob = { ...j, status: 'completed', conclusion: 'cancelled', completed_at: j.completed_at ?? new Date().toISOString() };
  if (!await record(r.orgId, r.repo, done, r.repoId)) return false;
  sum.closed++;
  console.log(`[runners] ghost job ${j.id} of ${r.repo} (run ${j.run_id}) closed: ${why}`);
  return true;
}

/** Record one job as the poll saw it, and wake the controller as the webhook would. True when it moved. */
async function record(orgId: string, repo: string, j: GhJob, repoId: number | null): Promise<boolean> {
  const change = await db.transaction((tx) => recordJob(tx, { orgId, fullName: repo, repoId }, j, 'poll'));
  if (!change || !wakesController(change)) return false;
  wakeRunners({ orgId, repo, label: change.label, jobId: change.id, status: change.status });
  return true;
}
