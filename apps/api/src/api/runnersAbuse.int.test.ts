// Runners abuse protection against real Postgres (runners/abuse.ts): fork
// pull requests on public repositories refused at the webhook, the per-org job
// time limit, mining-like CPU flagged for operators, and the operator's
// /internal/admin/runners/abuse routes. GitHub is faked at the fetch boundary.

import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { generateKeyPairSync, randomUUID } from 'crypto';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, cfgJson, loadConfig, runnerJobLimitMs, setConfig } from '../config';
import { resetRunnerTokens } from '../runners/github';
import { handleDelivery } from '../runners/webhooks';
import { guardPass, resetForkCache, resetGuard } from '../runners/abuse';
import { resetSafetyPoll, safetyPoll } from '../runners/poll';
import { adminRunnersRoute } from './adminRunners';

const pg = intPg();
const tag = randomUUID().slice(0, 8);
const INST = 700_000_000 + Math.floor(Math.random() * 99_000_000);
const LABEL = 'platinum-2vcpu-ubuntu-2404';
const MIN = 60_000;
let org = '', templateId = '';
const sandboxes: string[] = [];
let prevOverrides: unknown = {};

// GitHub's runs: id -> what GET /repos/{repo}/actions/runs/{id} answers (a number: that status).
const ghRuns = new Map<number, Record<string, unknown> | number | string>();   // a string: that body, as it is
const ghJobs = new Map<number, Record<string, unknown>>();
let jobReads = 0;
let runReads = 0;
const realFetch = globalThis.fetch;
async function fakeGitHub(input: any, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
  if (url.host !== 'api.github.com') return realFetch(input, init);
  let m: RegExpExecArray | null;
  if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname))) {
    return json({ token: `ghs_${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
  }
  if ((m = /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)$/.exec(url.pathname))) {
    runReads++;
    const r = ghRuns.get(Number(m[1]));
    if (typeof r === 'number') return json({ message: 'boom' }, r);
    if (typeof r === 'string') return new Response(r, { status: 200 });
    return r ? json(r) : json({ message: 'Not Found' }, 404);
  }
  if ((m = /^\/repositories\/41\/actions\/jobs\/(\d+)$/.exec(url.pathname))) {
    jobReads++;
    const j = ghJobs.get(Number(m[1]));
    return j ? json(j) : json({ message: 'Not Found' }, 404);
  }
  return json({ message: `not faked: ${url.pathname}` }, 404);
}

const PUB = { id: 41, full_name: 'acme/pub', private: false };
const PRIV = { id: 42, full_name: 'acme/priv', private: true };
const run = (id: number, event: string, head: { id: number; full_name: string } | null) =>
  ghRuns.set(id, { id, event, repository: { id: 41, full_name: 'acme/pub' }, head_repository: head });
let delivery = 0;
const jobDelivery = (repo: typeof PUB, jobId: number, runId: number, action = 'queued') => handleDelivery({
  id: `abuse-${tag}-${++delivery}`, event: 'workflow_job',
  payload: {
    action, installation: { id: INST }, repository: repo,
    workflow_job: { id: jobId, run_id: runId, name: 'build', status: action, conclusion: null, labels: [LABEL], created_at: new Date().toISOString() },
  },
});
const jobRow = async (id: number) => (await pg`SELECT status FROM runner_jobs WHERE org_id = ${org} AND id = ${id}`)[0];
const refusals = async (id: number) => pg`SELECT reason, attempts FROM runner_spawn_failures WHERE org_id = ${org} AND job_id = ${id}`;

async function overrides(entry: Record<string, unknown> | null) {
  const cur = { ...(cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {}) };
  if (entry) cur[org] = entry; else delete cur[org];
  await setConfig(K.ORG_OVERRIDES, cur, 'runnersAbuse.int.test');
  await loadConfig();
}

beforeAll(async () => {
  if (!DB_READY) return;
  globalThis.fetch = fakeGitHub as typeof fetch;
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await setConfig(K.RUNNERS_GITHUB_APP_ID, 'Iv23abuse', 'runnersAbuse.int.test');
  await setConfig(K.RUNNERS_GITHUB_APP_PRIVATE_KEY, privateKey, 'runnersAbuse.int.test');
  await loadConfig();
  prevOverrides = cfgJson(K.ORG_OVERRIDES) ?? {};
  resetRunnerTokens();
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method) VALUES (${INST}, ${org}, 'acme', 'manual')`;
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, private, installation_id, enabled) VALUES
    (${org}, 'acme/pub', 41, false, ${INST}, true), (${org}, 'acme/priv', 42, true, ${INST}, true)`;
});
beforeEach(() => { resetForkCache(); runReads = 0; });

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (!DB_READY) return;
  await setConfig(K.ORG_OVERRIDES, prevOverrides, 'runnersAbuse.int.test');
  await setConfig(K.RUNNERS_GITHUB_APP_ID, '', 'runnersAbuse.int.test');
  await setConfig(K.RUNNERS_GITHUB_APP_PRIVATE_KEY, '', 'runnersAbuse.int.test');
  await loadConfig();
  for (const t of ['runner_metric_points', 'runner_abuse_flags', 'runner_jobs', 'runner_vms', 'runner_spawn_failures', 'runner_webhook_deliveries', 'runner_repos', 'runner_installations']) {
    await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
  }
  for (const id of sandboxes) await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('a fork\'s pull request on a public repository is refused once, never recorded as a job', async () => {
  run(9001, 'pull_request', { id: 666, full_name: 'evil/pub' });
  const out = await jobDelivery(PUB, 5001, 9001);
  expect(out).toEqual({ ok: true, ignored: 'refused: fork pull request' });
  expect(await jobRow(5001)).toBeUndefined();
  const r = await refusals(5001);
  expect(r).toHaveLength(1);
  expect(r[0]).toMatchObject({ attempts: 0 });
  expect(r[0]!.reason).toStartWith('refused: a pull request from a fork (evil/pub) on a public repository');
  // The job's later deliveries are refused too, and a matrix sibling costs no second GitHub read.
  await jobDelivery(PUB, 5001, 9001, 'completed');
  await jobDelivery(PUB, 5002, 9001);
  expect(await refusals(5001)).toHaveLength(1);
  expect(await jobRow(5002)).toBeUndefined();
  expect(runReads).toBe(1);
});

dbTest('what is let through: a same-repository pull request, a push, a private repository, an org that opted in', async () => {
  run(9002, 'pull_request', { id: 41, full_name: 'acme/pub' });
  run(9003, 'push', { id: 41, full_name: 'acme/pub' });
  run(9004, 'pull_request_target', { id: 666, full_name: 'evil/pub' });
  run(9005, 'pull_request', { id: 666, full_name: 'evil/pub' });
  for (const [job, runId] of [[5010, 9002], [5011, 9003], [5012, 9004]] as const) {
    await jobDelivery(PUB, job, runId);
    expect((await jobRow(job))?.status).toBe('queued');
  }
  // Private: no fork check. The only read is the run's own backfill (runs.ts
  // ensureRun, in the background), which shares the fork check's cache.
  const before = runReads;
  await jobDelivery(PRIV, 5013, 9005);
  expect((await jobRow(5013))?.status).toBe('queued');
  expect(runReads - before).toBeLessThanOrEqual(1);

  await overrides({ runnerForkPrs: true });
  try {
    await jobDelivery(PUB, 5014, 9005);
    expect((await jobRow(5014))?.status).toBe('queued');
  } finally { await overrides(null); }
});

dbTest('a run GitHub will not describe is refused on a public repository, with the reason', async () => {
  ghRuns.set(9006, 502);
  await jobDelivery(PUB, 5020, 9006);
  expect(await jobRow(5020)).toBeUndefined();
  expect((await refusals(5020))[0]!.reason).toStartWith('refused: GitHub would not say');
});

// GitHub's own view of a job, as the safety poll reads it.
const ghJob = (id: number, runId: number, status = 'queued') =>
  ghJobs.set(id, { id, run_id: runId, name: 'build', status, conclusion: null, labels: [LABEL], created_at: new Date().toISOString() });

dbTest('a run answer that says nothing admits no job; once GitHub says it is a push, the poll records the job', async () => {
  resetSafetyPoll();
  for (const [job, runId, answer] of [[5030, 9010, '{}'], [5031, 9011, '{"id":9011,"ev']] as const) {
    ghRuns.set(runId, answer);
    ghJob(job, runId);
    await jobDelivery(PUB, job, runId);
    expect(await jobRow(job)).toBeUndefined();
    expect((await refusals(job))[0]!.reason).toStartWith('refused: GitHub would not say');
    // Still nothing: still refused, with one record of it.
    await safetyPoll();
    expect(await jobRow(job)).toBeUndefined();
    expect(await refusals(job)).toHaveLength(1);
    run(runId, 'push', { id: 41, full_name: 'acme/pub' });
    await safetyPoll(Date.now() + 2 * MIN);
    expect((await jobRow(job))?.status).toBe('queued');
    expect(await refusals(job)).toHaveLength(0);
  }
});

dbTest("a job of unknown origin that turns out to be a fork's stays refused, and one that ended is let go", async () => {
  resetSafetyPoll();
  ghRuns.set(9012, '{}'); ghRuns.set(9013, '{}');
  ghJob(5032, 9012); ghJob(5033, 9013, 'completed');
  await jobDelivery(PUB, 5032, 9012);
  await jobDelivery(PUB, 5033, 9013);
  run(9012, 'pull_request', { id: 666, full_name: 'evil/pub' });
  await safetyPoll();
  expect(await jobRow(5032)).toBeUndefined();
  expect(await jobRow(5033)).toBeUndefined();
  expect((await refusals(5032))[0]!.reason).toStartWith('refused: a pull request from a fork (evil/pub)');
  expect((await refusals(5033))[0]!.reason).toStartWith('refused: the job ended before GitHub said');
  jobReads = 0;
  await safetyPoll(Date.now() + 60 * MIN);
  expect(jobReads).toBe(0);
});

dbTest('a job whose origin GitHub never says is asked about at growing gaps, and no more after 24 hours', async () => {
  resetSafetyPoll();
  ghRuns.set(9014, '{}');
  ghJob(5034, 9014);
  await jobDelivery(PUB, 5034, 9014);
  const t0 = Date.now(), reads: number[] = [];
  for (const [from, to] of [[0, 60], [60, 180], [24 * 60 + 1, 24 * 60 + 30]] as const) {
    jobReads = 0;
    for (let m = from; m < to; m++) await safetyPoll(t0 + m * MIN);
    reads.push(jobReads);
  }
  expect(reads[0]!).toBeLessThanOrEqual(12);
  expect(reads[1]!).toBeLessThanOrEqual(13);
  expect(reads[1]!).toBeGreaterThan(8);
  expect(reads[2]).toBe(0);
  expect(await jobRow(5034)).toBeUndefined();
  await pg`DELETE FROM runner_spawn_failures WHERE org_id = ${org} AND job_id IN (5032, 5033, 5034)`;
}, 30_000);

let vmCount = 0;
async function busyVm(name: string, startedMinAgo: number, sandboxId: string | null = null) {
  const key = sandboxId ?? `sbx_abuse_${tag}_${name}`;
  const jobId = 6000 + ++vmCount;
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, started_at, sandbox_id)
           VALUES (${org}, ${jobId}, 1, 'acme/priv', ${name}, ${LABEL}, 'in_progress', ${new Date(Date.now() - (startedMinAgo + 1) * MIN)},
                   ${new Date(Date.now() - startedMinAgo * MIN)}, ${key})`;
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, busy_at, job_id)
           VALUES (${key}, ${org}, 'acme/priv', ${LABEL}, ${`rn-${tag}-${name}`}, 'busy', ${new Date(Date.now() - startedMinAgo * MIN)}, ${jobId})`;
  return key;
}
const vmState = async (key: string) => (await pg`SELECT state, reason FROM runner_vms WHERE sandbox_id = ${key}`)[0];

dbTest('job time: a job past the limit has its VM stopped and flagged; an org limit and a tier limit are lower, never higher', async () => {
  expect(runnerJobLimitMs(org)).toBe(360 * MIN);
  const long = await busyVm('long', 365);
  const short = await busyVm('short', 40);
  let r = await guardPass();
  expect(r.stopped).toEqual([long]);
  expect(await vmState(long)).toMatchObject({ state: 'reaping', reason: 'exceeded the job time limit (360 min)' });
  expect((await vmState(short))!.state).toBe('busy');

  await overrides({ runnerMaxJobMinutes: 30 });
  try {
    expect(runnerJobLimitMs(org)).toBe(30 * MIN);
    r = await guardPass();
    expect(r.stopped).toEqual([short]);
    expect((await vmState(short))!.reason).toBe('exceeded the job time limit (30 min)');
    await overrides({ runnerMaxJobMinutes: 9999 });
    expect(runnerJobLimitMs(org)).toBe(360 * MIN);
  } finally { await overrides(null); }
  const flags = await pg`SELECT sandbox_id, kind FROM runner_abuse_flags WHERE org_id = ${org} ORDER BY flagged_at`;
  expect(flags.map((f) => [f.sandbox_id, f.kind])).toEqual([[long, 'job_time'], [short, 'job_time']]);
});

dbTest('mining: flat pinned CPU with nothing else moving is flagged once; a build\'s uneven CPU is not', async () => {
  resetGuard();
  const miner = await makeSandbox(pg, { orgId: org, templateId });
  const build = await makeSandbox(pg, { orgId: org, templateId });
  sandboxes.push(miner, build);
  await busyVm('miner', 5, miner);
  await busyVm('build', 5, build);
  const t0 = Date.now() - 45 * MIN;
  const beat = async (id: string, i: number, cpu: number, usedGb: number) => pg`
    UPDATE sandboxes SET metadata = COALESCE(metadata, '{}'::jsonb) || ${pg.json({
      res: { cpuPct: cpu, at: new Date(t0 + i * 30_000).toISOString(), memCurrentBytes: 2 * 1024 ** 3 },
      vmDisk: { totalBytes: 40 * 1024 ** 3, availBytes: (40 - usedGb) * 1024 ** 3 },
    })} WHERE id = ${id}`;
  let flagged: string[] = [];
  // A paying org: the CPU pattern is only flagged there (a restricted org's
  // job is stopped too: runners/abuseResponse.int.test.ts).
  await overrides({ tier: 't2' });
  try {
    for (let i = 0; i <= 44; i++) {
      await beat(miner, i, 99.5, 12);
      // A build: every core busy, then a single-threaded link, the disk growing.
      await beat(build, i, i % 6 === 5 ? 30 : 99, 12 + i * 0.05);
      flagged = flagged.concat((await guardPass()).flagged);
    }
  } finally { await overrides(null); }
  expect(flagged).toEqual([miner]);
  const [f] = await pg`SELECT kind, detail, label FROM runner_abuse_flags WHERE sandbox_id = ${miner}`;
  expect(f).toMatchObject({ kind: 'cpu', label: LABEL });
  expect(f!.detail).toMatch(/^all vCPUs at 99\.5% \(min 99\.5%\) for (19|20) min, disk \+0 MiB, memory within 0\.0%$/);
  // Flagged, not stopped.
  expect((await vmState(miner))!.state).toBe('busy');
  // Every heartbeat the guard read is the job's resource series, once each: vCPUs busy of the VM's own.
  const [vcpus] = await pg`SELECT cpu FROM sandboxes WHERE id = ${build}`;
  const pts = await pg`SELECT cpu, vcpus, mem_bytes, disk_used_bytes FROM runner_metric_points WHERE sandbox_id = ${build} ORDER BY t`;
  expect(pts).toHaveLength(45);
  expect(pts[0]).toMatchObject({ vcpus: vcpus!.cpu, mem_bytes: String(2 * 1024 ** 3), disk_used_bytes: String(12 * 1024 ** 3) });
  expect(pts[0]!.cpu).toBeCloseTo(0.99 * vcpus!.cpu, 3);
  expect(pts[5]!.cpu).toBeCloseTo(0.3 * vcpus!.cpu, 3);
  await guardPass();
  expect((await pg`SELECT count(*)::int AS n FROM runner_metric_points WHERE sandbox_id = ${build}`)[0]!.n).toBe(45);
});

function adminApp(role: 'admin' | 'org') {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { apiKeyId: null, role, orgId: org, userId: null, orgRole: 'owner', scopes: ['*'] }); await next(); });
  app.route('/internal/admin', adminRunnersRoute);
  return app;
}
const call = async (role: 'admin' | 'org', method: string, path: string, body?: unknown) => {
  const res = await adminApp(role).request(`/internal/admin${path}`, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};

dbTest('operators: abuse.json lists open flags and fork refusals; a flag is reviewed once; admin only', async () => {
  expect((await call('org', 'GET', '/runners/abuse.json')).status).toBe(403);
  const r = await call('admin', 'GET', '/runners/abuse.json');
  expect(r.status).toBe(200);
  const mine = r.body.flags.filter((f: any) => f.org_id === org);
  expect(mine.map((f: any) => f.kind).sort()).toEqual(['cpu', 'job_time', 'job_time']);
  expect(mine.every((f: any) => f.reviewed_at === null && f.org_suspended === false)).toBe(true);
  const forks = r.body.fork_refusals.find((x: any) => x.org_id === org);
  expect(forks).toMatchObject({ refused: 3, repos: 1 });

  const cpu = mine.find((f: any) => f.kind === 'cpu');
  expect((await call('org', 'POST', `/runners/abuse/${cpu.id}/review`, { resolution: 'confirmed' })).status).toBe(403);
  expect((await call('admin', 'POST', `/runners/abuse/${cpu.id}/review`, { resolution: 'maybe' })).status).toBe(400);
  expect((await call('admin', 'POST', `/runners/abuse/${cpu.id}/review`, { resolution: 'confirmed' })).body).toEqual({ ok: true, id: cpu.id, resolution: 'confirmed' });
  expect((await call('admin', 'POST', `/runners/abuse/${cpu.id}/review`, { resolution: 'dismissed' })).status).toBe(404);
  const [row] = await pg`SELECT resolution, reviewed_by FROM runner_abuse_flags WHERE id = ${cpu.id}`;
  expect(row).toMatchObject({ resolution: 'confirmed', reviewed_by: 'admin_token' });
  const audit = await pg`SELECT status FROM audit_events WHERE action = 'admin.runner.abuse.review' AND resource_id = ${cpu.id} ORDER BY created_at`;
  expect(audit.map((a) => a.status)).toEqual(['error', 'ok', 'error']);
});
