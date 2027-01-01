// /v1/runners run history and insights against real Postgres: jobs, runs and
// a runner VM are seeded as the webhook and the controller leave them, at
// known times, and read back through the routes.

import { expect, beforeAll, afterAll } from 'bun:test';
import { generateKeyPairSync } from 'crypto';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { runnersRoute } from './runners';
import { K, loadConfig, setConfig } from '../config';
import { clearHistoryCaches } from '../runners/history';

const pg = intPg();
const LABEL = 'platinum-4vcpu-ubuntu-2404';
const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000);

let org = '', other = '';
const appFor = (orgId: string) => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { apiKeyId: null, role: 'org', orgId, userId: 'u', orgRole: 'owner' }); await next(); });
  app.route('/v1/runners', runnersRoute);
  return app;
};
const get = async (path: string, orgId = org) => {
  const res = await appFor(orgId).request(path);
  return { status: res.status, body: await res.json() as any };
};

async function configure(on: boolean) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await setConfig(K.RUNNERS_GITHUB_APP_ID, on ? 'Iv23historytest' : '', 'runnersHistory.int.test');
  await setConfig(K.RUNNERS_GITHUB_APP_PRIVATE_KEY, on ? privateKey : '', 'runnersHistory.int.test');
  await loadConfig();
}

type Job = { id: number; run: number; repo: string; name: string; status: string; conclusion?: string | null;
  created: number; started?: number | null; completed?: number | null; runner?: string | null; sandbox?: string | null; branch?: string };
async function job(j: Job, o = org) {
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, workflow, name, label, status, conclusion, head_branch, head_sha,
             created_at, started_at, completed_at, runner_name, sandbox_id)
           VALUES (${o}, ${j.id}, ${j.run}, ${j.repo}, 'CI', ${j.name}, ${LABEL}, ${j.status}, ${j.conclusion ?? null}, ${j.branch ?? 'main'},
             'abc123def', ${ago(j.created)}, ${j.started == null ? null : ago(j.started)}, ${j.completed == null ? null : ago(j.completed)},
             ${j.runner ?? null}, ${j.sandbox ?? null})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  await configure(true);
  org = await makeOrg(pg);
  other = await makeOrg(pg);
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, enabled) VALUES (${org}, 'acme/api', 1, true), (${org}, 'acme/web', 2, true)`;
  // Run 100: two jobs, the second failed. Run 200: one success with its VM. Run 300: queued. Run 400: cancelled before pickup.
  await job({ id: 1, run: 100, repo: 'acme/api', name: 'test', status: 'completed', conclusion: 'success', created: 60, started: 59, completed: 50, runner: 'r1' });
  await job({ id: 2, run: 100, repo: 'acme/api', name: 'lint', status: 'completed', conclusion: 'failure', created: 60, started: 58, completed: 55, runner: 'r2' });
  await job({ id: 3, run: 200, repo: 'acme/web', name: 'build', status: 'completed', conclusion: 'success', created: 30, started: 28, completed: 20, runner: 'r3', sandbox: 'sbx_hist_3', branch: 'feature/x' });
  await job({ id: 4, run: 300, repo: 'acme/web', name: 'build', status: 'queued', created: 5 });
  await job({ id: 5, run: 400, repo: 'acme/api', name: 'test', status: 'completed', conclusion: 'cancelled', created: 10, started: 9, completed: 9 });
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, created_at, ready_at, busy_at, finished_at, job_id)
           VALUES ('sbx_hist_3', ${org}, 'acme/web', ${LABEL}, 'r3', 'done', ${ago(29.5)}, ${ago(28.5)}, ${ago(28)}, ${ago(19.5)}, 3)`;
  await pg`INSERT INTO runner_spawn_failures (id, org_id, repo, label, attempts, reason, job_id)
           VALUES ('rsf_hist_a', ${org}, 'acme/web', ${LABEL}, 0, 'no Ubuntu 24.04 runner template is built on this deployment: the job stays queued', 4)`;
  // Another org with the SAME GitHub run and job ids (GitHub's ids are global
  // numbers, and history can be imported): every read of org A must stay exactly
  // as if it did not exist, and it sees only its own.
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, enabled) VALUES (${other}, 'beta/svc', 9, true)`;
  for (const id of [1, 2, 3, 4, 5]) {
    await job({ id, run: [100, 100, 200, 300, 400][id - 1]!, repo: 'beta/svc', name: 'b' + id, status: 'completed', conclusion: 'success',
      created: 40 + id, started: 39 + id, completed: 30, runner: 'rb' + id, sandbox: id === 3 ? 'sbx_hist_b3' : null }, other);
  }
  await pg`INSERT INTO runner_runs (org_id, id, repo, workflow, status, conclusion, created_at, completed_at, actor)
           SELECT ${other}, x, 'beta/svc', 'Other', 'completed', 'success', ${ago(45)}, ${ago(30)}, 'mallory' FROM unnest(ARRAY[100, 200, 300, 400]) x`;
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, created_at, job_id)
           VALUES ('sbx_hist_b3', ${other}, 'beta/svc', ${LABEL}, 'rb3', 'busy', ${ago(42)}, 3), ('sbx_hist_b9', ${other}, 'beta/svc', ${LABEL}, 'rb9', 'idle', ${ago(1)}, null)`;
  await pg`INSERT INTO runner_spawn_failures (id, org_id, repo, label, attempts, reason) VALUES ('rsf_hist_b', ${other}, 'beta/svc', ${LABEL}, 2, 'b reason')`;
});
afterAll(async () => {
  if (!DB_READY) return;
  await configure(false);
  for (const o of [org, other]) {
    for (const t of ['runner_metric_points', 'runner_vms', 'runner_jobs', 'runner_runs', 'runner_repos', 'runner_spawn_failures']) await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [o]);
    await cleanupOrg(pg, o);
  }
  await pg.end();
});

