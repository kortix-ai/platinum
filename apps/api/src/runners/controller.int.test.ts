// The runner controller against real Postgres: a queued job's VM from spawn
// to removal, a spawn that fails after its runner registered, a VM whose
// sandbox vanished, the per-org cap, an organization's shared runners, and a
// runner taken by a job of a repository the org does not serve. GitHub is faked at fetch; the
// sandbox layer at its one entry point (internalRequest), where a create
// lands a sandbox row and a delete tombstones it, as the real route does.
// The runner tables, the passes, the state machine and the reaps are real.
//
// Installs a module mock: run in its own process.

import { expect, beforeAll, afterAll, beforeEach, mock } from 'bun:test';
import { generateKeyPairSync } from 'crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from '../test/factories';
import { RUN_JOB, RUNNER_TEMPLATES } from './image';

const pg = intPg();
const INST = 7201;
const LABEL = 'platinum-2vcpu-ubuntu-2404';

// ── the sandbox layer ──────────────────────────────────────────────────────
type Call = { method: string; path: string; body?: any };
const calls: Call[] = [];
const stdin = new Map<string, string>();                  // sandbox id → what run-job.sh was fed
let refuseStdin = false;
let refuseDisk = false;
let noCredits = false;                                      // creates answer 402
let paceCreates = 0;                                       // the next N creates answer 429 pool_exceeded                                    // a create that asks for a volume answers 409 template_lacks_volume_support
const exited = new Set<string>();                          // sandbox ids whose run-job.sh has exited 0
const guestTrace = new Map<string, () => string>();        // sandbox id → what the start trace's exec prints

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any) => {
    calls.push({ method, path, body });
    const id = path.split('/')[1] ?? '';
    if (method === 'POST' && path === '/') {
      if (noCredits) return { status: 402, body: { error: 'out of credits', code: 'insufficient_credits' } };
      if (paceCreates > 0) { paceCreates--; return { status: 429, body: { error: 'org resource pool exhausted', code: 'pool_exceeded' } }; }
      if (refuseDisk && body.volumes) return { status: 409, body: { error: 'no volumes on this template', code: 'template_lacks_volume_support' } };
      const sid = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET metadata = ${pg.json(body.metadata)} WHERE id = ${sid}`;
      return { status: 201, body: { id: sid, state: 'provisioning' } };
    }
    if (method === 'DELETE' && path === `/${id}`) {
      const r = await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${id} AND deleted_at IS NULL RETURNING id`;
      return r.length ? { status: 200, body: { ok: true } } : { status: 404, body: { code: 'not_found' } };
    }
    if (method === 'POST' && path === `/${id}/processes`) return { status: 201, body: { handle: `h-${id}`, pid: 7 } };
    if (method === 'POST' && path.endsWith('/stdin')) {
      if (refuseStdin) return { status: 502, body: { error: 'guest unreachable', code: 'guest_unreachable' } };
      stdin.set(id, body.data);
      return { status: 200, body: { written: body.data.length, closed: true } };
    }
    if (method === 'GET' && path === `/${id}/processes`) return { status: 200, body: { procs: [{ cmd: [RUN_JOB], running: !exited.has(id), exit_code: 0 }] } };
    if (method === 'POST' && path === `/${id}/exec`) {
      const out = guestTrace.get(id);
      return out ? { status: 200, body: { result: { ok: true, stdout: out(), exit_code: 0 } } } : { status: 409, body: { code: 'sandbox_not_running' } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));

// ── the volume layer behind sticky disks ──────────────────────────────────
const volOps: string[] = [];
let nextVol = 0;
mock.module('./stickyVolumes', () => ({
  stickyVolumes: {
    async create(_org: string, name: string) { volOps.push(`create ${name}`); return { id: `fv_${++nextVol}` }; },
    async fork(_org: string, src: string, name: string) { volOps.push(`fork ${src} ${name}`); return { id: `fv_${++nextVol}` }; },
    async remove(_org: string, id: string) { volOps.push(`remove ${id}`); return 'gone' as const; },
    async mounted() { return false; },
    // run-job.sh wrote the clean-stop marker as the VM ended.
    async fileMtime() { return Date.now(); },
  },
}));

// ── GitHub ─────────────────────────────────────────────────────────────────
// Runners register at the organization (orgs/acme) or at one repository
// (repos/acme/<name>); each registration remembers where.
const registered = new Map<number, { name: string; at: string }>();
const busyAtGitHub = new Set<string>();                    // runner names GitHub says are running a job
let nextRunner = 1;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const realFetch = globalThis.fetch;
async function fakeGitHub(input: any, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.host !== 'api.github.com') return realFetch(input, init);
  const p = url.pathname;
  const method = init?.method ?? 'GET';
  let m: RegExpExecArray | null;
  if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p))) {
    return json({ token: `ghs_${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
  }
  if (!(m = /^\/(orgs\/acme|repos\/acme\/[a-z]+)\/actions\/runners(?:\/(generate-jitconfig|\d+))?$/.exec(p))) {
    return json({ message: `not faked: ${method} ${p}` }, 404);
  }
  const [, at, rest] = m;
  if (rest === 'generate-jitconfig' && method === 'POST') {
    const b = JSON.parse(String(init?.body));
    const id = nextRunner++;
    registered.set(id, { name: b.name, at: at! });
    return json({ runner: { id, name: b.name, labels: b.labels }, encoded_jit_config: `jit-for-${b.name}` }, 201);
  }
  if (!rest && method === 'GET') {
    const name = url.searchParams.get('name');
    return json({ runners: [...registered].filter(([, r]) => r.at === at && r.name === name).map(([id, r]) => ({ id, name: r.name, busy: busyAtGitHub.has(r.name) })) });
  }
  if (rest && method === 'DELETE') {
    const r = registered.get(Number(rest));
    if (!r || r.at !== at) return json({ message: 'Not Found' }, 404);
    if (busyAtGitHub.has(r.name)) return json({ message: 'Runner is busy' }, 422);
    registered.delete(Number(rest));
    return new Response(null, { status: 204 });
  }
  return json({ message: `not faked: ${method} ${p}` }, 404);
}
const names = () => [...registered.values()].map((r) => r.name);

const { HEARTBEAT_KEY, passNow, spawnsSettled, resetRunnerController } = await import('./controller');
const { K, cfgJson, cfgString, loadConfig, setConfig } = await import('../config');
const { resetRunnerTokens } = await import('./github');
const { handleDelivery } = await import('./webhooks');

const LIMIT_KEYS = [K.ORG_MAX_CPU, K.ORG_MAX_RAM_MB, K.ORG_MAX_DISK_GB];
async function configure(on: boolean) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await setConfig(K.RUNNERS_GITHUB_APP_ID, on ? 'Iv23controllertest' : '', 'controller.int.test');
  await setConfig(K.RUNNERS_GITHUB_APP_PRIVATE_KEY, on ? privateKey : '', 'controller.int.test');
  // A 2-vCPU runner needs 8 GB and 30 GB: past the free tier's per-machine caps.
  const limits = on ? [8, 32768, 100] : [2, 2048, 10];
  for (const [i, k] of LIMIT_KEYS.entries()) await setConfig(k, limits[i], 'controller.int.test');
  // The test org is on the free tier, which the spawn rate limit restricts (abuseResponse.ts):
  // lifted here, so each test sees the org cap alone; one test below sets it.
  await setConfig(K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED, on ? 1000 : 10, 'controller.int.test');
  await loadConfig();
  resetRunnerTokens();
}

let org = '';
let templateId = '';
let jobId = 1000;

async function queue(n = 1, repo = 'acme/api'): Promise<number[]> {
  const ids: number[] = [];
  for (let i = 0; i < n; i++) {
    const id = ++jobId;
    await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, seen_at, seen_via)
             VALUES (${org}, ${id}, 500, ${repo}, 'test', ${LABEL}, 'queued', now(), now(), 'webhook')`;
    ids.push(id);
  }
  return ids;
}
const setJob = (id: number, status: string, runner: string | null) =>
  pg`UPDATE runner_jobs SET status = ${status}, runner_name = ${runner}, started_at = now() WHERE org_id = ${org} AND id = ${id}`;
const vms = () => pg`SELECT * FROM runner_vms WHERE org_id = ${org} ORDER BY created_at`;
const sandboxRow = async (id: string) => (await pg`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}`)[0];
async function pass() { await passNow(); await spawnsSettled(); }

beforeAll(async () => {
  if (!DB_READY) return;
  globalThis.fetch = fakeGitHub as typeof fetch;
  await configure(true);
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${RUNNER_TEMPLATES['2404']!}, org_id = NULL WHERE id = ${templateId}`;
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, account_id, link_method) VALUES (${INST}, ${org}, 'acme', 900, 'verified')`;
});
/** acme/api and acme/web enabled, acme/off switched off; all a personal account's unless `ownerType` says otherwise. */
async function seedRepos(ownerType = 'User') {
  await pg`DELETE FROM runner_repos WHERE org_id = ${org}`;
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, owner_type, installation_id, enabled) VALUES
           (${org}, 'acme/api', 11, ${ownerType}, ${INST}, true), (${org}, 'acme/web', 12, ${ownerType}, ${INST}, true),
           (${org}, 'acme/off', 13, ${ownerType}, ${INST}, false)`;
}
beforeEach(async () => {
  if (!DB_READY) return;
  await spawnsSettled();
  resetRunnerController();
  await pg`DELETE FROM runner_spawn_failures WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_vms WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_jobs WHERE org_id = ${org}`;
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE org_id = ${org} AND deleted_at IS NULL`;
  await seedRepos();
  await pg`DELETE FROM runner_sticky_leases WHERE org_id = ${org}`;
  await pg`DELETE FROM runner_sticky_disks WHERE org_id = ${org}`;
  calls.length = 0; stdin.clear(); registered.clear(); busyAtGitHub.clear(); exited.clear(); guestTrace.clear(); refuseStdin = false;
  refuseDisk = false; paceCreates = 0; volOps.length = 0;
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  if (!DB_READY) return;
  await spawnsSettled();
  await configure(false);
  await pg`DELETE FROM runner_trace_spans WHERE org_id = ${org}`;
  for (const t of ['runner_test_tokens', 'runner_test_settings', 'runner_sticky_leases', 'runner_sticky_disks', 'runner_spawn_failures', 'runner_vms', 'runner_jobs', 'runner_runs', 'runner_repos', 'runner_installations']) {
    await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [org]);
  }
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('a queued job gets exactly one VM, which its job binds and its completion removes', async () => {
  const [job] = await queue();
  await pass();
  let [vm] = await vms();
  expect((await vms()).length).toBe(1);
  expect(vm).toMatchObject({ state: 'idle', repo: 'acme/api', label: LABEL, spawn_why: 'pass' });
  for (const k of ['decided_at', 'create_requested_at', 'running_at', 'ready_at']) expect(vm[k]).toBeInstanceOf(Date);
  // The sandbox was made from the runner template at the label's size, and run-job.sh got the config on stdin.
  const create = calls.find((c) => c.method === 'POST' && c.path === '/')!;
  expect(create.body).toMatchObject({ template: templateId, cpu: 2, ram_mb: 8192, disk_gb: 30, metadata: { runner_name: vm.runner_name } });
  expect(calls.some((c) => c.path === `/${vm.sandbox_id}/processes` && c.body.cmd[0] === RUN_JOB)).toBe(true);
  expect(stdin.get(vm.sandbox_id)).toBe(`jit-for-${vm.runner_name}\n`);
  // A personal account's repository: registered at the repository.
  expect([...registered.values()]).toEqual([{ name: vm.runner_name, at: 'repos/acme/api' }]);
  expect(Number(vm.gh_runner_id)).toBe([...registered.keys()][0]!);

  // A second pass: the job is covered, nothing more starts.
  await pass();
  expect((await vms()).length).toBe(1);

  await setJob(job!, 'in_progress', vm.runner_name);
  await pass();
  [vm] = await vms();
  expect(vm).toMatchObject({ state: 'busy', job_id: String(job) });
  expect(vm.busy_at).toBeInstanceOf(Date);

  await setJob(job!, 'completed', vm.runner_name);
  await pass();
  [vm] = await vms();
  expect(vm).toMatchObject({ state: 'done', reason: 'job finished' });
  expect(vm.finished_at).toBeInstanceOf(Date);
  expect((await sandboxRow(vm.sandbox_id)).deleted_at).toBeInstanceOf(Date);
  expect(registered.size).toBe(0);
  // Nothing is queued any more: no new VM.
  expect((await vms()).length).toBe(1);
}, 30_000);

