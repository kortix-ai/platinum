// POST /internal/hosts/:id/runner-cache/binding against real Postgres: which
// runner VM a host's runner cache is talking to, as the control plane's own
// rows say (the sandbox's placement and address, runner_vms, the job and run
// GitHub reported). Only a live runner VM placed on the asking host answers.

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from '../api/hosts';
import { isHostRouteAllowed } from '../hostConfinement';
import { guestIp } from './cacheBinding';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', ORG2 = '', TPL = '', HOST = '', HOST2 = '';
const sbxIds: string[] = [];

let hostAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
app.route('/', hostsRoute);

const asHost = (hostId: string) => ({ orgId: 'org_admin', apiKeyId: `k-${hostId}`, role: 'host', hostId, scopes: ['host:*'] });
async function ask(ip: string, o: { as?: string; path?: string; auth?: any } = {}) {
  hostAuth = o.auth ?? asHost(o.as ?? HOST);
  const res = await app.request(`/${o.path ?? 'self'}/runner-cache/binding`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ip }),
  });
  return { status: res.status, body: await res.json() as any };
}

let ipN = 0;
/** A running sandbox on `host` at a fresh guest address, and (unless `vm` is false) its runner_vms row. */
async function runnerVm(o: { org?: string; host?: string; repo?: string; state?: string; vmState?: string; vm?: boolean; jobId?: number | null; runnerName?: string } = {}) {
  const org = o.org ?? ORG;
  const id = await makeSandbox(pg!, { orgId: org, templateId: TPL, hostId: o.host ?? HOST }, { state: o.state ?? 'running' });
  sbxIds.push(id);
  const ip = `10.42.${200 + Math.floor(ipN / 250)}.${(ipN++ % 250) + 2}`;
  await pg!`UPDATE sandboxes SET internal_ip = ${ip} WHERE id = ${id}`;
  const runnerName = o.runnerName ?? `pt-runner-${id}`;
  if (o.vm !== false) {
    await pg!`INSERT INTO runner_vms (sandbox_id, org_id, repo, label, runner_name, state, job_id)
              VALUES (${id}, ${org}, ${o.repo ?? 'acme/api'}, 'platinum-4vcpu-ubuntu-2404', ${runnerName}, ${o.vmState ?? 'busy'}, ${o.jobId ?? null})`;
  }
  return { id, ip, runnerName };
}

async function job(org: string, id: number, runId: number, runnerName: string, repo = 'acme/api', headBranch = 'main') {
  await pg!`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at, runner_name, head_branch, head_sha)
            VALUES (${org}, ${id}, ${runId}, ${repo}, 'test', 'platinum-4vcpu-ubuntu-2404', 'in_progress', now(), ${runnerName}, ${headBranch}, 'abc123')`;
}
async function run(org: string, id: number, event: string, prNumber: number | null = null, repo = 'acme/api') {
  await pg!`INSERT INTO runner_runs (org_id, id, repo, workflow, event, status, created_at, head_branch, pr_number)
            VALUES (${org}, ${id}, ${repo}, 'CI', ${event}, 'in_progress', now(), 'main', ${prNumber})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  ORG = await makeOrg(pg);
  ORG2 = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  HOST2 = await makeHost(pg, { state: 'ready' });
  for (const [org, owner] of [[ORG, 900], [ORG2, 901]] as const) {
    await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, owner_id, default_branch, enabled) VALUES
             (${org}, 'acme/api', 11, ${owner}, 'main', true), (${org}, 'acme/web', 12, ${owner}, 'trunk', true),
             (${org}, 'acme/new', NULL, NULL, NULL, true)`;
  }
});

afterAll(async () => {
  if (!pg) return;
  for (const org of [ORG, ORG2]) {
    if (!org) continue;
    await pg`DELETE FROM runner_jobs WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_runs WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_vms WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_repos WHERE org_id = ${org}`;
  }
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const h of [HOST, HOST2]) if (h) await pg`DELETE FROM hosts WHERE id = ${h}`;
  for (const org of [ORG, ORG2]) if (org) await cleanupOrg(pg, org);
  await pg.end();
});

