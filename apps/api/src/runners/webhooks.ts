// Runners: what the runner GitHub App's webhook deliveries change. The HTTP
// shell (signature, body, status codes) is api/runnersWebhook.ts.
//
//   workflow_job               a job that asked for a runner label: recorded
//                              (runners/jobs.ts); queued, started or finished,
//                              the controller is woken
//   workflow_run               a run: recorded
//   installation               created / deleted / suspend / unsuspend
//   installation_repositories  repositories added / removed
//   repository                 renamed / transferred / deleted
//   installation_target        renamed: the account's new login (an
//                              organization's runners register under it)
//
// Only installations an org has linked count: news of any other changes
// nothing (linking reads the installation from GitHub itself).
//
// Admission (admitted): a job or run already recorded is followed to
// its end, under the repository its row names, whatever that repository's
// switch now says; switching a repository off admits no new ones. A new one
// is admitted when its repository is enabled, or, for a job, when it ran on
// one of the org's runner VMs (an organization's runner takes any of its
// repositories' jobs). With runners.enabled off, every repository counts as
// switched off: jobs already recorded still close in history (their VMs
// finish them), no new job is recorded, and nothing is woken. A new job of a
// public repository from a fork's pull request is refused (recorded as a
// refusal, not as a job: runners/abuse.ts); a delivery naming one of the
// org's runners as the refused job's runner stops that VM.
//
// GitHub signs the body, not the headers: X-GitHub-Event and X-GitHub-Delivery
// are whatever the sender says. So a payload must be the event its header
// names (PAYLOAD_OF: a repository.deleted body resent as installation.deleted
// would unlink the installation), and a delivery is deduplicated on the
// SHA-256 of its signed body (the HTTP route passes it; a caller that does
// not, on X-GitHub-Delivery): GitHub's redelivery of a delivery is the same
// body, and a captured body resent under a new delivery id is a duplicate
// too. The receipt is written in the same transaction as the delivery's
// changes, so a redelivery of one that was applied is dropped, and one that
// failed (rolled back, receipt and all) runs again when redelivered. A
// delivery that changes nothing leaves no receipt.

import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { runnersOn } from '../config';
import { db } from '../db/client';
import type { DbTx } from '../db/global';
import type { GhRepo } from './github';
import { recordJob, wakesController, recordRun, runnerLabelOf, type GhJob, type GhRun, type RepoRef } from './jobs';
import { runnerJobs, runnerRepos, runnerRuns, runnerVms, runnerWebhookDeliveries } from './schema';
import {
  accountRenamed, linkedInstallation, repoDeleted, repoRenamed, reposGranted, reposUngranted, suspendInstallation, unlinkInstallation,
  unsuspendInstallation, type LinkedInstallation,
} from './service';
import { wakeRunners } from './wake';
import { forkRefusal, recordRefusal, runViaCache, stopRefusedJobRunner } from './abuse';
import { ensureRun } from './runs';
import { observeJobDelivery } from './ops/metrics';
import { jobCompleted } from './tests/service';
import { span, traceIdOf } from './trace';

/** bodySha256: the hex SHA-256 of the signed body, the receipt's key when given. receivedAt: when the request arrived (ms), for the start trace. */
export type Delivery = { id: string | null; event: string; payload: any; bodySha256?: string | null; receivedAt?: number };
export type Outcome =
  | { ok: true; duplicate: true }
  | { ok: true; ignored: string }
  | { ok: true; event: string; action: string | null; job?: number; status?: string };

const ignored = (why: string): Outcome => ({ ok: true, ignored: why });
const EVENTS = new Set(['workflow_job', 'workflow_run', 'installation', 'installation_repositories', 'repository', 'installation_target']);

const isObj = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
/**
 * Whether a payload is one of the event its (unsigned) header names, by what
 * only that event's payload carries among the events this App gets.
 */
const PAYLOAD_OF: Record<string, (p: any) => boolean> = {
  workflow_job: (p) => isObj(p.workflow_job) && !isObj(p.workflow_run),
  workflow_run: (p) => isObj(p.workflow_run) && !isObj(p.workflow_job),
  // Only installation events carry the whole installation, with its account
  // (every other event's is { id, node_id }); installation_repositories' also
  // lists the repositories added and removed.
  installation: (p) => isObj(p.installation?.account) && !Array.isArray(p.repositories_added),
  installation_repositories: (p) => Array.isArray(p.repositories_added) && Array.isArray(p.repositories_removed),
  installation_target: (p) => isObj(p.account) && typeof p.target_type === 'string',
  repository: (p) => isObj(p.repository) && !isObj(p.workflow_job) && !isObj(p.workflow_run),
};

