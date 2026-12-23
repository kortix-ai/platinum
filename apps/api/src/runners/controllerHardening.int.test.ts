// The runner controller's safety nets against real Postgres: the safety poll
// (missed queued, in_progress, completed and cancel deliveries; ghost queued
// jobs; a matrix past one page), a busy VM whose completion never arrived, the
// completion grace, the runner group, an organization renamed on GitHub, a
// job a follower recorded, and a create refused for want of room. GitHub is
// faked at fetch, the sandbox layer at internalRequest, the volume layer at
// StickyVolumes; the tables, passes, poll and reaps are real.
//
// Installs a module mock: run in its own process.

import { expect, beforeAll, afterAll, beforeEach, mock, spyOn } from 'bun:test';
import { generateKeyPairSync } from 'crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { RUN_JOB, RUNNER_TEMPLATES } from './image';

const pg = intPg();
const INST = 7301;
const LABEL = 'platinum-2vcpu-ubuntu-2404';
const MIN = 60_000;

// ── the sandbox layer ──────────────────────────────────────────────────────
const calls: Array<{ method: string; path: string; body?: any }> = [];
const exited = new Set<string>();                          // sandbox ids whose run-job.sh has exited 0
let noRoom = 0;                                            // creates still to answer 503 capacity

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any) => {
    calls.push({ method, path, body });
    const id = path.split('/')[1] ?? '';
    if (method === 'POST' && path === '/') {
      if (noRoom > 0) { noRoom--; return { status: 503, body: { error: 'no capacity to start this sandbox right now', code: 'capacity', retry_after: 5 } }; }
      const sid = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET metadata = ${pg.json(body.metadata)} WHERE id = ${sid}`;
      return { status: 201, body: { id: sid, state: 'provisioning' } };
    }
    if (method === 'DELETE' && path === `/${id}`) {
      const r = await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${id} AND deleted_at IS NULL RETURNING id`;
      return r.length ? { status: 200, body: { ok: true } } : { status: 404, body: { code: 'not_found' } };
    }
    if (method === 'POST' && path === `/${id}/processes`) return { status: 201, body: { handle: `h-${id}`, pid: 7 } };
    if (method === 'POST' && path.endsWith('/stdin')) return { status: 200, body: { written: body.data.length, closed: true } };
    if (method === 'GET' && path === `/${id}/processes`) return { status: 200, body: { procs: [{ cmd: [RUN_JOB], running: !exited.has(id), exit_code: 0 }] } };
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));

mock.module('./stickyVolumes', () => ({
  stickyVolumes: {
    async create() { return { id: 'fv_1' }; }, async fork() { return { id: 'fv_2' }; },
    async remove() { return 'gone' as const; }, async mounted() { return false; }, async fileMtime() { return Date.now(); },
  },
}));

