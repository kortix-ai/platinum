// Runners: what an org's jobs add up to. Performance over a range against the
// one before it, and the 7-day usage the label catalog and the repository
// list show beside each row.
//
// A run here is the runner jobs that share a GitHub run id: it started when
// its first job was queued and ended when its last job completed. It failed
// if any job failed, was cancelled if any was cancelled (and none failed),
// and succeeded otherwise. Runs still going are counted but have no duration.
// Runs are built from runner_jobs alone, so they need no workflow_run events.

import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { HOSTED_PRICE_PER_MIN, parseLabel, pricePerMinute } from './labels';
import { quotedPrices } from '../billingFinalize';
import type { SamplePrices } from '../billingMeter';
import { PICKED_UP } from './history';

const H = 3_600_000, D = 24 * H;

export const PERFORMANCE_RANGES = { '1d': { ms: D, bucket: H }, '7d': { ms: 7 * D, bucket: D }, '30d': { ms: 30 * D, bucket: D } } as const;
export type Range = keyof typeof PERFORMANCE_RANGES;
export const isRange = (r: unknown): r is Range => typeof r === 'string' && r in PERFORMANCE_RANGES;

const rows = async <T>(q: SQL): Promise<T[]> => (await db.execute(q)) as unknown as T[];

/**
 * The org's runner_repos row for a grouped row `g` (its repo and repo_id), as
 * `cr` (full_name, repo_id): by GitHub's id when both have one, by name only
 * where one has none. A repository's rows group by its id and show under its
 * row's current name; a repository that had the name before is its own line.
 */
const currentRepo = (orgId: string) => sql`LEFT JOIN LATERAL (
    SELECT r.full_name, r.repo_id FROM runner_repos r
    WHERE r.org_id = ${orgId} AND (r.repo_id = g.repo_id OR (r.full_name = g.repo AND (r.repo_id IS NULL OR g.repo_id IS NULL)))
    ORDER BY r.repo_id = g.repo_id IS TRUE DESC LIMIT 1) cr ON TRUE`;
/** The key a repository's rows add up under: its id, else (none known) its name. */
const repoKey = (name: string, id: string | number | null) => (id == null ? `n:${name}` : `#${id}`);
const at = (t: number) => sql`${new Date(t).toISOString()}::timestamptz`;
const msOf = (i: SQL) => sql`(extract(epoch FROM ${i}) * 1000)::float8`;
const num = (v: unknown) => (v == null ? null : Number(v));
const FAILED = sql`('failure', 'timed_out', 'startup_failure')`;

/** One row per run, of the org's jobs queued since `since`. */
const runsCte = (orgId: string, since: number) => sql`
  runs AS (
    SELECT run_id, min(repo) AS repo, COALESCE(min(workflow), '') AS workflow, min(created_at) AS t0,
           CASE WHEN bool_and(status = 'completed') THEN ${msOf(sql`max(completed_at) - min(created_at)`)} END AS ms,
           bool_and(status = 'completed') AS done,
           bool_or(conclusion IN ${FAILED}) AS failed,
           bool_or(conclusion = 'cancelled') AS cancelled
    FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(since)} GROUP BY run_id)`;

type Totals = { runs: number; ok: number; failed: number; cancelled: number; duration_p50_ms: number | null; queue_p50_ms: number | null; queue_p90_ms: number | null };

/**
 * GET /v1/runners/performance: totals for the last `range` with the period
 * before it, one bucket per hour (1d) or day, and the ten slowest workflows by p50.
 */
