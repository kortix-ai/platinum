// Runners: which caches beside actions/cache a VM gets (runners/caches.ts
// cacheSwitches), and the host runner cache's git source
// (POST /internal/hosts/:id/runner-cache/git-source), against real Postgres.
// GitHub is faked at fetch: the read token is minted for the one repository.

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { generateKeyPairSync } from 'crypto';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from '../api/hosts';
import { isHostRouteAllowed } from '../hostConfinement';
import { K, loadConfig, setConfig } from '../config';
import { cacheSwitches, forgetGitBusy, gitMirrorSource } from './caches';
import { resetRunnerTokens } from './github';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', ORG2 = '', TPL = '', HOST = '', HOST2 = '';
const INST = 7301, INST2 = 7302;
const sbxIds: string[] = [];

// ── GitHub: installation tokens, as asked for ─────────────────────────────
const tokenAsks: Array<{ installation: number; body: any }> = [];
let tokensFail = false;
const realFetch = globalThis.fetch;
async function fakeGitHub(input: any, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.host !== 'api.github.com') return realFetch(input, init);
  const m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
  if (!m || init?.method !== 'POST') return new Response(JSON.stringify({ message: 'not faked' }), { status: 404 });
  if (tokensFail) return new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), { status: 403 });
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  tokenAsks.push({ installation: Number(m[1]), body });
  return new Response(JSON.stringify({ token: `ghs_read_${m[1]}_${body?.repository_ids?.[0]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }), { status: 201 });
}

// ── the route ─────────────────────────────────────────────────────────────
let hostAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
app.route('/', hostsRoute);
const asHost = (hostId: string) => ({ orgId: 'org_admin', apiKeyId: `k-${hostId}`, role: 'host', hostId, scopes: ['host:*'] });
async function ask(body: unknown, o: { as?: string; path?: string } = {}) {
  hostAuth = asHost(o.as ?? HOST);
  const res = await app.request(`/${o.path ?? 'self'}/runner-cache/git-source`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

/** A runner VM of `repoId` placed on `host` (its sandbox there), `jobs` of them having taken a job. */
async function ranOn(host: string, o: { org?: string; repo?: string; repoId?: number; jobId?: number | null; ageH?: number } = {}) {
  const org = o.org ?? ORG;
  const id = await makeSandbox(pg!, { orgId: org, templateId: TPL, hostId: host }, { state: 'running' });
  sbxIds.push(id);
  await pg!`INSERT INTO runner_vms (sandbox_id, org_id, repo, repo_id, label, runner_name, state, job_id, created_at)
            VALUES (${id}, ${org}, ${o.repo ?? 'acme/api'}, ${o.repoId ?? 11}, 'platinum-4vcpu-ubuntu-2404', ${`pt-runner-${id}`}, 'busy',
                    ${o.jobId === undefined ? 1 : o.jobId}, now() - make_interval(hours => ${o.ageH ?? 0}))`;
  return id;
}

async function caches(v: unknown) {
  await setConfig(K.RUNNERS_CACHES, v, 'caches.int.test');
  await loadConfig();
  forgetGitBusy();
}

beforeAll(async () => {
  if (!DB_READY) return;
  globalThis.fetch = fakeGitHub as typeof fetch;
  pg = intPg(4);
  ORG = await makeOrg(pg);
  ORG2 = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  HOST2 = await makeHost(pg, { state: 'ready' });
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, account_id, link_method) VALUES
           (${INST}, ${ORG}, 'acme', 900, 'verified'), (${INST2}, ${ORG2}, 'acme', 900, 'verified')`;
  for (const [org, inst] of [[ORG, INST], [ORG2, INST2]] as const) {
    await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, owner_id, default_branch, installation_id, enabled) VALUES
             (${org}, 'acme/api', 11, 900, 'main', ${inst}, true), (${org}, 'acme/web', 12, 900, 'main', ${inst}, true),
             (${org}, 'acme/off', 13, 900, 'main', ${inst}, false), (${org}, 'other/lib', 21, 901, 'main', ${inst}, true)`;
  }
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await setConfig(K.RUNNERS_GITHUB_APP_ID, 'Iv23cachestest', 'caches.int.test');
  await setConfig(K.RUNNERS_GITHUB_APP_PRIVATE_KEY, privateKey, 'caches.int.test');
  await loadConfig();
});

beforeEach(async () => {
  if (!DB_READY) return;
  await pg!`DELETE FROM runner_vms WHERE org_id IN (${ORG}, ${ORG2})`;
  tokenAsks.length = 0;
  tokensFail = false;
  resetRunnerTokens();
  await caches({});
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (!pg) return;
  await caches({});
  await setConfig(K.RUNNERS_GITHUB_APP_ID, '', 'caches.int.test');
  await setConfig(K.RUNNERS_GITHUB_APP_PRIVATE_KEY, '', 'caches.int.test');
  await loadConfig();
  for (const org of [ORG, ORG2]) {
    if (!org) continue;
    await pg`DELETE FROM runner_vms WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_repos WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_installations WHERE org_id = ${org}`;
  }
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  for (const h of [HOST, HOST2]) if (h) await pg`DELETE FROM hosts WHERE id = ${h}`;
  for (const org of [ORG, ORG2]) if (org) await cleanupOrg(pg, org);
  await pg.end();
});

const API = { orgId: '', repoId: 11, ownerId: 900 };
const repoVm = () => ({ ...API, orgId: ORG, repoOnly: true });

describe('cacheSwitches: what run-job.sh is sent', () => {
  dbTest('every cache off by default: nothing beyond the JIT config', async () => {
    expect(await cacheSwitches(repoVm())).toEqual({});
  });

  dbTest('each cache by its own switch, and its kill switch takes it off again', async () => {
    // The Docker mirror goes only to a VM whose host is known to serve it (the next test): none here.
    await caches({ actions: { on: true }, releases: { on: true, redirect: true }, dockerMirror: 'https://mirror.example:5000', aptProxy: 'http://10.42.0.1:3142' });
    expect(await cacheSwitches(repoVm())).toEqual({
      CI_ACTION_CACHE: '1', CI_RELEASE_CACHE: '1', CI_RELEASE_REDIRECT: '1', CI_APT_PROXY: 'http://10.42.0.1:3142',
    });
    await caches({ actions: { on: true }, releases: { on: true, redirect: true }, dockerMirror: 'https://mirror.example:5000', aptProxy: 'http://10.42.0.1:3142' });
    // The apt proxy for an organization's runner too: it serves public archives only.
    expect((await cacheSwitches({ ...repoVm(), repoOnly: false })).CI_APT_PROXY).toBe('http://10.42.0.1:3142');
    // redirect needs the release cache itself.
    await caches({ actions: { on: false }, releases: { on: false, redirect: true } });
    expect(await cacheSwitches(repoVm())).toEqual({});
  });

  dbTest('CI_RUNNER_CACHE from the VM\'s host: 1 when its guests may reach :7470, 0 when it drops them, nothing when unknown', async () => {
    const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
    sbxIds.push(id);
    const report = async (gi: unknown) => {
      await pg!`UPDATE hosts SET metadata = ${pg!.json({ guestInput: gi, guestInputAt: new Date().toISOString() } as any)} WHERE id = ${HOST}`;
    };
    await report({ mode: 'enforce', tag: 't', extraTcp: ['5000'] });
    expect(await cacheSwitches({ ...repoVm(), sandboxId: id })).toEqual({ CI_RUNNER_CACHE: '0' });
    await report({ mode: 'enforce', tag: 't', extraTcp: ['5000', '7470'] });
    expect(await cacheSwitches({ ...repoVm(), sandboxId: id })).toEqual({ CI_RUNNER_CACHE: '1' });
    await report({ mode: 'audit', tag: 't' });
    expect(await cacheSwitches({ ...repoVm(), sandboxId: id })).toEqual({});
    // With the other switches, and with no sandbox given or a host not known.
    await report({ mode: 'enforce', tag: 't' });
    await caches({ actions: { on: true } });
    expect(await cacheSwitches({ ...repoVm(), sandboxId: id })).toEqual({ CI_ACTION_CACHE: '1', CI_RUNNER_CACHE: '0' });
    expect(await cacheSwitches(repoVm())).toEqual({ CI_ACTION_CACHE: '1' });
    expect(await cacheSwitches({ ...repoVm(), sandboxId: 'sbx_not_there' })).toEqual({ CI_ACTION_CACHE: '1' });
    await pg!`UPDATE hosts SET metadata = '{}'::jsonb WHERE id = ${HOST}`;
    expect(await cacheSwitches({ ...repoVm(), sandboxId: id })).toEqual({ CI_ACTION_CACHE: '1' });
  });

  dbTest('CI_DOCKER_MIRROR only to a VM whose host offers the mirror\'s port to guests, enforcing and fresh', async () => {
    const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'running' });
    sbxIds.push(id);
    const report = async (gi: unknown) => {
      await pg!`UPDATE hosts SET metadata = ${pg!.json({ guestInput: gi, guestInputAt: new Date().toISOString() } as any)} WHERE id = ${HOST}`;
    };
    await caches({ dockerMirror: 'http://10.42.0.1:5000' });
    await report({ mode: 'enforce', tag: 't', extraTcp: ['5000', '7470'] });
    expect(await cacheSwitches({ ...repoVm(), sandboxId: id })).toEqual({ CI_RUNNER_CACHE: '1', CI_DOCKER_MIRROR: 'http://10.42.0.1:5000' });
    // dockerMirrorAll adds its switch, and only beside a mirror the host serves.
    await caches({ dockerMirror: 'http://10.42.0.1:5000', dockerMirrorAll: true });
    expect((await cacheSwitches({ ...repoVm(), sandboxId: id })).CI_DOCKER_MIRROR_ALL).toBe('1');
    await caches({ dockerMirror: '', dockerMirrorAll: true });
    expect((await cacheSwitches({ ...repoVm(), sandboxId: id })).CI_DOCKER_MIRROR_ALL).toBeUndefined();
    await caches({ dockerMirror: 'http://10.42.0.1:5000', dockerMirrorAll: false });
    // A host that runs no mirror: the image's mirror comes out, so pulls go to Docker Hub at once.
    await report({ mode: 'enforce', tag: 't', extraTcp: ['7470'] });
    expect(await cacheSwitches({ ...repoVm(), sandboxId: id })).toEqual({ CI_RUNNER_CACHE: '1' });
    // Audit mode says nothing about what the host runs.
    await report({ mode: 'audit', tag: 't', extraTcp: ['5000'] });
    expect(await cacheSwitches({ ...repoVm(), sandboxId: id })).toEqual({});
    // No sandbox given, or a host not known.
    await report({ mode: 'enforce', tag: 't', extraTcp: ['5000'] });
    expect(await cacheSwitches(repoVm())).toEqual({});
    expect(await cacheSwitches({ ...repoVm(), sandboxId: 'sbx_not_there' })).toEqual({});
    // The mirror off: nothing, whatever the host offers.
    await caches({ dockerMirror: '' });
    expect(await cacheSwitches({ ...repoVm(), sandboxId: id })).toEqual({ CI_RUNNER_CACHE: '0' });
    await pg!`UPDATE hosts SET metadata = '{}'::jsonb WHERE id = ${HOST}`;
  });

  dbTest('git: every repository with no list; the listed ids and owners with one; an organization runner at job start', async () => {
    await caches({ git: { on: true } });
    expect(await cacheSwitches(repoVm())).toEqual({ CI_GIT_MIRROR: '1' });
    // An organization's runner takes any of the org's jobs: its job's repository, once the job starts.
    expect(await cacheSwitches({ ...repoVm(), repoOnly: false })).toEqual({ CI_GIT_MIRROR: 'job' });
    expect(await cacheSwitches({ ...repoVm(), repoId: null, repoOnly: false })).toEqual({ CI_GIT_MIRROR: 'job' });
    // Not known by id yet: nothing to key a mirror by.
    expect(await cacheSwitches({ ...repoVm(), repoId: null })).toEqual({});
    await caches({ git: { on: true, repos: [12] } });
    expect(await cacheSwitches(repoVm())).toEqual({});
    expect(await cacheSwitches({ ...repoVm(), repoId: 12 })).toEqual({ CI_GIT_MIRROR: '1' });
    // A list names repositories of some orgs: only their organization runners ask at job start.
    expect(await cacheSwitches({ ...repoVm(), repoOnly: false })).toEqual({ CI_GIT_MIRROR: 'job' });
    expect(await cacheSwitches({ ...repoVm(), orgId: 'org_without_repos', repoOnly: false })).toEqual({});
    await caches({ git: { on: true, repos: [999999] } });
    expect(await cacheSwitches({ ...repoVm(), repoOnly: false })).toEqual({});
    await caches({ git: { on: true, owners: [900] } });
    expect(await cacheSwitches(repoVm())).toEqual({ CI_GIT_MIRROR: '1' });
    expect(await cacheSwitches({ ...repoVm(), repoId: 21, ownerId: 901 })).toEqual({});
    // A list may name any of the org's repositories: the job's is checked at job start.
    expect(await cacheSwitches({ ...repoVm(), repoId: 21, ownerId: 901, repoOnly: false })).toEqual({ CI_GIT_MIRROR: 'job' });
    expect(await cacheSwitches({ ...repoVm(), orgId: 'org_without_repos', repoOnly: false })).toEqual({});
    await caches({ git: { on: false, owners: [900] } });
    expect(await cacheSwitches(repoVm())).toEqual({});
    expect(await cacheSwitches({ ...repoVm(), repoOnly: false })).toEqual({});
  });

  dbTest('git auto mode: repositories with N runner VMs that took a job in 24 h, per org; the list stays on', async () => {
    await caches({ git: { on: true, repos: [21], autoMinJobs: 2 } });
    await ranOn(HOST);
    expect(await cacheSwitches(repoVm())).toEqual({});
    await ranOn(HOST2);
    // Cached for BUSY_TTL_MS: forgotten here to read again at once.
    forgetGitBusy();
    expect(await cacheSwitches(repoVm())).toEqual({ CI_GIT_MIRROR: '1' });
    // The same repository in another org is not busy; VMs without a job, or older than a day, do not count.
    expect(await cacheSwitches({ ...repoVm(), orgId: ORG2 })).toEqual({});
    await ranOn(HOST, { org: ORG2, jobId: null });
    await ranOn(HOST, { org: ORG2, ageH: 30 });
    forgetGitBusy();
    expect(await cacheSwitches({ ...repoVm(), orgId: ORG2 })).toEqual({});
    // A listed repository is on whatever its count.
    expect(await cacheSwitches({ ...repoVm(), repoId: 21, ownerId: 901 })).toEqual({ CI_GIT_MIRROR: '1' });
    // Auto mode alone: an organization runner asks only when the org has a busy repository.
    await caches({ git: { on: true, autoMinJobs: 2 } });
    expect(await cacheSwitches({ ...repoVm(), repoOnly: false })).toEqual({ CI_GIT_MIRROR: 'job' });
    expect(await cacheSwitches({ ...repoVm(), orgId: ORG2, repoOnly: false })).toEqual({});
  });

  dbTest('eslint: listed repositories or owners only, an exact repository winning, with its mode', async () => {
    await caches({ eslint: { on: true, repos: { 11: 'local' }, owners: { 900: 'safe' } } });
    expect(await cacheSwitches(repoVm())).toEqual({ CI_ESLINT_CACHE: 'local' });
    expect(await cacheSwitches({ ...repoVm(), repoId: 12, repoOnly: false })).toEqual({ CI_ESLINT_CACHE: 'safe' });
    expect(await cacheSwitches({ ...repoVm(), repoId: 21, ownerId: 901 })).toEqual({});
  });

  dbTest('a stored value that is not a valid runners.caches is refused, and the default stays', async () => {
    await expect(setConfig(K.RUNNERS_CACHES, { git: { on: 'yes' } }, 'caches.int.test')).rejects.toThrow();
    await expect(setConfig(K.RUNNERS_CACHES, { eslint: { on: true, repos: { 'acme/api': 'safe' } } }, 'caches.int.test')).rejects.toThrow();
    await expect(setConfig(K.RUNNERS_CACHES, { dockerMirror: 'https://m.example/$(id)' }, 'caches.int.test')).rejects.toThrow();
    await expect(setConfig(K.RUNNERS_CACHES, { sticky: { on: true } }, 'caches.int.test')).rejects.toThrow();
    await expect(setConfig(K.RUNNERS_CACHES, { dockerMirrorAll: 'yes' }, 'caches.int.test')).rejects.toThrow();
    for (const aptProxy of ['https://10.42.0.1:3142', 'http://10.42.0.1', 'http://10.42.0.1:3142/x', 'http://h:1;id', true]) {
      await expect(setConfig(K.RUNNERS_CACHES, { aptProxy }, 'caches.int.test')).rejects.toThrow();
    }
    await loadConfig();
    expect(await cacheSwitches(repoVm())).toEqual({});
  });
});

describe('POST /internal/hosts/:id/runner-cache/git-source', () => {
  dbTest('off: 404 for everything', async () => {
    await ranOn(HOST);
    expect((await ask({ orgId: ORG, repoId: 11 })).status).toBe(404);
  });

  dbTest('on: the repository its VMs ran on this host, with a token for its contents alone', async () => {
    await caches({ git: { on: true } });
    await ranOn(HOST);
    const r = await ask({ orgId: ORG, repoId: 11 });
    expect(r).toEqual({ status: 200, body: { fullName: 'acme/api', token: `ghs_read_${INST}_11`, mode: 'all', defaultBranch: 'main' } });
    expect(tokenAsks).toEqual([{ installation: INST, body: { repository_ids: [11], permissions: { contents: 'read' } } }]);
    // Reused while it lives.
    await ask({ orgId: ORG, repoId: 11 });
    expect(tokenAsks).toHaveLength(1);
    // The host may name itself too.
    expect((await ask({ orgId: ORG, repoId: 11 }, { path: HOST })).status).toBe(200);
  });

  dbTest('never about a repository this host ran no VM of, another org\'s, a disabled one, or an old one', async () => {
    await caches({ git: { on: true } });
    await ranOn(HOST);
    await ranOn(HOST, { repo: 'acme/off', repoId: 13 });
    await ranOn(HOST2, { repo: 'acme/web', repoId: 12 });
    await ranOn(HOST, { repo: 'other/lib', repoId: 21, ageH: 30 });
    expect((await ask({ orgId: ORG, repoId: 12 })).status).toBe(404);        // ran on HOST2
    expect((await ask({ orgId: ORG, repoId: 12 }, { as: HOST2 })).status).toBe(200);
    expect((await ask({ orgId: ORG2, repoId: 11 })).status).toBe(404);       // ORG2's VMs never ran here
    expect((await ask({ orgId: ORG, repoId: 13 })).status).toBe(404);        // disabled
    expect((await ask({ orgId: ORG, repoId: 21 })).status).toBe(404);        // ran here 30 h ago
    expect((await ask({ orgId: ORG, repoId: 999 })).status).toBe(404);       // not the org's
    // Listed ids narrow it.
    await caches({ git: { on: true, repos: [12] } });
    expect((await ask({ orgId: ORG, repoId: 11 })).status).toBe(404);
  });

  dbTest("an organization runner that took another repository's job on this host makes that repository a source here", async () => {
    await caches({ git: { on: true } });
    const id = await ranOn(HOST, { jobId: null });
    expect((await ask({ orgId: ORG, repoId: 12 })).status).toBe(404);
    // GitHub's webhook: the runner (started for acme/api) took a job of acme/web.
    await pg!`INSERT INTO runner_jobs (org_id, id, run_id, repo, repo_id, name, label, status, created_at, runner_name)
              VALUES (${ORG}, 88001, 1, 'acme/web', 12, 'test', 'platinum-4vcpu-ubuntu-2404', 'in_progress', now(), ${`pt-runner-${id}`})`;
    try {
      expect((await ask({ orgId: ORG, repoId: 12 })).body).toEqual({ fullName: 'acme/web', token: `ghs_read_${INST}_12`, mode: 'all', defaultBranch: 'main' });
      // Bound by id too (the controller's bindJobs), and still never on another host.
      await pg!`UPDATE runner_vms SET job_id = 88001 WHERE sandbox_id = ${id}`;
      expect((await ask({ orgId: ORG, repoId: 12 })).status).toBe(200);
      expect((await ask({ orgId: ORG, repoId: 12 }, { as: HOST2 })).status).toBe(404);
    } finally {
      await pg!`DELETE FROM runner_jobs WHERE org_id = ${ORG} AND id = 88001`;
    }
  });

  dbTest('names the default branch, the only one the host mirrors; not known: null, and the host mirrors nothing', async () => {
    await caches({ git: { on: true } });
    await ranOn(HOST);
    expect((await ask({ orgId: ORG, repoId: 11 })).body.defaultBranch).toBe('main');
    await pg!`UPDATE runner_repos SET default_branch = NULL WHERE org_id = ${ORG} AND repo_id = 11`;
    try {
      expect((await ask({ orgId: ORG, repoId: 11 })).body.defaultBranch).toBeNull();
    } finally {
      await pg!`UPDATE runner_repos SET default_branch = 'main' WHERE org_id = ${ORG} AND repo_id = 11`;
    }
  });

  dbTest('a token GitHub will not mint: the source is anonymous, not refused', async () => {
    await caches({ git: { on: true } });
    await ranOn(HOST);
    tokensFail = true;
    expect(await ask({ orgId: ORG, repoId: 11 })).toEqual({ status: 200, body: { fullName: 'acme/api', token: null, mode: 'all', defaultBranch: 'main' } });
  });

  dbTest('host credentials only, pinned to the caller, and a well-formed body', async () => {
    await caches({ git: { on: true } });
    await ranOn(HOST);
    expect((await ask({ orgId: ORG, repoId: 11 }, { as: HOST2, path: HOST })).status).toBe(403);
    hostAuth = { orgId: ORG, role: 'member' };
    expect((await app.request('/self/runner-cache/git-source', { method: 'POST', body: JSON.stringify({ orgId: ORG, repoId: 11 }) })).status).toBe(403);
    expect((await ask({ orgId: ORG, repoId: '11' })).status).toBe(400);
    expect((await ask({ orgId: '../x', repoId: 11 })).status).toBe(400);
    expect((await ask({ repoId: 11 })).status).toBe(400);
    expect(isHostRouteAllowed('POST', '/internal/hosts/self/runner-cache/git-source')).toBe(true);
    expect(isHostRouteAllowed('GET', '/internal/hosts/self/runner-cache/git-source')).toBe(false);
  });

  dbTest('gitMirrorSource names the mode: listed, auto', async () => {
    await caches({ git: { on: true, repos: [11], autoMinJobs: 1 } });
    await ranOn(HOST);
    await ranOn(HOST, { repo: 'acme/web', repoId: 12 });
    expect((await gitMirrorSource(HOST, ORG, 11))?.mode).toBe('listed');
    expect((await gitMirrorSource(HOST, ORG, 12))?.mode).toBe('auto');
  });
});
