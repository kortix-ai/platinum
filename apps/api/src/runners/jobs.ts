// Runners: recording GitHub's workflow jobs and runs as GitHub reports them
// (a webhook delivery today; a poll can call the same functions).
//
// Idempotent, and safe out of order. A job's status only moves forward:
// waiting / requested / pending, then queued, in_progress, completed. A run's
// does the same within one attempt, and a higher attempt replaces it. So a
// replay, or a `queued` that arrives after `completed`, never moves a row back.

import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { DbTx } from '../db/global';
import { parseLabel } from './labels';
import { runnerJobs, runnerRepos, runnerRuns, runnerVms } from './schema';

/** A workflow_job as GitHub sends it (webhook payload or the jobs API). */
export type GhJob = {
  id: number; run_id: number; name: string; workflow_name?: string | null; status: string;
  conclusion: string | null; labels: string[]; html_url?: string | null; head_branch?: string | null; head_sha?: string | null;
  created_at?: string | null; started_at?: string | null; completed_at?: string | null; runner_name?: string | null;
};

/** The fields of a workflow run kept (webhook payload, list item or GET). */
export type GhRun = {
  id: number; name?: string | null; path?: string | null; run_number?: number | null; run_attempt?: number | null;
  event?: string | null; display_title?: string | null; status?: string | null; conclusion?: string | null;
  html_url?: string | null; head_branch?: string | null; head_sha?: string | null;
  created_at?: string | null; updated_at?: string | null; run_started_at?: string | null;
  actor?: { login?: string | null; avatar_url?: string | null } | null;
  triggering_actor?: { login?: string | null; avatar_url?: string | null } | null;
  pull_requests?: Array<{ number?: number }> | null;
  head_commit?: { message?: string | null } | null;
};

/**
 * A repository of an org: GitHub's repository id when known (the identity),
 * and the name its rows carry (for display, and the match for rows without an id).
 */
export type RepoRef = { orgId: string; fullName: string; repoId?: number | null };

/**
 * The join from a row that records a repository (`t`: its org, name and
 * repo_id) to the org's runner_repos row for it: by GitHub's id when both
 * have one; by name only when one side has no id, and then not when another
 * row of the org has the row's id. At most one runner_repos row matches
 * (runner_repos_org_repo_id_key, and the name is the key).
 */
export const sameRepo = (t: { orgId: AnyPgColumn; repo: AnyPgColumn; repoId: AnyPgColumn }): SQL => sql`(
  ${runnerRepos.repoId} = ${t.repoId}
  OR (${runnerRepos.fullName} = ${t.repo} AND (${runnerRepos.repoId} IS NULL OR ${t.repoId} IS NULL)
      AND NOT EXISTS (SELECT 1 FROM ${runnerRepos} AS o WHERE o.org_id = ${t.orgId} AND o.repo_id = ${t.repoId})))`;

const RANK: Record<string, number> = { queued: 1, in_progress: 2, completed: 3 };
/** Where a status sits in GitHub's lifecycle; anything before queued is 0. */
export const statusRank = (s: string | null | undefined): number => (s ? RANK[s] ?? 0 : 0);
// The same table in SQL.
const rankSql = (s: SQL | AnyPgColumn) =>
  sql`(CASE ${s} WHEN 'completed' THEN 3 WHEN 'in_progress' THEN 2 WHEN 'queued' THEN 1 ELSE 0 END)`;

/** The first of a job's runs-on labels that names a runner machine, or null when it asks for none. */
export const runnerLabelOf = (labels: readonly string[]): string | null => labels.find((l) => parseLabel(l)) ?? null;

const at = (s: string | null | undefined): Date | null => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? new Date(t) : null;
};

export type JobChange = { id: number; label: string; prev: string | null; status: string };

/**
 * Record a job that asked for a runner label; null when it asked for none.
 * The row is locked for the transaction, so each transition (prev → status)
 * is seen once. A job is "seen" the first time it is recorded while still
 * waiting for a runner: seen_at / seen_via say when and through what.
 */
