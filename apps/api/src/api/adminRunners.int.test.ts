// /internal/admin/runners/* against real Postgres: the operator view across
// orgs (live VMs, queue, failures, webhook health, usage per org), stopping a
// runner VM, re-reading a job from GitHub, and that none of it answers anyone
// but a platform admin. GitHub is faked at the fetch boundary.

import { afterAll, beforeAll, expect } from 'bun:test';
import { generateKeyPairSync, randomUUID } from 'crypto';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { K, loadConfig, setConfig } from '../config';
import { _resetAnalyticsCache } from '../analyticsCache';
import { resetRunnerTokens } from '../runners/github';
import { onRunnerWake, type RunnerWake } from '../runners/wake';
import { adminRunnersRoute } from './adminRunners';
import { pricePerMinute } from '../runners/labels';
import { quotedPrices } from '../billingFinalize';

const pg = intPg();
const tag = randomUUID().slice(0, 8);
const INST = 800_000_000 + Math.floor(Math.random() * 99_000_000);
const MIN = 60_000;
let orgA = '', orgB = '';

const ago = (ms: number) => new Date(Date.now() - ms);
const realFetch = globalThis.fetch;
// GitHub's answer for GET /repos/{repo}/actions/jobs/{id}.
const ghJobs = new Map<number, Record<string, unknown>>();
async function fakeGitHub(input: any, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
  if (url.host !== 'api.github.com') return realFetch(input, init);
  let m: RegExpExecArray | null;
  if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname))) {
    return json({ token: `ghs_${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
  }
  if ((m = /^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)$/.exec(url.pathname))) {
    const j = ghJobs.get(Number(m[1]));
    return j ? json(j) : json({ message: 'Not Found' }, 404);
  }
  return json({ message: `not faked: ${url.pathname}` }, 404);
}

type Role = 'admin' | 'org';
function appAs(role: Role, orgId = orgA) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => {
    c.set('auth', { apiKeyId: null, role, orgId, userId: null, orgRole: 'owner', scopes: ['*'] });
    await next();
  });
  app.route('/internal/admin', adminRunnersRoute);
  return app;
}
const call = async (role: Role, method: string, path: string, body?: unknown) => {
  const res = await appAs(role).request(`/internal/admin${path}`, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};

const APP_KEYS = [K.RUNNERS_GITHUB_APP_ID, K.RUNNERS_GITHUB_APP_PRIVATE_KEY];
async function configure(on: boolean) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await setConfig(APP_KEYS[0]!, on ? 'Iv23adminrunners' : '', 'adminRunners.int.test');
  await setConfig(APP_KEYS[1]!, on ? privateKey : '', 'adminRunners.int.test');
  await loadConfig();
  resetRunnerTokens();
}

const LABEL = 'platinum-4vcpu-ubuntu-2404';
const vmKey = (n: string) => `sbx_radmin_${tag}_${n}`;

beforeAll(async () => {
  if (!DB_READY) return;
  globalThis.fetch = fakeGitHub as typeof fetch;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  await pg`UPDATE bauth_organization SET name = ${'radmin A ' + tag} WHERE id = ${orgA}`;
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method) VALUES (${INST}, ${orgA}, 'acme', 'manual')`;
  await pg`INSERT INTO runner_repos (org_id, full_name, installation_id, enabled) VALUES (${orgA}, 'acme/api', ${INST}, true), (${orgA}, 'acme/web', ${INST}, false)`;
  // org A: a busy VM on its job, a VM stuck booting, one done; org B: an idle VM in a dedicated pool.
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, created_at, busy_at, job_id, pool) VALUES
    (${vmKey('busy')}, ${orgA}, 'acme/api', ${LABEL}, ${'rn-busy-' + tag}, 'busy', ${ago(20 * MIN)}, ${ago(18 * MIN)}, 1001, 'ci'),
    (${vmKey('stuck')}, ${orgA}, 'acme/api', ${LABEL}, ${'rn-stuck-' + tag}, 'booting', ${ago(12 * MIN)}, null, null, null),
    (${vmKey('done')}, ${orgA}, 'acme/api', ${LABEL}, ${'rn-done-' + tag}, 'done', ${ago(90 * MIN)}, null, null, null),
    (${vmKey('idle')}, ${orgB}, 'beta/app', ${LABEL}, ${'rn-idle-' + tag}, 'idle', ${ago(2 * MIN)}, null, null, 'ci')`;
  await pg`UPDATE runner_vms SET finished_at = ${ago(60 * MIN)} WHERE sandbox_id = ${vmKey('done')}`;
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, conclusion, created_at, started_at, completed_at, sandbox_id, seen_at, seen_via) VALUES
    (${orgA}, 1001, 501, 'acme/api', 'build', ${LABEL}, 'in_progress', null, ${ago(19 * MIN)}, ${ago(18 * MIN)}, null, ${vmKey('busy')}, ${ago(19 * MIN)}, 'webhook'),
    (${orgA}, 1002, 502, 'acme/api', 'test', ${LABEL}, 'completed', 'failure', ${ago(80 * MIN)}, ${ago(79 * MIN)}, ${ago(69 * MIN)}, ${vmKey('done')}, ${ago(80 * MIN)}, 'webhook'),
    (${orgA}, 1003, 503, 'acme/api', 'lint', ${LABEL}, 'queued', null, ${ago(7 * MIN)}, null, null, null, ${ago(7 * MIN)}, 'webhook'),
    (${orgA}, 1004, 504, 'acme/api', 'arm', 'platinum-4vcpu-ubuntu-2404-arm', 'queued', null, ${ago(3 * MIN)}, null, null, null, ${ago(3 * MIN)}, 'webhook')`;
  await pg`INSERT INTO runner_spawn_failures (id, org_id, failed_at, repo, label, sandbox_id, attempts, reason, job_id) VALUES
    (${'rsf_' + tag + '_1'}, ${orgA}, ${ago(4 * MIN)}, 'acme/api', ${LABEL}, null, 1, ${'sandbox create 503 no_capacity ' + tag}, null),
    (${'rsf_' + tag + '_2'}, ${orgA}, ${ago(2 * MIN)}, 'acme/api', 'platinum-4vcpu-ubuntu-2404-arm', null, 0, ${'no arm64 machines ' + tag}, 1004)`;
  await pg`INSERT INTO runner_webhook_deliveries (id, org_id, received_at, kind, job_id, action) VALUES
    (${'d1-' + tag}, ${orgA}, ${ago(5 * MIN)}, 'workflow_job', 1003, 'queued'),
    (${'d2-' + tag}, ${orgA}, ${ago(3 * MIN)}, 'workflow_run', null, 'requested')`;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (!DB_READY) return;
  await configure(false);
  for (const org of [orgA, orgB]) {
    for (const t of ['runner_jobs', 'runner_vms', 'runner_spawn_failures', 'runner_webhook_deliveries', 'runner_repos', 'runner_installations']) {
      await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
    }
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

dbTest('only a platform admin gets any of it: an org owner is refused every route', async () => {
  for (const [m, p, b] of [
    ['GET', '/runners/live.json'], ['GET', '/runners/orgs.json'],
    ['POST', `/runners/vms/${vmKey('busy')}/stop`, { reason: 'x' }], ['POST', `/runners/jobs/${orgA}/1003/resync`],
  ] as const) {
    const r = await call('org', m, p, b);
    expect(r.status).toBe(403);
  }
  // Nothing moved.
  const [vm] = await pg`SELECT state FROM runner_vms WHERE sandbox_id = ${vmKey('busy')}`;
  expect(vm!.state).toBe('busy');
});

dbTest('live.json: every org\'s live VMs by state and pool, the queue oldest first, failures with reasons, webhook health', async () => {
  const r = await call('admin', 'GET', '/runners/live.json');
  expect(r.status).toBe(200);
  const mine = r.body.vms.live.filter((v: any) => v.org_id === orgA || v.org_id === orgB);
  expect(mine.map((v: any) => v.key).sort()).toEqual([vmKey('busy'), vmKey('idle'), vmKey('stuck')].sort());
  const busy = mine.find((v: any) => v.key === vmKey('busy'));
  expect(busy).toMatchObject({ org_name: `radmin A ${tag}`, state: 'busy', pool: 'ci', job_id: '1001', sandbox_id: vmKey('busy') });
  expect(mine.find((v: any) => v.key === vmKey('stuck')).stuck).toMatch(/booting for 1\d min/);
  expect(mine.find((v: any) => v.key === vmKey('idle')).stuck).toBe('sandbox missing');
  expect(r.body.vms.by_pool.find((p: any) => p.key === 'ci').n).toBeGreaterThanOrEqual(2);
  expect(r.body.vms.by_state.find((p: any) => p.key === 'booting').n).toBeGreaterThanOrEqual(1);

  const queued = r.body.queue.filter((j: any) => j.org_id === orgA);
  expect(queued.map((j: any) => j.job_id)).toEqual(['1003', '1004']);
  expect(queued[0].age_ms).toBeGreaterThan(6 * MIN);
  expect(queued[1].refusal).toBe(`no arm64 machines ${tag}`);
  expect(r.body.failures.filter((f: any) => f.org_id === orgA).map((f: any) => f.attempts)).toEqual([0, 1]);
  expect(r.body.failure_reasons.some((x: any) => x.reason === `sandbox create 503 no_capacity ${tag}`)).toBe(true);

  const h = r.body.health;
  expect(h.spawn_failures).toBeGreaterThanOrEqual(1);
  expect(h.refusals).toBeGreaterThanOrEqual(1);
  expect(h.queue_samples).toBeGreaterThanOrEqual(3);
  expect(h.queue_p90_ms).toBeGreaterThan(MIN);
  expect(h.webhooks.last_hour).toBeGreaterThanOrEqual(2);
  expect(h.webhooks.by_kind.map((k: any) => k.kind)).toEqual(expect.arrayContaining(['workflow_job', 'workflow_run']));
});

dbTest('orgs.json: usage per org over the range', async () => {
  _resetAnalyticsCache();
  expect((await call('admin', 'GET', '/runners/orgs.json?range=2y')).status).toBe(400);
  const r = await call('admin', 'GET', '/runners/orgs.json?range=1d');
  expect(r.status).toBe(200);
  const a = r.body.orgs.find((o: any) => o.org_id === orgA);
  expect(a).toMatchObject({
    org_name: `radmin A ${tag}`, installations: 1, repos: 2, repos_enabled: 1, live_vms: 2, jobs: 4, failed: 1,
    job_minutes: 10, vcpu_minutes: 40, spawn_failures: 1, refusals: 1,
  });
  // 10 job minutes on 4 vCPU at the catalog price: what billing charges a sandbox of that size.
  expect(a.list_usd).toBe(Math.round(10 * pricePerMinute(4, quotedPrices()) * 100) / 100);
  // 20 + 12 minutes of live VMs, and the finished one's 30.
  expect(a.vm_minutes).toBeGreaterThan(61);
  expect(a.vm_minutes).toBeLessThan(63);
  expect(a.last_delivery_at).not.toBeNull();
  const b = r.body.orgs.find((o: any) => o.org_id === orgB);
  expect(b).toMatchObject({ installations: 0, live_vms: 1, jobs: 0 });
});

dbTest('stop: a live VM moves to reaping with the operator\'s reason, once; unknown and finished ones are refused', async () => {
  expect((await call('admin', 'POST', `/runners/vms/${vmKey('stuck')}/stop`, {})).status).toBe(400);
  const r = await call('admin', 'POST', `/runners/vms/${vmKey('stuck')}/stop`, { reason: 'stuck booting' });
  expect(r.status).toBe(200);
  const [vm] = await pg`SELECT state, reason FROM runner_vms WHERE sandbox_id = ${vmKey('stuck')}`;
  expect(vm).toMatchObject({ state: 'reaping', reason: 'stopped by an operator: stuck booting' });
  expect((await call('admin', 'POST', `/runners/vms/${vmKey('stuck')}/stop`, { reason: 'again' })).status).toBe(409);
  expect((await call('admin', 'POST', `/runners/vms/${vmKey('done')}/stop`, { reason: 'x' })).status).toBe(409);
  expect((await call('admin', 'POST', `/runners/vms/sbx_nope_${tag}/stop`, { reason: 'x' })).status).toBe(404);
  const audit = await pg`SELECT org_id, status FROM audit_events WHERE action = 'admin.runner.vm.stop' AND resource_id = ${vmKey('stuck')} ORDER BY created_at`;
  expect(audit.map((a) => a.status)).toEqual(['error', 'ok', 'error']);
  expect(audit[1]!.org_id).toBe(orgA);
});

dbTest('resync: a job GitHub finished is settled; one still queued wakes the controller', async () => {
  await configure(true);
  const woken: RunnerWake[] = [];
  const off = onRunnerWake((j) => woken.push(j));
  try {
    const base = { run_id: 503, name: 'lint', labels: [LABEL], conclusion: null, created_at: ago(7 * MIN).toISOString() };
    ghJobs.set(1003, { id: 1003, ...base, status: 'queued' });
    const q = await call('admin', 'POST', `/runners/jobs/${orgA}/1003/resync`);
    expect(q.status).toBe(200);
    expect(q.body).toMatchObject({ before: 'queued', after: 'queued', woke: true });
    expect(woken).toHaveLength(1);
    expect(woken[0]).toMatchObject({ orgId: orgA, repo: 'acme/api', label: LABEL, jobId: 1003 });

    ghJobs.set(1003, { id: 1003, ...base, status: 'completed', conclusion: 'cancelled', completed_at: new Date().toISOString() });
    const done = await call('admin', 'POST', `/runners/jobs/${orgA}/1003/resync`);
    expect(done.body).toMatchObject({ before: 'queued', after: 'completed', woke: false });
    const [row] = await pg`SELECT status, conclusion, seen_via FROM runner_jobs WHERE org_id = ${orgA} AND id = 1003`;
    expect(row).toMatchObject({ status: 'completed', conclusion: 'cancelled', seen_via: 'webhook' });

    expect((await call('admin', 'POST', `/runners/jobs/${orgB}/1003/resync`)).status).toBe(404);
    expect((await call('admin', 'POST', `/runners/jobs/${orgA}/abc/resync`)).status).toBe(400);
    ghJobs.delete(1001);
    expect((await call('admin', 'POST', `/runners/jobs/${orgA}/1001/resync`)).status).toBe(502);
  } finally { off(); }
});

dbTest("maintenance: the audit entry of a reconcile keeps GitHub's status, not what GitHub wrote", async () => {
  await configure(true);
  const r = await call('admin', 'POST', '/runners/maintenance/reconcile');
  expect(r.status).toBe(200);
  const mine = (errors: any[]) => errors.find((e) => e.installation_id === INST)?.error;
  expect(mine(r.body.result.errors)).toBe('GitHub 404: not faked: /installation/repositories');
  const [row] = await pg`SELECT metadata FROM audit_events WHERE action = 'admin.runner.maintenance' AND resource_id = 'reconcile' ORDER BY created_at DESC LIMIT 1`;
  expect(mine(row!.metadata.result.errors)).toBe('GitHub 404');
  expect(JSON.stringify(row!.metadata)).not.toContain('not faked');
});
