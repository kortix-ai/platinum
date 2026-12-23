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
import { rateExhausted, resetRunnerTokens } from '../runners/github';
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
let runReads = 0;
const ghJobs = new Map<number, Record<string, unknown>>();
let jobReads: number[] = [];
let onRunRead = async () => {};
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
    await onRunRead();
    const r = ghRuns.get(Number(m[1]));
    if (typeof r === 'number') return json({ message: 'boom' }, r);
    if (typeof r === 'string') return new Response(r, { status: 200 });
    return r ? json(r) : json({ message: 'Not Found' }, 404);
  }
  if ((m = /^\/repositories\/4\d\/actions\/jobs\/(\d+)$/.exec(url.pathname))) {
    jobReads.push(Number(m[1]));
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

dbTest('a run answer that says nothing admits no job, and is asked for again', async () => {
  for (const [job, answer] of [[5021, '{}'], [5022, '{"id":9007,"ev'], [5023, '{"id":9007}'], [5024, '{"id":1,"event":"push"}']] as const) {
    ghRuns.set(9007, answer);
    await jobDelivery(PUB, job, 9007);
    expect(await jobRow(job)).toBeUndefined();
    expect((await refusals(job))[0]!.reason).toStartWith('refused: GitHub would not say');
  }
  run(9007, 'push', { id: 41, full_name: 'acme/pub' });
  await jobDelivery(PUB, 5025, 9007);
  expect((await jobRow(5025))?.status).toBe('queued');
  await pg`DELETE FROM runner_spawn_failures WHERE org_id = ${org} AND job_id BETWEEN 5021 AND 5024`;
});

// ── the safety poll asks again about jobs of unknown origin ─────────────────

const UNKNOWN = 'refused: GitHub would not say';
const ghJob = (id: number, runId: number, status = 'queued') =>
  ghJobs.set(id, { id, run_id: runId, name: 'build', status, conclusion: null, labels: [LABEL], created_at: new Date().toISOString() });
/** A job refused `minAgo` for its unknown origin, still queued at GitHub. */
async function unknownJob(id: number, runId: number, minAgo = 1, repo = PUB, status = 'queued') {
  ghJob(id, runId, status);
  await pg`INSERT INTO runner_spawn_failures (id, org_id, failed_at, repo, repo_id, label, attempts, reason, job_id)
           VALUES (${`rsf_${tag}_${id}`}, ${org}, ${new Date(Date.now() - minAgo * MIN)}, ${repo.full_name}, ${repo.id}, ${LABEL}, 0, ${`${UNKNOWN} (test)`}, ${id})`;
}
/** One poll with a fresh memory. */
const poll = async (now?: number) => { resetSafetyPoll(); jobReads = []; runReads = 0; await safetyPoll(now); };
const settled = async (id: number) => (await jobRow(id))?.status ?? (await refusals(id))[0]?.reason;
/** Each test starts without refusals, jobs or a rate limit, and leaves none. */
const originTest = (name: string, f: () => Promise<void>) => dbTest(name, async () => {
  const clean = async () => {
    resetSafetyPoll(); resetRunnerTokens(); ghJobs.clear(); onRunRead = async () => {};
    await pg`DELETE FROM runner_spawn_failures WHERE org_id = ${org} AND job_id >= 5100`;
    await pg`DELETE FROM runner_jobs WHERE org_id = ${org} AND id >= 5100`;
  };
  await clean();
  try { await f(); } finally { await clean(); }
}, 30_000);

originTest('a job refused while GitHub was down runs once GitHub says it is a push; a fork\'s, or one that ended, stays refused', async () => {
  for (const [job, runId] of [[5100, 9100], [5101, 9101], [5102, 9102]] as const) {
    ghRuns.set(runId, 502); ghJob(job, runId);
    await jobDelivery(PUB, job, runId);
  }
  await poll();
  for (const job of [5100, 5101, 5102]) expect(await settled(job)).toStartWith(UNKNOWN);
  run(9100, 'push', { id: 41, full_name: 'acme/pub' });
  run(9101, 'pull_request', { id: 666, full_name: 'evil/pub' });
  ghJob(5102, 9102, 'completed');
  await poll();
  expect(await settled(5100)).toBe('queued');
  expect(await refusals(5100)).toHaveLength(0);
  expect(await settled(5101)).toStartWith('refused: a pull request from a fork (evil/pub)');
  expect(await settled(5102)).toStartWith('refused: the job ended');
});

originTest('a job refused as a public repository\'s is asked about as one, though the repository is stored as private now', async () => {
  run(9103, 'pull_request', { id: 666, full_name: 'evil/pub' });
  await unknownJob(5103, 9103);
  await pg`UPDATE runner_repos SET private = true WHERE org_id = ${org} AND repo_id = 41`;
  try { await poll(); } finally { await pg`UPDATE runner_repos SET private = false WHERE org_id = ${org} AND repo_id = 41`; }
  expect(await settled(5103)).toStartWith('refused: a pull request from a fork');
});

originTest('a poll asks about at most 50 jobs: the oldest first, the installations in turn, none of one with no calls left', async () => {
  const OTHER = INST + 1, LAB = { id: 43, full_name: 'labs/pub', private: false };
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method) VALUES (${OTHER}, ${org}, 'labs', 'manual')`;
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, private, installation_id, enabled) VALUES (${org}, 'labs/pub', 43, false, ${OTHER}, true)`;
  try {
    ghRuns.set(9104, 502);
    for (let i = 0; i < 60; i++) await unknownJob(5200 + i, 9104, 120 - i);
    await unknownJob(5300, 9104, 1, LAB);
    await poll();
    expect(jobReads).toHaveLength(50);
    expect(jobReads).toContain(5300);
    expect(jobReads).toContain(5200);
    expect(jobReads).not.toContain(5259);
    // The next polls reach the rest before any is asked about again.
    jobReads = [];
    await safetyPoll(Date.now() + 1_000);
    expect(jobReads.sort()).toEqual(Array.from({ length: 11 }, (_, i) => 5249 + i));
    rateExhausted(INST);
    await poll();
    expect(jobReads).toEqual([5300]);
  } finally {
    await pg`DELETE FROM runner_repos WHERE org_id = ${org} AND repo_id = 43`;
    await pg`DELETE FROM runner_installations WHERE installation_id = ${OTHER}`;
  }
});