export async function performance(orgId: string, range: Range, now = Date.now()) {
  const { ms, bucket } = PERFORMANCE_RANGES[range];
  const start = now - ms, prev = start - ms;
  const n = Math.round(ms / bucket);
  const queue = msOf(sql`started_at - created_at`);
  const bucketOf = (col: SQL) => sql`floor(${msOf(sql`${col} - ${at(start)}`)} / ${bucket}::float8)::int`;
  const [periodRuns, periodQueue, bucketRuns, bucketQueue, wfs] = await Promise.all([
    rows<{ cur: boolean; runs: number; ok: number; failed: number; cancelled: number; p50: number | null }>(sql`
      WITH ${runsCte(orgId, prev)}
      SELECT t0 >= ${at(start)} AS cur, count(*)::int AS runs,
             count(*) FILTER (WHERE done AND NOT failed AND NOT cancelled)::int AS ok,
             count(*) FILTER (WHERE failed)::int AS failed,
             count(*) FILTER (WHERE cancelled AND NOT failed)::int AS cancelled,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY ms) AS p50
      FROM runs WHERE t0 >= ${at(prev)} AND t0 < ${at(now)} GROUP BY 1`),
    rows<{ cur: boolean; p50: number | null; p90: number | null }>(sql`
      SELECT created_at >= ${at(start)} AS cur,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY ${queue}) AS p50,
             percentile_disc(0.9) WITHIN GROUP (ORDER BY ${queue}) AS p90
      FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(prev)} AND created_at < ${at(now)} AND ${PICKED_UP} GROUP BY 1`),
    rows<{ b: number; ok: number; failed: number; cancelled: number; p50: number | null; p90: number | null }>(sql`
      WITH ${runsCte(orgId, start)}
      SELECT ${bucketOf(sql`t0`)} AS b,
             count(*) FILTER (WHERE done AND NOT failed AND NOT cancelled)::int AS ok,
             count(*) FILTER (WHERE failed)::int AS failed,
             count(*) FILTER (WHERE cancelled AND NOT failed)::int AS cancelled,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY ms) AS p50,
             percentile_disc(0.9) WITHIN GROUP (ORDER BY ms) AS p90
      FROM runs WHERE t0 >= ${at(start)} AND t0 < ${at(now)} GROUP BY 1`),
    rows<{ b: number; p50: number | null; p90: number | null }>(sql`
      SELECT ${bucketOf(sql`created_at`)} AS b,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY ${queue}) AS p50,
             percentile_disc(0.9) WITHIN GROUP (ORDER BY ${queue}) AS p90
      FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(start)} AND created_at < ${at(now)} AND ${PICKED_UP} GROUP BY 1`),
    rows<{ repo: string; workflow: string; runs: number; failed: number; p50: number | null; p95: number | null; prev_p50: number | null }>(sql`
      WITH ${runsCte(orgId, prev)}
      SELECT repo, workflow,
             count(*) FILTER (WHERE t0 >= ${at(start)})::int AS runs,
             count(*) FILTER (WHERE t0 >= ${at(start)} AND failed)::int AS failed,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY CASE WHEN t0 >= ${at(start)} THEN ms END) AS p50,
             percentile_disc(0.95) WITHIN GROUP (ORDER BY CASE WHEN t0 >= ${at(start)} THEN ms END) AS p95,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY CASE WHEN t0 < ${at(start)} THEN ms END) AS prev_p50
      FROM runs WHERE t0 >= ${at(prev)} AND t0 < ${at(now)} GROUP BY repo, workflow`),
  ]);
  const totals = (cur: boolean): Totals => {
    const r = periodRuns.find((x) => x.cur === cur), q = periodQueue.find((x) => x.cur === cur);
    return {
      runs: r?.runs ?? 0, ok: r?.ok ?? 0, failed: r?.failed ?? 0, cancelled: r?.cancelled ?? 0,
      duration_p50_ms: num(r?.p50), queue_p50_ms: num(q?.p50), queue_p90_ms: num(q?.p90),
    };
  };
  const byB = new Map(bucketRuns.map((r) => [r.b, r]));
  const qByB = new Map(bucketQueue.map((r) => [r.b, r]));
  const buckets = Array.from({ length: n }, (_, i) => {
    const r = byB.get(i), q = qByB.get(i);
    return {
      t: new Date(start + i * bucket).toISOString(), ok: r?.ok ?? 0, failed: r?.failed ?? 0, cancelled: r?.cancelled ?? 0,
      duration_p50_ms: num(r?.p50), duration_p90_ms: num(r?.p90), queue_p50_ms: num(q?.p50), queue_p90_ms: num(q?.p90),
    };
  });
  const workflows = wfs.filter((w) => w.runs > 0 && w.p50 != null).map((w) => ({
    repo: w.repo, workflow: w.workflow || '(unnamed)', runs: w.runs, failed: w.failed,
    p50_ms: Number(w.p50), p95_ms: num(w.p95), previous_p50_ms: num(w.prev_p50),
    change: w.prev_p50 ? (Number(w.p50) - Number(w.prev_p50)) / Number(w.prev_p50) : null,
  })).sort((a, b) => b.p50_ms - a.p50_ms).slice(0, 10);
  return {
    range, start: new Date(start).toISOString(), end: new Date(now).toISOString(), bucket_ms: bucket,
    current: totals(true), previous: totals(false), buckets, workflows,
  };
}