export async function recordJob(tx: DbTx, repo: RepoRef, j: GhJob, via: 'webhook' | 'poll'): Promise<JobChange | null> {
  const label = runnerLabelOf(j.labels);
  if (!label) return null;
  const now = new Date();
  const seenQueued = j.status === 'queued';
  const [p] = await tx.select({ status: runnerJobs.status }).from(runnerJobs)
    .where(and(eq(runnerJobs.orgId, repo.orgId), eq(runnerJobs.id, j.id))).for('update');
  // The runner VM the job landed on, when it is one of ours: by runner name
  // alone (each VM's is unique), since an organization's runner takes any of
  // its repositories' jobs. Not before its sandbox exists.
  const sandbox = j.runner_name
    ? sql`(SELECT ${runnerVms.sandboxId} FROM ${runnerVms} WHERE ${runnerVms.orgId} = ${repo.orgId}
            AND ${runnerVms.runnerName} = ${j.runner_name} AND ${runnerVms.sandboxId} NOT LIKE 'pending:%' LIMIT 1)`
    : null;
  const forward = sql`${rankSql(sql`excluded.status`)} >= ${rankSql(runnerJobs.status)}`;
  const firstSighting = sql`${runnerJobs.seenAt} IS NULL AND ${rankSql(runnerJobs.status)} <= 1`;
  const [row] = await tx.insert(runnerJobs).values({
    orgId: repo.orgId, id: j.id, runId: j.run_id, repo: repo.fullName, repoId: repo.repoId ?? null, workflow: j.workflow_name ?? null, name: j.name,
    label, status: j.status, conclusion: j.conclusion ?? null, htmlUrl: j.html_url ?? null,
    headBranch: j.head_branch ?? null, headSha: j.head_sha ?? null, createdAt: at(j.created_at) ?? now,
    startedAt: at(j.started_at), completedAt: at(j.completed_at), runnerName: j.runner_name ?? null,
    sandboxId: sandbox, updatedAt: now, seenAt: seenQueued ? now : null, seenVia: seenQueued ? via : null,
  }).onConflictDoUpdate({
    target: [runnerJobs.orgId, runnerJobs.id],
    set: {
      status: sql`CASE WHEN ${forward} THEN excluded.status ELSE ${runnerJobs.status} END`,
      conclusion: sql`CASE WHEN ${forward} THEN COALESCE(excluded.conclusion, ${runnerJobs.conclusion}) ELSE ${runnerJobs.conclusion} END`,
      startedAt: sql`COALESCE(excluded.started_at, ${runnerJobs.startedAt})`,
      completedAt: sql`COALESCE(excluded.completed_at, ${runnerJobs.completedAt})`,
      runnerName: sql`COALESCE(excluded.runner_name, ${runnerJobs.runnerName})`,
      sandboxId: sql`COALESCE(excluded.sandbox_id, ${runnerJobs.sandboxId})`,
      workflow: sql`COALESCE(excluded.workflow, ${runnerJobs.workflow})`,
      // A row's repository never changes: an id is only ever filled in.
      repoId: sql`COALESCE(${runnerJobs.repoId}, excluded.repo_id)`,
      updatedAt: sql`excluded.updated_at`,
      // A stale `queued` after pickup is not a sighting.
      seenVia: sql`CASE WHEN ${firstSighting} THEN excluded.seen_via ELSE ${runnerJobs.seenVia} END`,
      seenAt: sql`CASE WHEN ${firstSighting} THEN excluded.seen_at ELSE ${runnerJobs.seenAt} END`,
    },
  }).returning({ status: runnerJobs.status, label: runnerJobs.label });
  return { id: j.id, label: row!.label, prev: p?.status ?? null, status: row!.status };
}

/** The change put a job in the queue. */
export const newlyQueued = (c: JobChange): boolean => c.status === 'queued' && statusRank(c.prev) < 1;

/**
 * The change is one the controller acts on: the job entered the queue (a
 * runner to start), or started or finished (a runner to bind, or to remove;
 * a job finished before pickup leaves a runner spare).
 */
export const wakesController = (c: JobChange): boolean =>
  statusRank(c.status) >= 1 && statusRank(c.status) > statusRank(c.prev);