dbTest('a spawn that fails after its runner registered leaves no registration and no sandbox, and says why', async () => {
  refuseStdin = true;
  await queue();
  await pass();
  const [vm] = await vms();
  expect(vm.state).toBe('failed');
  expect(vm.reason).toContain('spawn failed: start: writing the JIT config');
  expect((await sandboxRow(vm.sandbox_id)).deleted_at).toBeInstanceOf(Date);
  expect(registered.size).toBe(0);
  const failures = await pg`SELECT * FROM runner_spawn_failures WHERE org_id = ${org}`;
  expect(failures.length).toBe(1);
  expect(failures[0]).toMatchObject({ repo: 'acme/api', label: LABEL, sandbox_id: vm.sandbox_id, attempts: 1 });
  expect(failures[0].reason).toContain('502 guest_unreachable');
  // The (repo, label) cools down: the very next pass does not try again.
  await pass();
  expect((await vms()).length).toBe(1);
}, 30_000);

dbTest('a VM whose sandbox vanished is reaped, and its job gets a new one', async () => {
  await queue();
  await pass();
  const [vm] = await vms();
  expect(vm.state).toBe('idle');
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${vm.sandbox_id}`;
  await pass();
  const rows = await vms();
  expect(rows[0]).toMatchObject({ sandbox_id: vm.sandbox_id, state: 'failed', reason: 'sandbox gone' });
  expect(names()).not.toContain(vm.runner_name);
  // Still queued, so the same pass started a replacement.
  expect(rows.length).toBe(2);
  expect(rows[1].state).toBe('idle');
}, 30_000);

dbTest('an org never has more than its cap of live runner VMs', async () => {
  await queue(25);
  await pass();
  // At most 16 spawns in flight at once: the next pass tops up to the org's 20.
  expect((await vms()).length).toBe(16);
  await pass();
  await pass();
  const rows = await vms();
  expect(rows.length).toBe(20);
  expect(rows.every((r: any) => r.state === 'idle')).toBe(true);
  expect(new Set(rows.map((r: any) => r.runner_name)).size).toBe(20);
}, 60_000);

dbTest('a queued job cancelled before pickup leaves a surplus VM, which is reaped', async () => {
  const [job] = await queue();
  await pass();
  await pg`UPDATE runner_jobs SET status = 'completed', conclusion = 'cancelled' WHERE org_id = ${org} AND id = ${job}`;
  await pass();
  const [vm] = await vms();
  expect(vm).toMatchObject({ state: 'done', reason: 'job cancelled before pickup' });
  expect(registered.size).toBe(0);
  expect((await sandboxRow(vm.sandbox_id)).deleted_at).toBeInstanceOf(Date);
}, 30_000);

dbTest('a new leader repairs a spawn its predecessor died in, between the create and recording the sandbox', async () => {
  await queue();
  // What the dead leader left: its row still creating, under the placeholder id, and the sandbox it made.
  const name = 'platinum-deadbeefdeadbeef';
  await pg`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, decided_at, create_requested_at)
           VALUES (${`pending:${name}`}, ${org}, 'acme/api', ${LABEL}, ${name}, 'creating', now(), now())`;
  const orphan = await makeSandbox(pg, { orgId: org, templateId }, { state: 'running' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ runner_name: name })} WHERE id = ${orphan}`;
  await pass();
  const rows = await vms();
  expect(rows[0]).toMatchObject({ runner_name: name, state: 'failed', reason: 'spawn interrupted' });
  expect((await sandboxRow(orphan)).deleted_at).toBeInstanceOf(Date);
  // The job it was for still waits: a replacement started in the same pass.
  expect(rows.length).toBe(2);
  expect(rows[1].state).toBe('idle');
}, 30_000);