dbTest('the jobs view lists, filters, searches and pages the org\'s jobs', async () => {
  clearHistoryCaches();
  const all = await get('/v1/runners/runs?range=2h');
  expect(all.status).toBe(200);
  // No run rows yet: the jobs view, newest first.
  expect(all.body).toMatchObject({ view: 'jobs', coverage: 0, empty: null });
  expect(all.body.rows.map((r: any) => r.id)).toEqual([4, 5, 3, 2, 1]);
  const byId = Object.fromEntries(all.body.rows.map((r: any) => [r.id, r]));
  expect(byId[2]).toMatchObject({ state: 'fail', queue_ms: 2 * 60_000, duration_ms: 3 * 60_000, sandbox_id: null });
  expect(byId[4]).toMatchObject({ state: 'queued', waiting: 'Image not built', duration_ms: null });
  // Cancelled before any runner took it: no start, no queue, no duration.
  expect(byId[5]).toMatchObject({ state: 'cancelled', started_at: null, queue_ms: null, duration_ms: null });

  const page1 = await get('/v1/runners/runs?range=2h&limit=2');
  expect(page1.body.rows.map((r: any) => r.id)).toEqual([4, 5]);
  const page2 = await get(`/v1/runners/runs?range=2h&limit=2&cursor=${page1.body.next}`);
  expect(page2.body.rows.map((r: any) => r.id)).toEqual([3, 2]);
  const page3 = await get(`/v1/runners/runs?range=2h&limit=2&cursor=${page2.body.next}`);
  expect(page3.body.rows.map((r: any) => r.id)).toEqual([1]);
  expect(page3.body.next).toBeNull();

  expect((await get('/v1/runners/runs?range=2h&status=fail,queued')).body.rows.map((r: any) => r.id)).toEqual([4, 2]);
  expect((await get('/v1/runners/runs?range=2h&repo=acme/web')).body.rows.map((r: any) => r.id)).toEqual([4, 3]);
  expect((await get('/v1/runners/runs?range=2h&q=feature')).body.rows.map((r: any) => r.id)).toEqual([3]);
  expect((await get('/v1/runners/runs?range=2h&sort=duration&dir=desc')).body.rows.map((r: any) => r.id).slice(0, 2)).toEqual([1, 3]);
  expect((await get('/v1/runners/runs?range=2h&q=nothing-like-it')).body).toMatchObject({ rows: [], empty: 'filters' });
  // The other org sees its own: its runs cover its jobs, so the workflows view, its repository only.
  const theirs = (await get('/v1/runners/runs?range=2h', other)).body;
  expect(theirs.view).toBe('workflows');
  expect(theirs.rows.map((r: any) => `${r.id}:${r.repo}`)).toEqual(['400:beta/svc', '300:beta/svc', '200:beta/svc', '100:beta/svc']);
  expect((await get('/v1/runners/runs?range=2h&view=jobs', other)).body.rows.map((r: any) => `${r.id}:${r.repo}`))
    .toEqual(['1:beta/svc', '2:beta/svc', '3:beta/svc', '4:beta/svc', '5:beta/svc']);

  const facets = await get('/v1/runners/runs/facets?range=2h');
  expect(facets.body.repo).toEqual([{ value: 'acme/api', n: 3 }, { value: 'acme/web', n: 2 }]);

  const sum = await get('/v1/runners/runs/summary?range=2h');
  expect(sum.body.counts).toEqual({ ok: 2, fail: 1, cancelled: 1, running: 0, queued: 1 });
  expect(sum.body.waiting).toEqual([{ reason: 'Image not built', n: 1 }]);
  // Plotted: every job that started (the cancelled one never did; the queued one has not).
  expect(sum.body.points.length).toBe(3);
}, 30_000);