/**
 * Record a run (its latest attempt). False for a payload without the basics
 * (status, a start time, a workflow name), or when the row already holds a
 * later state.
 */
export async function recordRun(tx: DbTx, repo: RepoRef, run: GhRun, now = new Date()): Promise<boolean> {
  if (typeof run?.id !== 'number' || typeof run.status !== 'string' || !run.status) return false;
  const created = at(run.run_started_at) ?? at(run.created_at);
  if (!created) return false;
  const workflow = run.name || (run.path ? run.path.split('/').pop()!.replace(/\.ya?ml$/, '') : null);
  if (!workflow) return false;
  const actor = run.triggering_actor?.login ? run.triggering_actor : run.actor;
  const title = (run.display_title || run.head_commit?.message?.split('\n')[0] || '').slice(0, 300) || null;
  const pr = run.pull_requests?.find((p) => typeof p?.number === 'number')?.number ?? null;
  const done = run.status === 'completed';
  const rows = await tx.insert(runnerRuns).values({
    orgId: repo.orgId, id: run.id, repo: repo.fullName, repoId: repo.repoId ?? null, workflow, runNumber: run.run_number ?? null,
    runAttempt: run.run_attempt ?? 1, event: run.event ?? null, title, actor: actor?.login ?? null,
    actorAvatar: actor?.avatar_url ?? null, headBranch: run.head_branch ?? null, headSha: run.head_sha ?? null,
    prNumber: pr, status: run.status, conclusion: done ? run.conclusion ?? null : null, htmlUrl: run.html_url ?? null,
    createdAt: created, startedAt: at(run.run_started_at), completedAt: done ? at(run.updated_at) ?? now : null, updatedAt: now,
  }).onConflictDoUpdate({
    target: [runnerRuns.orgId, runnerRuns.id],
    set: {
      repo: sql`excluded.repo`, repoId: sql`COALESCE(${runnerRuns.repoId}, excluded.repo_id)`, workflow: sql`excluded.workflow`,
      runNumber: sql`COALESCE(excluded.run_number, ${runnerRuns.runNumber})`, runAttempt: sql`excluded.run_attempt`,
      event: sql`COALESCE(excluded.event, ${runnerRuns.event})`, title: sql`COALESCE(excluded.title, ${runnerRuns.title})`,
      actor: sql`COALESCE(excluded.actor, ${runnerRuns.actor})`, actorAvatar: sql`COALESCE(excluded.actor_avatar, ${runnerRuns.actorAvatar})`,
      headBranch: sql`COALESCE(excluded.head_branch, ${runnerRuns.headBranch})`, headSha: sql`COALESCE(excluded.head_sha, ${runnerRuns.headSha})`,
      prNumber: sql`COALESCE(excluded.pr_number, ${runnerRuns.prNumber})`, status: sql`excluded.status`,
      conclusion: sql`CASE WHEN excluded.status = 'completed' THEN COALESCE(excluded.conclusion, ${runnerRuns.conclusion}) ELSE NULL END`,
      htmlUrl: sql`COALESCE(excluded.html_url, ${runnerRuns.htmlUrl})`,
      createdAt: sql`excluded.created_at`, startedAt: sql`COALESCE(excluded.started_at, ${runnerRuns.startedAt})`,
      // An attempt's first completion stays (GitHub may touch updated_at later).
      completedAt: sql`CASE WHEN excluded.run_attempt > ${runnerRuns.runAttempt} THEN excluded.completed_at
                            WHEN excluded.status <> 'completed' THEN NULL
                            ELSE COALESCE(${runnerRuns.completedAt}, excluded.completed_at) END`,
      updatedAt: sql`excluded.updated_at`,
    },
    setWhere: sql`excluded.run_attempt > ${runnerRuns.runAttempt}
      OR (excluded.run_attempt = ${runnerRuns.runAttempt} AND ${rankSql(sql`excluded.status`)} >= ${rankSql(runnerRuns.status)})`,
  }).returning({ id: runnerRuns.id });
  return rows.length > 0;
}