dbTest('an organization registers at the organization, and its repositories share their runners', async () => {
  await seedRepos('Organization');
  const [apiJob] = await queue(1, 'acme/api');
  const [webJob] = await queue(1, 'acme/web');
  await pass();
  // Both are started in one pass: address them by repository, not by order.
  const byRepo = async () => Object.fromEntries((await vms()).map((r: any) => [r.repo, r]));
  let rows = await vms();
  expect(rows.map((r: any) => `${r.repo}:${r.state}`).sort()).toEqual(['acme/api:idle', 'acme/web:idle']);
  expect([...registered.values()].map((r) => r.at)).toEqual(['orgs/acme', 'orgs/acme']);
  const { 'acme/api': forApi, 'acme/web': forWeb } = await byRepo();

  // GitHub gives the VM started for acme/api the acme/web job. Counted per
  // repository, acme/api would look short (spawn) and acme/web spare (reap);
  // counted per organization, one job waits and one VM is free for it.
  await setJob(webJob!, 'in_progress', forApi.runner_name);
  await pass();
  expect((await vms()).length).toBe(2);
  const after = await byRepo();
  expect(after['acme/api']).toMatchObject({ runner_name: forApi.runner_name, state: 'busy', job_id: String(webJob) });
  expect(after['acme/web']).toMatchObject({ runner_name: forWeb.runner_name, state: 'idle' });

  // And the other way round: both bound, both freed by their jobs, nothing more started.
  await setJob(apiJob!, 'in_progress', forWeb.runner_name);
  await pass();
  expect((await vms()).map((r: any) => r.state)).toEqual(['busy', 'busy']);
  await setJob(webJob!, 'completed', forApi.runner_name);
  await setJob(apiJob!, 'completed', forWeb.runner_name);
  await pass();
  rows = await vms();
  expect(rows.map((r: any) => `${r.state}:${r.reason}`)).toEqual(['done:job finished', 'done:job finished']);
  expect(registered.size).toBe(0);
}, 30_000);

dbTest('a runner taken by a job of a repository the org does not serve is bound to it, and the waiting job gets another', async () => {
  await seedRepos('Organization');
  const [apiJob] = await queue(1, 'acme/api');
  await pass();
  const [first] = await vms();

  // A switched-off repository of the same organization: its job is recorded
  // because it ran on our runner, binds that VM, and the acme/api job, still
  // waiting, gets a new one.
  const offJob = (status: string) => ({
    action: status, installation: { id: INST }, repository: { id: 13, full_name: 'acme/off', owner: { id: 900, type: 'Organization' } },
    workflow_job: {
      id: 9001, run_id: 9000, name: 'build', status, conclusion: status === 'completed' ? 'success' : null, labels: [LABEL],
      created_at: new Date().toISOString(), started_at: new Date().toISOString(), runner_name: first.runner_name,
    },
  });
  expect(await handleDelivery({ id: `dlv-off-1-${org}`, event: 'workflow_job', payload: offJob('in_progress') }))
    .toMatchObject({ ok: true, job: 9001, status: 'in_progress' });
  await pass();
  let rows = await vms();
  expect(rows[0]).toMatchObject({ runner_name: first.runner_name, state: 'busy', job_id: '9001' });
  // The job names the VM that ran it, though the VM was started for acme/api.
  expect((await pg`SELECT sandbox_id FROM runner_jobs WHERE org_id = ${org} AND id = 9001`)[0].sandbox_id).toBe(first.sandbox_id);
  expect(rows.length).toBe(2);
  const second = rows[1];
  expect(second.state).toBe('idle');
  await handleDelivery({ id: `dlv-off-2-${org}`, event: 'workflow_job', payload: offJob('completed') });
  await pass();
  expect((await vms())[0]).toMatchObject({ state: 'done', reason: 'job finished' });

  // A repository the installation does not even grant: no delivery ever
  // comes. GitHub says the runner is busy, so it is, and the waiting job
  // gets yet another VM; when run-job.sh exits, the VM goes.
  busyAtGitHub.add(second.runner_name);
  await pg`UPDATE runner_vms SET ready_at = now() - interval '2 minutes' WHERE sandbox_id = ${second.sandbox_id}`;
  await pass();
  rows = await vms();
  expect(rows[1]).toMatchObject({ runner_name: second.runner_name, state: 'busy', job_id: null });
  expect(rows.length).toBe(3);
  expect(rows[2].state).toBe('idle');
  busyAtGitHub.delete(second.runner_name);
  exited.add(second.sandbox_id);
  await pass();
  rows = await vms();
  expect(rows[1]).toMatchObject({ state: 'done', reason: 'runner exited 0' });
  expect(names()).not.toContain(second.runner_name);
  // The acme/api job is still queued and has its VM: nothing more.
  expect(rows.length).toBe(3);
  expect((await pg`SELECT status FROM runner_jobs WHERE org_id = ${org} AND id = ${apiJob!}`)[0].status).toBe('queued');
}, 30_000);

/** Runs `fn` with runners.host_pool and this org's limits.org_overrides entry set, then puts both back. */
async function withRunnerConfig(hostPool: string, entry: Record<string, unknown> | null, fn: () => Promise<void>) {
  const prevPool = cfgString(K.RUNNERS_HOST_POOL);
  const prevOv = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.RUNNERS_HOST_POOL, hostPool, 'controller.int.test');
  await setConfig(K.ORG_OVERRIDES, entry ? { ...prevOv, [org]: entry } : prevOv, 'controller.int.test');
  await loadConfig();
  try { await fn(); } finally {
    await setConfig(K.RUNNERS_HOST_POOL, prevPool, 'controller.int.test');
    await setConfig(K.ORG_OVERRIDES, prevOv, 'controller.int.test');
    await loadConfig();
  }
}
const createBodies = () => calls.filter((c) => c.method === 'POST' && c.path === '/').map((c) => c.body);

dbTest('a runner VM asks for runners.host_pool first, with the general fleet behind it unless runners.host_pool_fallback is off, only when the org is granted the pool', async () => {
  // No pool configured: the general fleet, no pool in the create.
  await queue();
  await pass();
  expect(createBodies().length).toBe(1);
  expect(createBodies()[0]).not.toHaveProperty('pool');
  expect(createBodies()[0]).not.toHaveProperty('pool_fallback');

  // A pool configured that this org has no grant for: still the general fleet, and no refusal.
  await withRunnerConfig('fast', null, async () => {
    calls.length = 0;
    await queue();
    await pass();
    expect(createBodies().length).toBe(1);
    expect(createBodies()[0]).not.toHaveProperty('pool');
    expect((await pg`SELECT count(*)::int AS n FROM runner_spawn_failures WHERE org_id = ${org}`)[0].n).toBe(0);
  });

  // Granted: the pool first, falling back to any host.
  await withRunnerConfig('fast', { pools: ['fast'] }, async () => {
    calls.length = 0;
    await queue();
    await pass();
    expect(createBodies().length).toBe(1);
    expect(createBodies()[0]).toMatchObject({ pool: 'fast', pool_fallback: 'any' });
  });

  // Granted, with runners.host_pool_fallback off: the pool only. A full pool is then the
  // no-capacity 503, which the controller paces (controllerHardening.int.test.ts).
  await withRunnerConfig('fast', { pools: ['fast'] }, async () => {
    await setConfig(K.RUNNERS_HOST_POOL_FALLBACK, false, 'controller.int.test');
    await loadConfig();
    try {
      calls.length = 0;
      await queue();
      await pass();
      expect(createBodies().length).toBe(1);
      expect(createBodies()[0]).toMatchObject({ pool: 'fast', pool_fallback: 'none' });
    } finally {
      await setConfig(K.RUNNERS_HOST_POOL_FALLBACK, true, 'controller.int.test');
      await loadConfig();
    }
  });
  expect((await vms()).map((r: any) => r.state)).toEqual(['idle', 'idle', 'idle', 'idle']);
}, 30_000);