/** Apply one verified delivery. Throws only on a database failure, with nothing applied. */
export async function handleDelivery(d: Delivery): Promise<Outcome> {
  const p = d.payload;
  if (!EVENTS.has(d.event)) return ignored(d.event || 'no event');
  if (!p || typeof p !== 'object') return ignored('no payload');
  if (!PAYLOAD_OF[d.event]!(p)) return ignored(`payload does not match the ${d.event} event`);
  const action: string | null = typeof p.action === 'string' ? p.action : null;
  const instId = p.installation?.id;
  if (typeof instId !== 'number') return ignored('no installation');
  // A cheap refusal first: every job of every repository the App can see
  // arrives here, and most ask for GitHub's own runners.
  if (d.event === 'workflow_job' && !validJob(p.workflow_job)) return ignored('not a runner job');

  const inst = await linkedInstallation(instId);
  if (!inst) return ignored('installation not linked');
  const done = (extra: Partial<Outcome> = {}): Outcome => ({ ok: true, event: d.event, action, ...extra } as Outcome);

  switch (d.event) {
    case 'workflow_job': {
      const j = p.workflow_job as GhJob;
      const known = await recorded(runnerJobs, inst, j.id);
      const on = runnersOn();
      const fresh = known || !on ? null : await enabledRepo(inst, p.repository);
      const repo = known ?? fresh ?? (on ? await ranOnOurRunner(inst, p.repository, j) : null);
      if (!repo) return ignored(on ? 'repository not enabled' : 'runners are switched off');
      // A job first seen through its enabled repository passes the abuse checks
      // (runners/abuse.ts) before it is recorded. One admitted because it ran on
      // our runner already ran: refusing it would only leave that VM unbound.
      const refusal = !fresh ? null : await forkRefusal(repo.orgId, inst.installationId, repo.fullName, p.repository, j.run_id);
      if (refusal) {
        const label = runnerLabelOf(j.labels)!;
        const r = await once(d, inst, { action, jobId: j.id }, async (tx) => {
          await recordRefusal(tx, repo.orgId, repo.fullName, label, j.id, refusal, withPayloadId(repo, p.repository).repoId ?? null);
          // One of the org's idle runners took it anyway: that VM goes.
          return typeof j.runner_name === 'string' && j.runner_name !== ''
            && stopRefusedJobRunner(tx, repo.orgId, j.runner_name, j.id, refusal);
        });
        if (r === DUPLICATE) return { ok: true, duplicate: true };
        if (r) wakeRunners({ orgId: repo.orgId, repo: repo.fullName, label, jobId: j.id, status: j.status });
        return ignored(r ? 'refused: fork pull request; the runner that took it is stopped' : 'refused: fork pull request');
      }
      const change = await once(d, inst, { action, jobId: j.id }, async (tx) => {
        await rememberRepoIds(tx, repo, p.repository);
        return recordJob(tx, withPayloadId(repo, p.repository), j, 'webhook');
      });
      if (change === DUPLICATE) return { ok: true, duplicate: true };
      if (!change) return ignored('not a runner job');
      if (wakesController(change)) wakeRunners({ orgId: repo.orgId, repo: repo.fullName, label: change.label, jobId: change.id, status: change.status });
      traceDelivery(repo.orgId, j, change.status, d.receivedAt);
      observeJobDelivery(action, j, change);
      // A run whose workflow_run delivery has not come (or never will): read it from GitHub once, in the background.
      void ensureRun((id) => runViaCache(inst.installationId, repo.fullName, id) as Promise<GhRun>, repo, j.run_id).catch(() => {});
      if (change.status === 'completed' && change.prev !== 'completed' && j.runner_name) void jobCompleted(repo.orgId, j.runner_name, j.id);
      return done({ job: change.id, status: change.status });
    }
    case 'workflow_run': {
      const run = p.workflow_run as GhRun | undefined;
      if (typeof run?.id !== 'number') return ignored('malformed workflow_run');
      const repo = await admitted(runnerRuns, inst, run.id, p.repository);
      if (!repo) return ignored(runnersOn() ? 'repository not enabled' : 'runners are switched off');
      const r = await once(d, inst, { action }, (tx) => recordRun(tx, withPayloadId(repo, p.repository), run));
      return r === DUPLICATE ? { ok: true, duplicate: true } : done();
    }
    case 'installation':
    case 'installation_repositories':
    case 'installation_target':
    case 'repository': {
      const apply = lifecycle(d.event, action, p);
      if (!apply) return ignored(`${d.event}.${action ?? ''}`);
      const r = await once(d, inst, { action }, (tx) => apply(tx, inst));
      return r === DUPLICATE ? { ok: true, duplicate: true } : done();
    }
  }
  return ignored(d.event);
}

