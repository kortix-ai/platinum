// Runners for operators: every org's runner VMs, queued jobs, spawn failures,
// usage and webhook deliveries in one place, and the two operator actions
// (stop a runner VM, re-read a job from GitHub). api/adminRunners.ts is the
// HTTP shell, mounted under the admin gate.
//
// Reads only the runner tables (and org names). Every write goes through the
// same state the controller acts on: a stopped VM is a row moved to
// 'reaping', which the controller's next pass deregisters and deletes like
// any other reap; a re-read job is recorded by runners/jobs.ts exactly as a
// webhook delivery would record it.

import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { adminReadDb } from '../adminReadDb';
import { PERFORMANCE_RANGES, type Range } from './insights';
import { parseLabel, pricePerMinute } from './labels';
import { quotedPrices } from '../billingFinalize';
import { newlyQueued, recordJob, type GhJob } from './jobs';
import { runnerJobs, runnerRepos, runnerVms } from './schema';
import { LIVE_STATES, isPendingId } from './vm';
import { installationJob } from './github';
import { wakeRunners } from './wake';

const MIN = 60_000, H = 60 * MIN, D = 24 * H;
/** The health figures' window: long enough to mean something, short enough to be now. */
export const HEALTH_WINDOW_MS = 30 * MIN;
/** A VM this long in creating, booting or reaping is shown as stuck (the controller's own grace is 3 minutes). */
export const STUCK_MS = 5 * MIN;
/** GitHub cancels a job that waits a day for a runner: an older queued row is not waiting. */
const QUEUE_MAX_MS = D;
const LIST_MAX = 200;

const rows = async <T>(q: SQL): Promise<T[]> => (await adminReadDb().execute(q)) as unknown as T[];
const at = (t: number) => sql`${new Date(t).toISOString()}::timestamptz`;
const msOf = (i: SQL) => sql`(extract(epoch FROM ${i}) * 1000)::float8`;
const iso = (d: unknown) => (d == null ? null : new Date(d as string).toISOString());
const num = (v: unknown) => (v == null ? null : Number(v));
const LIVE = sql.join(LIVE_STATES.map((s) => sql`${s}`), sql`, `);

export class AdminRunnerError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

// ── live: what is running and waiting now ──────────────────────────────────

type VmRow = {
  sandbox_id: string; org_id: string; org_name: string | null; repo: string; label: string; runner_name: string;
  state: string; pool: string; job_id: string | null; spawn_why: string | null; reason: string | null;
  created_at: string; ready_at: string | null; busy_at: string | null; sandbox_state: string | null; host_id: string | null;
};

/**
 * GET /internal/admin/runners/live.json: the health of the last half hour
 * (spawn failure rate, queue time p90, webhook deliveries), every live runner
 * VM, every job waiting for one, and the last day's spawn failures, across
 * every org.
 */
