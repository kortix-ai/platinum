// What "healthy" means for Runners, and what orgs and load balancers see.
//
//   GET /v1/runners/readyz        public: this instance can serve Runners (its
//                                 database answers, the runner GitHub App and its
//                                 webhook secret are set). 200 or 503, with
//                                 states only: no error text, hosts or ids.
//   GET /v1/runners/status        every org: each component's state now and the
//                                 open and recent incidents (incidents.ts)
//   GET /internal/admin/runners/ops.json   operators: the detail behind both
//
// A component's state is the worse of what is measured and what an operator
// declared (an open incident naming it). Measurements say "outage" without
// anyone awake; incidents say "degraded" for what a measurement cannot see.
// Platinum's own /status and alert-cron cover the platform underneath (hosts,
// sandboxes, the API); these are the Runners-specific signals.

import { sql } from '../../db/client';
import { cachedProbe } from '../../probeCache';
import { runnerAppConfigured, runnerWebhookSecret } from '../github';
import { recentIncidents, type Impact } from './incidents';

export type State = 'operational' | 'degraded' | 'outage';
const RANK: Record<State, number> = { operational: 0, degraded: 1, outage: 2 };
const worst = (a: State, b: State): State => (RANK[a] >= RANK[b] ? a : b);
const fromImpact = (i: Impact): State => (i === 'major' || i === 'critical' ? 'outage' : i === 'minor' ? 'degraded' : 'operational');

export type ComponentKey = 'api' | 'webhooks' | 'controller' | 'vms';
export const COMPONENTS: Array<{ key: ComponentKey; name: string; description: string }> = [
  { key: 'api', name: 'Runners API', description: 'The Runners routes and the database behind them' },
  { key: 'webhooks', name: 'GitHub webhooks', description: 'Job events from the runner GitHub App' },
  { key: 'controller', name: 'Runner controller', description: 'Picks up queued jobs and starts their VMs' },
  { key: 'vms', name: 'Runner VMs', description: 'Micro-VMs that run the jobs' },
];

/** A queued job older than this, on an enabled repository and not refused, means jobs are not being picked up. */
export const QUEUE_STUCK_MS = 15 * 60_000;
/** Spawns in this window failing at least this share (and at least SPAWN_FAIL_MIN of them) mean VMs are failing. */
export const SPAWN_WINDOW_MS = 15 * 60_000;
export const SPAWN_FAIL_RATE = 0.5;
export const SPAWN_FAIL_MIN = 3;
const PROBE_TIMEOUT_MS = 5000;

const timeout = <T>(p: Promise<T>, ms: number, what: string) => Promise.race([
  p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms).unref?.()),
]);

export async function checkDb(): Promise<{ ok: boolean; ms: number; error: string | null }> {
  const t0 = Date.now();
  try {
    await timeout(sql`SELECT 1`, PROBE_TIMEOUT_MS, 'database');
    return { ok: true, ms: Date.now() - t0, error: null };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: String(e).slice(0, 200) };
  }
}

/**
 * readyz's database check: one at a time, reused for READY_DB_TTL_MS.
 * readyz is public and unauthenticated; uncached, every hit was a query.
 */
export const READY_DB_TTL_MS = 5000;
const readyDb = cachedProbe(READY_DB_TTL_MS, checkDb);

/** /v1/runners/readyz: this instance can serve Runners. */
export async function readiness() {
  const db = await readyDb();
  const checks = {
    database: { ok: db.ok, ms: db.ms },
    github_app: { ok: runnerAppConfigured() },
    webhook_secret: { ok: !!runnerWebhookSecret() },
  };
  return { ok: Object.values(checks).every(c => c.ok), checks };
}

