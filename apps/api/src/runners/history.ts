// Runners: an org's run history. The list, the chart's summary, the filter
// facets and one run with its jobs. api/runners.ts is the HTTP shell.
//
// Two views over the same filters. Jobs: every job that asked for a runner
// label (runner_jobs). Workflows: GitHub workflow runs with at least one such
// job (runner_runs), used once run rows cover 95% of the org's jobs of the
// last week (the App may not be subscribed to workflow_run).
//
// A job cancelled (or skipped) before any runner took it gets a started_at
// from GitHub anyway; it never started, so it has no queue time, no duration
// and no start (jStart). Times out are ISO strings, durations milliseconds.

import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { orgSpecLimits } from '../config';
import type { AuthCtx } from '../auth';
import { parseLabel, whyUnavailable } from './labels';
import { readyRunnerTemplates } from './image';

// ── filters ────────────────────────────────────────────────────────────────

export type View = 'workflows' | 'jobs';
export const STATES = ['ok', 'fail', 'cancelled', 'running', 'queued'] as const;
export type RunState = (typeof STATES)[number];
export const RANGES = { '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '12h': 43_200_000, '1d': 86_400_000, '2d': 172_800_000, '7d': 7 * 86_400_000 } as const;
export const MAX_SPAN_MS = 31 * 86_400_000;
const DIMS = ['repo', 'workflow', 'branch', 'actor', 'label'] as const;
type Dim = (typeof DIMS)[number];

export type Filters = {
  view: View | 'auto'; from: number; to: number;
  repo: string[]; workflow: string[]; branch: string[]; actor: string[]; label: string[]; status: RunState[];
  q: string; sort: 'duration' | 'queue' | null; dir: 'asc' | 'desc'; cursor: string | null; limit: number;
  /** The chart's y in the Jobs view. */
  y: 'duration' | 'queue';
};

const time = (s: string | null | undefined) => {
  if (!s) return null;
  const n = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
  return Number.isFinite(n) ? n : null;
};

/** The filters of a query string; anything out of bounds is clamped, never refused. */
export function parseFilters(p: URLSearchParams, now = Date.now()): Filters {
  const list = (k: string) => [...new Set(p.getAll(k).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean))].slice(0, 50);
  let to = time(p.get('to')), from = time(p.get('from'));
  if (from == null || to == null) {
    const span = RANGES[(p.get('range') ?? '1d') as keyof typeof RANGES] ?? RANGES['1d'];
    to = to ?? now;
    from = from ?? to - span;
  }
  if (to <= from) to = from + 60_000;
  if (to - from > MAX_SPAN_MS) from = to - MAX_SPAN_MS;
  const v = p.get('view'), sort = p.get('sort');
  return {
    view: v === 'jobs' || v === 'workflows' ? v : 'auto', from, to,
    repo: list('repo'), workflow: list('workflow'), branch: list('branch'), actor: list('actor'), label: list('label'),
    status: list('status').filter((s): s is RunState => (STATES as readonly string[]).includes(s)),
    q: (p.get('q') ?? '').trim().slice(0, 200),
    sort: sort === 'duration' || sort === 'queue' ? sort : null,
    dir: p.get('dir') === 'asc' ? 'asc' : 'desc',
    cursor: p.get('cursor'),
    limit: Math.max(1, Math.min(200, Number(p.get('limit')) || 50)),
    y: p.get('y') === 'queue' ? 'queue' : 'duration',
  };
}

// ── SQL pieces ─────────────────────────────────────────────────────────────

const rows = async <T>(q: SQL): Promise<T[]> => (await db.execute(q)) as unknown as T[];
const all = (parts: SQL[]): SQL => sql.join(parts, sql` AND `);
const inList = (xs: readonly string[]) => sql`(${sql.join(xs.map((x) => sql`${x}`), sql`, `)})`;
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const at = (t: number) => sql`${new Date(t).toISOString()}::timestamptz`;
/** Milliseconds of an interval. */
const msOf = (i: SQL) => sql`(extract(epoch FROM ${i}) * 1000)::float8`;
const iso = (d: unknown) => (d == null ? null : new Date(d as string).toISOString());
const num = (v: unknown) => (v == null ? null : Number(v));

const NOT_RAN = ['cancelled', 'skipped', 'neutral', 'stale'];
const NOT_RAN_SQL = inList(NOT_RAN);

const stateOf = (a: 'j' | 'r') => sql.raw(`CASE WHEN ${a}.status = 'in_progress' THEN 'running' WHEN ${a}.status <> 'completed' THEN 'queued'
  WHEN ${a}.conclusion = 'success' THEN 'ok' WHEN ${a}.conclusion IN ('${NOT_RAN.join("', '")}') THEN 'cancelled' ELSE 'fail' END`);