export async function adminRunnersLive(now = Date.now()) {
  const since = now - HEALTH_WINDOW_MS;
  const [health, hooks, kinds, vms, queue, failures, reasons] = await Promise.all([
    rows<{ spawns: number; failed: number; refused: number; p90: number | null; waits: number }>(sql`
      SELECT (SELECT count(*) FROM runner_vms WHERE created_at >= ${at(since)})::int AS spawns,
             (SELECT count(*) FROM runner_spawn_failures WHERE failed_at >= ${at(since)} AND attempts > 0)::int AS failed,
             (SELECT count(*) FROM runner_spawn_failures WHERE failed_at >= ${at(since)} AND attempts = 0)::int AS refused,
             w.p90, w.n AS waits
      FROM (SELECT percentile_cont(0.9) WITHIN GROUP (ORDER BY wait) AS p90, count(*)::int AS n FROM (
              SELECT ${msOf(sql`started_at - created_at`)} AS wait FROM runner_jobs
              WHERE started_at >= ${at(since)} AND started_at >= created_at AND sandbox_id IS NOT NULL
              UNION ALL
              SELECT ${msOf(sql`${at(now)} - created_at`)} FROM runner_jobs
              WHERE status = 'queued' AND created_at >= ${at(now - QUEUE_MAX_MS)}) q) w`),
    rows<{ last: string | null; h1: number; d1: number }>(sql`
      SELECT max(received_at) AS last,
             count(*) FILTER (WHERE received_at >= ${at(now - H)})::int AS h1,
             count(*)::int AS d1
      FROM runner_webhook_deliveries WHERE received_at >= ${at(now - D)}`),
    rows<{ kind: string | null; n: number; last: string }>(sql`
      SELECT kind, count(*)::int AS n, max(received_at) AS last FROM runner_webhook_deliveries
      WHERE received_at >= ${at(now - D)} GROUP BY kind ORDER BY n DESC`),
    rows<VmRow>(sql`
      SELECT v.sandbox_id, v.org_id, o.name AS org_name, v.repo, v.label, v.runner_name, v.state,
             COALESCE(v.pool, v.pool_requested, 'general') AS pool, v.job_id::text AS job_id, v.spawn_why, v.reason,
             v.created_at, v.ready_at, v.busy_at, s.state AS sandbox_state, s.host_id
      FROM runner_vms v
      LEFT JOIN bauth_organization o ON o.id = v.org_id
      LEFT JOIN sandboxes s ON s.id = v.sandbox_id
      WHERE v.state IN (${LIVE}) ORDER BY v.created_at`),
    rows<{
      org_id: string; org_name: string | null; id: string; run_id: string; repo: string; workflow: string | null; name: string;
      label: string; status: string; created_at: string; seen_at: string | null; seen_via: string | null; html_url: string | null; refusal: string | null;
    }>(sql`
      SELECT j.org_id, o.name AS org_name, j.id::text AS id, j.run_id::text AS run_id, j.repo, j.workflow, j.name, j.label, j.status,
             j.created_at, j.seen_at, j.seen_via, j.html_url,
             (SELECT f.reason FROM runner_spawn_failures f WHERE f.org_id = j.org_id AND f.job_id = j.id ORDER BY f.failed_at DESC LIMIT 1) AS refusal
      FROM runner_jobs j LEFT JOIN bauth_organization o ON o.id = j.org_id
      WHERE j.status NOT IN ('in_progress', 'completed') AND j.created_at >= ${at(now - QUEUE_MAX_MS)}
      ORDER BY j.created_at LIMIT ${LIST_MAX}`),
    rows<{ id: string; org_id: string; org_name: string | null; failed_at: string; repo: string; label: string; sandbox_id: string | null; attempts: number; reason: string; job_id: string | null }>(sql`
      SELECT f.id, f.org_id, o.name AS org_name, f.failed_at, f.repo, f.label, f.sandbox_id, f.attempts, f.reason, f.job_id::text AS job_id
      FROM runner_spawn_failures f LEFT JOIN bauth_organization o ON o.id = f.org_id
      WHERE f.failed_at >= ${at(now - D)} ORDER BY f.failed_at DESC LIMIT ${LIST_MAX}`),
    rows<{ reason: string; n: number; orgs: number; last: string }>(sql`
      SELECT left(reason, 160) AS reason, count(*)::int AS n, count(DISTINCT org_id)::int AS orgs, max(failed_at) AS last
      FROM runner_spawn_failures WHERE failed_at >= ${at(now - D)} GROUP BY 1 ORDER BY n DESC LIMIT 20`),
  ]);
  const h = health[0], w = hooks[0];
  const spawns = h?.spawns ?? 0, failed = h?.failed ?? 0;
  const count = (key: (v: VmRow) => string) => {
    const m = new Map<string, number>();
    for (const v of vms) m.set(key(v), (m.get(key(v)) ?? 0) + 1);
    return [...m].map(([k, n]) => ({ key: k, n })).sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
  };
  const stuck = (v: VmRow): string | null => {
    const age = now - new Date(v.created_at).getTime();
    if ((v.state === 'creating' || v.state === 'booting') && age > STUCK_MS) return `${v.state} for ${Math.round(age / MIN)} min`;
    if (v.state === 'reaping' && age > STUCK_MS) return 'reap not finishing';
    if (v.state !== 'creating' && !isPendingId(v.sandbox_id) && v.sandbox_state === null) return 'sandbox missing';
    return null;
  };
  return {
    generated_at: new Date(now).toISOString(),
    health: {
      window_ms: HEALTH_WINDOW_MS,
      spawns, spawn_failures: failed, refusals: h?.refused ?? 0,
      // Failures over attempts: every spawn writes its VM row first, so a failed one counts in both.
      spawn_failure_rate: spawns ? Math.min(1, failed / spawns) : failed ? 1 : 0,
      queue_p90_ms: num(h?.p90), queue_samples: h?.waits ?? 0,
      webhooks: {
        last_at: iso(w?.last), last_hour: w?.h1 ?? 0, last_day: w?.d1 ?? 0,
        by_kind: kinds.map((k) => ({ kind: k.kind ?? 'unknown', n: k.n, last_at: iso(k.last) })),
      },
    },
    vms: {
      by_state: count((v) => v.state), by_pool: count((v) => v.pool), by_org: count((v) => v.org_name ?? v.org_id),
      live: vms.map((v) => ({
        sandbox_id: isPendingId(v.sandbox_id) ? null : v.sandbox_id, key: v.sandbox_id, org_id: v.org_id, org_name: v.org_name,
        repo: v.repo, label: v.label, runner_name: v.runner_name, state: v.state, pool: v.pool, job_id: v.job_id,
        spawn_why: v.spawn_why, reason: v.reason, created_at: iso(v.created_at), ready_at: iso(v.ready_at), busy_at: iso(v.busy_at),
        age_ms: now - new Date(v.created_at).getTime(), sandbox_state: v.sandbox_state, host_id: v.host_id, stuck: stuck(v),
      })),
    },
    queue: queue.map((j) => ({
      org_id: j.org_id, org_name: j.org_name, job_id: j.id, run_id: j.run_id, repo: j.repo, workflow: j.workflow, name: j.name,
      label: j.label, status: j.status, created_at: iso(j.created_at), seen_at: iso(j.seen_at), seen_via: j.seen_via,
      age_ms: now - new Date(j.created_at).getTime(), html_url: j.html_url, refusal: j.refusal,
    })),
    failures: failures.map((f) => ({
      id: f.id, org_id: f.org_id, org_name: f.org_name, failed_at: iso(f.failed_at), repo: f.repo, label: f.label,
      sandbox_id: f.sandbox_id, attempts: f.attempts, reason: f.reason, job_id: f.job_id,
    })),
    failure_reasons: reasons.map((r) => ({ reason: r.reason, n: r.n, orgs: r.orgs, last_at: iso(r.last) })),
  };
}