dbTest("an org's maxRunners limit replaces the default cap", async () => {
  await withRunnerConfig('', { maxRunners: 3 }, async () => {
    await queue(5);
    await pass();
    await pass();
    expect((await vms()).length).toBe(3);
  });
  // Back on the default (20): the two still waiting get theirs.
  await pass();
  expect((await vms()).length).toBe(5);
}, 30_000);

// One limit for both kinds of runner (P2-a): API runner VMs the org made with
// POST /v1/sandboxes { runner } hold slots the controller must not fill again.
dbTest('API runner VMs count against the org limit: GitHub demand past it starts only what is left', async () => {
  await withRunnerConfig('', { maxRunners: 3 }, async () => {
    for (let i = 0; i < 2; i++) {
      const id = await makeSandbox(pg, { orgId: org, templateId }, { state: 'running' });
      await pg`UPDATE sandboxes SET metadata = ${pg.json({ runner: 'api' })} WHERE id = ${id}`;
    }
    await queue(3);
    await pass();
    await pass();
    expect((await vms()).length).toBe(1);
  });
}, 30_000);

dbTest('every finished pass records passed_at in region_state, and a failed one its error, bounded', async () => {
  const beat = async () => (await pg`SELECT value FROM region_state WHERE key = ${HEARTBEAT_KEY}`)[0]?.value ?? null;
  await pg`DELETE FROM region_state WHERE key = ${HEARTBEAT_KEY}`;
  const t0 = Date.now();
  await pass();
  const first = await beat();
  expect(Date.parse(first.passed_at)).toBeGreaterThanOrEqual(t0 - 1000);
  expect(first.error).toBeUndefined();

  // One org's part fails (its refusal cannot be written): the pass still
  // finishes, and records why, cut to 500 characters.
  const why = 'refusals unwritable '.repeat(40);
  await pg.unsafe(`CREATE OR REPLACE FUNCTION pt_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${why}'; END $$`);
  await pg.unsafe(`CREATE TRIGGER pt_test_refuse BEFORE INSERT ON runner_spawn_failures FOR EACH ROW EXECUTE FUNCTION pt_test_refuse()`);
  try {
    await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, seen_at, seen_via)
             VALUES (${org}, ${++jobId}, 500, 'acme/api', 'test', 'platinum-2vcpu-ubuntu-2204', 'queued', now(), now(), 'webhook')`;
    await pass();
  } finally {
    await pg.unsafe(`DROP TRIGGER IF EXISTS pt_test_refuse ON runner_spawn_failures`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS pt_test_refuse()`);
  }
  const failed = await beat();
  expect(Date.parse(failed.passed_at)).toBeGreaterThanOrEqual(Date.parse(first.passed_at));
  expect(failed.error).toStartWith(`pass for ${org}: `);
  expect(failed.error).toContain('refusals unwritable');
  expect(failed.error.length).toBe(500);
  expect(failed.error_at).toBe(failed.passed_at);

  // A clean pass after it moves passed_at and keeps the last error beside it.
  await pass();
  const after = await beat();
  expect(Date.parse(after.passed_at)).toBeGreaterThan(Date.parse(failed.error_at));
  expect(after.error_at).toBe(failed.error_at);
}, 30_000);

// ── sticky disks and the debug hold ────────────────────────────────────────

const leases = () => pg`SELECT * FROM runner_sticky_leases WHERE org_id = ${org} ORDER BY created_at`;
const sticky = (repo = 'acme/api') => pg`UPDATE runner_repos SET sticky_disk = true, private = true, default_branch = 'main' WHERE org_id = ${org} AND full_name = ${repo}`;
const finish = (id: number, runner: string, conclusion: string) =>
  pg`UPDATE runner_jobs SET status = 'completed', conclusion = ${conclusion}, runner_name = ${runner}, completed_at = now() WHERE org_id = ${org} AND id = ${id}`;

dbTest('a repository with a sticky disk: its VM mounts its own fork, registers at the repository, and a successful job promotes the fork', async () => {
  await seedRepos('Organization');
  await sticky();
  const [job] = await queue();
  await pass();
  const [vm] = await vms();
  expect(vm.state).toBe('idle');
  const [lease] = await leases();
  expect(lease).toMatchObject({ repo: 'acme/api', runner_name: vm.runner_name, state: 'leased', sandbox_id: vm.sandbox_id });
  // The create asked for the fork, optional, at the sticky mount.
  const create = calls.find((c) => c.method === 'POST' && c.path === '/')!;
  expect(create.body.volumes).toEqual({ '/mnt/sticky': { volume: lease.volume_id, required: false } });
  // An organization's repository, but registered at the repository: no other repository's job gets this disk.
  expect([...registered.values()]).toEqual([{ name: vm.runner_name, at: 'repos/acme/api' }]);

  // A push to the default branch: only such a job writes the disk (sticky.ts refusal).
  await pg`INSERT INTO runner_runs (org_id, id, repo, workflow, status, event, head_branch, created_at)
           VALUES (${org}, 500, 'acme/api', 'ci', 'in_progress', 'push', 'main', now()) ON CONFLICT DO NOTHING`;
  await pg`UPDATE runner_jobs SET head_branch = 'main' WHERE org_id = ${org} AND id = ${job!}`;
  await setJob(job!, 'in_progress', vm.runner_name);
  await pass();
  await finish(job!, vm.runner_name, 'success');
  // Finished, but run-job.sh is still saving the disk: the VM stays.
  await pass();
  expect((await vms())[0]).toMatchObject({ state: 'busy' });
  expect((await leases())[0].state).toBe('leased');
  // run-job.sh exits: the VM goes at once.
  exited.add(vm.sandbox_id);
  await pass();
  expect((await vms())[0]).toMatchObject({ state: 'done', reason: 'job finished' });
  // The pass's sweep found the VM gone and the fork unmounted: it is the disk's next version.
  expect((await leases())[0]).toMatchObject({ state: 'current', job_id: String(job) });
  const [disk] = await pg`SELECT volume_id, generation FROM runner_sticky_disks WHERE org_id = ${org}`;
  expect(disk).toMatchObject({ volume_id: lease.volume_id, generation: 1 });
}, 30_000);

dbTest('a create that refuses the disk is tried once more without it, and the fork is dropped', async () => {
  await sticky();
  refuseDisk = true;
  await queue();
  await pass();
  const creates = calls.filter((c) => c.method === 'POST' && c.path === '/');
  expect(creates.length).toBe(2);
  expect(creates[0]!.body.volumes).toBeDefined();
  expect(creates[1]!.body).not.toHaveProperty('volumes');
  expect((await vms()).map((r: any) => r.state)).toEqual(['idle']);
  expect((await pg`SELECT count(*)::int AS n FROM runner_spawn_failures WHERE org_id = ${org}`)[0].n).toBe(0);
  const [lease] = await leases();
  expect(lease.state).toBe('discarding');
  expect(lease.reason).toContain('template_lacks_volume_support');
  // The next pass's sweep deletes it.
  await pass();
  expect((await leases())[0].state).toBe('discarded');
  expect(volOps).toContain(`remove ${lease.volume_id}`);
}, 30_000);

dbTest('a spawn that fails drops its fork', async () => {
  await sticky();
  refuseStdin = true;
  await queue();
  await pass();
  expect((await vms())[0].state).toBe('failed');
  const [lease] = await leases();
  expect(lease.reason).toContain('spawn failed: start');
  expect(['discarding', 'discarded']).toContain(lease.state);
  await pass();
  expect((await leases())[0].state).toBe('discarded');
}, 30_000);