/** The measurements behind the components, with the detail an operator needs. */
export async function measure(now = Date.now()) {
  const db = await checkDb();
  if (!db.ok) return { db, stuck: null, spawns: null, webhookAgeS: null };
  const [[stuck], [spawns], [hook]] = await Promise.all([
    sql<Array<{ n: number; oldest_s: number | null }>>`
      SELECT COUNT(*)::int AS n, extract(epoch FROM ${new Date(now).toISOString()}::timestamptz - MIN(j.created_at))::float8 AS oldest_s
      FROM runner_jobs j JOIN runner_repos r ON r.org_id = j.org_id AND r.full_name = j.repo AND r.enabled
      WHERE j.status = 'queued' AND j.created_at < ${new Date(now - QUEUE_STUCK_MS).toISOString()}::timestamptz AND j.created_at > ${new Date(now - 86_400_000).toISOString()}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM runner_spawn_failures f WHERE f.org_id = j.org_id AND f.job_id = j.id)`,
    sql<Array<{ failed: number; spawned: number }>>`
      SELECT (SELECT COUNT(*) FROM runner_spawn_failures WHERE failed_at >= ${new Date(now - SPAWN_WINDOW_MS).toISOString()}::timestamptz AND job_id IS NULL)::int AS failed,
             (SELECT COUNT(*) FROM runner_vms WHERE created_at >= ${new Date(now - SPAWN_WINDOW_MS).toISOString()}::timestamptz AND state <> 'failed')::int AS spawned`,
    sql<Array<{ age: number | null }>>`SELECT extract(epoch FROM ${new Date(now).toISOString()}::timestamptz - MAX(received_at))::float8 AS age FROM runner_webhook_deliveries`,
  ]);
  return { db, stuck: stuck!, spawns: spawns!, webhookAgeS: hook?.age ?? null };
}

/** Measured health of every component. */
export async function componentHealth(now = Date.now()): Promise<Array<{ key: ComponentKey; ok: boolean; detail: string }>> {
  const m = await measure(now);
  if (!m.stuck || !m.spawns) {
    return COMPONENTS.map(c => ({ key: c.key, ok: false, detail: 'the database is unreachable' }));
  }
  const total = m.spawns.failed + m.spawns.spawned;
  const rate = total ? m.spawns.failed / total : 0;
  return [
    { key: 'api', ok: true, detail: `database answered in ${m.db.ms} ms` },
    { key: 'webhooks', ok: runnerAppConfigured() && !!runnerWebhookSecret(),
      detail: !runnerWebhookSecret() ? 'no webhook secret is set' : m.webhookAgeS === null ? 'no delivery yet' : `last delivery ${Math.round(m.webhookAgeS)} s ago` },
    { key: 'controller', ok: m.stuck.n === 0,
      detail: m.stuck.n ? `${m.stuck.n} job(s) queued over ${QUEUE_STUCK_MS / 60_000} min (oldest ${Math.round((m.stuck.oldest_s ?? 0) / 60)} min)` : 'no job waiting too long' },
    { key: 'vms', ok: !(m.spawns.failed >= SPAWN_FAIL_MIN && rate >= SPAWN_FAIL_RATE),
      detail: `${m.spawns.failed} of ${total} spawns failed in the last ${SPAWN_WINDOW_MS / 60_000} min` },
  ];
}

/** GET /v1/runners/status: states only, and the incidents. */
export async function runnersStatus(now = Date.now()) {
  const [health, incidents] = await Promise.all([componentHealth(now), recentIncidents(14, now)]);
  const open = incidents.filter(i => i.resolvedAt === null);
  const components = COMPONENTS.map(c => {
    let status: State = health.find(h => h.key === c.key)!.ok ? 'operational' : 'outage';
    for (const i of open) if (i.components.includes(c.key)) status = worst(status, fromImpact(i.impact));
    return { ...c, status };
  });
  // An open incident naming no component still says something is wrong.
  let status = components.reduce<State>((s, c) => worst(s, c.status), 'operational');
  for (const i of open) if (!i.components.length) status = worst(status, fromImpact(i.impact));
  return { status, updated_at: now, components, incidents };
}

/** GET /internal/admin/runners/ops.json: the detail behind readiness and status. */
export async function opsOverview(now = Date.now()) {
  const [ready, health, m, incidents] = await Promise.all([readiness(), componentHealth(now), measure(now), recentIncidents(14, now)]);
  return { readiness: ready, components: health, measurements: { stuck: m.stuck, spawns: m.spawns, webhook_age_s: m.webhookAgeS }, incidents };
}