dbTest('a run with its jobs: the run, failed first, and the VM\'s timeline', async () => {
  const one = await get('/v1/runners/runs/100');
  expect(one.status).toBe(200);
  expect(one.body.run).toBeNull(); // no workflow_run event recorded: what the jobs say
  expect(one.body).toMatchObject({ repo: 'acme/api', workflow: 'CI' });
  expect(one.body.jobs.map((j: any) => j.name)).toEqual(['lint', 'test']);

  const vm = await get('/v1/runners/runs/200');
  const [b] = vm.body.jobs;
  expect(b).toMatchObject({ sandbox_id: 'sbx_hist_3', vm_state: 'done', machine: '4 vCPU · 16 GB · Ubuntu 24.04' });
  expect(b.timeline).toEqual([
    { key: 'queue', ms: 0.5 * 60_000 }, { key: 'boot', ms: 60_000 }, { key: 'pickup', ms: 0.5 * 60_000 },
    { key: 'run', ms: 8 * 60_000 }, { key: 'teardown', ms: 0.5 * 60_000 },
  ]);
  // The same run id in the other org is that org's run, with that org's job and VM.
  const theirRun = (await get('/v1/runners/runs/200', other)).body;
  expect(theirRun.jobs.map((j: any) => `${j.name}:${j.sandbox_id}:${j.vm_state}`)).toEqual(['b3:sbx_hist_b3:busy']);
  expect((await get('/v1/runners/runs/999')).status).toBe(404);
  expect((await get('/v1/runners/runs/0')).status).toBe(400);
});