dbTest('a failed job on a repository with a debug hold keeps its VM until the hold ends, once', async () => {
  await pg`UPDATE runner_repos SET debug_hold_minutes = 10 WHERE org_id = ${org} AND full_name = 'acme/api'`;
  const [job, ok] = await queue(2);
  await pass();
  const [a, b] = await vms();
  await setJob(job!, 'in_progress', a.runner_name);
  await setJob(ok!, 'in_progress', b.runner_name);
  await pass();
  await finish(job!, a.runner_name, 'failure');
  await finish(ok!, b.runner_name, 'success');
  exited.add(a.sandbox_id);
  exited.add(b.sandbox_id);
  await pass();
  const byName = async () => Object.fromEntries((await vms()).map((r: any) => [r.runner_name, r]));
  let rows = await byName();
  // The failed job's VM stays, held until its end plus 10 minutes; the successful one goes.
  expect(rows[a.runner_name]).toMatchObject({ state: 'busy' });
  const [{ completed_at }] = await pg`SELECT completed_at FROM runner_jobs WHERE org_id = ${org} AND id = ${job!}`;
  expect(rows[a.runner_name].hold_until.getTime()).toBe(completed_at.getTime() + 10 * 60_000);
  expect(rows[a.runner_name].held_at).toBeInstanceOf(Date);
  expect((await sandboxRow(a.sandbox_id)).deleted_at).toBeNull();
  expect(rows[b.runner_name]).toMatchObject({ state: 'done', hold_until: null });
  await pass();
  expect((await byName())[a.runner_name].state).toBe('busy');

  // Released (hold_until set to now, as the dashboard does): the next pass reaps it, and does not hold it again.
  await pg`UPDATE runner_vms SET hold_until = now() WHERE sandbox_id = ${a.sandbox_id}`;
  await pass();
  rows = await byName();
  expect(rows[a.runner_name]).toMatchObject({ state: 'done', reason: 'job finished' });
  expect((await sandboxRow(a.sandbox_id)).deleted_at).toBeInstanceOf(Date);
}, 30_000);

dbTest('runners.enabled off starts no runner VM for a queued job; switched back on, the job gets one', async () => {
  await setConfig(K.RUNNERS_ENABLED, false, 'controller.int.test');
  await loadConfig();
  try {
    await queue();
    await pass();
    expect(createBodies().length).toBe(0);
    expect((await vms()).length).toBe(0);
  } finally {
    await setConfig(K.RUNNERS_ENABLED, true, 'controller.int.test');
    await loadConfig();
  }
  await pass();
  expect(createBodies().length).toBe(1);
}, 30_000);

// ── admission, test upload tokens and the pool deny list ──────────────────

dbTest('the spawn rate limit of a restricted org caps the VMs a pass starts; the rest wait, unrecorded', async () => {
  await setConfig(K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED, 3, 'controller.int.test');
  await loadConfig();
  try {
    await queue(5);
    await pass();
    expect((await vms()).length).toBe(3);
    // The window is a minute: another pass starts nothing more, and records no failure.
    await pass();
    expect((await vms()).length).toBe(3);
    expect((await pg`SELECT count(*)::int AS n FROM runner_spawn_failures WHERE org_id = ${org}`)[0].n).toBe(0);
  } finally {
    await setConfig(K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED, 1000, 'controller.int.test');
    await loadConfig();
  }
}, 30_000);

dbTest("a paced spawn gives its spawn-rate grant back: retrying it does not use up a restricted org's minute", async () => {
  await setConfig(K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED, 1, 'controller.int.test');
  await loadConfig();
  try {
    await queue(1);
    paceCreates = 3;
    for (let i = 0; i < 3; i++) await pass();             // three creates, each paced: no VM
    expect(await vms()).toHaveLength(0);
    await pass();                                          // the one spawn of the minute is still there
    expect((await vms()).map((v: any) => v.state)).toEqual(['idle']);
  } finally {
    await setConfig(K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED, 1000, 'controller.int.test');
    await loadConfig();
  }
}, 30_000);

dbTest('the heartbeat stamps each org at its runner cap when its pass saw it, and a suspension ends the stretch', async () => {
  const beat = async () => (await pg`SELECT value FROM region_state WHERE key = ${HEARTBEAT_KEY}`)[0]?.value ?? null;
  await pg`DELETE FROM region_state WHERE key = ${HEARTBEAT_KEY}`;
  const { _resetOrgSuspensionCache } = await import('../orgSuspension');
  await withRunnerConfig('', { maxRunners: 3 }, async () => {
    await queue(5);
    const t0 = Date.now();
    await pass();
    // 3 live VMs (the cap), 2 jobs still waiting.
    let v = await beat();
    const seen = v.capped?.[org];
    expect(seen).toMatchObject({ live: 3, cap: 3, waiting: 2 });
    expect(Date.parse(seen.since)).toBeGreaterThanOrEqual(t0 - 1000);
    expect(Date.parse(seen.seen_at)).toBeGreaterThanOrEqual(Date.parse(seen.since));
    expect(v.cap_spans).toContainEqual({ org, since: seen.since, until: seen.seen_at, open: true });

    // Still at cap: the stretch keeps its start, and the sighting moves.
    await pass();
    v = await beat();
    expect(v.capped[org].since).toBe(seen.since);
    expect(Date.parse(v.capped[org].seen_at)).toBeGreaterThanOrEqual(Date.parse(seen.seen_at));

    // Suspended: its jobs no longer wait on the cap. The org leaves `capped`
    // and its stretch is recorded as ended, not republished as current.
    await pg`INSERT INTO org_suspensions (org_id, reason, expires_at) VALUES (${org}, 'abuse: test', now() + interval '1 day')`;
    _resetOrgSuspensionCache();
    try {
      await pass();
      v = await beat();
      expect(v.capped[org]).toBeUndefined();
      const ended = v.cap_spans.filter((s: any) => s.org === org);
      expect(ended).toHaveLength(1);
      expect(ended[0].since).toBe(seen.since);
      expect(ended[0].open).toBeUndefined();
    } finally {
      await pg`DELETE FROM org_suspensions WHERE org_id = ${org}`;
      _resetOrgSuspensionCache();
    }
  });
}, 60_000);

dbTest('a suspended org starts no runner VM', async () => {
  const { _resetOrgSuspensionCache } = await import('../orgSuspension');
  await pg`INSERT INTO org_suspensions (org_id, reason, expires_at) VALUES (${org}, 'abuse: test', now() + interval '1 day')`;
  _resetOrgSuspensionCache();
  try {
    await queue();
    await pass();
    expect(await vms()).toHaveLength(0);
  } finally {
    await pg`DELETE FROM org_suspensions WHERE org_id = ${org}`;
    _resetOrgSuspensionCache();
  }
  await pass();
  expect(await vms()).toHaveLength(1);
}, 30_000);

dbTest('a VM gets a test upload token after its JIT config when the org collects; none when it does not', async () => {
  const { setTestSettings } = await import('./tests/settings');
  const { verifyUploadToken } = await import('./tests/token');
  await setConfig(K.RUNNERS_TESTS_UPLOAD_URL, 'https://api.example.test', 'controller.int.test');
  await loadConfig();
  try {
    await queue();
    await pass();
    const [vm] = await vms();
    const lines = String(stdin.get(vm.sandbox_id)).split('\n');
    expect(lines[0]).toBe(`jit-for-${vm.runner_name}`);
    expect(lines[1]).toBe('PT_TESTS_URL=https://api.example.test');
    const token = lines[2]!.replace(/^PT_TESTS_TOKEN=/, '');
    expect(token).toStartWith('ptt_');
    // The token names this VM's org, repository, sandbox and runner.
    expect(await verifyUploadToken(token)).toEqual({ orgId: org, repo: 'acme/api', sandboxId: vm.sandbox_id, runnerName: vm.runner_name });

    await setTestSettings(org, { collect: false });
    await queue();
    await pass();
    const second = (await vms()).find((r: any) => r.sandbox_id !== vm.sandbox_id)!;
    expect(stdin.get(second.sandbox_id)).toBe(`jit-for-${second.runner_name}\n`);
  } finally {
    await setTestSettings(org, { collect: true });
    await setConfig(K.RUNNERS_TESTS_UPLOAD_URL, '', 'controller.int.test');
    await loadConfig();
  }
}, 30_000);