// ── GitHub ─────────────────────────────────────────────────────────────────
type FakeJob = {
  id: number; run_id: number; repo: string; name: string; status: string; conclusion: string | null; labels: string[];
  created_at: string; started_at: string | null; completed_at: string | null; runner_name: string | null; workflow_name: string;
};
const gh: string[] = [];                                   // "METHOD path?query" of every call
const jobs = new Map<number, FakeJob>();
const unlisted = new Set<number>();                         // jobs the run's list leaves out: of an attempt before the latest
const runMeta = new Map<number, { status: string; http?: number; origin?: Record<string, unknown> }>();
const registered = new Map<number, { name: string; at: string; group: number }>();
let groups: Array<{ id: number; name: string }> = [];
let groupsAnswer: ((page: number) => Response) | null = null;   // set: how GitHub answers for the groups instead
let lookupDown = false;                                    // set: GitHub cannot be asked about a runner
let orgLogin = 'acme';                                     // the organization's login GitHub answers to
let rateRemaining = 5000;
let nextRunner = 1;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': String(rateRemaining), 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) },
});
const realFetch = globalThis.fetch;
async function fakeGitHub(input: any, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.host !== 'api.github.com') return realFetch(input, init);
  const p = url.pathname;
  const method = init?.method ?? 'GET';
  gh.push(`${method} ${p}${url.search}`);
  const page = Number(url.searchParams.get('page') ?? 1), per = Number(url.searchParams.get('per_page') ?? 30);
  const slice = <T>(xs: T[]) => xs.slice((page - 1) * per, page * per);
  let m: RegExpExecArray | null;
  if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p))) return json({ token: `ghs_${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
  if ((m = /^\/app\/installations\/(\d+)$/.exec(p))) return json({ id: Number(m[1]), account: { login: orgLogin, id: 900, type: 'Organization' } });
  if ((m = /^\/repos\/(acme\/[a-z]+)\/actions\/runs\/(\d+)\/jobs$/.exec(p))) {
    return json({ jobs: slice([...jobs.values()].filter((j) => j.repo === m![1] && j.run_id === Number(m![2]) && !unlisted.has(j.id))) });
  }
  if ((m = /^\/repos\/acme\/[a-z]+\/actions\/jobs\/(\d+)$/.exec(p))) {
    const j = jobs.get(Number(m[1]));
    return j ? json(j) : json({ message: 'Not Found' }, 404);
  }
  if ((m = /^\/repos\/acme\/[a-z]+\/actions\/runs\/(\d+)$/.exec(p))) {
    const r = runMeta.get(Number(m[1]));
    if (r?.http) return json({ message: 'unavailable' }, r.http);
    return json({ id: Number(m[1]), status: r?.status ?? 'in_progress', ...r?.origin });
  }
  if ((m = /^\/orgs\/([a-z-]+)\/actions\/runner-groups$/.exec(p))) {
    if (m[1] !== orgLogin) return json({ message: 'Not Found' }, 404);
    if (groupsAnswer) return groupsAnswer(page);
    return json({ total_count: groups.length, runner_groups: slice(groups) });
  }
  if (!(m = /^\/(orgs\/[a-z-]+|repos\/acme\/[a-z]+)\/actions\/runners(?:\/(generate-jitconfig|\d+))?$/.exec(p))) return json({ message: `not faked: ${method} ${p}` }, 404);
  const [, at, rest] = m;
  if (at!.startsWith('orgs/') && at !== `orgs/${orgLogin}`) return json({ message: 'Not Found' }, 404);
  if (rest === 'generate-jitconfig' && method === 'POST') {
    const b = JSON.parse(String(init?.body));
    const id = nextRunner++;
    registered.set(id, { name: b.name, at: at!, group: b.runner_group_id });
    return json({ runner: { id, name: b.name }, encoded_jit_config: `jit-for-${b.name}` }, 201);
  }
  if (!rest && method === 'GET') {
    if (lookupDown) return json({ message: 'unavailable' }, 503);
    const name = url.searchParams.get('name');
    return json({ runners: [...registered].filter(([, r]) => r.at === at && r.name === name).map(([id, r]) => ({ id, name: r.name, busy: false })) });
  }
  if (rest && method === 'DELETE') { registered.delete(Number(rest)); return new Response(null, { status: 204 }); }
  return json({ message: `not faked: ${method} ${p}` }, 404);
}

const ctl = await import('./controller');
const { passNow, spawnsSettled, passesSettled, resetRunnerController, followerWakes, coolingDown, heardWake, heardHandOff, pacedRetryPending, pacedRetryGap, waitRunning, PACED_RETRY_MS, PASS_MS, RUNNER_WAKE_CHANNEL } = ctl;
const { notifySandbox } = await import('../sandboxEvents');
const { resetDbWakeForTests, startDbWake } = await import('../dbWake');
const { url: dbUrl } = await import('../db/client');
const { safetyPoll } = await import('./poll');
const { K, loadConfig, setConfig } = await import('../config');
const { resetRunnerTokens, runnerGroupId, runnerScope } = await import('./github');
const { handleDelivery } = await import('./webhooks');

async function configure(on: boolean) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await setConfig(K.RUNNERS_GITHUB_APP_ID, on ? 'Iv23hardeningtest' : '', 'controllerHardening.int.test');
  await setConfig(K.RUNNERS_GITHUB_APP_PRIVATE_KEY, on ? privateKey : '', 'controllerHardening.int.test');
  await setConfig(K.RUNNERS_RUNNER_GROUP, '', 'controllerHardening.int.test');
  const limits = on ? [8, 32768, 100] : [2, 2048, 10];
  for (const [i, k] of [K.ORG_MAX_CPU, K.ORG_MAX_RAM_MB, K.ORG_MAX_DISK_GB].entries()) await setConfig(k, limits[i], 'controllerHardening.int.test');
  await loadConfig();
  resetRunnerTokens();
}
async function runnerGroup(name: string) {
  await setConfig(K.RUNNERS_RUNNER_GROUP, name, 'controllerHardening.int.test');
  await loadConfig();
}

let org = '';
let templateId = '';

/** A job GitHub reads as `status`, of `repo` run `runId`, created `ago` ms back. */
function ghJob(id: number, runId: number, opts: { repo?: string; status?: string; ago?: number; runner?: string | null } = {}): FakeJob {
  const j: FakeJob = {
    id, run_id: runId, repo: opts.repo ?? 'acme/api', name: `job ${id}`, status: opts.status ?? 'queued', conclusion: null, labels: [LABEL],
    created_at: new Date(Date.now() - (opts.ago ?? 0)).toISOString(), started_at: null, completed_at: null, runner_name: opts.runner ?? null, workflow_name: 'ci',
  };
  jobs.set(id, j);
  return j;
}
/** A job GitHub reads as queued that the webhook recorded here `ago` ms back, untouched since. */
async function heldQueued(id: number, runId: number, ago: number, repo = 'acme/api') {
  const j = ghJob(id, runId, { ago, repo });
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, updated_at, seen_at, seen_via)
           VALUES (${org}, ${id}, ${runId}, ${repo}, ${j.name}, ${LABEL}, 'queued', ${new Date(Date.parse(j.created_at))}, now() - interval '1 minute', now(), 'webhook')`;
  return j;
}
const take = (id: number, runner: string) => Object.assign(jobs.get(id)!, { status: 'in_progress', runner_name: runner, started_at: new Date().toISOString() });
const complete = (id: number, conclusion = 'success') => Object.assign(jobs.get(id)!, { status: 'completed', conclusion, completed_at: new Date().toISOString() });
/** The row's last delivery is old enough for the poll to look at it. */
const age = () => pg`UPDATE runner_jobs SET updated_at = now() - interval '1 minute' WHERE org_id = ${org}`;
const jobRow = async (id: number) => (await pg`SELECT status, conclusion, seen_via FROM runner_jobs WHERE org_id = ${org} AND id = ${id}`)[0];
const recorded = async (id: number) => !!(await jobRow(id));
const vms = () => pg`SELECT * FROM runner_vms WHERE org_id = ${org} ORDER BY created_at`;
const runReads = (runId: number) => gh.filter((c) => c === `GET /repos/acme/api/actions/runs/${runId}`).length;
async function pass() { await passNow(); await spawnsSettled(); }
async function poll() { await safetyPoll(); await passesSettled(); }

async function seedRepos(ownerType = 'User') {
  await pg`DELETE FROM runner_repos WHERE org_id = ${org}`;
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, owner_type, installation_id, enabled) VALUES
           (${org}, 'acme/api', 31, ${ownerType}, ${INST}, true), (${org}, 'acme/web', 32, ${ownerType}, ${INST}, true)`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  globalThis.fetch = fakeGitHub as typeof fetch;
  await configure(true);
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${RUNNER_TEMPLATES['2404']!}, org_id = NULL WHERE id = ${templateId}`;
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, account_id, link_method) VALUES (${INST}, ${org}, 'acme', 900, 'verified')`;
});
beforeEach(async () => {
  if (!DB_READY) return;
  await spawnsSettled();
  resetRunnerController();
  resetRunnerTokens();
  for (const t of ['runner_spawn_failures', 'runner_vms', 'runner_jobs', 'runner_runs', 'runner_webhook_deliveries']) await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
  await pg`UPDATE runner_installations SET account_login = 'acme' WHERE installation_id = ${INST}`;
  await seedRepos();
  await runnerGroup('');
  calls.length = 0; gh.length = 0; exited.clear(); jobs.clear(); unlisted.clear(); runMeta.clear(); registered.clear();
  groups = []; groupsAnswer = null; lookupDown = false; orgLogin = 'acme'; rateRemaining = 5000; noRoom = 0;
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  if (!DB_READY) return;
  await spawnsSettled();
  await configure(false);
  for (const t of ['runner_spawn_failures', 'runner_vms', 'runner_jobs', 'runner_runs', 'runner_webhook_deliveries', 'runner_repos', 'runner_installations']) {
    await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
  }
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

// ── ghost queued jobs ──────────────────────────────────────────────────────
// GitHub's job API can keep reading a job as queued for days after its run
// completed. Such a job never runs, so it must not count as demand.

dbTest('a queued job whose run already completed is closed as cancelled and spawns no VM', async () => {
  await heldQueued(1, 1, 30 * MIN);
  runMeta.set(1, { status: 'completed' });
  await poll();
  await pass();
  expect(await jobRow(1)).toMatchObject({ status: 'completed', conclusion: 'cancelled' });
  expect(await vms()).toHaveLength(0);
});

dbTest("a job queued past GitHub's 24 h limit is closed without reading its run", async () => {
  await heldQueued(2, 2, 25 * 60 * MIN);
  runMeta.set(2, { status: 'completed' });
  await poll();
  await pass();
  expect(await jobRow(2)).toMatchObject({ status: 'completed', conclusion: 'cancelled' });
  expect(runReads(2)).toBe(0);
  expect(gh.filter((c) => c.includes('/runs/2/jobs'))).toEqual([]);
  expect(await vms()).toHaveLength(0);
});

dbTest('a recently queued job is left alone and its run is not read', async () => {
  await heldQueued(3, 3, 1 * MIN);
  runMeta.set(3, { status: 'completed' });
  await poll();
  expect((await jobRow(3)).status).toBe('queued');
  expect(runReads(3)).toBe(0);
});

dbTest("a run that has not completed keeps its job queued, and its status is read once for all of the run's jobs", async () => {
  await heldQueued(4, 40, 30 * MIN);
  await heldQueued(5, 40, 30 * MIN);
  runMeta.set(40, { status: 'waiting' });
  await poll();
  await age();
  await poll();
  expect((await jobRow(4)).status).toBe('queued');
  expect((await jobRow(5)).status).toBe('queued');
  expect(runReads(40)).toBe(1);
});

/** The run as its first attempt left it here: a re-run moves this row only once a delivery arrives. */
const firstAttemptDone = (runId: number) => pg`
  INSERT INTO runner_runs (org_id, id, repo, workflow, status, conclusion, run_attempt, created_at)
  VALUES (${org}, ${runId}, 'acme/api', 'ci', 'completed', 'failure', 1, now() - interval '1 hour')`;

dbTest('a re-run job that waited long stays queued though our row of the run is completed, and keeps its machine once it starts', async () => {
  await firstAttemptDone(70);
  await heldQueued(7, 70, 30 * MIN);
  runMeta.set(70, { status: 'queued', origin: { run_attempt: 2 } });
  await poll();
  expect(await jobRow(7)).toMatchObject({ status: 'queued', conclusion: null });
  await pass();
  const [vm] = await vms();
  expect(vm.state).toBe('idle');
  take(7, vm.runner_name);
  await age();
  await poll();
  await pass();
  // Past the grace a finished job's machine gets.
  await pg`UPDATE runner_vms SET busy_at = busy_at - interval '2 minutes' WHERE org_id = ${org}`;
  await pg`UPDATE runner_jobs SET started_at = started_at - interval '2 minutes', completed_at = completed_at - interval '2 minutes' WHERE org_id = ${org}`;
  await pass();
  expect((await vms()).map((v: any) => [v.state, v.job_id])).toEqual([['busy', '7']]);
}, 30_000);

dbTest('a run read as completed is read again by the next poll: it may have been re-run', async () => {
  await heldQueued(8, 80, 30 * MIN);
  runMeta.set(80, { status: 'completed' });
  await poll();
  expect((await jobRow(8)).status).toBe('completed');
  jobs.delete(8);
  await heldQueued(9, 80, 30 * MIN);
  runMeta.set(80, { status: 'queued', origin: { run_attempt: 2 } });
  await poll();
  expect((await jobRow(9)).status).toBe('queued');
});

dbTest("a completed run's ghosts are closed on GitHub's word alone: none while it does not answer, then all with one read", async () => {
  await firstAttemptDone(90);
  for (const id of [10, 11, 12]) await heldQueued(id, 90, 30 * MIN);
  const statuses = async () => (await pg`SELECT status FROM runner_jobs WHERE org_id = ${org} ORDER BY id`).map((r) => r.status);
  runMeta.set(90, { status: 'completed', http: 503 });
  await poll();
  expect(await statuses()).toEqual(['queued', 'queued', 'queued']);
  runMeta.set(90, { status: 'completed' });
  gh.length = 0;
  await age();
  await poll();
  expect(await statuses()).toEqual(['completed', 'completed', 'completed']);
  expect(runReads(90)).toBe(1);
});

dbTest('a run GitHub does not find, or refuses to be asked about, closes none of its jobs, and is asked about once', async () => {
  for (const id of [20, 21, 22]) { await heldQueued(id, 100, 30 * MIN); unlisted.add(id); }
  const states = async () => (await pg`SELECT status FROM runner_jobs WHERE org_id = ${org}`).map((r) => r.status);
  const jobReads = () => gh.filter((c) => c.includes('/actions/jobs/')).length;
  for (const [http, reads] of [[404, 3], [403, 1]] as const) {   // after a 403 the installation is left alone
    runMeta.set(100, { status: 'completed', http });
    gh.length = 0;
    await age();
    expect((await safetyPoll()).errors).toBe(1);
    expect([http, await states(), runReads(100), jobReads()]).toEqual([http, ['queued', 'queued', 'queued'], 1, reads]);
  }
});

dbTest("a run that cannot be read does not keep the run's other jobs from being recorded", async () => {
  for (const id of [30, 31, 32]) await heldQueued(id, 110, 30 * MIN);
  take(31, 'platinum-elsewhere');
  complete(32);
  runMeta.set(110, { status: 'completed', http: 503 });
  expect((await safetyPoll()).errors).toBe(1);
  expect([(await jobRow(30)).status, (await jobRow(31)).status, (await jobRow(32)).status]).toEqual(['queued', 'in_progress', 'completed']);
  expect(runReads(110)).toBe(1);
});

dbTest('a real queued job still listed by GitHub is untouched, and gets its VM', async () => {
  await heldQueued(6, 6, 30 * MIN);
  await poll();
  expect((await jobRow(6)).status).toBe('queued');
  await pass();
  expect((await vms()).map((v: any) => v.state)).toEqual(['idle']);
});

// ── pagination ─────────────────────────────────────────────────────────────

dbTest('finds job 101 of a 101-job matrix whose other webhooks were all missed', async () => {
  // Only job 1's queued delivery arrived; GitHub lists the run's 101 jobs over two pages.
  await heldQueued(1, 500, 2 * MIN);
  for (let id = 2; id <= 101; id++) ghJob(id, 500, { ago: 2 * MIN });
  await poll();
  expect(await recorded(101)).toBe(true);
  expect((await jobRow(101))).toMatchObject({ status: 'queued', seen_via: 'poll' });
  expect((await pg`SELECT count(*)::int AS n FROM runner_jobs WHERE org_id = ${org} AND run_id = 500`)[0].n).toBe(101);
  expect(gh.filter((c) => c.includes('/runs/500/jobs')).length).toBe(2);
  // The first 100 finish; the poll still sees job 101 (page 2) queued.
  for (let id = 1; id <= 100; id++) complete(id);
  await age();
  await poll();
  expect((await jobRow(100)).status).toBe('completed');
  expect((await jobRow(101)).status).toBe('queued');
});

dbTest('every one of 101 runs with a missed completion is read in one poll', async () => {
  for (let run = 1; run <= 101; run++) { await heldQueued(run, 1000 + run, 2 * MIN); complete(run); }
  await poll();
  expect((await pg`SELECT count(*)::int AS n FROM runner_jobs WHERE org_id = ${org} AND status = 'completed'`)[0].n).toBe(101);
});

// ── missed deliveries on a live VM ─────────────────────────────────────────

dbTest('the poll catches a cancellation whose webhook never came', async () => {
  await heldQueued(1, 1, 2 * MIN);
  await pass();
  expect((await vms())[0].state).toBe('idle');
  complete(1, 'cancelled');
  await age();
  await poll();
  await pass();
  expect((await jobRow(1))).toMatchObject({ status: 'completed', conclusion: 'cancelled' });
  expect((await vms())[0]).toMatchObject({ state: 'done', reason: 'job cancelled before pickup' });
  expect(registered.size).toBe(0);
});

dbTest('the poll binds a VM whose in_progress webhook never came, and frees it on the missed completion', async () => {
  await heldQueued(1, 1, 2 * MIN);
  await pass();
  const [vm] = await vms();
  take(1, vm.runner_name);
  await age();
  await poll();
  await pass();
  expect((await vms())[0]).toMatchObject({ state: 'busy', job_id: '1' });
  complete(1);
  exited.add(vm.sandbox_id);
  await age();
  await poll();
  await pass();
  expect((await vms())[0]).toMatchObject({ state: 'done', reason: 'job finished' });
}, 30_000);

dbTest('a busy VM whose completion never arrived is reaped once its runner process exits', async () => {
  await heldQueued(1, 1, 2 * MIN);
  await pass();
  const [vm] = await vms();
  await pg`UPDATE runner_jobs SET status = 'in_progress', runner_name = ${vm.runner_name}, started_at = now() WHERE org_id = ${org} AND id = 1`;
  await pass();
  expect((await vms())[0]).toMatchObject({ state: 'busy', job_id: '1' });
  // The JIT runner finished its job and run-job.sh exited 0; no delivery, no poll yet.
  exited.add(vm.sandbox_id);
  await pass();
  expect((await vms())[0]).toMatchObject({ state: 'done', reason: 'runner exited 0' });
  expect((await pg`SELECT deleted_at FROM sandboxes WHERE id = ${vm.sandbox_id}`)[0].deleted_at).toBeInstanceOf(Date);
});

dbTest("a finished job's VM is kept while run-job.sh still runs, and reaped once it exits or the grace ends", async () => {
  await heldQueued(1, 1, 2 * MIN);
  await heldQueued(2, 2, 2 * MIN);
  await pass();
  const [a, b] = await vms();
  for (const [id, v] of [[1, a], [2, b]] as const) {
    await pg`UPDATE runner_jobs SET status = 'completed', conclusion = 'success', runner_name = ${v.runner_name}, completed_at = now() WHERE org_id = ${org} AND id = ${id}`;
  }
  await pass();
  expect((await vms()).map((v: any) => v.state)).toEqual(['busy', 'busy']);
  // a's run-job.sh exits: it goes at once. b's never does: it goes once the 60 s grace is over.
  exited.add(a.sandbox_id);
  await pass();
  const byName = async () => Object.fromEntries((await vms()).map((r: any) => [r.runner_name, r]));
  expect((await byName())[a.runner_name]).toMatchObject({ state: 'done', reason: 'job finished' });
  expect((await byName())[b.runner_name].state).toBe('busy');
  await pg`UPDATE runner_jobs SET completed_at = now() - interval '61 seconds' WHERE org_id = ${org} AND id = 2`;
  await pass();
  expect((await byName())[b.runner_name]).toMatchObject({ state: 'done', reason: 'job finished' });
});

// ── a refused job on our runner ────────────────────────────────────────────
// A fork's pull request on a public repository is refused at the webhook, but
// GitHub still hands it to any idle runner of the repository's scope.

dbTest('a refused fork pull request job that one of our idle runners took anyway stops that VM', async () => {
  await pg`UPDATE runner_repos SET private = false WHERE org_id = ${org} AND full_name = 'acme/api'`;
  await heldQueued(1, 1, 0);
  await pass();
  const [vm] = await vms();
  expect(vm.state).toBe('idle');
  // The fork's job: refused when queued, recorded only as a refusal.
  runMeta.set(900, { status: 'in_progress', origin: { event: 'pull_request', repository: { id: 31 }, head_repository: { id: 999, full_name: 'mallory/api' } } });
  const fork = ghJob(900, 900);
  const deliver = (id: string, j: FakeJob) => handleDelivery({
    id: `dlv-${id}-${org}`, event: 'workflow_job',
    payload: { action: j.status, installation: { id: INST }, repository: { id: 31, full_name: 'acme/api', private: false }, workflow_job: j },
  });
  expect(await deliver('fork-queued', fork)).toMatchObject({ ignored: 'refused: fork pull request' });
  expect((await vms())[0].state).toBe('idle');
  // GitHub gives it to our idle runner instead of job 1.
  take(900, vm.runner_name);
  const started = await deliver('fork-started', jobs.get(900)!);
  await pass();
  const after = (await vms()).find((v: any) => v.runner_name === vm.runner_name);
  expect(after).toMatchObject({ state: 'failed', reason: 'took refused job 900: a pull request from a fork (mallory/api) on a public repository; fork pull requests do not run on this org\'s runners' });
  expect((await pg`SELECT deleted_at FROM sandboxes WHERE id = ${vm.sandbox_id}`)[0].deleted_at).toBeInstanceOf(Date);
  expect(started).toMatchObject({ ignored: 'refused: fork pull request; the runner that took it is stopped' });
  expect(await recorded(900)).toBe(false);
  // Job 1 still waits, and gets a VM of its own.
  expect((await vms()).filter((v: any) => v.runner_name !== vm.runner_name).map((v: any) => v.state)).toEqual(['idle']);
  // A refused job's delivery naming a runner that is not the org's changes nothing.
  ghJob(901, 900, { status: 'in_progress', runner: 'GitHub Actions 7' });
  expect(await deliver('fork-elsewhere', jobs.get(901)!)).toMatchObject({ ignored: 'refused: fork pull request' });
});

// ── the rate limit ─────────────────────────────────────────────────────────

dbTest('the poll leaves an installation alone while its rate limit is low', async () => {
  await heldQueued(1, 1, 2 * MIN);
  rateRemaining = 100;
  // One call as the installation tells the poll what is left.
  await poll();
  const reads = gh.filter((c) => c.includes('/runs/')).length;
  await age();
  await poll();
  expect(gh.filter((c) => c.includes('/runs/')).length).toBe(reads);
  rateRemaining = 5000;
  resetRunnerTokens();
  await poll();
  expect(gh.filter((c) => c.includes('/runs/')).length).toBeGreaterThan(reads);
});

// ── runner group (runners.runner_group) ────────────────────────────────────

const ORG_SCOPE = runnerScope('acme/api', 'Organization', 'acme');
const manyGroups = [...Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: i ? `g${i}` : 'Default' })), { id: 12, name: 'Dedicated' }];
const groupCalls = () => gh.filter((c) => c.includes('/runner-groups'));

dbTest('runner group unset: Default (1), no lookup', async () => {
  groups = manyGroups;
  expect(await runnerGroupId(INST, ORG_SCOPE)).toBe(1);
  expect(groupCalls()).toEqual([]);
});

dbTest('runner group: the name resolves to an id across pages, and is cached', async () => {
  await runnerGroup('Dedicated');
  groups = manyGroups;
  expect(await runnerGroupId(INST, ORG_SCOPE)).toBe(12);
  expect(await runnerGroupId(INST, ORG_SCOPE)).toBe(12);
  expect(groupCalls().length).toBe(2);
});

dbTest('runner group: a missing group falls back to 1 and warns once per installation', async () => {
  await runnerGroup('Nope');
  groups = manyGroups;
  const warn = spyOn(console, 'warn');
  try {
    expect(await runnerGroupId(INST, ORG_SCOPE)).toBe(1);
    expect(await runnerGroupId(INST, ORG_SCOPE, Date.now() + 11 * MIN)).toBe(1);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('runner group "Nope" not found')).length).toBe(1);
  } finally { warn.mockRestore(); }
});

dbTest('runner group: repository runners take no group lookup', async () => {
  await runnerGroup('Dedicated');
  groups = manyGroups;
  expect(await runnerGroupId(INST, runnerScope('acme/api', 'User'))).toBe(1);
  expect(groupCalls()).toEqual([]);
});

dbTest("runner group: a spawn registers an organization's runner in the resolved group", async () => {
  await seedRepos('Organization');
  await runnerGroup('Dedicated');
  groups = manyGroups;
  await heldQueued(1, 1, 0);
  await pass();
  expect([...registered.values()].map((r) => `${r.at}:${r.group}`)).toEqual(['orgs/acme:12']);
});

const unread = (why: string) => `the runner groups of acme could not be read (${why}), so no runner was registered: runners.runner_group names a group, and Default is not used in its place`;

dbTest('runner group: a list that cannot be read is an error that says why, never Default, and is read again', async () => {
  await runnerGroup('Dedicated');
  groups = manyGroups;
  for (const [answer, status, why] of [
    [() => json({}), 502, 'an answer without a list'],
    [() => new Response('{"total_count":2,"runner_gr'), 502, 'an answer without a list'],
    [() => json({ total_count: 1, runner_groups: [{ name: 'Dedicated' }] }), 502, 'an answer without a list'],
    [() => json({ total_count: 2, runner_groups: [{ id: 1, name: 'Default' }] }), 502, '1 of 2 groups'],
    // A last page that does not say how many there are.
    [(page: number) => json(page === 1 ? { total_count: 102, runner_groups: manyGroups.slice(0, 100) } : { runner_groups: [{ id: 101, name: 'Other' }] }), 502, '101 of 102 groups'],
    [() => json({ message: 'GitHub text' }, 403), 403, 'GitHub 403'],
    [() => json({ message: 'GitHub text' }, 503), 503, 'GitHub 503'],
    [() => { throw new TypeError('socket'); }, 502, 'no answer from GitHub'],
  ] as const) {
    groupsAnswer = answer;
    const got = await runnerGroupId(INST, ORG_SCOPE).catch((e) => [e.status, e.message]);
    expect([why, got]).toEqual([why, [status, unread(why)]]);
  }
  groupsAnswer = null;
  expect(await runnerGroupId(INST, ORG_SCOPE)).toBe(12);
  // A list that never says how many there are is taken as whole.
  resetRunnerTokens();
  groupsAnswer = () => json({ runner_groups: [{ id: 1, name: 'Default' }] });
  expect(await runnerGroupId(INST, ORG_SCOPE)).toBe(1);
});

dbTest('runner group: a start that cannot read the list asks for no registration and says why; once GitHub answers its sandbox goes and a new start registers in the named group', async () => {
  await seedRepos('Organization');
  await runnerGroup('Dedicated');
  groups = manyGroups;
  groupsAnswer = () => json({}); lookupDown = true;         // nor can it be asked about the runner
  await heldQueued(1, 1, 0);
  await pass();
  const registrations = () => gh.filter((c) => c.includes('/generate-jitconfig'));
  expect([registrations(), registered.size, (await vms()).map((v) => v.state)]).toEqual([[], 0, ['reaping']]);
  expect((await pg`SELECT reason FROM runner_spawn_failures WHERE org_id = ${org}`).map((r) => r.reason)).toEqual([`register: ${unread('an answer without a list')}`]);
  const [old] = await vms();
  groupsAnswer = null; lookupDown = false;
  resetRunnerController();                                 // the pause after a failed start is over
  await pass();
  expect((await vms()).map((v) => v.state)).toEqual(['failed', 'idle']);
  expect((await pg`SELECT deleted_at FROM sandboxes WHERE id = ${old!.sandbox_id}`)[0]!.deleted_at).toBeInstanceOf(Date);
  expect([registrations().length, [...registered.values()].map((r) => r.group)]).toEqual([1, [12]]);
}, 30_000);

// ── an organization renamed on GitHub ──────────────────────────────────────

dbTest("runners register under the installation's login, not the owner in the stored name", async () => {
  await seedRepos('Organization');
  orgLogin = 'acme-renamed';
  await pg`UPDATE runner_installations SET account_login = 'acme-renamed' WHERE installation_id = ${INST}`;
  await heldQueued(1, 1, 0);
  await pass();
  expect((await vms()).map((v: any) => v.state)).toEqual(['idle']);
  expect(gh).toContain('POST /orgs/acme-renamed/actions/runners/generate-jitconfig');
  expect(gh.filter((c) => c.includes('/orgs/acme/'))).toEqual([]);
  expect((await pg`SELECT count(*)::int AS n FROM runner_spawn_failures WHERE org_id = ${org}`)[0].n).toBe(0);
});

dbTest('a rename whose webhook was missed: the 404 under the old login looks the installation up and registers under the new one', async () => {
  await seedRepos('Organization');
  orgLogin = 'acme-renamed';
  await heldQueued(1, 1, 0);
  await pass();
  expect((await vms()).map((v: any) => v.state)).toEqual(['idle']);
  expect([...registered.values()].map((r) => r.at)).toEqual(['orgs/acme-renamed']);
  expect((await pg`SELECT account_login FROM runner_installations WHERE installation_id = ${INST}`)[0].account_login).toBe('acme-renamed');
});

dbTest('installation_target renamed: the installation takes the new login and its repositories the new owner', async () => {
  await seedRepos('Organization');
  await heldQueued(1, 1, 0);
  const out = await handleDelivery({
    id: `dlv-rename-${org}`, event: 'installation_target',
    payload: { action: 'renamed', installation: { id: INST }, account: { login: 'acme-renamed', id: 900, type: 'Organization' }, changes: { login: { from: 'acme' } }, target_type: 'Organization' },
  });
  expect(out).toMatchObject({ ok: true, event: 'installation_target', action: 'renamed' });
  expect((await pg`SELECT account_login FROM runner_installations WHERE installation_id = ${INST}`)[0].account_login).toBe('acme-renamed');
  expect((await pg`SELECT full_name FROM runner_repos WHERE org_id = ${org} ORDER BY full_name`).map((r: any) => r.full_name)).toEqual(['acme-renamed/api', 'acme-renamed/web']);
  // The queued job follows its repository.
  expect((await pg`SELECT repo FROM runner_jobs WHERE org_id = ${org} AND id = 1`)[0].repo).toBe('acme-renamed/api');
});

// ── a job a follower recorded ──────────────────────────────────────────────

dbTest('a job another process recorded queued is woken for within a look, and only once', async () => {
  await pass();                                            // this process leads
  calls.length = 0;
  // What a follower's webhook leaves: the job row and the delivery's receipt, no in-process wake here.
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, seen_at, seen_via)
           VALUES (${org}, 77, 77, 'acme/api', 'test', ${LABEL}, 'queued', now(), now(), 'webhook')`;
  await pg`INSERT INTO runner_webhook_deliveries (id, org_id, kind, job_id, action) VALUES (${`dlv-follower-${org}`}, ${org}, 'workflow_job', 77, 'queued')`;
  expect(await followerWakes()).toBe(1);
  await passesSettled();
  await spawnsSettled();
  const [vm] = await vms();
  expect(vm).toMatchObject({ state: 'idle', spawn_why: 'webhook' });
  expect(await followerWakes()).toBe(0);
});