/**
 * The job's start trace (runners/trace.ts): its delivery's arrival and
 * GitHub's own times, by the status it moved to. Buffered: no round trip.
 */
function traceDelivery(orgId: string, j: GhJob, status: string, receivedAt = Date.now()): void {
  const t = traceIdOf(j.id), o = { orgId };
  const gh = { orgId, source: 'github' as const };
  if (status === 'queued') {
    span(t, 'webhook.received', receivedAt, o);
    span(t, 'job.recorded', Date.now(), o);
    span(t, 'github.queued', j.created_at, gh);
  } else if (status === 'in_progress') {
    span(t, 'webhook.in_progress.received', receivedAt, { ...o, attrs: { runner: j.runner_name ?? null } });
    span(t, 'github.started', j.started_at, gh);
  } else if (status === 'completed') {
    // GitHub's first step is its own "Set up job"; the job's first is the one after it.
    const steps = ((j as { steps?: Array<{ name?: string; number?: number; started_at?: string | null }> }).steps ?? [])
      .filter((x) => x?.started_at).sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
    span(t, 'github.setup', steps[0]?.started_at, gh);
    span(t, 'github.first_step', steps.find((x) => x.name !== 'Set up job' && x !== steps[0])?.started_at, gh);
    span(t, 'github.completed', j.completed_at, gh);
  }
}

const validJob = (j: any): j is GhJob =>
  typeof j?.id === 'number' && typeof j.run_id === 'number' && typeof j.name === 'string' && typeof j.status === 'string'
  && Array.isArray(j.labels) && runnerLabelOf(j.labels.filter((l: unknown) => typeof l === 'string')) !== null;

const validRepos = (rs: any): GhRepo[] =>
  Array.isArray(rs) ? rs.filter((r) => typeof r?.id === 'number' && typeof r.full_name === 'string') : [];

/** The installation-lifecycle change a delivery asks for, or null when it asks for none. */
function lifecycle(event: string, action: string | null, p: any): ((tx: DbTx, i: LinkedInstallation) => Promise<unknown>) | null {
  if (event === 'installation') {
    switch (action) {
      // A linked installation is created only by GitHub reusing an id: take in what it lists.
      case 'created': return (tx, i) => reposGranted(tx, i, validRepos(p.repositories), p.installation?.repository_selection);
      case 'deleted': return (tx, i) => unlinkInstallation(tx, i);
      case 'suspend': {
        const t = Date.parse(p.installation?.suspended_at ?? '');
        return (tx, i) => suspendInstallation(tx, i, Number.isFinite(t) ? new Date(t) : new Date());
      }
      case 'unsuspend': return (tx, i) => unsuspendInstallation(tx, i);
      default: return null;
    }
  }
  if (event === 'installation_repositories') {
    if (action !== 'added' && action !== 'removed') return null;
    return async (tx, i) => {
      await reposGranted(tx, i, validRepos(p.repositories_added), p.repository_selection);
      await reposUngranted(tx, i, validRepos(p.repositories_removed));
    };
  }
  if (event === 'installation_target') {
    const login = p.account?.login;
    const from = p.changes?.login?.from;
    if (action !== 'renamed' || typeof login !== 'string' || !login) return null;
    return (tx, i) => accountRenamed(tx, i, login, typeof from === 'string' ? from : null);
  }
  const [repo] = validRepos([p.repository]);
  if (!repo) return null;
  switch (action) {
    case 'renamed': {
      const from = p.changes?.repository?.name?.from;
      const owner = repo.full_name.split('/')[0];
      return (tx, i) => repoRenamed(tx, i, repo, typeof from === 'string' ? `${owner}/${from}` : null);
    }
    case 'transferred': {
      const o = p.changes?.owner?.from;
      const login = o?.organization?.login ?? o?.user?.login;
      const name = repo.full_name.split('/')[1];
      return (tx, i) => repoRenamed(tx, i, repo, typeof login === 'string' ? `${login}/${name}` : null);
    }
    case 'deleted': return (tx, i) => repoDeleted(tx, i, repo);
    default: return null;
  }
}

/** The repository a job's or run's delivery is recorded under: the one its row names, else (runners switched on) an enabled one admitting it as new. */
const admitted = async (t: typeof runnerJobs | typeof runnerRuns, inst: LinkedInstallation, id: number, r: any): Promise<RepoRef | null> =>
  await recorded(t, inst, id) ?? (runnersOn() ? await enabledRepo(inst, r) : null);

/** The repository the org's row for this job or run names, when there is one. */
async function recorded(t: typeof runnerJobs | typeof runnerRuns, inst: LinkedInstallation, id: number): Promise<RepoRef | null> {
  const [row] = await db.select({ repo: t.repo, repoId: t.repoId }).from(t).where(and(eq(t.orgId, inst.orgId), eq(t.id, id))).limit(1);
  return row ? { orgId: inst.orgId, fullName: row.repo, repoId: row.repoId } : null;
}