dbTest('the caches runners.caches turns on reach run-job.sh after the JIT config; an organization\'s runner gets the git mirror only at job start', async () => {
  await setConfig(K.RUNNERS_CACHES, {
    git: { on: true, repos: [11] }, actions: { on: true }, releases: { on: true, redirect: true },
    eslint: { on: true, repos: { 11: 'safe' } }, dockerMirror: 'https://mirror.example',
  }, 'controller.int.test');
  await loadConfig();
  try {
    await queue();
    await pass();
    const [vm] = await vms();
    const lines = String(stdin.get(vm.sandbox_id)).split('\n');
    expect(lines[0]).toBe(`jit-for-${vm.runner_name}`);
    // No CI_DOCKER_MIRROR: the VM's host has no guest input report offering the mirror's port (caches.int.test.ts).
    expect(lines.slice(1).filter(Boolean).sort()).toEqual([
      'CI_ACTION_CACHE=1', 'CI_ESLINT_CACHE=safe', 'CI_GIT_MIRROR=1', 'CI_RELEASE_CACHE=1', 'CI_RELEASE_REDIRECT=1',
    ]);

    // acme/web (12) is neither listed for git nor for ESLint.
    await queue(1, 'acme/web');
    await pass();
    const web = (await vms()).find((r: any) => r.repo === 'acme/web')!;
    expect(String(stdin.get(web.sandbox_id)).split('\n').slice(1).filter(Boolean).sort())
      .toEqual(['CI_ACTION_CACHE=1', 'CI_RELEASE_CACHE=1', 'CI_RELEASE_REDIRECT=1']);

    // An organization's repositories share runners: no mirror at boot, the job's repository's at job start.
    await seedRepos('Organization');
    stdin.clear();
    await pg`DELETE FROM runner_vms WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_jobs WHERE org_id = ${org}`;
    await queue();
    await pass();
    const [orgVm] = await vms();
    expect(String(stdin.get(orgVm.sandbox_id))).toContain('CI_GIT_MIRROR=job\n');
    expect(String(stdin.get(orgVm.sandbox_id))).toContain('CI_ESLINT_CACHE=safe\n');
  } finally {
    await setConfig(K.RUNNERS_CACHES, {}, 'controller.int.test');
    await loadConfig();
  }
}, 30_000);

dbTest('a runner VM is created with the mining pools\' resolved addresses denied, and with no policy before any resolved', async () => {
  const { resolvePools, resetBlocklist, setResolver } = await import('./blocklist');
  await queue();
  await pass();
  expect(createBodies()[0]).not.toHaveProperty('network');
  setResolver(async () => ['203.0.113.7']);
  try {
    await resolvePools();
    calls.length = 0;
    await queue();
    await pass();
    expect(createBodies()[0].network).toEqual({ deny_out: ['203.0.113.7/32'] });
  } finally {
    resetBlocklist();
    setResolver(async () => []);
  }
}, 30_000);

// ── a repository is its GitHub id ──────────────────────────────────────────

/** A queued job as recorded under `repo` with GitHub's repository id `repoId`. */
async function queueAs(repo: string, repoId: number | null): Promise<number> {
  const id = ++jobId;
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, repo_id, name, label, status, created_at, seen_at, seen_via)
           VALUES (${org}, ${id}, 500, ${repo}, ${repoId}, 'test', ${LABEL}, 'queued', now(), now(), 'webhook')`;
  return id;
}

dbTest('a job recorded under a name its repository no longer has is served by the repository\'s row, by id: one VM, under the current name', async () => {
  await queueAs('acme/api-old', 11);
  await pass();
  const vs = await vms();
  expect(vs.length).toBe(1);
  expect(vs[0]).toMatchObject({ repo: 'acme/api', repo_id: '11', state: 'idle' });
  await pass();
  expect((await vms()).length).toBe(1);                       // covered: no second spawn
}, 30_000);

dbTest('a job of another repository that had the name (another id) is not the new holder\'s demand', async () => {
  await queueAs('acme/api', 99);
  await pass();
  expect((await vms()).length).toBe(0);
  // Without an id on either side the name still decides (rows from before ids).
  await queueAs('acme/web', null);
  await pass();
  expect((await vms()).map((v) => [v.repo, v.repo_id])).toEqual([['acme/web', '12']]);
}, 30_000);

dbTest('an idle VM recorded under an old name keeps its repository by id: not reaped as "repository disabled"', async () => {
  await queueAs('acme/api', 11);
  await pass();
  const [vm] = await vms();
  expect(vm).toMatchObject({ state: 'idle', repo_id: '11' });
  await pg`UPDATE runner_vms SET repo = 'acme/api-old' WHERE sandbox_id = ${vm.sandbox_id}`;
  await pass();
  const after = await vms();
  expect(after.length).toBe(1);
  expect(after[0]).toMatchObject({ sandbox_id: vm.sandbox_id, state: 'idle' });
}, 30_000);

dbTest('a spawn failure and a label refusal record the repository id', async () => {
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, repo_id, name, label, status, created_at)
           VALUES (${org}, ${++jobId}, 501, 'acme/web', 12, 'old image', 'platinum-2vcpu-ubuntu-2204', 'queued', now())`;
  await pass();
  const f = await pg`SELECT repo, repo_id, job_id FROM runner_spawn_failures WHERE org_id = ${org}`;
  expect(f.map((r) => [r.repo, r.repo_id])).toEqual([['acme/web', '12']]);
}, 30_000);

// ── the warm pool (runners/warmPool.ts) ────────────────────────────────────

const { setRoomProbeForTest } = await import('./warmPool');
const { parseLabel } = await import('./labels');