dbTest('a follower hands its wake to the leader, which spawns at once; the look then finds nothing new', async () => {
  await pass();                                            // this process leads
  calls.length = 0;
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, seen_at, seen_via)
           VALUES (${org}, 78, 78, 'acme/api', 'test', ${LABEL}, 'queued', now(), now(), 'webhook')`;
  await pg`INSERT INTO runner_webhook_deliveries (id, org_id, kind, job_id, action) VALUES (${`dlv-handoff-${org}`}, ${org}, 'workflow_job', 78, 'queued')`;
  // What the follower's NOTIFY delivers here (dbWake.ts): no pass, no look, just the hand-off.
  heardHandOff({ orgId: org, repo: 'acme/api', label: LABEL, jobId: 78, status: 'queued' });
  await passesSettled();
  await spawnsSettled();
  const [vm] = await vms();
  expect(vm).toMatchObject({ state: 'idle', spawn_why: 'webhook' });
  expect(await followerWakes()).toBe(0);
  // The same hand-off again (a duplicate NOTIFY) starts nothing more.
  heardHandOff({ orgId: org, repo: 'acme/api', label: LABEL, jobId: 78, status: 'queued' });
  await passesSettled();
  await spawnsSettled();
  expect(await vms()).toHaveLength(1);
  // Anything that is not a job's wake is dropped.
  heardHandOff({ orgId: org, jobId: '78' });
  heardHandOff(null);
  await passesSettled();
  expect(await vms()).toHaveLength(1);
});

dbTest('a follower that records a job hands the wake on and spawns nothing itself', async () => {
  const sent: Array<{ channel: string; payload: any }> = [];
  await resetDbWakeForTests(dbUrl, async (channel, text) => { sent.push({ channel, payload: JSON.parse(text).d }); });
  try {
    startDbWake();
    await passNow(() => false);                             // this process follows
    const w = { orgId: org, repo: 'acme/api', label: LABEL, jobId: 79, status: 'queued' };
    heardWake(w);
    expect(sent.filter((x) => x.channel === RUNNER_WAKE_CHANNEL)).toEqual([{ channel: RUNNER_WAKE_CHANNEL, payload: w }]);
    await passesSettled();
    expect(await vms()).toHaveLength(0);
  } finally {
    await resetDbWakeForTests(null);
    await passNow(() => true);
  }
});

dbTest('waitRunning wakes on the completion\'s sandbox event, and without one finds running at its backstop', async () => {
  const sid = await makeSandbox(pg, { orgId: org, templateId }, { state: 'starting' });
  // Woken: the row goes running and the completion handler's notify fires; the backstop is far off.
  let t0 = Date.now();
  const woken = waitRunning(sid, {}, 20_000);
  await Bun.sleep(50);
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${sid}`;
  notifySandbox(sid, { state: 'running' });
  await woken;
  expect(Date.now() - t0).toBeLessThan(1_000);
  // Lost: the row goes running with no notify (another process committed it); the backstop read finds it.
  await pg`UPDATE sandboxes SET state = 'starting' WHERE id = ${sid}`;
  t0 = Date.now();
  const lost = waitRunning(sid, {}, 400);
  await Bun.sleep(50);
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${sid}`;
  await lost;
  const took = Date.now() - t0;
  expect(took).toBeGreaterThanOrEqual(350);
  expect(took).toBeLessThan(2_000);
  // A stop asked for while parked ends the wait now, not at the backstop.
  await pg`UPDATE sandboxes SET state = 'starting' WHERE id = ${sid}`;
  const stop: { why?: string; wake?: () => void } = {};
  t0 = Date.now();
  const stopped = waitRunning(sid, stop, 20_000).then(() => 'ran', (e) => String(e?.message ?? e));
  await Bun.sleep(50);
  stop.why = 'the JIT config failed';
  stop.wake?.();
  expect(await stopped).toContain('stopped waiting for the sandbox: the JIT config failed');
  expect(Date.now() - t0).toBeLessThan(1_000);
  // Gone with no notify: found at the backstop too.
  const gone = waitRunning(sid, {}, 300).then(() => 'ran', (e) => String(e?.message ?? e));
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${sid}`;
  expect(await gone).toContain('deleted before it ran');
});