// ── orgs: usage per org over a range ───────────────────────────────────────

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * GET /internal/admin/runners/orgs.json?range=1d|7d|30d: every org with a
 * runner installation or runner jobs in the range: its repositories, live
 * VMs, jobs and their outcome, job minutes and their list-price value, VM
 * minutes (what the sandboxes ran, idle and boot included), queue p90, spawn
 * failures and its latest webhook delivery. Most minutes first.
 */
export async function adminRunnersOrgs(range: Range, now = Date.now()) {
  const start = now - PERFORMANCE_RANGES[range].ms;
  const [orgs, labels] = await Promise.all([
    rows<{
      org_id: string; org_name: string | null; installations: number; suspended: number; repos: number; repos_enabled: number;
      live: number; jobs: number; failed: number; cancelled: number; queue_p90: number | null; vm_ms: number;
      spawn_failures: number; refusals: number; last_delivery: string | null; last_job: string | null;
    }>(sql`
      WITH ids AS (
        SELECT org_id FROM runner_installations
        UNION SELECT org_id FROM runner_jobs WHERE created_at >= ${at(start)}
        UNION SELECT org_id FROM runner_vms WHERE state IN (${LIVE}))
      SELECT ids.org_id, o.name AS org_name,
        (SELECT count(*) FROM runner_installations i WHERE i.org_id = ids.org_id)::int AS installations,
        (SELECT count(*) FROM runner_installations i WHERE i.org_id = ids.org_id AND i.suspended_at IS NOT NULL)::int AS suspended,
        (SELECT count(*) FROM runner_repos r WHERE r.org_id = ids.org_id)::int AS repos,
        (SELECT count(*) FROM runner_repos r WHERE r.org_id = ids.org_id AND r.enabled)::int AS repos_enabled,
        (SELECT count(*) FROM runner_vms v WHERE v.org_id = ids.org_id AND v.state IN (${LIVE}))::int AS live,
        COALESCE(j.jobs, 0)::int AS jobs, COALESCE(j.failed, 0)::int AS failed, COALESCE(j.cancelled, 0)::int AS cancelled, j.queue_p90,
        COALESCE((SELECT sum(${msOf(sql`LEAST(COALESCE(v.finished_at, ${at(now)}), ${at(now)}) - GREATEST(v.created_at, ${at(start)})`)})
                  FROM runner_vms v WHERE v.org_id = ids.org_id AND v.created_at < ${at(now)}
                    AND (v.finished_at IS NULL OR v.finished_at >= ${at(start)})), 0)::float8 AS vm_ms,
        (SELECT count(*) FROM runner_spawn_failures f WHERE f.org_id = ids.org_id AND f.failed_at >= ${at(start)} AND f.attempts > 0)::int AS spawn_failures,
        (SELECT count(*) FROM runner_spawn_failures f WHERE f.org_id = ids.org_id AND f.failed_at >= ${at(start)} AND f.attempts = 0)::int AS refusals,
        (SELECT max(d.received_at) FROM runner_webhook_deliveries d WHERE d.org_id = ids.org_id) AS last_delivery,
        j.last_job
      FROM ids
      LEFT JOIN bauth_organization o ON o.id = ids.org_id
      LEFT JOIN LATERAL (
        SELECT count(*) AS jobs,
               count(*) FILTER (WHERE conclusion IN ('failure', 'timed_out', 'startup_failure')) AS failed,
               count(*) FILTER (WHERE conclusion = 'cancelled') AS cancelled,
               percentile_cont(0.9) WITHIN GROUP (ORDER BY ${msOf(sql`started_at - created_at`)})
                 FILTER (WHERE started_at IS NOT NULL AND sandbox_id IS NOT NULL AND started_at >= created_at) AS queue_p90,
               max(created_at) AS last_job
        FROM runner_jobs WHERE org_id = ids.org_id AND created_at >= ${at(start)}) j ON true`),
    rows<{ org_id: string; label: string; ms: number }>(sql`
      SELECT org_id, label, COALESCE(sum(${msOf(sql`completed_at - started_at`)}), 0)::float8 AS ms
      FROM runner_jobs WHERE created_at >= ${at(start)} AND created_at < ${at(now)}
        AND status = 'completed' AND started_at IS NOT NULL AND completed_at IS NOT NULL
      GROUP BY 1, 2`),
  ]);
  const spend = new Map<string, { minutes: number; vcpu_minutes: number; cost_usd: number }>();
  const prices = quotedPrices();   // the catalog's price: what billing charges a sandbox of that size
  for (const r of labels) {
    const minutes = Number(r.ms) / MIN, l = parseLabel(r.label);
    const s = spend.get(r.org_id) ?? { minutes: 0, vcpu_minutes: 0, cost_usd: 0 };
    s.minutes += minutes;
    if (l) { s.vcpu_minutes += minutes * l.vcpu; s.cost_usd += minutes * pricePerMinute(l.vcpu, prices); }
    spend.set(r.org_id, s);
  }
  const out = orgs.map((o) => {
    const s = spend.get(o.org_id) ?? { minutes: 0, vcpu_minutes: 0, cost_usd: 0 };
    return {
      org_id: o.org_id, org_name: o.org_name, installations: o.installations, installations_suspended: o.suspended,
      repos: o.repos, repos_enabled: o.repos_enabled, live_vms: o.live,
      jobs: o.jobs, failed: o.failed, cancelled: o.cancelled, queue_p90_ms: num(o.queue_p90),
      job_minutes: round2(s.minutes), vcpu_minutes: round2(s.vcpu_minutes), list_usd: round2(s.cost_usd),
      vm_minutes: round2(Number(o.vm_ms) / MIN),
      spawn_failures: o.spawn_failures, refusals: o.refusals,
      last_delivery_at: iso(o.last_delivery), last_job_at: iso(o.last_job),
    };
  }).sort((a, b) => b.job_minutes - a.job_minutes || b.live_vms - a.live_vms || b.jobs - a.jobs);
  return { range, start: new Date(start).toISOString(), end: new Date(now).toISOString(), orgs: out };
}

