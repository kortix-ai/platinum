// What the Tests tab reads (GET /v1/runners/tests/*). Every query takes the
// caller's org and filters each table it touches on org_id. A repository
// filter matches its rows by GitHub id, or by any name it has had for rows
// without one; rows show the repository's current name and its id
// (runners/repoNames.ts). Times are epoch milliseconds.

import { sql } from '../../db/client';
import { repoFilter, repoNames, type RepoNames } from '../repoNames';
import { scoreAt } from './ingest';

const DAY = 24 * 60 * 60_000;
/** Results per test shown as its history strip. */
export const HISTORY = 30;

export type CaseRow = {
  id: number; repo: string; repo_id: number | null; suite: string; name: string; file: string | null; runs: number; fails: number; skips: number;
  flakes: number; last_status: string; last_seen: number; last_failure_at: number | null; last_flake_at: number | null;
  score: number; quarantined_at: number | null;
};
export type HistoryCell = { status: string; flaky: boolean; t: number; duration_ms: number | null };
export type Filter = { repo?: string | null; days?: number; threshold: number };

// postgres.js reads int8 back as a string: these columns are numbers on the wire.
const NUMERIC = new Set([
  'id', 'repo_id', 'case_id', 'upload_id', 'job_id', 'run_id', 'runs', 'fails', 'skips', 'flakes', 'last_seen', 'first_seen',
  'last_failure_at', 'last_flake_at', 'quarantined_at', 'score', 't', 'duration_ms', 'created_at', 'results', 'failed', 'tests',
  'flaky_count', 'quarantined', 'suggested_count', 'window_runs', 'window_fails', 'p50_ms', 'p95_ms', 'run_attempt', 'bytes',
  'skipped', 'retries', 'flaky_tests', 'suggested_tests',
]);
/** One row with its numeric columns as numbers (null stays null). */
export function numeric<T extends Record<string, unknown>>(r: T): T {
  const o: Record<string, unknown> = { ...r };
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (NUMERIC.has(k) && typeof v === 'string' && v !== '' && Number.isFinite(Number(v))) o[k] = Number(v);
  }
  return o as T;
}
const all = (rows: readonly any[]): any[] => rows.map(numeric);

// Each read runs in one transaction: postgres.js composes fragments only from
// a raw tag (a transaction's), not from the pool's retrying wrapper.
type Q = any;
const repoClause = (q: Q, rn: RepoNames, repo: string | null | undefined, alias: string) =>
  (repo ? q`AND ${repoFilter(rn, [repo], `${alias}.repo`, `${alias}.repo_id`, q)}` : q``);
const CASE_COLS = (q: Q, now: number) => q`c.id, c.repo, c.repo_id, c.suite, c.name, c.file, c.runs, c.fails, c.skips, c.flakes, c.last_status,
  c.last_seen, c.last_failure_at, c.last_flake_at, c.quarantined_at, ${scoreAt(now, 'c', q)} AS score`;

/** A row under its repository's current name, with `repoId`. */
const current = <T extends { repo: string; repo_id?: number | null }>(rn: RepoNames, r: T, at?: number | null) => {
  const c = rn.of(r.repo, r.repo_id ?? null, at ?? null);
  return { ...r, repo: c.repo, repoId: c.repoId };
};

/** The last HISTORY results of each test, oldest first (the sparkline). */
async function histories(q: Q, orgId: string, ids: number[]): Promise<Map<number, HistoryCell[]>> {
  const out = new Map<number, HistoryCell[]>();
  if (!ids.length) return out;
  const rows = all(await q`
    SELECT case_id, status, flaky, t, duration_ms FROM (
      SELECT case_id, status, flaky, t, duration_ms, id,
             row_number() OVER (PARTITION BY case_id ORDER BY t DESC, id DESC) AS n
      FROM runner_test_results WHERE org_id = ${orgId} AND case_id = ANY(${q.array(ids, 20)})
    ) x WHERE n <= ${HISTORY} ORDER BY case_id, t, id`);
  for (const { case_id, ...cell } of rows as Array<HistoryCell & { case_id: number }>) out.set(case_id, [...(out.get(case_id) ?? []), cell]);
  return out;
}