/** Per label, the org's jobs and their queue p50 over the last 7 days. */
export async function labelUsage(orgId: string, now = Date.now()): Promise<Map<string, { jobs: number; queueP50Ms: number | null }>> {
  const got = await rows<{ label: string; jobs: number; p50: number | null }>(sql`
    SELECT label, count(*)::int AS jobs,
           percentile_disc(0.5) WITHIN GROUP (ORDER BY ${msOf(sql`started_at - created_at`)}) FILTER (WHERE ${PICKED_UP}) AS p50
    FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(now - 7 * D)} GROUP BY label`);
  return new Map(got.map((u) => [u.label, { jobs: u.jobs, queueP50Ms: num(u.p50) }]));
}

/** Per repository, the org's jobs over the last 7 days and when the latest was queued. */
export async function repoActivity(orgId: string, now = Date.now()): Promise<Map<string, { jobs: number; lastJobAt: string | null }>> {
  // By the repository's row (by id): keyed by that row's name.
  const got = await rows<{ repo: string; jobs: number; last: string | null }>(sql`
    SELECT cr.full_name AS repo, sum(g.jobs)::int AS jobs, max(g.last) AS last
    FROM (SELECT repo, repo_id, count(*)::int AS jobs, max(created_at) AS last
          FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(now - 7 * D)} GROUP BY repo, repo_id) g
    ${currentRepo(orgId)}
    WHERE cr.full_name IS NOT NULL GROUP BY cr.full_name`);
  return new Map(got.map((r) => [r.repo, { jobs: r.jobs, lastJobAt: r.last ? new Date(r.last).toISOString() : null }]));
}

// ── usage and the overview: totals the dashboard shows, added up here ──────
//
// The dashboard used to page every job of a week into the browser and add
// them up there, again on a timer. These answer in one grouped query each.

const round2 = (n: number) => Math.round(n * 100) / 100;
/** A finished job's run time: started to completed. Cancelled-before-pickup jobs never started. */
const JOB_MS = msOf(sql`completed_at - started_at`);
const FINISHED = sql`status = 'completed' AND started_at IS NOT NULL AND completed_at IS NOT NULL`;

/**
 * Dollars for one label's minutes: here at what the org is billed per minute
 * of a VM that size (labels.ts pricePerMinute, the catalog's price), and on
 * the GitHub-hosted runner of the same size.
 */
function priced(label: string, minutes: number, prices: SamplePrices) {
  const l = parseLabel(label);
  return l ? { cost_usd: minutes * pricePerMinute(l.vcpu, prices), hosted_usd: minutes * HOSTED_PRICE_PER_MIN[l.vcpu] } : { cost_usd: 0, hosted_usd: 0 };
}

type Spend = { jobs: number; minutes: number; cost_usd: number; hosted_usd: number };
const zero = (): Spend => ({ jobs: 0, minutes: 0, cost_usd: 0, hosted_usd: 0 });
const add = (a: Spend, jobs: number, minutes: number, p: { cost_usd: number; hosted_usd: number }) => {
  a.jobs += jobs; a.minutes += minutes; a.cost_usd += p.cost_usd; a.hosted_usd += p.hosted_usd;
};
const out = (a: Spend) => ({ jobs: a.jobs, minutes: round2(a.minutes), cost_usd: round2(a.cost_usd), hosted_usd: round2(a.hosted_usd), saved_usd: round2(a.hosted_usd - a.cost_usd) });