// ── actions ────────────────────────────────────────────────────────────────

/** The states an operator may stop a VM from: every live one not already going. */
const STOPPABLE = LIVE_STATES.filter((s) => s !== 'reaping');

/**
 * Stop one runner VM: its row moves to 'reaping' with the operator's reason,
 * and the controller's next pass deregisters the runner at GitHub and deletes
 * its sandbox, as for any other reap. Its job, if it has one, ends at GitHub
 * as a lost runner. `key` is the row's sandbox id (a placeholder while it is
 * still creating).
 */
export async function stopRunnerVm(key: string, reason: string) {
  const [moved] = await db.update(runnerVms).set({ state: 'reaping', reason: `stopped by an operator: ${reason}`.slice(0, 500) })
    .where(and(eq(runnerVms.sandboxId, key), inArray(runnerVms.state, STOPPABLE)))
    .returning({ orgId: runnerVms.orgId, runnerName: runnerVms.runnerName, jobId: runnerVms.jobId, repo: runnerVms.repo });
  if (moved) return { ok: true as const, ...moved };
  const [row] = await db.select({ state: runnerVms.state, orgId: runnerVms.orgId }).from(runnerVms).where(eq(runnerVms.sandboxId, key)).limit(1);
  if (!row) throw new AdminRunnerError(404, 'not_found', 'no runner VM with that sandbox id');
  throw new AdminRunnerError(409, 'not_live', `the runner VM is already ${row.state}`);
}