function stateIs(a: 'j' | 'r', s: RunState): SQL {
  const st = sql.raw(`${a}.status`), c = sql.raw(`${a}.conclusion`);
  switch (s) {
    case 'running': return sql`${st} = 'in_progress'`;
    case 'queued': return sql`${st} NOT IN ('in_progress', 'completed')`;
    case 'ok': return sql`(${st} = 'completed' AND ${c} = 'success')`;
    case 'cancelled': return sql`(${st} = 'completed' AND ${c} IN ${NOT_RAN_SQL})`;
    case 'fail': return sql`(${st} = 'completed' AND COALESCE(${c}, '') <> 'success' AND COALESCE(${c}, '') NOT IN ${NOT_RAN_SQL})`;
  }
}

/**
 * A job's start; NULL while it is still queued (GitHub's queued event already
 * carries a started_at equal to created_at, which would read as a 0s wait) and
 * for one cancelled or skipped before any runner took it.
 */
const jStart = sql`(CASE WHEN j.status NOT IN ('in_progress', 'completed') THEN NULL
  WHEN j.status = 'completed' AND COALESCE(j.conclusion, '') IN ${NOT_RAN_SQL}
  AND (j.runner_name IS NULL OR COALESCE(j.completed_at, j.started_at) <= j.started_at) THEN NULL ELSE j.started_at END)`;
/** jStart is not NULL, over runner_jobs without an alias: a queue-time aggregate counts only jobs a runner took. */
export const PICKED_UP = sql`(status IN ('in_progress', 'completed') AND started_at IS NOT NULL
  AND NOT (status = 'completed' AND COALESCE(conclusion, '') IN ${NOT_RAN_SQL}
           AND (runner_name IS NULL OR COALESCE(completed_at, started_at) <= started_at)))`;

/** Duration so far: jobs start to end, runs created to end. */
const durOf = (a: 'j' | 'r', now: number) => a === 'j'
  ? sql`CASE WHEN ${jStart} IS NULL THEN NULL ELSE ${msOf(sql`COALESCE(j.completed_at, CASE WHEN j.status = 'completed' THEN ${jStart} ELSE ${at(now)} END) - ${jStart}`)} END`
  : sql`CASE WHEN r.status NOT IN ('in_progress', 'completed') THEN NULL ELSE ${msOf(sql`COALESCE(r.completed_at, ${at(now)}) - r.created_at`)} END`;
/** A job's wait (created to start); NULL for a finished job that never started. */
const queueOf = (now: number) => sql`CASE WHEN ${jStart} IS NULL AND j.status = 'completed' THEN NULL ELSE ${msOf(sql`COALESCE(${jStart}, ${at(now)}) - j.created_at`)} END`;

const JOBS_FROM = sql`runner_jobs j LEFT JOIN runner_runs r ON r.org_id = j.org_id AND r.id = j.run_id`;
const HAS_JOB = sql`EXISTS (SELECT 1 FROM runner_jobs j WHERE j.org_id = r.org_id AND j.run_id = r.id)`;

/** The WHERE of a view: org, range, every filter but `omit`, and status unless `status` is false. */
function where(orgId: string, view: View, f: Filters, o: { omit?: Dim; status?: boolean } = {}): SQL {
  const has = (d: Dim) => d !== o.omit && f[d].length > 0;
  const parts: SQL[] = [];
  if (view === 'jobs') {
    parts.push(sql`j.org_id = ${orgId}`, sql`j.created_at >= ${at(f.from)}`, sql`j.created_at < ${at(f.to)}`);
    if (has('repo')) parts.push(sql`j.repo IN ${inList(f.repo)}`);
    if (has('workflow')) parts.push(sql`j.workflow IN ${inList(f.workflow)}`);
    if (has('branch')) parts.push(sql`j.head_branch IN ${inList(f.branch)}`);
    if (has('label')) parts.push(sql`j.label IN ${inList(f.label)}`);
    if (has('actor')) parts.push(sql`r.actor IN ${inList(f.actor)}`);
  } else {
    parts.push(sql`r.org_id = ${orgId}`, sql`r.created_at >= ${at(f.from)}`, sql`r.created_at < ${at(f.to)}`, HAS_JOB);
    if (has('repo')) parts.push(sql`r.repo IN ${inList(f.repo)}`);
    if (has('workflow')) parts.push(sql`r.workflow IN ${inList(f.workflow)}`);
    if (has('branch')) parts.push(sql`r.head_branch IN ${inList(f.branch)}`);
    if (has('actor')) parts.push(sql`r.actor IN ${inList(f.actor)}`);
    if (has('label')) parts.push(sql`EXISTS (SELECT 1 FROM runner_jobs j WHERE j.org_id = r.org_id AND j.run_id = r.id AND j.label IN ${inList(f.label)})`);
  }
  if (o.status !== false && f.status.length) {
    const a = view === 'jobs' ? 'j' : 'r';
    parts.push(sql`(${sql.join(f.status.map((s) => stateIs(a, s)), sql` OR `)})`);
  }
  if (f.q) parts.push(search(view, f.q));
  return all(parts);
}