/**
 * GET /v1/runners/usage: finished job minutes over the last `range`, and what
 * they cost here and on GitHub-hosted runners of the same size, in total and
 * by bucket (hour for 1d, else day), repository, label and workflow. Job
 * minutes at the per-minute price the org is billed for the VM, so the
 * comparison with GitHub's per-job-minute price is like for like. It is not
 * the bill: the VM is also billed while it boots and waits for its job, and
 * the Billing page's per-sandbox costs (runner VMs marked) are what was charged.
 */
export async function usage(orgId: string, range: Range, now = Date.now(), prices: SamplePrices = quotedPrices()) {
  const { ms, bucket } = PERFORMANCE_RANGES[range];
  return { range, ...await usageWindow(orgId, now - ms, now, bucket, prices) };
}

/** A calendar month as YYYY-MM (UTC), not after the current one. */
export const isPeriod = (p: unknown, now = Date.now()): p is string =>
  typeof p === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(p) && Date.parse(`${p}-01T00:00:00Z`) <= now;

/**
 * GET /v1/runners/usage?period=YYYY-MM: the same totals for one calendar month
 * (UTC), a bucket per day of it, up to now for the current month.
 */
export async function usageMonth(orgId: string, period: string, now = Date.now(), prices: SamplePrices = quotedPrices()) {
  const start = Date.parse(`${period}-01T00:00:00Z`);
  const next = new Date(start); next.setUTCMonth(next.getUTCMonth() + 1);
  const end = Math.min(next.getTime(), now);
  const days = Math.round((next.getTime() - start) / D);
  const out = await usageWindow(orgId, start, end, D, prices, days);
  return { period, current: next.getTime() > now, ...out };
}

async function usageWindow(orgId: string, start: number, end: number, bucket: number, prices: SamplePrices, buckets?: number) {
  const n = buckets ?? Math.round((end - start) / bucket);
  const got = await rows<{ b: number; repo: string; repo_id: string | null; label: string; workflow: string | null; jobs: number; ms: number }>(sql`
    SELECT g.b, COALESCE(cr.full_name, g.repo) AS repo, COALESCE(g.repo_id, cr.repo_id) AS repo_id, g.label, g.workflow, g.jobs, g.ms
    FROM (SELECT floor(${msOf(sql`created_at - ${at(start)}`)} / ${bucket}::float8)::int AS b, repo, repo_id, label, workflow,
                 count(*)::int AS jobs, COALESCE(sum(${JOB_MS}), 0)::float8 AS ms
          FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(start)} AND created_at < ${at(end)} AND ${FINISHED}
          GROUP BY 1, 2, 3, 4, 5) g
    ${currentRepo(orgId)}`);
  const total = zero(), byB = Array.from({ length: n }, zero);
  const byRepo = new Map<string, Spend>(), byLabel = new Map<string, Spend>(), byWorkflow = new Map<string, Spend>();
  const into = (m: Map<string, Spend>, k: string, jobs: number, minutes: number, p: { cost_usd: number; hosted_usd: number }) => {
    if (!m.has(k)) m.set(k, zero());
    add(m.get(k)!, jobs, minutes, p);
  };
  const repoNameOf = new Map<string, { repo: string; repo_id: number | null }>();
  for (const r of got) {
    const minutes = Number(r.ms) / 60_000, p = priced(r.label, minutes, prices);
    add(total, r.jobs, minutes, p);
    if (r.b >= 0 && r.b < n) add(byB[r.b]!, r.jobs, minutes, p);
    const rk = repoKey(r.repo, r.repo_id);
    repoNameOf.set(rk, { repo: r.repo, repo_id: r.repo_id == null ? null : Number(r.repo_id) });
    into(byRepo, rk, r.jobs, minutes, p);
    into(byLabel, r.label, r.jobs, minutes, p);
    into(byWorkflow, r.workflow || '(unnamed)', r.jobs, minutes, p);
  }
  const ranked = (m: Map<string, Spend>, key: 'label' | 'workflow') =>
    [...m.entries()].map(([k, v]) => ({ [key]: k, ...out(v) })).sort((a, b) => b.cost_usd - a.cost_usd);
  return {
    start: new Date(start).toISOString(), end: new Date(end).toISOString(), bucket_ms: bucket,
    total: out(total),
    buckets: byB.map((v, i) => ({ t: new Date(start + i * bucket).toISOString(), ...out(v) })),
    // One line per repository (by id), under its current name.
    by_repo: [...byRepo.entries()].map(([k, v]) => ({ ...repoNameOf.get(k)!, ...out(v) })).sort((a, b) => b.cost_usd - a.cost_usd),
    by_label: ranked(byLabel, 'label'), by_workflow: ranked(byWorkflow, 'workflow'),
  };
}