// ── no room ────────────────────────────────────────────────────────────────

dbTest('a paced spawn is tried again PACED_RETRY_MS later by a pass of its own, not at the next full pass', async () => {
  noRoom = 1;
  await heldQueued(1, 1, 0);
  await pass();
  expect(await vms()).toHaveLength(0);
  expect(pacedRetryPending(org)).toBe(true);
  const t0 = Date.now();
  // No pass is run here: the retry's own.
  let n = 0;
  while (Date.now() - t0 < PASS_MS && !(n = (await vms()).length)) await Bun.sleep(50);
  await passesSettled();
  await spawnsSettled();
  expect(Date.now() - t0).toBeLessThan(PACED_RETRY_MS + 2_000);
  expect((await vms()).map((v: any) => v.state)).toEqual(['idle']);
  expect(pacedRetryPending(org)).toBe(false);
  // Paced again and again: the gap doubles, to half a full pass at most.
  expect([0, 1, 2, 3, 4, 30].map(pacedRetryGap)).toEqual([1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);
}, 20_000);


dbTest('a create refused for want of room is paced, not failed: no failure, no cooldown, the next pass tries again', async () => {
  noRoom = 2;
  await heldQueued(1, 1, 0);
  await heldQueued(2, 2, 0);
  await pass();
  expect(calls.filter((c) => c.method === 'POST' && c.path === '/').length).toBe(2);
  expect(await vms()).toHaveLength(0);
  expect((await pg`SELECT count(*)::int AS n FROM runner_spawn_failures WHERE org_id = ${org}`)[0].n).toBe(0);
  expect(coolingDown(org)).toBe(false);
  expect(registered.size).toBe(0);
  // Room again: the very next pass starts both.
  await pass();
  expect((await vms()).map((v: any) => v.state)).toEqual(['idle', 'idle']);
});
