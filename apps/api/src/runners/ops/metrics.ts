// The Runners section of GET /metrics (server.ts appends it). Two kinds
// (prom.ts):
//   this instance's   histograms and counters fed by the runner webhook
//                     deliveries it handled (sum across instances)
//   the region's      gauges read from Postgres at scrape time (identical on
//                     every instance: use max() or scrape one)

import { sql } from '../../db/client';
import { Counter, Gauge, Histogram, Registry } from './prom';

// Queue time: seconds from GitHub queuing a job to a runner starting it.
// Buckets span a warm start (~1 s) to a stuck queue (15 min).
const QUEUE_BUCKETS = [1, 2.5, 5, 10, 15, 20, 30, 45, 60, 90, 120, 300, 600, 900];
const LAG_BUCKETS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 300];

export const m = {
  queue: new Histogram('platinum_runner_job_queue_seconds', 'Seconds from a job being queued at GitHub to it starting on a runner (jobs this instance saw start), by label.', QUEUE_BUCKETS),
  webhookLag: new Histogram('platinum_runner_webhook_lag_seconds', 'Seconds from the workflow_job transition at GitHub to its delivery here, by action.', LAG_BUCKETS),
  webhooks: new Counter('platinum_runner_webhooks_received_total', 'Runner webhook deliveries this instance handled (after dedupe), by event.'),
  completed: new Counter('platinum_runner_jobs_completed_total', 'Runner jobs this instance saw complete, by conclusion.'),
  testUploads: new Counter('platinum_runner_test_uploads_total', 'Test report uploads this instance stored, by format; duplicates as duplicate.'),
};
export const resetRunnerMetrics = () => { for (const x of Object.values(m)) x.reset(); };

const secs = (iso: unknown) => { const t = typeof iso === 'string' ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : null; };

/**
 * A workflow_job delivery the webhook applied: its lag, and the transition it
 * made (prev -> status). Called once per applied delivery (duplicates never
 * get here).
 */
export function observeJobDelivery(action: string | null, j: { created_at?: string | null; started_at?: string | null; completed_at?: string | null; conclusion?: string | null },
                                   change: { label: string; prev: string | null; status: string } | null, now = Date.now()): void {
  m.webhooks.inc({ event: 'workflow_job' });
  const at = action === 'queued' ? j.created_at : action === 'in_progress' ? j.started_at : action === 'completed' ? j.completed_at : null;
  const t = secs(at);
  if (t !== null) m.webhookLag.observe(Math.max(0, (now - t) / 1000), { action: action ?? '' });
  if (!change || change.prev === change.status) return;
  if (change.status === 'in_progress') {
    const c = secs(j.created_at), s = secs(j.started_at);
    if (c !== null && s !== null && s >= c) m.queue.observe((s - c) / 1000, { label: change.label });
  }
  if (change.status === 'completed') m.completed.inc({ conclusion: j.conclusion ?? 'unknown' });
}

/** Everything from Postgres, at scrape time. */
async function snapshot() {
  const [vms, jobs, counts, lastHook, incidents, flags] = await Promise.all([
    sql<Array<{ state: string; pool: string; n: number }>>`
      SELECT state, COALESCE(pool, '') AS pool, COUNT(*)::int AS n FROM runner_vms
      WHERE state IN ('creating', 'booting', 'idle', 'busy', 'reaping') GROUP BY state, pool`,
    sql<Array<{ status: string; n: number }>>`
      SELECT status, COUNT(*)::int AS n FROM runner_jobs WHERE status <> 'completed' GROUP BY status`,
    sql<Array<{ failures: number; vms: number }>>`
      SELECT (SELECT COUNT(*) FROM runner_spawn_failures WHERE job_id IS NULL)::int AS failures,
             (SELECT COUNT(*) FROM runner_vms)::int AS vms`,
    sql<Array<{ age: number | null }>>`SELECT extract(epoch FROM now() - MAX(received_at))::float8 AS age FROM runner_webhook_deliveries`,
    sql<Array<{ impact: string; n: number }>>`SELECT impact, COUNT(*)::int AS n FROM runner_incidents WHERE resolved_at IS NULL GROUP BY impact`,
    sql<Array<{ kind: string; n: number }>>`SELECT kind, COUNT(*)::int AS n FROM runner_abuse_flags WHERE reviewed_at IS NULL GROUP BY kind`,
  ]);
  return { vms, jobs, counts: counts[0]!, lastHookAge: lastHook[0]?.age ?? null, incidents, flags };
}

/** The Runners series, in Prometheus text format. */
export async function renderRunnerMetrics(): Promise<string> {
  const reg = new Registry();
  for (const x of Object.values(m)) reg.add(x);
  const g = (name: string, help: string, type: 'gauge' | 'counter' = 'gauge') => reg.add(new Gauge(name, help, type));
  const s = await snapshot();

  const vms = g('platinum_runner_vms', 'Live runner VMs, by state and the host pool they landed in.');
  for (const r of s.vms) vms.set(r.n, { state: r.state, pool: r.pool });
  const jobs = g('platinum_runner_jobs', 'Runner jobs not yet completed, by status.');
  for (const st of ['queued', 'in_progress']) jobs.set(s.jobs.find(j => j.status === st)?.n ?? 0, { status: st });
  for (const j of s.jobs) if (!['queued', 'in_progress'].includes(j.status)) jobs.set(j.n, { status: j.status });
  g('platinum_runner_spawn_failures_total', 'Spawns that never produced a runner (runner_spawn_failures rows that are not label refusals).', 'counter').set(s.counts.failures);
  g('platinum_runner_spawns_total', 'Spawns that produced a VM (runner_vms rows).', 'counter').set(s.counts.vms);
  g('platinum_runner_webhook_last_delivery_age_seconds', 'Seconds since any instance last accepted a runner webhook delivery.').set(s.lastHookAge ?? NaN);
  const inc = g('platinum_runner_open_incidents', 'Open Runners incidents, by impact.');
  for (const i of ['none', 'minor', 'major', 'critical']) inc.set(s.incidents.find(r => r.impact === i)?.n ?? 0, { impact: i });
  const fl = g('platinum_runner_abuse_flags_open', 'Runner abuse flags not yet reviewed, by kind.');
  for (const f of s.flags) fl.set(f.n, { kind: f.kind });
  return reg.render();
}