/**
 * GET /v1/runners/overview: the last 24 hours at a glance. Jobs by state,
 * queue and boot medians, jobs per hour, and the 7-day saving against
 * GitHub-hosted runners.
 */
export async function overview(orgId: string, now = Date.now(), prices: SamplePrices = quotedPrices()) {
  const start = now - D;
  const [states, hours, boot, week] = await Promise.all([
    rows<{ ok: number; fail: number; cancelled: number; running: number; queued: number; q50: number | null }>(sql`
      SELECT count(*) FILTER (WHERE status = 'completed' AND conclusion = 'success')::int AS ok,
             count(*) FILTER (WHERE status = 'completed' AND COALESCE(conclusion, '') <> 'success' AND COALESCE(conclusion, '') NOT IN ('cancelled', 'skipped', 'neutral', 'stale'))::int AS fail,
             count(*) FILTER (WHERE status = 'completed' AND conclusion IN ('cancelled', 'skipped', 'neutral', 'stale'))::int AS cancelled,
             count(*) FILTER (WHERE status = 'in_progress')::int AS running,
             count(*) FILTER (WHERE status NOT IN ('in_progress', 'completed'))::int AS queued,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY ${msOf(sql`started_at - created_at`)}) FILTER (WHERE ${PICKED_UP}) AS q50
      FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(start)}`),
    rows<{ h: number; ok: number; fail: number; other: number }>(sql`
      SELECT floor(${msOf(sql`created_at - ${at(start)}`)} / ${H}::float8)::int AS h,
             count(*) FILTER (WHERE status = 'completed' AND conclusion = 'success')::int AS ok,
             count(*) FILTER (WHERE status = 'completed' AND COALESCE(conclusion, '') <> 'success' AND COALESCE(conclusion, '') NOT IN ('cancelled', 'skipped', 'neutral', 'stale'))::int AS fail,
             count(*) FILTER (WHERE status <> 'completed' OR conclusion IN ('cancelled', 'skipped', 'neutral', 'stale'))::int AS other
      FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(start)} GROUP BY 1`),
    rows<{ p50: number | null }>(sql`
      SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY ${msOf(sql`ready_at - create_requested_at`)}) AS p50
      FROM runner_vms WHERE org_id = ${orgId} AND created_at >= ${at(start)} AND ready_at IS NOT NULL AND create_requested_at IS NOT NULL`),
    usage(orgId, '7d', now, prices),
  ]);
  const s = states[0];
  const byH = new Map(hours.map((x) => [x.h, x]));
  return {
    start: new Date(start).toISOString(), end: new Date(now).toISOString(),
    jobs: { ok: s?.ok ?? 0, fail: s?.fail ?? 0, cancelled: s?.cancelled ?? 0, running: s?.running ?? 0, queued: s?.queued ?? 0 },
    queue_p50_ms: num(s?.q50), boot_p50_ms: num(boot[0]?.p50),
    hourly: Array.from({ length: 24 }, (_, i) => {
      const x = byH.get(i);
      return { t: new Date(start + i * H).toISOString(), ok: x?.ok ?? 0, fail: x?.fail ?? 0, other: x?.other ?? 0 };
    }),
    saved_7d: { cost_usd: week.total.cost_usd, hosted_usd: week.total.hosted_usd, saved_usd: week.total.saved_usd },
  };
}