/** Workflow, job, title, branch, actor, repository, #PR, or a SHA prefix (4+ hex characters). */
function search(view: View, q: string): SQL {
  const pr = /^#(\d{1,9})$/.exec(q);
  if (pr) return sql`r.pr_number = ${Number(pr[1])}`;
  const p = like(q);
  const sha = /^[0-9a-f]{4,40}$/i.test(q) ? `${q.toLowerCase()}%` : null;
  if (view === 'jobs') {
    return sql`(j.workflow ILIKE ${p} OR j.name ILIKE ${p} OR j.head_branch ILIKE ${p} OR r.title ILIKE ${p} OR r.actor ILIKE ${p}
      OR j.repo ILIKE ${p}${sha ? sql` OR j.head_sha LIKE ${sha}` : sql``})`;
  }
  return sql`(r.workflow ILIKE ${p} OR r.title ILIKE ${p} OR r.head_branch ILIKE ${p} OR r.actor ILIKE ${p} OR r.repo ILIKE ${p}
    ${sha ? sql`OR r.head_sha LIKE ${sha}` : sql``}
    OR EXISTS (SELECT 1 FROM runner_jobs j WHERE j.org_id = r.org_id AND j.run_id = r.id AND j.name ILIKE ${p}))`;
}

// ── per-org facts (cached a minute) ────────────────────────────────────────

const cache = new Map<string, { at: number; v: Promise<unknown> }>();
export function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < ttl) return hit.v as Promise<T>;
  const v = fn();
  cache.set(key, { at: now, v });
  v.catch(() => cache.delete(key));
  if (cache.size > 2000) cache.delete(cache.keys().next().value!);
  return v;
}
/** Forget the cached coverage and baselines (tests). */
export const clearHistoryCaches = () => cache.clear();

export const COVERAGE_GATE = 0.95;
/** Share of the org's jobs of the last 7 days whose run is on record. */
export function coverage(orgId: string, now = Date.now()): Promise<number> {
  return cached(`cov:${orgId}`, 60_000, async () => {
    const [r] = await rows<{ n: number; covered: number }>(sql`
      SELECT count(*)::int AS n, count(r.id)::int AS covered FROM ${JOBS_FROM}
      WHERE j.org_id = ${orgId} AND j.created_at > ${at(now - 7 * 86_400_000)}`);
    return r && r.n ? r.covered / r.n : 0;
  });
}

async function resolveView(orgId: string, f: Filters): Promise<{ view: View; coverage: number }> {
  const c = await coverage(orgId);
  return { view: c >= COVERAGE_GATE ? (f.view === 'jobs' ? 'jobs' : 'workflows') : 'jobs', coverage: c };
}

type Baseline = { p50: number; p90: number; n: number };
/** Each workflow's successful-run duration over 14 days, by repository and workflow. */
const workflowBaselines = (orgId: string, now: number) => cached(`wf:${orgId}`, 60_000, async () => {
  const got = await rows<{ repo: string; workflow: string; n: number; p50: number; p90: number }>(sql`
    SELECT r.repo, r.workflow, count(*)::int AS n,
           percentile_disc(0.5) WITHIN GROUP (ORDER BY ${msOf(sql`r.completed_at - r.created_at`)}) AS p50,
           percentile_disc(0.9) WITHIN GROUP (ORDER BY ${msOf(sql`r.completed_at - r.created_at`)}) AS p90
    FROM runner_runs r WHERE r.org_id = ${orgId} AND r.created_at > ${at(now - 14 * 86_400_000)} AND r.status = 'completed'
      AND r.conclusion = 'success' AND r.completed_at IS NOT NULL AND ${HAS_JOB}
    GROUP BY r.repo, r.workflow`);
  return new Map(got.map((b) => [`${b.repo}\n${b.workflow}`, { p50: Number(b.p50), p90: Number(b.p90), n: b.n } satisfies Baseline]));
});
/** Each label's queue p90 over 7 days. */
const labelQueueP90 = (orgId: string, now: number) => cached(`lq:${orgId}`, 60_000, async () => {
  const got = await rows<{ label: string; p90: number }>(sql`
    SELECT label, percentile_disc(0.9) WITHIN GROUP (ORDER BY ${msOf(sql`started_at - created_at`)}) AS p90
    FROM runner_jobs WHERE org_id = ${orgId} AND created_at > ${at(now - 7 * 86_400_000)} AND ${PICKED_UP} GROUP BY label`);
  return new Map(got.map((r) => [r.label, Number(r.p90)]));
});

