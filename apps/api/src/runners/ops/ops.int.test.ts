// Runners operations against real Postgres: the Prometheus text format, the
// Runners series in /metrics, readiness, the org-facing status with operator
// incidents, and the operator routes (/internal/admin/runners/ops.json,
// incidents, maintenance), admin only and audited.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../../test/integration';
import { cleanupOrg, makeOrg } from '../../test/factories';
import { K, loadConfig, setConfig } from '../../config';
import { flushAudit } from '../../audit';
import { adminRunnersRoute } from '../../api/adminRunners';
import { runnersRoute } from '../../api/runners';
import { Counter, Gauge, Histogram, Registry } from './prom';
import { m, observeJobDelivery, renderRunnerMetrics, resetRunnerMetrics } from './metrics';
import { readiness, runnersStatus } from './status';

const pg = intPg();
let org = '';
const made: number[] = [];

/** Parses exposition format strictly enough that a malformed line fails the test. */
function parseProm(text: string) {
  const types = new Map<string, string>();
  const samples: Array<{ name: string; labels: Record<string, string>; value: number }> = [];
  expect(text.endsWith('\n')).toBe(true);
  for (const line of text.trimEnd().split('\n')) {
    if (line.startsWith('# HELP ')) continue;
    const t = /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge|histogram|summary|untyped)$/.exec(line);
    if (t) { expect(types.has(t[1]!)).toBe(false); types.set(t[1]!, t[2]!); continue; }
    const mm = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})? (\S+)$/.exec(line);
    if (!mm) throw new Error(`bad line: ${line}`);
    const labels: Record<string, string> = {};
    if (mm[3]) {
      const re = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"(,|$)/g;
      let lm: RegExpExecArray | null; let consumed = 0;
      while ((lm = re.exec(mm[3]))) { labels[lm[1]!] = lm[2]!; consumed += lm[0].length; }
      expect(consumed).toBe(mm[3].length);
    }
    const family = [...types.keys()].find(f => mm[1] === f || (types.get(f) === 'histogram' && /^(.*)_(bucket|sum|count)$/.exec(mm[1]!)?.[1] === f));
    if (!family) throw new Error(`sample before its TYPE: ${line}`);
    samples.push({ name: mm[1]!, labels, value: mm[4] === '+Inf' ? Infinity : mm[4] === 'NaN' ? NaN : Number(mm[4]) });
  }
  return { types, samples, get: (name: string, l: Record<string, string> = {}) =>
    samples.find(s => s.name === name && Object.entries(l).every(([k, v]) => s.labels[k] === v))?.value };
}

describe('Prometheus text format', () => {
  test('counters, gauges and cumulative histograms, with escaped labels', () => {
    const reg = new Registry();
    const c = reg.add(new Counter('x_total', 'A counter.\nTwo lines'));
    c.inc({ a: 'q"uo\\te\nnl' }); c.inc({ a: 'q"uo\\te\nnl' }, 2);
    reg.add(new Gauge('x_gauge', 'A gauge.')).set(1.5);
    const h = reg.add(new Histogram('x_seconds', 'A histogram.', [1, 5, 10]));
    for (const v of [0.5, 3, 3, 7, 100]) h.observe(v, { label: 'l' });
    const text = reg.render();
    expect(text).toContain('# HELP x_total A counter.\\nTwo lines');
    expect(text).toContain('x_total{a="q\\"uo\\\\te\\nnl"} 3');
    const p = parseProm(text);
    expect(p.types.get('x_seconds')).toBe('histogram');
    expect([1, 5, 10].map(le => p.get('x_seconds_bucket', { le: String(le) }))).toEqual([1, 3, 4]);
    expect(p.get('x_seconds_bucket', { le: '+Inf' })).toBe(5);
    expect(p.get('x_seconds_count')).toBe(5);
    expect(p.get('x_seconds_sum')).toBe(113.5);
    expect(p.get('x_gauge')).toBe(1.5);
  });
});