/**
 * The repository with GitHub's id from the delivery when its row has none:
 * every way a RepoRef is found here (the job's or run's own row, the enabled
 * row by id, or by name only when that row has no id) is this repository.
 */
const withPayloadId = (repo: RepoRef, r: any): RepoRef =>
  repo.repoId != null || typeof r?.id !== 'number' ? repo : { ...repo, repoId: r.id };

/**
 * The org's enabled repository a new job or run belongs to, under this
 * installation (which pins it to the one org that linked it). By GitHub's
 * repository id first, so a rename this side has not heard of yet still finds it.
 */
async function enabledRepo(inst: LinkedInstallation, r: any): Promise<RepoRef | null> {
  if (inst.suspendedAt || typeof r?.full_name !== 'string') return null;
  const id = typeof r.id === 'number' ? r.id : null;
  const byName = eq(runnerRepos.fullName, r.full_name);
  const [row] = await db.select({ fullName: runnerRepos.fullName, repoId: runnerRepos.repoId }).from(runnerRepos).where(and(
    eq(runnerRepos.orgId, inst.orgId), eq(runnerRepos.installationId, inst.installationId), eq(runnerRepos.enabled, true),
    // By name only for a row without an id: a row whose id is another repository's is not this one.
    id === null ? byName : or(eq(runnerRepos.repoId, id), and(byName, isNull(runnerRepos.repoId))),
  )).orderBy(id === null ? sql`1` : sql`${runnerRepos.repoId} = ${id} IS TRUE DESC`).limit(1);
  return row ? { orgId: inst.orgId, fullName: row.fullName, repoId: row.repoId ?? id } : null;
}

/**
 * A job of a repository the org does not serve (switched off, or never
 * granted) that one of the org's runner VMs took: recorded under its own
 * repository name, so that VM is bound to it and freed when it ends.
 */
async function ranOnOurRunner(inst: LinkedInstallation, r: any, j: GhJob): Promise<RepoRef | null> {
  if (inst.suspendedAt || typeof r?.full_name !== 'string' || typeof j.runner_name !== 'string' || !j.runner_name) return null;
  const [vm] = await db.select({ name: runnerVms.runnerName }).from(runnerVms)
    .where(and(eq(runnerVms.orgId, inst.orgId), eq(runnerVms.runnerName, j.runner_name))).limit(1);
  return vm ? { orgId: inst.orgId, fullName: r.full_name, repoId: typeof r.id === 'number' ? r.id : null } : null;
}

/**
 * GitHub's ids for a repository first seen before they were known. Only a row
 * without an id learns one, and only when no other row of the org has it (one
 * row per repository: the next sync's rename merges the two).
 */
async function rememberRepoIds(tx: DbTx, repo: RepoRef, r: any): Promise<void> {
  if (typeof r?.id !== 'number') return;
  await tx.update(runnerRepos).set({
    repoId: r.id,
    ...(typeof r.owner?.id === 'number' ? { ownerId: r.owner.id } : {}),
    ...(typeof r.default_branch === 'string' ? { defaultBranch: r.default_branch } : {}),
  }).where(and(eq(runnerRepos.orgId, repo.orgId), eq(runnerRepos.fullName, repo.fullName), isNull(runnerRepos.repoId),
    sql`NOT EXISTS (SELECT 1 FROM ${runnerRepos} o WHERE o.org_id = ${repo.orgId} AND o.repo_id = ${r.id})`));
}

const DUPLICATE = Symbol('duplicate');

/**
 * Run `work` once per delivery (its signed body's hash, else its delivery
 * id), in one transaction with its receipt. A concurrent copy of the same
 * delivery waits on the receipt's row and then finds it taken. A request
 * with neither is applied without a receipt.
 */
async function once<T>(
  d: Delivery, inst: LinkedInstallation, o: { action: string | null; jobId?: number },
  work: (tx: DbTx) => Promise<T>,
): Promise<T | typeof DUPLICATE> {
  const key = d.bodySha256 ? `sha256:${d.bodySha256}` : d.id;
  return db.transaction(async (tx) => {
    if (key) {
      const won = await tx.insert(runnerWebhookDeliveries).values({
        id: key, orgId: inst.orgId, kind: d.event, jobId: o.jobId ?? null, action: o.action,
      }).onConflictDoNothing({ target: runnerWebhookDeliveries.id }).returning({ id: runnerWebhookDeliveries.id });
      if (!won.length) return DUPLICATE;
    }
    return work(tx);
  });
}