dbTest('once runs cover the jobs, the workflows view lists runs with their failed job', async () => {
  for (const [id, repo, status, conclusion, created, done] of [
    [100, 'acme/api', 'completed', 'failure', 60, 50], [200, 'acme/web', 'completed', 'success', 30, 20],
    [300, 'acme/web', 'queued', null, 5, null], [400, 'acme/api', 'completed', 'cancelled', 10, 9],
  ] as const) {
    await pg`INSERT INTO runner_runs (org_id, id, repo, workflow, status, conclusion, created_at, completed_at, actor)
             VALUES (${org}, ${id}, ${repo}, 'CI', ${status}, ${conclusion}, ${ago(created)}, ${done == null ? null : ago(done)}, 'octocat')`;
  }
  clearHistoryCaches();
  const runs = await get('/v1/runners/runs?range=2h');
  expect(runs.body).toMatchObject({ view: 'workflows', coverage: 1 });
  expect(runs.body.rows.map((r: any) => `${r.id}:${r.state}`)).toEqual(['300:queued', '400:cancelled', '200:ok', '100:fail']);
  expect(runs.body.rows[3]).toMatchObject({ failed_job: 'lint', duration_ms: 10 * 60_000 });
  expect((await get('/v1/runners/runs?range=2h&view=jobs')).body.view).toBe('jobs');
  expect((await get('/v1/runners/runs?range=2h&actor=octocat')).body.rows.length).toBe(4);
  expect((await get('/v1/runners/runs?range=2h&actor=mallory')).body.rows.length).toBe(0);
  expect((await get('/v1/runners/runs/100')).body.run).toMatchObject({ state: 'fail', actor: 'octocat' });
});

dbTest('performance, label usage and repository activity count the org\'s jobs', async () => {
  const perf = await get('/v1/runners/performance?range=1d');
  expect(perf.status).toBe(200);
  // Runs from jobs: 100 failed, 200 ok, 300 still going, 400 cancelled.
  expect(perf.body.current).toMatchObject({ runs: 4, ok: 1, failed: 1, cancelled: 1 });
  expect(perf.body.previous).toMatchObject({ runs: 0 });
  expect(perf.body.buckets.length).toBe(24);
  expect(perf.body.workflows.map((w: any) => `${w.repo}:${w.runs}`).sort()).toEqual(['acme/api:2', 'acme/web:2']);
  expect((await get('/v1/runners/performance?range=2y')).status).toBe(400);

  const labels = await get('/v1/runners/labels');
  const l = labels.body.labels.find((x: any) => x.label === LABEL);
  // Five jobs; the queue p50 over the three that started with a runner and the cancelled one's stamp.
  expect(l).toMatchObject({ jobs_7d: 5 });
  expect(typeof l.queue_p50_ms).toBe('number');
  expect(labels.body.labels.find((x: any) => x.label === 'platinum-2vcpu-ubuntu-2404')).toMatchObject({ jobs_7d: 0, queue_p50_ms: null });

  const repos = await get('/v1/runners/repos');
  expect(repos.body.repos.map((r: any) => `${r.full_name}:${r.jobs_7d}`)).toEqual(['acme/api:3', 'acme/web:2']);
  expect((await get('/v1/runners/repos', other)).body.repos.map((r: any) => `${r.full_name}:${r.jobs_7d}`)).toEqual(['beta/svc:5']);
  expect((await get('/v1/runners/performance?range=1d', other)).body.current).toMatchObject({ runs: 4, ok: 4, failed: 0 });
});

dbTest('runner VMs and spawn failures: each org reads its own', async () => {
  const mine = await get('/v1/runners/vms');
  expect(mine.body.vms.map((v: any) => `${v.runner_name}:${v.state}`)).toEqual(['r3:done']);
  const theirs = await get('/v1/runners/vms', other);
  // Live ones first, newest first, then finished.
  expect(theirs.body.vms.map((v: any) => `${v.runner_name}:${v.state}`)).toEqual(['rb9:idle', 'rb3:busy']);
  // Each machine carries the job it ran, read from its own org (both orgs have a job 3).
  expect(mine.body.vms[0].job).toMatchObject({ name: 'build', branch: 'feature/x' });
  expect(theirs.body.vms.map((v: any) => v.job?.name ?? null)).toEqual([null, 'b3']);
  expect((await get('/v1/runners/spawn-failures')).body.failures.map((f: any) => `${f.id}:${f.job_id}`)).toEqual(['rsf_hist_a:4']);
  expect((await get('/v1/runners/spawn-failures', other)).body.failures.map((f: any) => f.id)).toEqual(['rsf_hist_b']);
});