function app(role: 'admin' | 'org') {
  const a = new Hono<any>();
  a.use('*', async (c, next) => { c.set('auth', { apiKeyId: null, role, orgId: org, userId: undefined, orgRole: 'member' }); await next(); });
  a.route('/internal/admin', adminRunnersRoute);
  a.route('/v1/runners', runnersRoute);
  return a;
}
const call = async (role: 'admin' | 'org', method: string, path: string, body?: unknown) => {
  const res = await app(role).request(path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
});
afterAll(async () => {
  if (!DB_READY) return;
  await setConfig(K.RUNNERS_GITHUB_APP_WEBHOOK_SECRET, '', 'ops.int.test');
  await loadConfig();
  if (made.length) await pg`DELETE FROM runner_incidents WHERE id IN ${pg(made)}`;
  for (const t of ['runner_jobs', 'runner_vms', 'runner_spawn_failures', 'runner_repos']) await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
  await flushAudit();
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('/metrics: runner state from Postgres and delivery-fed histograms, in valid exposition format', async () => {
  resetRunnerMetrics();
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, pool) VALUES
    (${`s1-${org}`}, ${org}, 'acme/app', 'platinum-2vcpu-ubuntu-2404', 'r1', 'busy', 'fast'),
    (${`s2-${org}`}, ${org}, 'acme/app', 'platinum-2vcpu-ubuntu-2404', 'r2', 'idle', NULL)`;
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at) VALUES
    (${org}, 1, 1, 'acme/app', 'a', 'platinum-2vcpu-ubuntu-2404', 'queued', now())`;
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  const label = 'platinum-2vcpu-ubuntu-2404';
  observeJobDelivery('in_progress', { created_at: iso(now - 4_000), started_at: iso(now) }, { label, prev: 'queued', status: 'in_progress' }, now);
  observeJobDelivery('in_progress', { created_at: iso(now - 40_000), started_at: iso(now) }, { label, prev: 'queued', status: 'in_progress' }, now + 2_000);
  // A replay that changes nothing is a delivery, not a second start.
  observeJobDelivery('in_progress', { created_at: iso(now - 40_000), started_at: iso(now) }, { label, prev: 'in_progress', status: 'in_progress' }, now);
  observeJobDelivery('completed', { completed_at: iso(now), conclusion: 'success' }, { label, prev: 'in_progress', status: 'completed' }, now);
  const p = parseProm(await renderRunnerMetrics());
  expect(p.get('platinum_runner_job_queue_seconds_count', { label })).toBe(2);
  expect(p.get('platinum_runner_job_queue_seconds_bucket', { label, le: '5' })).toBe(1);
  expect(p.get('platinum_runner_job_queue_seconds_bucket', { label, le: '45' })).toBe(2);
  expect(p.get('platinum_runner_webhook_lag_seconds_bucket', { action: 'in_progress', le: '2' })).toBe(3);
  expect(p.get('platinum_runner_webhooks_received_total', { event: 'workflow_job' })).toBe(4);
  expect(p.get('platinum_runner_jobs_completed_total', { conclusion: 'success' })).toBe(1);
  expect(p.get('platinum_runner_vms', { state: 'busy', pool: 'fast' })).toBeGreaterThanOrEqual(1);
  expect(p.get('platinum_runner_jobs', { status: 'queued' })).toBeGreaterThanOrEqual(1);
  expect(p.types.get('platinum_runner_spawns_total')).toBe('counter');
  expect(p.get('platinum_runner_open_incidents', { impact: 'critical' })).toBeGreaterThanOrEqual(0);
  expect(m.completed.get({ conclusion: 'success' })).toBe(1);
});

dbTest('readiness: the database, the runner GitHub App and its webhook secret', async () => {
  await setConfig(K.RUNNERS_GITHUB_APP_WEBHOOK_SECRET, '', 'ops.int.test');
  await loadConfig();
  let r = await readiness();
  expect(r.checks.database.ok).toBe(true);
  expect(r.checks.webhook_secret.ok).toBe(false);
  expect(r.ok).toBe(false);
  await setConfig(K.RUNNERS_GITHUB_APP_WEBHOOK_SECRET, 'whsec-ops', 'ops.int.test');
  await loadConfig();
  r = await readiness();
  expect(r.checks.webhook_secret.ok).toBe(true);
  // No error text, hosts or ids: states and timings only.
  expect(JSON.stringify(r)).not.toMatch(/error|postgres:\/\//i);
});

dbTest('incidents: operators open, update and resolve; every org reads them in /v1/runners/status, where they degrade components', async () => {
  const body = { title: 'Slow boots', body: 'Runner VMs take longer to start.', impact: 'major', components: ['vms'] };
  expect((await call('org', 'POST', '/internal/admin/runners/incidents', body)).status).toBe(403);
  const created = await call('admin', 'POST', '/internal/admin/runners/incidents', body);
  expect(created.status).toBe(201);
  made.push(created.body.id);
  expect(created.body).toMatchObject({ status: 'investigating', impact: 'major', components: ['vms'], resolvedAt: null });
  expect(created.body.updates).toHaveLength(1);
  const id = created.body.id;

  const st = await call('org', 'GET', '/v1/runners/status');
  expect(st.status).toBe(200);
  expect(st.body.components.find((c: any) => c.key === 'vms').status).toBe('outage');
  expect(st.body.status).toBe('outage');
  expect(st.body.incidents.find((i: any) => i.id === id)).toMatchObject({ title: 'Slow boots' });
  expect(JSON.stringify(st.body)).not.toMatch(/detail/);

  expect((await call('org', 'PATCH', `/internal/admin/runners/incidents/${id}`, { body: 'x' })).status).toBe(403);
  const upd = await call('admin', 'PATCH', `/internal/admin/runners/incidents/${id}`, { status: 'identified', impact: 'minor', body: 'A host pool is full.' });
  expect(upd.body).toMatchObject({ status: 'identified', impact: 'minor', resolvedAt: null });
  expect((await call('org', 'GET', '/v1/runners/status')).body.components.find((c: any) => c.key === 'vms').status).not.toBe('operational');
  const res = await call('admin', 'PATCH', `/internal/admin/runners/incidents/${id}`, { status: 'resolved' });
  expect(res.body.resolvedAt).toBeGreaterThan(0);
  expect(res.body.updates.map((u: any) => u.body)).toEqual(['Status: resolved.', 'A host pool is full.', 'Runner VMs take longer to start.']);
  expect((await call('admin', 'GET', `/internal/admin/runners/incidents/${id}`)).body.status).toBe('resolved');
  expect((await call('admin', 'GET', '/internal/admin/runners/incidents')).body.incidents.some((i: any) => i.id === id)).toBe(true);
  expect((await call('admin', 'PATCH', '/internal/admin/runners/incidents/999999999', { body: 'x' })).status).toBe(404);
  expect((await call('admin', 'GET', '/internal/admin/runners/incidents/nope')).status).toBe(404);

  await flushAudit();
  const audit = await pg`SELECT action, status FROM audit_events WHERE resource_type = 'runner_incident' AND resource_id = ${String(id)} ORDER BY created_at`;
  expect(audit.map((a) => `${a.action}:${a.status}`)).toEqual(['admin.runner.incident.open:ok', 'admin.runner.incident.update:ok', 'admin.runner.incident.update:ok']);
});

dbTest('incidents: bad input is a 400 with the reason', async () => {
  const bad = async (b: unknown) => {
    const r = await call('admin', 'POST', '/internal/admin/runners/incidents', b);
    expect(r.status).toBe(400);
    return r.body.error as string;
  };
  expect(await bad({ body: 'no title' })).toContain('title');
  expect(await bad({ title: 't', body: 'b', impact: 'apocalyptic' })).toContain('impact');
  expect(await bad({ title: 't', body: 'b', components: ['mainframe'] })).toContain('components');
  expect(await bad({ title: 't', body: 'b', status: 'resolved' })).toContain('status');
});

dbTest('ops.json: readiness, measured components with their detail, and the measurements; admin only', async () => {
  expect((await call('org', 'GET', '/internal/admin/runners/ops.json')).status).toBe(403);
  const o = await call('admin', 'GET', '/internal/admin/runners/ops.json');
  expect(o.status).toBe(200);
  expect(o.body.readiness.checks.database.ok).toBe(true);
  expect(o.body.components.map((c: any) => c.key)).toEqual(['api', 'webhooks', 'controller', 'vms']);
  expect(o.body.components.every((c: any) => typeof c.detail === 'string')).toBe(true);
  expect(o.body.measurements.spawns).toMatchObject({ failed: expect.any(Number), spawned: expect.any(Number) });
});

dbTest('maintenance: one task on demand, an unknown one refused; admin only', async () => {
  expect((await call('org', 'POST', '/internal/admin/runners/maintenance/retention')).status).toBe(403);
  expect((await call('admin', 'POST', '/internal/admin/runners/maintenance/everything')).status).toBe(400);
  const r = await call('admin', 'POST', '/internal/admin/runners/maintenance/repo-id-backfill');
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ task: 'repo-id-backfill', result: { filled: expect.any(Number) } });
  // Without the runner GitHub App, the tasks that need GitHub say so.
  await setConfig(K.RUNNERS_GITHUB_APP_ID, '', 'ops.int.test');
  await loadConfig();
  expect((await call('admin', 'POST', '/internal/admin/runners/maintenance/reconcile')).body.result).toEqual({ skipped: 'the runner GitHub App is not configured' });
});