/** The Tests tab: KPIs, the flakiest, most failing and slowest tests with their history, the repositories and the last uploads. */
export async function summary(orgId: string, f: Filter, now = Date.now()) {
  const rn = await repoNames(orgId);
  return sql.begin(async (q: Q) => {
  const days = Math.min(90, Math.max(1, f.days ?? 14));
  const since = now - days * DAY;
  const [k] = all(await q`
    SELECT COUNT(*) AS results, COUNT(*) FILTER (WHERE status = 'failed') AS failed, COUNT(DISTINCT case_id) AS tests,
           SUM(duration_ms)::bigint AS duration_ms
    FROM runner_test_results r WHERE r.org_id = ${orgId} AND r.t >= ${since} ${repoClause(q, rn, f.repo, 'r')}`);
  const [c] = all(await q`
    SELECT COUNT(*) FILTER (WHERE ${scoreAt(now, 'c', q)} >= 0.5)::int AS flaky,
           COUNT(*) FILTER (WHERE c.quarantined_at IS NOT NULL)::int AS quarantined,
           COUNT(*) FILTER (WHERE ${scoreAt(now, 'c', q)} >= ${f.threshold} AND c.quarantined_at IS NULL)::int AS suggested
    FROM runner_test_cases c WHERE c.org_id = ${orgId} ${repoClause(q, rn, f.repo, 'c')}`);

  const flakiest = all(await q`
    SELECT ${CASE_COLS(q, now)} FROM runner_test_cases c
    WHERE c.org_id = ${orgId} ${repoClause(q, rn, f.repo, 'c')} AND c.flaky_score > 0 AND ${scoreAt(now, 'c', q)} >= 0.05
    ORDER BY score DESC, c.last_flake_at DESC LIMIT 20`);
  const failing = all(await q`
    SELECT ${CASE_COLS(q, now)}, w.runs AS window_runs, w.fails AS window_fails FROM (
      SELECT case_id, COUNT(*) AS runs, COUNT(*) FILTER (WHERE status = 'failed') AS fails
      FROM runner_test_results r WHERE r.org_id = ${orgId} AND r.t >= ${since} ${repoClause(q, rn, f.repo, 'r')}
      GROUP BY case_id HAVING COUNT(*) FILTER (WHERE status = 'failed') > 0
    ) w JOIN runner_test_cases c ON c.id = w.case_id AND c.org_id = ${orgId}
    ORDER BY w.fails DESC, c.last_failure_at DESC LIMIT 20`);
  const slowest = all(await q`
    SELECT ${CASE_COLS(q, now)}, w.p50 AS p50_ms, w.p95 AS p95_ms, w.runs AS window_runs FROM (
      SELECT case_id, COUNT(*) AS runs,
             percentile_disc(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50,
             percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95
      FROM runner_test_results r WHERE r.org_id = ${orgId} AND r.t >= ${since} AND r.duration_ms IS NOT NULL ${repoClause(q, rn, f.repo, 'r')}
      GROUP BY case_id
    ) w JOIN runner_test_cases c ON c.id = w.case_id AND c.org_id = ${orgId}
    ORDER BY w.p95 DESC LIMIT 20`);
  const hist = await histories(q, orgId, [...new Set([...flakiest, ...failing, ...slowest].map(r => r.id))]);
  const withHistory = <T extends CaseRow>(rows: T[]) => rows.map(r => ({ ...current(rn, r), history: hist.get(r.id) ?? [] }));

  // One entry per repository, under its current name.
  const repos = [...new Set((await q`
    SELECT DISTINCT repo, repo_id FROM runner_test_cases WHERE org_id = ${orgId}`).map((r: { repo: string; repo_id: string | null }) => rn.of(r.repo, r.repo_id).repo))].sort();
  const uploads = all(await q`
    SELECT id, repo, repo_id, branch, sha, workflow, job_name, job_id, run_id, run_attempt, filename, format, bytes, tests, failed,
           skipped, flaky, created_at
    FROM runner_test_uploads u WHERE u.org_id = ${orgId} ${repoClause(q, rn, f.repo, 'u')} ORDER BY created_at DESC, id DESC LIMIT 10`)
    .map(u => current(rn, u, u.created_at));
  return {
    days, threshold: f.threshold, repos,
    kpis: { ...k!, ...c! },
    flakiest: withHistory(flakiest), failing: withHistory(failing), slowest: withHistory(slowest), uploads,
  };
  });
}

/** One test: its row and the last 100 results with the job each came from. Null if not this org's. */
export async function caseDetail(orgId: string, id: number, threshold: number, now = Date.now()) {
  const rn = await repoNames(orgId);
  return sql.begin(async (q: Q) => {
  const [c] = all(await q`
    SELECT ${CASE_COLS(q, now)}, c.last_message, c.first_seen FROM runner_test_cases c WHERE c.org_id = ${orgId} AND c.id = ${id}`);
  if (!c) return null;
  // The job: by id once known; before that, by the runner that uploaded.
  const results = all(await q`
    SELECT r.id, r.status, r.duration_ms, r.flaky, r.retries, r.message, r.t, r.sha,
           u.branch, u.workflow, u.job_name, u.run_id, u.run_attempt, u.filename, u.runner_name,
           j.id AS job_id, j.name AS job, j.html_url, j.conclusion
    FROM runner_test_results r
    JOIN runner_test_uploads u ON u.id = r.upload_id AND u.org_id = ${orgId}
    LEFT JOIN LATERAL (
      SELECT id, name, html_url, conclusion FROM runner_jobs j
      WHERE j.org_id = ${orgId} AND (j.id = u.job_id OR (u.job_id IS NULL AND j.runner_name = u.runner_name))
      ORDER BY j.created_at DESC LIMIT 1
    ) j ON true
    WHERE r.org_id = ${orgId} AND r.case_id = ${id}
    ORDER BY r.t DESC, r.id DESC LIMIT 100`);
  return { case: { ...current(rn, c), suggested: c.score >= threshold && c.quarantined_at == null }, threshold, results };
  });
}

/** Mark (or unmark) a test quarantined. False if it is not this org's. */
export async function setQuarantine(orgId: string, id: number, on: boolean, userId: string | null, now = Date.now()): Promise<boolean> {
  const r = await sql`UPDATE runner_test_cases SET quarantined_at = ${on ? now : null}, quarantined_by = ${on ? userId : null}
                      WHERE org_id = ${orgId} AND id = ${id}`;
  return r.count > 0;
}

/** Quarantined tests and suggestions (score at or above the threshold), a list a workflow can consume. */
export async function quarantine(orgId: string, f: Filter, now = Date.now()) {
  const rn = await repoNames(orgId);
  return sql.begin(async (q: Q) => all(await q`
    SELECT ${CASE_COLS(q, now)}, (c.quarantined_at IS NULL) AS suggested FROM runner_test_cases c
    WHERE c.org_id = ${orgId} ${repoClause(q, rn, f.repo, 'c')}
      AND (c.quarantined_at IS NOT NULL OR ${scoreAt(now, 'c', q)} >= ${f.threshold})
    ORDER BY c.quarantined_at IS NULL, score DESC` as Array<CaseRow & { suggested: boolean }>).map(r => current(rn, r)));
}