dbTest('usage adds up finished job minutes and their price here and on GitHub-hosted runners, for this org only', async () => {
  // Org A's finished jobs ran 9 + 3 + 8 + 0 minutes (the last one was cancelled at pickup); org B's never count.
  // 20 minutes of a 4-vCPU VM at what billing charges for it: $0.00504 a minute
  // of compute and memory, plus $0.000054 of disk when disk is metered; $0.10 either way.
  const { status, body } = await get('/v1/runners/usage?range=7d');
  expect(status).toBe(200);
  expect(body.total).toEqual({ jobs: 4, minutes: 20, cost_usd: 0.1, hosted_usd: 0.24, saved_usd: 0.14 });
  expect(body.buckets.length).toBe(7);
  expect(body.buckets.reduce((s: number, b: any) => s + b.minutes, 0)).toBe(20);
  expect(body.by_repo.map((r: any) => [r.repo, r.minutes])).toEqual([['acme/api', 12], ['acme/web', 8]]);
  expect(body.by_label).toEqual([{ label: LABEL, jobs: 4, minutes: 20, cost_usd: 0.1, hosted_usd: 0.24, saved_usd: 0.14 }]);
  expect((await get('/v1/runners/usage?range=2d')).status).toBe(400);
});

dbTest('the overview counts the last 24 hours by state, per hour, with the queue median and the 7-day saving', async () => {
  const { status, body } = await get('/v1/runners/overview');
  expect(status).toBe(200);
  expect(body.jobs).toEqual({ ok: 2, fail: 1, cancelled: 1, running: 0, queued: 1 });
  expect(body.hourly.length).toBe(24);
  expect(body.hourly.reduce((s: number, x: any) => s + x.ok + x.fail + x.other, 0)).toBe(5);
  // Over the three jobs a runner took (1, 2 and 2 minutes); the one cancelled before pickup never waited for a runner.
  expect(body.queue_p50_ms).toBeCloseTo(120_000, -2);
  expect(body.boot_p50_ms).toBeNull();   // the seeded VM has no create_requested_at
  expect(body.saved_7d).toEqual({ cost_usd: 0.1, hosted_usd: 0.24, saved_usd: 0.14 });
});