describe('runner cache binding', () => {
  dbTest('a busy runner VM with its job and run: the org, the job\'s repository, the event (enriched)', async () => {
    const vm = await runnerVm({ jobId: 5001 });
    await job(ORG, 5001, 6001, vm.runnerName);
    await run(ORG, 6001, 'push');
    const r = await ask(vm.ip);
    expect(r.status).toBe(200);
    expect(r.body.binding).toEqual({
      sandboxId: vm.id, orgId: ORG, repoId: 11, ownerId: 900, repo: 'acme/api', runnerName: vm.runnerName, repoOnly: true, enriched: true,
      jobId: 5001, runId: 6001, event: 'push', headRepoId: null, sha: 'abc123', ref: 'refs/heads/main', defaultBranch: 'main',
      eslintCache: null,
    });
    // The host may name itself too.
    expect((await ask(vm.ip, { path: HOST })).body.binding.sandboxId).toBe(vm.id);
  });

  dbTest('before its job is known: the spawn repository, not enriched (reads only)', async () => {
    const vm = await runnerVm({ vmState: 'idle' });
    const r = await ask(vm.ip);
    expect(r.body.binding).toMatchObject({ sandboxId: vm.id, orgId: ORG, repoId: 11, enriched: false, event: null, jobId: null });
  });

  dbTest('a job seen by runner name but whose run is not recorded yet is not enriched', async () => {
    const vm = await runnerVm();
    await job(ORG, 5002, 6002, vm.runnerName);
    expect((await ask(vm.ip)).body.binding).toMatchObject({ jobId: 5002, runId: 6002, enriched: false });
  });

  dbTest('an org runner that took another repository\'s job caches for that repository', async () => {
    const vm = await runnerVm({ repo: 'acme/api' });
    await job(ORG, 5003, 6003, vm.runnerName, 'acme/web', 'feat');
    await run(ORG, 6003, 'pull_request', 17, 'acme/web');
    expect((await ask(vm.ip)).body.binding).toMatchObject({
      repo: 'acme/web', repoId: 12, defaultBranch: 'trunk', event: 'pull_request', ref: 'refs/pull/17/merge', enriched: true,
    });
  });

  dbTest('repoOnly: the scope the VM\'s runner registered with, from the repository it was started for', async () => {
    try {
      // An organization's repositories: their runners take any of the org's jobs.
      await pg!`UPDATE runner_repos SET owner_type = 'Organization' WHERE org_id = ${ORG}`;
      const idle = await runnerVm({ vmState: 'idle' });
      expect((await ask(idle.ip)).body.binding).toMatchObject({ repoId: 11, repoOnly: false, jobId: null });
      // Its job is another repository's: that repository, still an organization runner.
      const vm = await runnerVm({ repo: 'acme/api' });
      await job(ORG, 5020, 6020, vm.runnerName, 'acme/web');
      await pg!`UPDATE runner_repos SET sticky_disk = true WHERE org_id = ${ORG} AND repo_id = 12`;
      expect((await ask(vm.ip)).body.binding).toMatchObject({ repoId: 12, repoOnly: false, jobId: 5020 });
      // A repository with a sticky disk registers its own runners.
      const sticky = await runnerVm({ repo: 'acme/web', vmState: 'idle' });
      expect((await ask(sticky.ip)).body.binding).toMatchObject({ repoId: 12, repoOnly: true });
    } finally {
      await pg!`UPDATE runner_repos SET owner_type = 'User', sticky_disk = false WHERE org_id = ${ORG}`;
    }
  });

  dbTest('the job\'s repository by GitHub\'s id: a job recorded under an old name keeps its cache; one of another repository that had the name gets no binding', async () => {
    const vm = await runnerVm({ repo: 'acme/api' });
    await job(ORG, 5010, 6010, vm.runnerName, 'acme/web-before-rename');
    await pg!`UPDATE runner_jobs SET repo_id = 12 WHERE org_id = ${ORG} AND id = 5010`;
    expect((await ask(vm.ip)).body.binding).toMatchObject({ repoId: 12, defaultBranch: 'trunk', jobId: 5010 });
    const vm2 = await runnerVm({ repo: 'acme/api' });
    await job(ORG, 5011, 6011, vm2.runnerName, 'acme/api');
    await pg!`UPDATE runner_jobs SET repo_id = 99 WHERE org_id = ${ORG} AND id = 5011`;
    expect((await ask(vm2.ip)).status).toBe(404);
  });

  dbTest('tenancy is the VM\'s org: the same repository in another org answers with that org', async () => {
    const vm = await runnerVm({ org: ORG2, jobId: 5004 });
    await job(ORG2, 5004, 6004, vm.runnerName);
    await run(ORG2, 6004, 'push');
    // Same GitHub job and run ids in ORG: never mixed into ORG2's answer.
    await job(ORG, 5004, 6004, 'someone-else');
    await run(ORG, 6004, 'workflow_run');
    expect((await ask(vm.ip)).body.binding).toMatchObject({ orgId: ORG2, ownerId: 901, event: 'push', runnerName: vm.runnerName });
  });

  dbTest('only a live runner VM placed on the asking host answers', async () => {
    const vm = await runnerVm();
    // Another host asking about this address: nothing, whatever it claims.
    expect((await ask(vm.ip, { as: HOST2 })).status).toBe(404);
    expect((await ask(vm.ip, { as: HOST2, path: HOST })).status).toBe(403);
    // A sandbox that is not a runner VM.
    expect((await ask((await runnerVm({ vm: false })).ip)).status).toBe(404);
    // A runner VM being reaped, or whose sandbox is not running.
    expect((await ask((await runnerVm({ vmState: 'reaping' })).ip)).status).toBe(404);
    expect((await ask((await runnerVm({ state: 'stopped' })).ip)).status).toBe(404);
    // A deleted sandbox.
    const gone = await runnerVm();
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${gone.id}`;
    expect((await ask(gone.ip)).status).toBe(404);
    // A repository whose GitHub ids are not known yet.
    expect((await ask((await runnerVm({ repo: 'acme/new' })).ip)).status).toBe(404);
  });

  dbTest('the ESLint result cache mode of the repository the VM caches for, by GitHub id (runners.caches)', async () => {
    const { K, loadConfig, setConfig } = await import('../config');
    const vm = await runnerVm({ jobId: 5101 });
    await job(ORG, 5101, 6101, vm.runnerName, 'acme/web');
    await run(ORG, 6101, 'push', null, 'acme/web');
    try {
      // acme/web (12) by its id; acme/api (11) by its owner, which the exact entry beats for 12.
      await setConfig(K.RUNNERS_CACHES, { eslint: { on: true, repos: { 12: 'all' }, owners: { 900: 'safe' } } }, 'cacheBinding.int.test');
      await loadConfig();
      expect((await ask(vm.ip)).body.binding).toMatchObject({ repoId: 12, eslintCache: 'all' });
      const idle = await runnerVm({ vmState: 'idle' });
      expect((await ask(idle.ip)).body.binding).toMatchObject({ repoId: 11, eslintCache: 'safe' });
      // The kill switch: off, no mode for anyone.
      await setConfig(K.RUNNERS_CACHES, { eslint: { on: false, repos: { 12: 'all' }, owners: { 900: 'safe' } } }, 'cacheBinding.int.test');
      await loadConfig();
      expect((await ask(vm.ip)).body.binding.eslintCache).toBeNull();
    } finally {
      await setConfig(K.RUNNERS_CACHES, { }, 'cacheBinding.int.test');
      await loadConfig();
    }
  });

  dbTest('two running sandboxes claiming one address on the host: no answer', async () => {
    const a = await runnerVm();
    const b = await runnerVm();
    await pg!`UPDATE sandboxes SET internal_ip = ${a.ip} WHERE id = ${b.id}`;
    expect((await ask(a.ip)).status).toBe(404);
  });

  dbTest('only host (or admin) credentials, and only a well-formed address', async () => {
    const vm = await runnerVm();
    expect((await ask(vm.ip, { auth: { orgId: ORG, role: 'member' } })).status).toBe(403);
    expect((await ask(vm.ip, { auth: { orgId: 'org_admin', role: 'admin' }, path: HOST })).status).toBe(200);
    expect((await ask(vm.ip, { auth: { orgId: 'org_admin', role: 'admin' } })).status).toBe(400);   // `self` needs a host key
    expect((await ask('10.42.0.999')).status).toBe(400);
    expect((await ask('not an ip')).status).toBe(400);
  });
});

describe('route plumbing', () => {
  dbTest('a host credential may reach the route (confinement allowlist)', async () => {
    expect(isHostRouteAllowed('POST', `/internal/hosts/${HOST}/runner-cache/binding`)).toBe(true);
    expect(isHostRouteAllowed('POST', '/internal/hosts/self/runner-cache/binding')).toBe(true);
    expect(isHostRouteAllowed('GET', '/internal/hosts/self/runner-cache/binding')).toBe(false);
  });
  dbTest('guest addresses: IPv4, IPv4-mapped IPv6 unwrapped, anything else refused', async () => {
    expect(guestIp('10.42.0.7')).toBe('10.42.0.7');
    expect(guestIp('::ffff:10.42.0.7')).toBe('10.42.0.7');
    expect(guestIp('256.1.1.1')).toBeNull();
    expect(guestIp(7)).toBeNull();
  });
});