/** Runs `fn` with runners.warm_pool asking `n` warm VMs of LABEL for this org (and `slots` hosts with room for one each), then puts it back. */
async function withWarmPool(n: number, slots: number, fn: () => Promise<void>, extra: Record<string, unknown> = {}) {
  const prev = cfgJson<Record<string, unknown>>(K.RUNNERS_WARM_POOL);
  await setConfig(K.RUNNERS_WARM_POOL, { on: true, orgs: { [org]: { [LABEL]: n } }, ...extra }, 'controller.int.test');
  await loadConfig();
  setRoomProbeForTest(async () => Array(slots).fill(parseLabel(LABEL)!.size).map((z) => ({ vcpu: z.vcpu, ramMb: z.ramMb })));
  try { await fn(); } finally {
    setRoomProbeForTest(null);
    await setConfig(K.RUNNERS_WARM_POOL, prev, 'controller.int.test');
    await loadConfig();
  }
}
/** A job of the repository that ran `minutesAgo`: its pool is active. */
async function ran(repo = 'acme/api', minutesAgo = 1) {
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, conclusion, created_at, completed_at)
           VALUES (${org}, ${++jobId}, 500, ${repo}, 'test', ${LABEL}, 'completed', 'success',
                   now() - make_interval(mins => ${minutesAgo}), now() - make_interval(mins => ${minutesAgo}))`;
}
const live = async () => (await vms()).filter((r: any) => ['creating', 'booting', 'idle', 'busy'].includes(r.state));

dbTest('the warm pool keeps ready runners in an active pool, and none for an unlisted org', async () => {
  await ran('acme/api', 5);
  // Not listed: nothing starts without a queued job.
  await pass();
  expect((await vms()).length).toBe(0);
  await withWarmPool(2, 10, async () => {
    await pass();
    const rows = await vms();
    expect(rows.length).toBe(2);
    expect(rows.every((r: any) => r.state === 'idle' && r.spawn_why === 'warm' && r.repo === 'acme/api')).toBe(true);
    // Registered and fed their JIT config, like any runner.
    expect(names().sort()).toEqual(rows.map((r: any) => r.runner_name).sort());
    for (const r of rows) expect(stdin.get(r.sandbox_id)).toBe(`jit-for-${r.runner_name}\n`);
    // Full: the next pass starts nothing and reaps nothing.
    await pass();
    expect((await vms()).map((r: any) => r.state)).toEqual(['idle', 'idle']);
  });
  // Off again: they are surplus, and go as a clean end.
  await pass();
  expect((await vms()).map((r: any) => [r.state, r.reason])).toEqual([['done', 'warm VM no longer wanted'], ['done', 'warm VM no longer wanted']]);
  expect(registered.size).toBe(0);
}, 30_000);

dbTest('a quiet pool (no job in activeMinutes) keeps no warm VM', async () => {
  await ran('acme/api', 90);
  await withWarmPool(2, 10, async () => {
    await pass();
    expect((await vms()).length).toBe(0);
  }, { activeMinutes: 60 });
}, 30_000);

dbTest('a queued job takes a warm VM, and the pool is refilled; queued jobs come first', async () => {
  await ran();
  await withWarmPool(1, 10, async () => {
    await pass();
    const [warm] = await vms();
    expect(warm).toMatchObject({ state: 'idle', spawn_why: 'warm' });
    // A job arrives: the warm VM covers it (no VM of its own), and GitHub gives it to that runner.
    const [job] = await queue();
    await pass();
    expect((await vms()).length).toBe(2);
    await setJob(job!, 'in_progress', warm.runner_name);
    await pass();
    let rows: any[] = await vms();
    expect(rows[0]).toMatchObject({ sandbox_id: warm.sandbox_id, state: 'busy', job_id: String(job) });
    expect(rows.slice(1).map((r: any) => [r.state, r.spawn_why])).toEqual([['idle', 'warm']]);
    // Three more queued with a cap of 3 live VMs (one busy, one warm): the one VM left to start is the jobs'.
    await withRunnerConfig('', { maxRunners: 3 }, async () => {
      await queue(3);
      await pass();
      rows = await live();
      expect(rows.map((r: any) => r.spawn_why)).toEqual(['warm', 'warm', 'pass']);
    });
  });
}, 30_000);

dbTest('a warm refill starts only while the hosts keep reserveSlots free, and never spills to the general fleet', async () => {
  await ran();
  // Two free slots, one kept: one of the two wanted.
  await withWarmPool(2, 2, async () => {
    await pass();
    expect((await vms()).length).toBe(1);
  }, { reserveSlots: 1 });
  await pg`UPDATE runner_vms SET state = 'done' WHERE org_id = ${org}`;
  // Granted a dedicated pool: a warm VM asks for it with no fallback; a queued job's VM still falls back.
  await withRunnerConfig('fast', { pools: ['fast'] }, async () => {
    await withWarmPool(1, 10, async () => {
      calls.length = 0;
      await pass();
      await queue(2);
      await pass();
      // The warm VM; then, two jobs queued: one VM of their own (the warm one covers the other), and a warm refill.
      expect(createBodies().map((b: any) => [b.pool, b.pool_fallback])).toEqual([['fast', 'none'], ['fast', 'any'], ['fast', 'none']]);
    });
  });
}, 30_000);

dbTest('a warm VM waits idleMinutes, not the 10-minute idle TTL, then is replaced', async () => {
  await ran();
  await withWarmPool(1, 10, async () => {
    await pass();
    const [vm] = await vms();
    await pg`UPDATE runner_vms SET ready_at = now() - interval '15 minutes' WHERE sandbox_id = ${vm.sandbox_id}`;
    await pass();
    expect((await vms()).map((r: any) => r.state)).toEqual(['idle']);
    await pg`UPDATE runner_vms SET ready_at = now() - interval '31 minutes' WHERE sandbox_id = ${vm.sandbox_id}`;
    await pass();
    const rows = await vms();
    expect(rows[0]).toMatchObject({ sandbox_id: vm.sandbox_id, state: 'done', reason: 'idle past TTL' });
    expect(rows[1]).toMatchObject({ state: 'idle', spawn_why: 'warm' });
  }, { idleMinutes: 30 });
}, 30_000);

dbTest('at the org cap, another pool\'s idle warm VM gives way to a queued job', async () => {
  // Two pools (each repository its own scope), one warm VM each, and a cap of 2: full.
  await ran('acme/api');
  await ran('acme/web');
  await withRunnerConfig('', { maxRunners: 2 }, async () => {
    await withWarmPool(1, 10, async () => {
      await pass();
      const warm = await vms();
      expect(warm.map((r: any) => [r.repo, r.state, r.spawn_why]).sort()).toEqual([['acme/api', 'idle', 'warm'], ['acme/web', 'idle', 'warm']]);
      // Two acme/api jobs: its warm VM covers one; the other needs a VM the cap has no room for.
      await queue(2, 'acme/api');
      await pass();
      const rows = await vms();
      const web = rows.find((r: any) => r.repo === 'acme/web')!;
      expect([web.state, web.reason]).toEqual(['done', 'warm VM no longer wanted']);
      expect((await live()).map((r: any) => [r.repo, r.spawn_why])).toEqual([['acme/api', 'warm'], ['acme/api', 'pass']]);
    });
  });
}, 30_000);

dbTest('an organization pool\'s warm VM starts from the label\'s template, never one repository\'s warm template', async () => {
  // acme/api (repository id 11) has a promoted warm template, switched on.
  const prev = cfgJson<Record<string, unknown>>(K.RUNNERS_CACHES);
  const warmTpl = await makeTemplate(pg);
  await pg`UPDATE templates SET org_id = ${org}, state = 'ready' WHERE id = ${warmTpl}`;
  const key = `warm:${org}:11:2404`;
  await pg`INSERT INTO runner_images (image, version, template, template_id, org_id, status, source)
           VALUES (${key}, 'v1', 'warm-test', ${warmTpl}, ${org}, 'promoted', 'warm')`;
  await setConfig(K.RUNNERS_CACHES, { ...(prev ?? {}), warm: { on: true, repos: { '11': ['2404'] }, maxGb: 4, minHours: 0 } }, 'controller.int.test');
  await loadConfig();
  try {
    await ran('acme/api');
    // A repository's own pool: its warm VM boots the repository's warm template.
    await withWarmPool(1, 10, async () => {
      calls.length = 0;
      await pass();
      expect(createBodies().map((b: any) => b.template)).toEqual([warmTpl]);
    });
    await pass();
    await pg`DELETE FROM runner_vms WHERE org_id = ${org}`;
    // An organization's pool: any repository's next job takes the VM, so the label's template.
    await seedRepos('Organization');
    await withWarmPool(1, 10, async () => {
      calls.length = 0;
      await pass();
      expect(createBodies().map((b: any) => b.template)).toEqual([templateId]);
    });
  } finally {
    await setConfig(K.RUNNERS_CACHES, prev, 'controller.int.test');
    await loadConfig();
    await pg`DELETE FROM runner_images WHERE image = ${key}`;
    await pg`DELETE FROM runner_vms WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE template_id = ${warmTpl})`;
    await pg`DELETE FROM sandboxes WHERE template_id = ${warmTpl}`;
    await pg`DELETE FROM templates WHERE id = ${warmTpl}`;
  }
}, 30_000);

dbTest('a VM whose runner registers at the organization never mounts one repository\'s disk, also when the disk is switched on during the pass', async () => {
  await seedRepos('Organization');
  await ran('acme/api');
  await withWarmPool(1, 10, async () => {
    const z = parseLabel(LABEL)!.size;
    // Read by the pass after the repositories were: the disk is switched on in between.
    setRoomProbeForTest(async () => { await sticky(); return Array(10).fill({ vcpu: z.vcpu, ramMb: z.ramMb }); });
    calls.length = 0;
    await pass();
    expect([...registered.values()].map((r) => r.at)).toEqual(['orgs/acme']);
    expect(createBodies().map((b: any) => b.volumes)).toEqual([undefined]);
    expect(await leases()).toHaveLength(0);
  });
}, 30_000);

dbTest('a warm refill of an org without credits waits, and is no spawn failure', async () => {
  await ran();
  noCredits = true;
  try {
    await withWarmPool(1, 10, async () => {
      calls.length = 0;
      await pass(); await pass();
      expect(createBodies()).toHaveLength(1);
      expect(await pg`SELECT 1 FROM runner_spawn_failures WHERE org_id = ${org}`).toHaveLength(0);
      expect(await live()).toHaveLength(0);
    });
  } finally { noCredits = false; }
}, 30_000);

dbTest('a job\'s start trace: the webhook, the controller, the host command, the host\'s and the guest\'s spans, each clock aligned', async () => {
  const { jobTrace, flushSpans, traceCollectionsSettled } = await import('./trace');
  const id = 7700 + Math.floor(Math.random() * 1000);
  const queuedAt = Date.now() - 3_000;
  const receivedAt = Date.now() - 2_000;
  const job = (status: string, extra: Record<string, unknown> = {}) => ({
    action: status, installation: { id: INST }, repository: { id: 11, full_name: 'acme/api', owner: { id: 900, type: 'User' } },
    workflow_job: { id, run_id: 9100, name: 'build', status, labels: [LABEL], created_at: new Date(queuedAt).toISOString(), ...extra },
  });
  expect(await handleDelivery({ id: `dlv-trace-q-${org}`, event: 'workflow_job', payload: job('queued'), receivedAt })).toMatchObject({ job: id, status: 'queued' });
  await pass();
  const [vm] = await vms();
  expect(vm).toMatchObject({ state: 'idle', trace_id: `job-${id}` });

  // The host made the sandbox: its command, its clock 40 ms behind the control plane's.
  const host = await makeHost(pg, { state: 'ready' });
  const sentAt = Date.now();
  const hostMs = (cp: number) => (cp - 40) * 1000;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at, acked_at, finished_at, result)
           VALUES (${`cmd_trace_${id}`}, ${host}, ${vm.sandbox_id}, 'sandbox.create', '{}'::jsonb, 'done',
                   ${new Date(sentAt - 900)}, ${new Date(sentAt - 890)}, ${new Date(sentAt - 880)}, ${new Date(sentAt - 10)},
                   ${pg.json({ trace: { v: 1, clock: 'host', attempts: 1, dials: 4, marks: {
                     recv: hostMs(sentAt - 885), launch: hostMs(sentAt - 700), launched: hostMs(sentAt - 650), 'guest.ready': hostMs(sentAt - 60), done: hostMs(sentAt - 50),
                   } } })})`;
  // The guest: its clock 1.5 s ahead; run-job.sh's lines; PID 1 made 120 ms after the kernel, init exec'd at 0.3 s.
  const g = (cp: number) => ((cp + 1500) / 1000).toFixed(6);
  guestTrace.set(vm.sandbox_id, () => [
    `now ${g(Date.now())}`, 'uptime 5.00 4.00', `pid1 12 100`, 'initexec 0.300000',
    `runjob.start ${g(sentAt + 20)}`, `runjob.stdin ${g(sentAt + 30)}`, `cache_probe ${g(sentAt + 40)}`,
    `runner_exec ${g(sentAt + 100)}`, `runner.listening ${g(sentAt + 4100)}`, `runner.job ${g(sentAt + 5100)}`, '',
  ].join('\n'));
  exited.add(vm.sandbox_id);
  await pass();
  await traceCollectionsSettled();
  await flushSpans();

  const t = (await jobTrace(String(id)))!;
  expect(t.traceId).toBe(`job-${id}`);
  const by = new Map(t.spans.map((x) => [x.span, x]));
  for (const n of ['github.queued', 'webhook.received', 'job.recorded', 'controller.pass', 'spawn.row', 'sandbox.create.answered', 'hostcmd.queued',
    'hostcmd.picked', 'hostcmd.acked', 'hostcmd.finished', 'host.recv', 'host.launch', 'host.guest.ready', 'host.done', 'sandbox.running.seen',
    'jit.minted', 'runjob.started', 'runjob.fed', 'guest.kernel', 'guest.pid1', 'guest.init', 'guest.runjob.start', 'guest.cache_probe', 'guest.runner.listening', 'guest.runner.job']) {
    expect(by.has(n)).toBe(true);
  }
  expect(by.get('github.queued')!.t_ms).toBe(0);
  expect(by.get('webhook.received')!.t_ms).toBe(1000);
  expect(by.get('github.queued')!.source).toBe('github');
  // The host's clock: 40 ms behind. It got the command 5 ms after the database
  // picked it by its own clock, which only a clock at least 35 ms behind allows:
  // corrected by the nearest bound, 35 ms (of the 40)...
  expect(t.clocks[`host:${host}`]).toMatchObject({ method: 'bounds', attempts: 1, dials: 4 });
  expect(Number(t.clocks[`host:${host}`]!.offset_ms)).toBeGreaterThan(30);
  expect(Number(t.clocks[`host:${host}`]!.offset_ms)).toBeLessThanOrEqual(40);
  // ...the guest's: measured over the exec's round trip, 1.5 s ahead.
  const off = Number(t.clocks[`guest:${vm.sandbox_id}`]!.offset_ms);
  expect(off).toBeGreaterThan(-1600);
  expect(off).toBeLessThan(-1400);
  const aligned = (n: string) => Date.parse(by.get(n)!.aligned);
  expect(Math.abs(aligned('guest.runner.listening') - (sentAt + 4100))).toBeLessThan(100);
  expect(aligned('guest.pid1') - aligned('guest.kernel')).toBe(120);
  expect(aligned('guest.init') - aligned('guest.kernel')).toBe(300);
  // Segments run between neighbouring stages, in order.
  const seg = t.segments.find((x) => x.from === 'github.queued')!;
  expect(seg).toEqual({ from: 'github.queued', to: 'webhook.received', ms: 1000 });
  expect(t.segments.find((x) => x.from === 'guest.runner.listening' && x.to === 'guest.runner.job')).toBeTruthy();
  expect(t.total_ms).toBeGreaterThan(0);

  // GitHub's start and first step, from the in_progress and completed deliveries.
  const started = new Date(sentAt + 6000).toISOString();
  await handleDelivery({ id: `dlv-trace-p-${org}`, event: 'workflow_job', payload: job('in_progress', { started_at: started, runner_name: vm.runner_name }) });
  await handleDelivery({ id: `dlv-trace-c-${org}`, event: 'workflow_job', payload: job('completed', {
    started_at: started, completed_at: new Date(sentAt + 9000).toISOString(), conclusion: 'success', runner_name: vm.runner_name,
    steps: [{ name: 'Set up job', number: 1, started_at: started }, { name: 'build', number: 2, started_at: new Date(sentAt + 7000).toISOString() }],
  }) });
  await flushSpans();
  const t2 = (await jobTrace(String(id)))!;
  const by2 = new Map(t2.spans.map((x) => [x.span, x]));
  expect(by2.get('github.setup')!.at).toBe(started);
  expect(by2.get('github.first_step')!.at).toBe(new Date(sentAt + 7000).toISOString());
  expect(t2.total_ms).toBe(Date.parse(by2.get('github.first_step')!.aligned) - queuedAt);
}, 30_000);

dbTest('a paced spawn and its retry are both in the job\'s start trace', async () => {
  const { jobTrace, flushSpans, traceCollectionsSettled } = await import('./trace');
  const [job] = await queue();
  paceCreates = 1;
  await pass();
  expect((await vms()).length).toBe(0);
  await pass();
  const [vm] = await vms();
  expect(vm).toMatchObject({ state: 'idle', trace_id: `job-${job}` });
  await flushSpans();
  const names = (await jobTrace(String(job)))!.spans.map((x) => x.span);
  for (const n of ['controller.pass', 'spawn.row', 'spawn.paced', 'spawn.retry.pass', 'spawn.retry', 'sandbox.create.answered']) expect(names).toContain(n);
  expect(names.indexOf('spawn.paced')).toBeLessThan(names.indexOf('spawn.retry'));
}, 30_000);