dbTest('a job still queued has no queue time yet, even with the started_at GitHub sends on queued', async () => {
  const fresh = await makeOrg(pg);
  try {
    // GitHub's queued event carries started_at = created_at.
    await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, workflow, name, label, status, created_at, started_at)
             VALUES (${fresh}, 77, 700, 'acme/new', 'CI', 'build', ${LABEL}, 'queued', ${ago(3)}, ${ago(3)})`;
    clearHistoryCaches();
    expect((await get('/v1/runners/overview', fresh)).body).toMatchObject({ queue_p50_ms: null, jobs: { queued: 1 } });
    expect((await get('/v1/runners/runs/summary?range=1h&view=jobs', fresh)).body.queue_p50_ms).toBeNull();
    expect((await get('/v1/runners/performance?range=1d', fresh)).body.current).toMatchObject({ queue_p50_ms: null, queue_p90_ms: null });
    expect((await get('/v1/runners/labels', fresh)).body.labels.find((x: any) => x.label === LABEL)).toMatchObject({ jobs_7d: 1, queue_p50_ms: null });
    // The list shows it waiting, about three minutes so far, with no start and no duration.
    const [row] = (await get('/v1/runners/runs?range=1h&view=jobs', fresh)).body.rows;
    expect(row).toMatchObject({ id: 77, state: 'queued', started_at: null, duration_ms: null });
    expect(row.queue_ms).toBeGreaterThan(170_000);
  } finally {
    await pg`DELETE FROM runner_jobs WHERE org_id = ${fresh}`;
    await cleanupOrg(pg, fresh);
  }
});

dbTest('usage for a calendar month: a bucket per day, by workflow too, and no future month', async () => {
  const p = new Date(NOW).toISOString().slice(0, 7);
  const { status, body } = await get(`/v1/runners/usage?period=${p}`);
  expect(status).toBe(200);
  const days = new Date(Date.UTC(Number(p.slice(0, 4)), Number(p.slice(5, 7)), 0)).getUTCDate();
  expect(body).toMatchObject({ period: p, current: true });
  expect(body.buckets.length).toBe(days);
  // The seeded jobs ran in the last hour: this month has them, unless the hour crossed a month boundary.
  if (new Date(NOW - 3_600_000).toISOString().slice(0, 7) === p) expect(body.total).toMatchObject({ jobs: 4, minutes: 20 });
  expect(body.by_workflow.reduce((s: number, w: any) => s + w.jobs, 0)).toBe(body.total.jobs);
  expect((await get('/v1/runners/usage?period=2999-01')).status).toBe(400);
  expect((await get('/v1/runners/usage?period=last')).status).toBe(400);
});

dbTest('rightsize judges a job on its VM\'s samples and suggests a smaller machine; one job\'s series reads back', async () => {
  // Job 3 ran on sbx_hist_3 (4 vCPU, 16 GB): at most 0.4 vCPU busy and 1.5 GB, over six samples.
  const t0 = NOW - 27 * 60_000;
  for (let i = 0; i < 6; i++) {
    await pg`INSERT INTO runner_metric_points (sandbox_id, org_id, t, cpu, vcpus, mem_bytes, disk_used_bytes)
             VALUES ('sbx_hist_3', ${org}, ${new Date(t0 + i * 30_000)}, ${0.1 + i * 0.06}, 4, ${Math.round((1 + i * 0.1) * 1024 ** 3)}, ${5e9})`;
  }
  // Another org's samples on its own VM never show.
  await pg`INSERT INTO runner_metric_points (sandbox_id, org_id, t, cpu, vcpus, mem_bytes) VALUES ('sbx_hist_b3', ${other}, ${new Date(t0)}, 3.9, 4, ${15 * 1024 ** 3})`;
  try {
    const r = await get('/v1/runners/rightsize');
    expect(r.status).toBe(200);
    expect(r.body.groups.length).toBe(1);
    const g = r.body.groups[0];
    expect(g).toMatchObject({ repo: 'acme/web', name: 'build', label: LABEL, runs: 1, latest_job_id: 3 });
    expect(g.peak_cpu).toBeCloseTo(0.4, 2);
    expect(g.hint).toMatchObject({ kind: 'downsize', suggest: 'platinum-2vcpu-ubuntu-2404', vcpu: 4 });
    expect(g.hint.message).toMatch(/ of 4 vCPU and [\d.]+ of 16 GiB: /);
    expect(g.monthly_usd).toBeLessThan(0);
    const one = await get('/v1/runners/jobs/3/resources');
    expect(one.status).toBe(200);
    expect(one.body.points.length).toBe(6);
    expect(one.body.vm).toMatchObject({ vcpu: 4, guest_vcpu: 4, sample_ms: 30_000 });
    expect(one.body.hint.kind).toBe('downsize');
    // Org B's job 3 is its own: its sample, a CPU-bound 3.9 of 4 vCPU, but one sample is too few to judge.
    const theirs = await get('/v1/runners/jobs/3/resources', other);
    expect(theirs.body.points.length).toBe(1);
    expect(theirs.body.hint.kind).toBe('unknown');
    expect((await get('/v1/runners/jobs/999/resources')).status).toBe(404);
  } finally {
    await pg`DELETE FROM runner_metric_points WHERE org_id IN (${org}, ${other})`;
  }
});