originTest('GitHub asking for a pause ends the poll for that installation, and the jobs of a run share one read of it', async () => {
  for (let i = 0; i < 10; i++) { ghRuns.set(9110 + i, 403); await unknownJob(5110 + i, 9110 + i); }
  await poll();
  expect([jobReads.length, runReads]).toEqual([1, 1]);
  await pg`DELETE FROM runner_spawn_failures WHERE org_id = ${org} AND job_id >= 5100`;
  resetRunnerTokens();
  ghRuns.set(9120, 502);
  for (let i = 0; i < 10; i++) await unknownJob(5120 + i, 9120);
  await poll();
  expect([jobReads.length, runReads]).toEqual([10, 1]);
});

originTest('a job whose run is over is not queued again, nor one another poll has settled meanwhile', async () => {
  ghRuns.set(9130, { id: 9130, event: 'push', status: 'completed', repository: { id: 41 }, head_repository: { id: 41 } });
  await unknownJob(5130, 9130);
  await poll();
  expect(await settled(5130)).toStartWith('refused: the job ended');

  run(9131, 'push', { id: 41, full_name: 'acme/pub' });
  await unknownJob(5131, 9131);
  onRunRead = async () => { await pg`UPDATE runner_spawn_failures SET reason = 'refused: settled' WHERE org_id = ${org} AND job_id = 5131`; };
  await poll();
  expect(await settled(5131)).toBe('refused: settled');
  // The same for a refusal: the later one changes nothing.
  run(9132, 'pull_request', { id: 666, full_name: 'evil/pub' });
  await unknownJob(5132, 9132);
  onRunRead = async () => { await pg`UPDATE runner_spawn_failures SET reason = 'refused: settled' WHERE org_id = ${org} AND job_id = 5132`; };
  await poll();
  expect(await settled(5132)).toBe('refused: settled');
});

originTest('a job GitHub never describes is asked about at growing gaps, and no more after 24 hours', async () => {
  ghRuns.set(9140, '{}');
  await unknownJob(5140, 9140, 0);
  const t0 = Date.now(), reads: number[] = [];
  for (const [from, to] of [[0, 60], [60, 180], [24 * 60 + 1, 24 * 60 + 30]] as const) {
    jobReads = [];
    for (let m = from; m < to; m++) await safetyPoll(t0 + m * MIN);
    reads.push(jobReads.length);
  }
  expect(reads[0]!).toBeLessThanOrEqual(12);
  expect(reads[1]!).toBeGreaterThan(8);
  expect(reads[1]!).toBeLessThanOrEqual(13);
  expect(reads[2]).toBe(0);
  expect(await settled(5140)).toStartWith(UNKNOWN);
});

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
