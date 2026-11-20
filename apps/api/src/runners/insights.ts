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

const H = 3_600_000, D = 24 * H;

export const PERFORMANCE_RANGES = { '1d': { ms: D, bucket: H }, '7d': { ms: 7 * D, bucket: D }, '30d': { ms: 30 * D, bucket: D } } as const;
export type Range = keyof typeof PERFORMANCE_RANGES;
export const isRange = (r: unknown): r is Range => typeof r === 'string' && r in PERFORMANCE_RANGES;

const rows = async <T>(q: SQL): Promise<T[]> => (await db.execute(q)) as unknown as T[];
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
      FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(prev)} AND created_at < ${at(now)} AND started_at IS NOT NULL GROUP BY 1`),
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
      FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(start)} AND created_at < ${at(now)} AND started_at IS NOT NULL GROUP BY 1`),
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
           percentile_disc(0.5) WITHIN GROUP (ORDER BY ${msOf(sql`started_at - created_at`)}) FILTER (WHERE started_at IS NOT NULL) AS p50
    FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(now - 7 * D)} GROUP BY label`);
  return new Map(got.map((u) => [u.label, { jobs: u.jobs, queueP50Ms: num(u.p50) }]));
}

/** Per repository, the org's jobs over the last 7 days and when the latest was queued. */
export async function repoActivity(orgId: string, now = Date.now()): Promise<Map<string, { jobs: number; lastJobAt: string | null }>> {
  const got = await rows<{ repo: string; jobs: number; last: string | null }>(sql`
    SELECT repo, count(*)::int AS jobs, max(created_at) AS last
    FROM runner_jobs WHERE org_id = ${orgId} AND created_at >= ${at(now - 7 * D)} GROUP BY repo`);
  return new Map(got.map((r) => [r.repo, { jobs: r.jobs, lastJobAt: r.last ? new Date(r.last).toISOString() : null }]));
}