/**
 * Re-read one job from GitHub and record what GitHub says, as a delivery
 * would. A missed delivery leaves a row queued that GitHub has finished (the
 * controller keeps starting VMs for it) or a job waiting that nothing woke;
 * this settles the first and wakes the controller for the second.
 */
export async function resyncRunnerJob(orgId: string, jobId: number) {
  const [job] = await db.select({ repo: runnerJobs.repo, repoId: runnerJobs.repoId, status: runnerJobs.status, label: runnerJobs.label })
    .from(runnerJobs).where(and(eq(runnerJobs.orgId, orgId), eq(runnerJobs.id, jobId))).limit(1);
  if (!job) throw new AdminRunnerError(404, 'not_found', 'no runner job with that id in that org');
  // The job's repository by GitHub's id when the job has one, else by name.
  const [repo] = await db.select({ installationId: runnerRepos.installationId, repoId: runnerRepos.repoId }).from(runnerRepos)
    .where(and(eq(runnerRepos.orgId, orgId), job.repoId !== null ? eq(runnerRepos.repoId, job.repoId) : eq(runnerRepos.fullName, job.repo))).limit(1);
  if (!repo?.installationId) throw new AdminRunnerError(409, 'no_installation', `${job.repo} is not granted by any linked installation`);
  let gh: GhJob;
  try { gh = await installationJob(repo.installationId, job.repo, jobId, job.repoId ?? repo.repoId); }
  catch (e: any) { throw new AdminRunnerError(502, 'github_error', `GitHub: ${e?.message ?? e}`); }
  // The job as recorded keeps its label: GitHub's labels are the same list it was recorded from.
  const change = await db.transaction((tx) => recordJob(tx, { orgId, fullName: job.repo, repoId: job.repoId ?? repo.repoId }, gh, 'poll'));
  if (!change) throw new AdminRunnerError(409, 'not_a_runner_job', 'GitHub no longer lists a runner label for this job');
  const woke = change.status === 'queued';
  // Built apart from the call: the controller's wake also takes the status.
  const wake = { orgId, repo: job.repo, label: change.label, jobId, status: change.status };
  if (woke) wakeRunners(wake);
  return { ok: true as const, job_id: String(jobId), before: job.status, after: change.status, github_status: gh.status, newly_queued: newlyQueued(change), woke };
}