// ── why a queued job waits ─────────────────────────────────────────────────

const NEXT_MACHINE = { short: 'Next free machine', long: 'Waiting for the next free machine.' };
type Waits = (label: string) => { short: string; long: string };

/** Why a queued job of each label waits, for this org on this deployment. */
async function waitsFor(auth: AuthCtx): Promise<Waits> {
  const limits = orgSpecLimits(auth.orgId);
  const ready = await readyRunnerTemplates();
  return (label) => {
    const l = parseLabel(label);
    if (!l) return { short: 'Unknown label', long: 'this label is not a runner machine: the job stays queued' };
    return whyUnavailable(l, limits, ready.has(l.image)) ?? NEXT_MACHINE;
  };
}

/** "4 vCPU · 16 GB · Ubuntu 24.04". */
export function machineOf(label: string): string | null {
  const l = parseLabel(label);
  return l ? `${l.vcpu} vCPU · ${l.size.ramMb / 1024} GB · ${l.os}` : null;
}

// ── the list ───────────────────────────────────────────────────────────────

type Cursor = { k: 'key'; t: string; id: number } | { k: 'off'; n: number };
const encodeCursor = (c: Cursor) => Buffer.from(c.k === 'key' ? `k|${c.t}|${c.id}` : `o|${c.n}`).toString('base64url');
function decodeCursor(s: string | null): Cursor | null {
  if (!s) return null;
  const [k, a, b] = Buffer.from(s, 'base64url').toString().split('|');
  if (k === 'k' && a && Number.isFinite(Date.parse(a)) && /^\d+$/.test(b ?? '')) return { k: 'key', t: a, id: Number(b) };
  if (k === 'o' && /^\d+$/.test(a ?? '')) return { k: 'off', n: Math.min(Number(a), 100_000) };
  return null;
}
// Exact to the microsecond, so a keyset page never skips or repeats a row.
const tsText = (col: SQL) => sql`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

type JobRow = {
  id: string; run_id: string; repo: string; workflow: string | null; name: string; label: string; status: string; conclusion: string | null;
  html_url: string | null; head_branch: string | null; head_sha: string | null; created_at: string; started_at: string | null;
  completed_at: string | null; sandbox_id: string | null; state: RunState; queue_ms: number | null; duration_ms: number | null; t: string;
  actor: string | null; actor_avatar: string | null; title: string | null; pr_number: number | null;
};
type RunRow = {
  id: string; repo: string; workflow: string; run_number: number | null; run_attempt: number; event: string | null; title: string | null;
  actor: string | null; actor_avatar: string | null; head_branch: string | null; head_sha: string | null; pr_number: number | null;
  status: string; conclusion: string | null; html_url: string | null; created_at: string; completed_at: string | null;
  state: RunState; duration_ms: number | null; failed_job: string | null; queued_label: string | null; t: string;
};

/** GET /v1/runners/runs: newest first, keyset-paged; or by duration (or queue) with offset paging. */
export async function listRuns(auth: AuthCtx, f: Filters, now = Date.now()) {
  const orgId = auth.orgId;
  const [{ view, coverage: cov }, waits] = await Promise.all([resolveView(orgId, f), waitsFor(auth)]);
  const c = decodeCursor(f.cursor);
  const a = view === 'jobs' ? 'j' : 'r';
  const sortExpr = f.sort === 'queue' && view === 'jobs' ? queueOf(now) : f.sort ? durOf(a, now) : null;
  const keyset = !sortExpr;
  const extra: SQL[] = [];
  if (keyset && c?.k === 'key') extra.push(sql.raw(`(${a}.created_at, ${a}.id) < `).append(sql`(${c.t}::timestamptz, ${c.id})`));
  const w = all([where(orgId, view, f), ...extra]);
  const order = keyset ? sql.raw(`${a}.created_at DESC, ${a}.id DESC`)
    : sql`${sortExpr!} ${sql.raw(f.dir === 'asc' ? 'ASC' : 'DESC')} NULLS LAST, ${sql.raw(`${a}.id`)} DESC`;
  const offset = !keyset && c?.k === 'off' ? c.n : 0;

  let out: unknown[];
  let last: { t: string; id: number } | null = null;
  let more: boolean;
  if (view === 'jobs') {
    const [found, lq] = await Promise.all([rows<JobRow>(sql`
      SELECT j.id, j.run_id, j.repo, j.workflow, j.name, j.label, j.status, j.conclusion, j.html_url, j.head_branch, j.head_sha,
             j.created_at, ${jStart} AS started_at, j.completed_at, j.sandbox_id, ${stateOf('j')} AS state,
             CASE WHEN ${jStart} IS NOT NULL THEN ${msOf(sql`${jStart} - j.created_at`)}
                  WHEN j.status NOT IN ('in_progress', 'completed') THEN ${msOf(sql`${at(now)} - j.created_at`)} END AS queue_ms,
             ${durOf('j', now)} AS duration_ms, ${tsText(sql`j.created_at`)} AS t,
             r.actor, r.actor_avatar, r.title, r.pr_number
      FROM ${JOBS_FROM} WHERE ${w} ORDER BY ${order} LIMIT ${f.limit + 1} OFFSET ${offset}`), labelQueueP90(orgId, now)]);
    more = found.length > f.limit;
    const page = found.slice(0, f.limit);
    out = page.map((j) => ({
      kind: 'job', id: Number(j.id), run_id: Number(j.run_id), repo: j.repo, workflow: j.workflow, name: j.name, label: j.label,
      state: j.state, status: j.status, conclusion: j.conclusion, html_url: j.html_url, branch: j.head_branch, sha: j.head_sha,
      created_at: iso(j.created_at), started_at: iso(j.started_at), completed_at: iso(j.completed_at),
      queue_ms: num(j.queue_ms), duration_ms: num(j.duration_ms), sandbox_id: j.sandbox_id,
      actor: j.actor, avatar: j.actor_avatar, title: j.title, pr: j.pr_number,
      label_queue_p90_ms: lq.get(j.label) ?? null, waiting: j.state === 'queued' ? waits(j.label).short : null,
    }));
    const l = page[page.length - 1];
    if (l) last = { t: l.t, id: Number(l.id) };
  } else {
    const [found, base] = await Promise.all([rows<RunRow>(sql`
      SELECT r.id, r.repo, r.workflow, r.run_number, r.run_attempt, r.event, r.title, r.actor, r.actor_avatar, r.head_branch, r.head_sha,
             r.pr_number, r.status, r.conclusion, r.html_url, r.created_at, r.completed_at, ${stateOf('r')} AS state,
             ${durOf('r', now)} AS duration_ms, ${tsText(sql`r.created_at`)} AS t,
             (SELECT j.name FROM runner_jobs j WHERE j.org_id = r.org_id AND j.run_id = r.id AND j.status = 'completed'
                AND COALESCE(j.conclusion, '') <> 'success' AND COALESCE(j.conclusion, '') NOT IN ${NOT_RAN_SQL}
                ORDER BY j.completed_at LIMIT 1) AS failed_job,
             (SELECT j.label FROM runner_jobs j WHERE j.org_id = r.org_id AND j.run_id = r.id AND j.status NOT IN ('in_progress', 'completed')
                ORDER BY j.created_at LIMIT 1) AS queued_label
      FROM runner_runs r WHERE ${w} ORDER BY ${order} LIMIT ${f.limit + 1} OFFSET ${offset}`), workflowBaselines(orgId, now)]);
    more = found.length > f.limit;
    const page = found.slice(0, f.limit);
    out = page.map((r) => {
      const b = base.get(`${r.repo}\n${r.workflow}`);
      return {
        kind: 'run', id: Number(r.id), run_id: Number(r.id), repo: r.repo, workflow: r.workflow, run_number: r.run_number,
        attempt: r.run_attempt, event: r.event, title: r.title, actor: r.actor, avatar: r.actor_avatar, branch: r.head_branch,
        sha: r.head_sha, pr: r.pr_number, state: r.state, html_url: r.html_url, created_at: iso(r.created_at),
        completed_at: iso(r.completed_at), duration_ms: num(r.duration_ms),
        failed_job: r.state === 'fail' ? r.failed_job : null,
        waiting: r.state === 'queued' ? (r.queued_label ? waits(r.queued_label).short : NEXT_MACHINE.short) : null,
        workflow_p50_ms: b?.p50 ?? null, workflow_p90_ms: b?.p90 ?? null, workflow_runs_14d: b?.n ?? 0,
      };
    });
    const l = page[page.length - 1];
    if (l) last = { t: l.t, id: Number(l.id) };
  }
  const next = !more ? null : keyset ? (last ? encodeCursor({ k: 'key', ...last }) : null) : encodeCursor({ k: 'off', n: offset + f.limit });
  // Why the first page is empty: never a job, the filters, or this range.
  let empty: 'never' | 'filters' | 'range' | null = null;
  if (!out.length && !c) {
    const filtered = f.q || f.status.length || DIMS.some((d) => f[d].length);
    empty = filtered ? 'filters'
      : (await rows(sql`SELECT 1 FROM runner_jobs WHERE org_id = ${orgId} LIMIT 1`)).length ? 'range' : 'never';
  }
  return { view, coverage: cov, rows: out, next, empty };
}

// ── the chart's summary ────────────────────────────────────────────────────

export const MAX_POINTS = 3000;

/**
 * GET /v1/runners/runs/summary: counts by state (every filter but status),
 * p50/p90/p99 and the queue p50 (every filter), up to 3,000 points (every
 * failed, running and cancelled one, then successes sampled evenly through
 * time), and why queued jobs wait. Point names, branches and titles come once, in `dict`.
 */
export async function runsSummary(auth: AuthCtx, f: Filters, now = Date.now()) {
  const orgId = auth.orgId;
  const [{ view, coverage: cov }, waits] = await Promise.all([resolveView(orgId, f), waitsFor(auth)]);
  const a = view === 'jobs' ? 'j' : 'r';
  const from = view === 'jobs' ? JOBS_FROM : sql`runner_runs r`;
  const w = where(orgId, view, f);
  const ws = where(orgId, view, f, { status: false });
  const d = durOf(a, now);
  const done = sql.raw(`${a}.status = 'completed'`);
  const queueY = f.y === 'queue' && view === 'jobs';
  const y = queueY ? queueOf(now) : d;
  const [counts, [stats], waiting] = await Promise.all([
    rows<{ state: RunState; n: number }>(sql`SELECT ${stateOf(a)} AS state, count(*)::int AS n FROM ${from} WHERE ${ws} GROUP BY 1`),
    rows<{ p50: number | null; p90: number | null; p99: number | null; qp50: number | null; n_ok: number; n_other: number }>(sql`
      SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY ${d}) FILTER (WHERE ${done}) AS p50,
             percentile_disc(0.9) WITHIN GROUP (ORDER BY ${d}) FILTER (WHERE ${done}) AS p90,
             -- The y cap: finished work only, so one run stuck for hours does not flatten the rest.
             percentile_disc(0.99) WITHIN GROUP (ORDER BY ${y}) FILTER (WHERE ${queueY ? sql`${jStart} IS NOT NULL` : done}) AS p99,
             ${view === 'jobs' ? sql`percentile_disc(0.5) WITHIN GROUP (ORDER BY ${msOf(sql`${jStart} - j.created_at`)}) FILTER (WHERE ${jStart} IS NOT NULL)` : sql`NULL::float8`} AS qp50,
             count(*) FILTER (WHERE ${stateIs(a, 'ok')})::int AS n_ok,
             count(*) FILTER (WHERE ${stateIs(a, 'fail')} OR ${stateIs(a, 'cancelled')} OR ${stateIs(a, 'running')})::int AS n_other
      FROM ${from} WHERE ${w}`),
    view === 'jobs'
      ? rows<{ label: string; n: number }>(sql`SELECT j.label, count(*)::int AS n FROM ${from} WHERE ${ws} AND ${stateIs('j', 'queued')} GROUP BY 1`)
      : rows<{ label: string; n: number }>(sql`SELECT COALESCE(q.label, '') AS label, count(*)::int AS n FROM runner_runs r
          LEFT JOIN LATERAL (SELECT j.label FROM runner_jobs j WHERE j.org_id = r.org_id AND j.run_id = r.id
                             AND j.status NOT IN ('in_progress', 'completed') ORDER BY j.created_at LIMIT 1) q ON true
          WHERE ${ws} AND ${stateIs('r', 'queued')} GROUP BY 1`),
  ]);
  const plotted = stats!.n_ok + stats!.n_other;
  const okBudget = Math.max(0, MAX_POINTS - stats!.n_other);
  const step = stats!.n_ok > okBudget ? Math.ceil(stats!.n_ok / Math.max(1, okBudget)) : 1;
  type P = { t: string; ms: number; state: RunState; id: string; run_id: string; name: string; branch: string | null; title: string | null };
  const sample = (base: SQL) => sql`
    WITH b AS (${base})
    SELECT t, ms, state, id, run_id, name, branch, title FROM (
      (SELECT t, ms, state, id, run_id, name, branch, title FROM b WHERE state <> 'ok' ORDER BY (state IN ('fail', 'running')) DESC, t DESC LIMIT ${MAX_POINTS})
      UNION ALL
      SELECT t, ms, state, id, run_id, name, branch, title FROM (SELECT *, row_number() OVER (ORDER BY t) AS rn FROM b WHERE state = 'ok') s
      WHERE (rn - 1) % ${step} = 0 AND (rn - 1) / ${step} < ${okBudget}) x`;
  const pts = plotted === 0 ? [] : await rows<P>(view === 'jobs'
    ? sample(sql`SELECT j.created_at AS t, ${y} AS ms, ${stateOf('j')} AS state, j.id, j.run_id,
        COALESCE(j.workflow || ' › ', '') || j.name AS name, j.head_branch AS branch, r.title
        FROM ${from} WHERE ${w} AND ${jStart} IS NOT NULL`)
    : sample(sql`SELECT r.created_at AS t, ${y} AS ms, ${stateOf('r')} AS state, r.id, r.id AS run_id, r.workflow AS name,
        r.head_branch AS branch, r.title FROM runner_runs r WHERE ${w} AND r.status IN ('in_progress', 'completed')`));
  const dict = { names: [] as string[], branches: [] as string[], titles: [] as string[] };
  const idx = (list: string[], m: Map<string, number>, v: string | null) => {
    if (v == null) return -1;
    let i = m.get(v);
    if (i == null) { i = list.length; list.push(v); m.set(v, i); }
    return i;
  };
  const nm = new Map<string, number>(), bm = new Map<string, number>(), tm = new Map<string, number>();
  // [t (epoch ms), ms, state, id, run id, name, branch, title] with the strings as indexes into `dict`.
  const points = pts.map((p) => [new Date(p.t).getTime(), Math.max(0, Number(p.ms)), p.state, Number(p.id), Number(p.run_id),
    idx(dict.names, nm, p.name), idx(dict.branches, bm, p.branch), idx(dict.titles, tm, p.title ? p.title.slice(0, 120) : null)] as const)
    .sort((x, z) => x[0] - z[0]);
  const byReason = new Map<string, number>();
  for (const q of waiting) {
    const r = q.label ? waits(q.label).short : NEXT_MACHINE.short;
    byReason.set(r, (byReason.get(r) ?? 0) + q.n);
  }
  const c = Object.fromEntries(STATES.map((s) => [s, 0])) as Record<RunState, number>;
  for (const r of counts) c[r.state] = r.n;
  return {
    view, coverage: cov, from: new Date(f.from).toISOString(), to: new Date(f.to).toISOString(),
    counts: c, p50_ms: num(stats!.p50), p90_ms: num(stats!.p90), p99_ms: num(stats!.p99), queue_p50_ms: num(stats!.qp50),
    total: plotted, sampled: points.length < plotted, points, dict,
    waiting: [...byReason].sort((x, z) => z[1] - x[1]).map(([reason, n]) => ({ reason, n })),
  };
}

// ── facets ─────────────────────────────────────────────────────────────────

/** GET /v1/runners/runs/facets: the top 50 values of each filter with counts, under the other filters. */
export async function runsFacets(auth: AuthCtx, f: Filters) {
  const orgId = auth.orgId;
  const { view } = await resolveView(orgId, f);
  const col = (d: Dim) => sql.raw(view === 'jobs'
    ? ({ repo: 'j.repo', workflow: 'j.workflow', branch: 'j.head_branch', actor: 'r.actor', label: 'j.label' })[d]
    : ({ repo: 'r.repo', workflow: 'r.workflow', branch: 'r.head_branch', actor: 'r.actor', label: 'j.label' })[d]);
  const one = async (d: Dim) => {
    const w = where(orgId, view, f, { omit: d });
    const got = view === 'jobs'
      ? await rows<{ v: string; n: number }>(sql`SELECT ${col(d)} AS v, count(*)::int AS n FROM ${JOBS_FROM}
          WHERE ${w} AND ${col(d)} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 50`)
      : d === 'label'
        ? await rows<{ v: string; n: number }>(sql`SELECT j.label AS v, count(DISTINCT r.id)::int AS n
            FROM runner_runs r JOIN runner_jobs j ON j.org_id = r.org_id AND j.run_id = r.id WHERE ${w} GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 50`)
        : await rows<{ v: string; n: number }>(sql`SELECT ${col(d)} AS v, count(*)::int AS n FROM runner_runs r
            WHERE ${w} AND ${col(d)} IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 50`);
    return [d, got.map((r) => ({ value: r.v, n: r.n }))] as const;
  };
  return { view, ...Object.fromEntries(await Promise.all(DIMS.map(one))) as Record<Dim, Array<{ value: string; n: number }>> };
}

// ── one run ────────────────────────────────────────────────────────────────

export type Segment = { key: 'queue' | 'boot' | 'pickup' | 'run' | 'teardown'; ms: number };
type TimelineIn = {
  created: number; started: number | null; completed: number | null; status: string;
  vmCreated: number | null; vmReady: number | null; vmFinished: number | null;
};

/** queue, boot, pickup, run, teardown: from what was recorded (the runner VM's row, when it is this job's). */
export function timeline(j: TimelineIn, now = Date.now()): Segment[] {
  const out: Segment[] = [];
  const add = (key: Segment['key'], v: number | null | undefined) => { if (v != null && v > 0) out.push({ key, ms: v }); };
  const end = j.completed ?? (j.started ? (j.status === 'completed' ? j.started : now) : null);
  // A VM started before the job was queued: its boot is not this job's wait.
  if (j.vmCreated != null && j.vmCreated >= j.created - 1_000) {
    add('queue', j.vmCreated - j.created);
    add('boot', j.vmReady ? j.vmReady - j.vmCreated : (j.started ? null : now - j.vmCreated));
    if (j.vmReady && j.started) add('pickup', j.started - j.vmReady);
  } else add('queue', (j.started ?? (j.status === 'completed' ? j.created : now)) - j.created);
  if (j.started && end) add('run', end - j.started);
  if (j.vmFinished && j.completed) add('teardown', j.vmFinished - j.completed);
  return out;
}

const ORDER: Record<RunState, number> = { fail: 0, running: 1, queued: 2, ok: 3, cancelled: 3 };
const ms = (d: unknown) => (d == null ? null : new Date(d as string).getTime());

/**
 * GET /v1/runners/runs/:id: the run (null when only its jobs are on record)
 * and its runner jobs (failed, running, queued, then by start), each with its
 * machine, its VM and its timeline. Null when the org has neither.
 */
export async function runDetail(auth: AuthCtx, runId: number, now = Date.now()) {
  const orgId = auth.orgId;
  const [[run], waits] = await Promise.all([
    rows<RunRow & { started_at: string | null }>(sql`
      SELECT r.*, ${stateOf('r')} AS state, ${durOf('r', now)} AS duration_ms FROM runner_runs r WHERE r.org_id = ${orgId} AND r.id = ${runId}`),
    waitsFor(auth),
  ]);
  type J = {
    id: string; repo: string; workflow: string | null; name: string; label: string; status: string; conclusion: string | null;
    html_url: string | null; head_branch: string | null; head_sha: string | null; created_at: string; started_at: string | null;
    completed_at: string | null; sandbox_id: string | null; runner_name: string | null; state: RunState;
    vm_created: string | null; vm_ready: string | null; vm_finished: string | null; vm_state: string | null;
  };
  const jobs = await rows<J>(sql`
    SELECT j.id, j.repo, j.workflow, j.name, j.label, j.status, j.conclusion, j.html_url, j.head_branch, j.head_sha,
           j.created_at, ${jStart} AS started_at, j.completed_at, j.sandbox_id, j.runner_name, ${stateOf('j')} AS state,
           v.created_at AS vm_created, v.ready_at AS vm_ready, v.finished_at AS vm_finished, v.state AS vm_state
    FROM runner_jobs j LEFT JOIN runner_vms v ON v.sandbox_id = j.sandbox_id AND v.org_id = j.org_id
    WHERE j.org_id = ${orgId} AND j.run_id = ${runId}
      ${run && run.run_attempt > 1 ? sql`AND j.created_at >= ${at(new Date(run.created_at).getTime() - 60_000)}` : sql``}`);
  if (!run && !jobs.length) return null;
  const out = jobs.map((j) => {
    const started = ms(j.started_at), completed = ms(j.completed_at), created = ms(j.created_at)!;
    return {
      id: Number(j.id), name: j.name, workflow: j.workflow, label: j.label, state: j.state, status: j.status, conclusion: j.conclusion,
      html_url: j.html_url, created_at: iso(j.created_at), started_at: iso(j.started_at), completed_at: iso(j.completed_at),
      queue_ms: started ? started - created : j.state === 'queued' ? now - created : null,
      duration_ms: started ? (completed ?? (j.status === 'completed' ? started : now)) - started : null,
      machine: machineOf(j.label), sandbox_id: j.sandbox_id, runner_name: j.runner_name, vm_state: j.vm_state,
      waiting: j.state === 'queued' ? waits(j.label).long : null,
      timeline: timeline({ created, started, completed, status: j.status, vmCreated: ms(j.vm_created), vmReady: ms(j.vm_ready), vmFinished: ms(j.vm_finished) }, now),
    };
  }).sort((x, z) => ORDER[x.state] - ORDER[z.state] || Date.parse(x.started_at ?? x.created_at!) - Date.parse(z.started_at ?? z.created_at!));
  const first = jobs[0];
  return {
    run: run ? {
      id: Number(run.id), repo: run.repo, workflow: run.workflow, run_number: run.run_number, attempt: run.run_attempt, event: run.event,
      title: run.title, actor: run.actor, avatar: run.actor_avatar, branch: run.head_branch, sha: run.head_sha, pr: run.pr_number,
      state: run.state, html_url: run.html_url, created_at: iso(run.created_at), completed_at: iso(run.completed_at),
      duration_ms: num(run.duration_ms),
    } : null,
    // With only jobs on record: what the jobs say about their run.
    repo: run?.repo ?? first!.repo, workflow: run?.workflow ?? first?.workflow ?? null,
    branch: run?.head_branch ?? first?.head_branch ?? null, sha: run?.head_sha ?? first?.head_sha ?? null,
    html_url: run?.html_url ?? (first?.html_url ? first.html_url.replace(/\/job\/\d+$/, '') : null),
    jobs: out,
  };
}
