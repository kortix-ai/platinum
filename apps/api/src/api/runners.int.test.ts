// /v1/runners against real Postgres: linking an installation through the
// install callback, and the org's repositories (list, sync, enable). GitHub is
// faked at the fetch boundary; the runner tables, the state signing, the
// installer verification and the repository sync are real.

import { expect, beforeAll, afterAll } from 'bun:test';
import { generateKeyPairSync } from 'crypto';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';
import { runnersRoute } from './runners';
import { K, loadConfig, setConfig } from '../config';
import { resetRunnerTokens } from '../runners/github';

const pg = intPg();
const INST = 7001;

type Repo = { id: number; full_name: string; private: boolean; default_branch: string; owner: { id: number; type: string } };
const repo = (id: number, name: string): Repo => ({ id, full_name: `acme/${name}`, private: true, default_branch: 'main', owner: { id: 900, type: 'Organization' } });
// What GitHub says: the repositories INST grants, and which user tokens may see
// the installation and administer its repositories.
let granted: Repo[] = [];
const access: Record<string, { installations: number[]; admin: boolean }> = {
  ghu_owner: { installations: [INST], admin: true },
  ghu_outsider: { installations: [], admin: false },
  ghu_member: { installations: [INST], admin: false },
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const realFetch = globalThis.fetch;
async function fakeGitHub(input: any, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const auth = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
  const p = url.pathname;
  if (url.host === 'github.com' && p === '/login/oauth/access_token') {
    return json({ access_token: `ghu_${JSON.parse(String(init?.body)).code}` });
  }
  if (url.host !== 'api.github.com') return realFetch(input, init);
  let m: RegExpExecArray | null;
  if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p))) {
    return json({ token: `ghs_${m[1]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
  }
  if ((m = /^\/app\/installations\/(\d+)$/.exec(p))) {
    if (Number(m[1]) !== INST) return json({ message: 'Not Found' }, 404);
    return json({ id: INST, account: { login: 'acme', id: 900, type: 'Organization' }, repository_selection: 'selected', suspended_at: null });
  }
  if (p === '/installation/repositories') {
    if (auth !== `ghs_${INST}`) return json({ message: 'Bad credentials' }, 401);
    return json({ total_count: granted.length, repositories: url.searchParams.get('page') === '1' ? granted : [] });
  }
  const user = access[auth];
  if (!user) return json({ message: 'Bad credentials' }, 401);
  if (p === '/user/installations') return json({ installations: user.installations.map((id) => ({ id })) });
  if ((m = /^\/user\/installations\/(\d+)\/repositories$/.exec(p))) {
    if (!user.installations.includes(Number(m[1]))) return json({ message: 'Not Found' }, 404);
    return json({ repositories: granted.map((r) => ({ ...r, permissions: { admin: user.admin } })) });
  }
  return json({ message: `not faked: ${p}` }, 404);
}

type Who = { orgId: string; userId?: string; orgRole?: 'owner' | 'admin' | 'member' };
function appAs(who: Who) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { apiKeyId: null, role: 'org', ...who }); await next(); });
  app.route('/v1/runners', runnersRoute);
  return app;
}
const call = async (who: Who, method: string, path: string, body?: unknown) => {
  const res = await appAs(who).request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};

const APP_KEYS = [K.RUNNERS_GITHUB_APP_ID, K.RUNNERS_GITHUB_APP_SLUG, K.RUNNERS_GITHUB_APP_PRIVATE_KEY,
  K.RUNNERS_GITHUB_APP_CLIENT_ID, K.RUNNERS_GITHUB_APP_CLIENT_SECRET];
async function configure(on: boolean) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const values = on ? ['Iv23runnerstest', 'platinum-runners-test', privateKey, 'Iv1.test', 'client-secret'] : ['', '', '', '', ''];
  for (const [i, k] of APP_KEYS.entries()) await setConfig(k, values[i], 'runners.int.test');
  await loadConfig();
  resetRunnerTokens();
}

let orgA = '', orgB = '';
const userA = `usr_runners_a_${Date.now()}`, userB = `usr_runners_b_${Date.now()}`;
const ownerA = () => ({ orgId: orgA, userId: userA, orgRole: 'owner' as const });
const ownerB = () => ({ orgId: orgB, userId: userB, orgRole: 'owner' as const });

beforeAll(async () => {
  if (!DB_READY) return;
  globalThis.fetch = fakeGitHub as typeof fetch;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  for (const u of [userA, userB]) await pg`INSERT INTO bauth_user (id, email) VALUES (${u}, ${`${u}@example.test`})`;
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  if (!DB_READY) return;
  await configure(false);
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM runner_jobs WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_repos WHERE org_id = ${org}`;
    await pg`DELETE FROM runner_installations WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM bauth_user WHERE id IN (${userA}, ${userB})`;
  await pg.end();
});

const link = async (who: Who, code: string, installationId = INST) => {
  const start = await call(who, 'POST', '/v1/runners/installations/start');
  expect(start.status).toBe(200);
  const state = new URL(start.body.url).searchParams.get('state')!;
  return call(who, 'POST', '/v1/runners/installations/callback', { installation_id: installationId, code, state });
};

dbTest('unconfigured: the catalog answers, everything else is a 503', async () => {
  await configure(false);
  const labels = await call(ownerA(), 'GET', '/v1/runners/labels');
  expect(labels.status).toBe(200);
  expect(labels.body.labels[0]).toMatchObject({ label: 'platinum-2vcpu-ubuntu-2404', vcpu: 2 });
  for (const [m, p] of [['GET', '/v1/runners/repos'], ['POST', '/v1/runners/repos/sync'], ['GET', '/v1/runners/installations']] as const) {
    const r = await call(ownerA(), m, p);
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('runners_unconfigured');
  }
});

dbTest('switched off (runners.enabled): every route answers 404, the catalog too, configured or not', async () => {
  await configure(true);
  await setConfig(K.RUNNERS_ENABLED, false, 'runners.int.test');
  await loadConfig();
  try {
    for (const [m, p] of [['GET', '/v1/runners/labels'], ['GET', '/v1/runners/repos'], ['POST', '/v1/runners/installations/start'],
      ['POST', '/v1/runners/installations/callback'], ['GET', '/v1/runners/runs'], ['GET', '/v1/runners/overview']] as const) {
      const r = await call(ownerA(), m, p, m === 'POST' ? {} : undefined);
      expect(`${m} ${p} ${r.status} ${r.body.code}`).toBe(`${m} ${p} 404 not_found`);
    }
  } finally {
    // Back on, read per request: no restart between.
    await setConfig(K.RUNNERS_ENABLED, true, 'runners.int.test');
    await loadConfig();
  }
  expect((await call(ownerA(), 'GET', '/v1/runners/labels')).status).toBe(200);
  expect((await call(ownerA(), 'GET', '/v1/runners/repos')).status).toBe(200);
});

dbTest('an installation links only for an installer GitHub vouches for, and to one org', async () => {
  await configure(true);
  granted = [repo(1, 'api'), repo(2, 'web')];

  // A GitHub user who cannot see the installation, replaying a real state.
  const spoofed = await link(ownerA(), 'outsider');
  expect(spoofed.status).toBe(403);
  expect(spoofed.body.code).toBe('not_verified');
  expect((await pg`SELECT 1 FROM runner_installations WHERE installation_id = ${INST}`).length).toBe(0);

  // A GitHub user who can see the installation but administers none of what it grants.
  const member = await link(ownerA(), 'member');
  expect(member.status).toBe(403);
  expect(member.body.code).toBe('not_verified');
  expect((await pg`SELECT 1 FROM runner_installations WHERE installation_id = ${INST}`).length).toBe(0);

  // Another user's state is refused.
  const startB = await call(ownerB(), 'POST', '/v1/runners/installations/start');
  const stolen = await call(ownerA(), 'POST', '/v1/runners/installations/callback',
    { installation_id: INST, code: 'owner', state: new URL(startB.body.url).searchParams.get('state') });
  expect(stolen.status).toBe(400);

  // Members cannot start one.
  expect((await call({ ...ownerA(), orgRole: 'member' }, 'POST', '/v1/runners/installations/start')).status).toBe(403);

  const ok = await link(ownerA(), 'owner');
  expect(ok.status).toBe(200);
  expect(ok.body).toEqual({ linked: true, installation_id: INST, account: 'acme', repos: 2 });

  const insts = await call(ownerA(), 'GET', '/v1/runners/installations');
  expect(insts.body.installations).toEqual([expect.objectContaining({
    installation_id: INST, account_login: 'acme', link_method: 'verified', repos: 2, enabled_repos: 2,
  })]);

  // The same installation cannot then be claimed by another org.
  const elsewhere = await link(ownerB(), 'owner');
  expect(elsewhere.status).toBe(409);
  expect(elsewhere.body.code).toBe('installation_linked_elsewhere');
}, 30_000);

dbTest('repositories: list, enable, and a sync that follows what GitHub grants', async () => {
  await configure(true);
  granted = [repo(1, 'api'), repo(2, 'web')];
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).status).toBe(200);
  const names = async (who: Who) => (await call(who, 'GET', '/v1/runners/repos')).body.repos
    .map((r: any) => `${r.full_name}:${r.enabled ? 'on' : 'off'}:${r.installation_id ?? '-'}`);
  expect(await names(ownerA())).toEqual([`acme/api:on:${INST}`, `acme/web:on:${INST}`]);

  const off = await call(ownerA(), 'PATCH', '/v1/runners/repos/acme/web', { enabled: false });
  expect(off.status).toBe(200);
  expect(off.body).toMatchObject({ full_name: 'acme/web', enabled: false });
  expect((await call({ ...ownerA(), orgRole: 'member' }, 'PATCH', '/v1/runners/repos/acme/api', { enabled: false })).status).toBe(403);

  // GitHub now grants a new repository and no longer grants acme/api.
  granted = [repo(2, 'web'), repo(3, 'docs')];
  const synced = await call(ownerA(), 'POST', '/v1/runners/repos/sync');
  expect(synced.status).toBe(200);
  expect(synced.body.errors).toEqual([]);
  // The new one starts on, the one switched off stays off, the dropped one is off and unlinked.
  expect(await names(ownerA())).toEqual([`acme/docs:on:${INST}`, 'acme/api:off:-', `acme/web:off:${INST}`]);

  const dropped = await call(ownerA(), 'PATCH', '/v1/runners/repos/acme/api', { enabled: true });
  expect(dropped.status).toBe(409);
  expect(dropped.body.code).toBe('repo_not_granted');

  // Another org sees none of it and cannot switch it.
  expect((await call(ownerB(), 'GET', '/v1/runners/repos')).body.repos).toEqual([]);
  expect((await call(ownerB(), 'PATCH', '/v1/runners/repos/acme/web', { enabled: true })).status).toBe(404);
  expect(await names(ownerA())).toContain(`acme/web:off:${INST}`);
}, 30_000);

dbTest('repositories whose names differ only in case: the exact name is switched, any other case is refused', async () => {
  await configure(true);
  granted = [repo(8, 'Twin')];
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).status).toBe(200);
  // Alone, it answers to any case.
  expect((await call(ownerA(), 'PATCH', '/v1/runners/repos/ACME/twin', { enabled: true })).body.full_name).toBe('acme/Twin');
  // acme/Twin is deleted on GitHub and acme/twin made as another repository: the old row stays for its history.
  granted = [repo(9, 'twin')];
  expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).status).toBe(200);
  const rows = async () => (await pg`SELECT full_name, repo_id::int AS id, enabled FROM runner_repos
    WHERE org_id = ${orgA} AND lower(full_name) = 'acme/twin' ORDER BY repo_id`).map((r: any) => `${r.id}:${r.full_name}:${r.enabled ? 'on' : 'off'}`);
  expect(await rows()).toEqual(['8:acme/Twin:off', '9:acme/twin:on']);

  const off = await call(ownerA(), 'PATCH', '/v1/runners/repos/acme/twin', { enabled: false });
  expect([off.status, off.body.repo_id]).toEqual([200, 9]);
  expect(await rows()).toEqual(['8:acme/Twin:off', '9:acme/twin:off']);
  expect((await call(ownerA(), 'PATCH', '/v1/runners/repos/acme/twin', { enabled: true })).status).toBe(200);
  const other = await call(ownerA(), 'PATCH', '/v1/runners/repos/acme/TWIN', { enabled: false });
  expect([other.status, other.body.code]).toEqual([409, 'repo_ambiguous']);
  expect(other.body.error).toContain('acme/Twin, acme/twin');
  expect(await rows()).toEqual(['8:acme/Twin:off', '9:acme/twin:on']);
}, 30_000);

dbTest('a repository renamed on GitHub keeps its row, its switch and its history', async () => {
  await configure(true);
  granted = [repo(4, 'cli'), repo(5, 'left'), repo(6, 'right')];
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).status).toBe(200);
  expect((await call(ownerA(), 'PATCH', '/v1/runners/repos/acme/cli', { enabled: false })).status).toBe(200);
  expect((await call(ownerA(), 'PATCH', '/v1/runners/repos/acme/left', { enabled: false })).status).toBe(200);
  await pg`INSERT INTO runner_jobs (org_id, id, run_id, repo, name, label, status, created_at)
           VALUES (${orgA}, 4001, 4000, 'acme/cli', 'build', 'platinum-2vcpu-ubuntu-2404', 'completed', now())`;

  // cli is renamed to tool; left and right swap names.
  granted = [repo(4, 'tool'), repo(5, 'right'), repo(6, 'left')];
  expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).status).toBe(200);
  const rows = await pg`SELECT full_name, repo_id::int AS id, enabled FROM runner_repos
                        WHERE org_id = ${orgA} AND repo_id IN (4, 5, 6) ORDER BY repo_id`;
  expect(rows.map((r: any) => `${r.id}:${r.full_name}:${r.enabled ? 'on' : 'off'}`))
    .toEqual(['4:acme/tool:off', '5:acme/right:off', '6:acme/left:on']);
  expect((await pg`SELECT 1 FROM runner_repos WHERE org_id = ${orgA} AND full_name = 'acme/cli'`).length).toBe(0);
  expect((await pg`SELECT repo FROM runner_jobs WHERE org_id = ${orgA} AND id = 4001`)[0].repo).toBe('acme/tool');
  await pg`DELETE FROM runner_jobs WHERE org_id = ${orgA}`;
}, 30_000);

dbTest('an installation counts only its own repositories, whatever other installations and orgs hold', async () => {
  await configure(true);
  granted = [repo(1, 'api'), repo(2, 'web')];
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).status).toBe(200);
  // A second installation in org A, and one in org B, each with repositories of their own.
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method) VALUES (7003, ${orgA}, 'acme-labs', 'verified'), (7004, ${orgB}, 'other', 'verified')`;
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, installation_id, enabled) VALUES
           (${orgA}, 'acme-labs/one', 31, 7003, false),
           (${orgB}, 'other/a', 41, 7004, true), (${orgB}, 'other/b', 42, 7004, true), (${orgB}, 'other/c', 43, 7004, false)`;
  const counts = async (who: Who) => (await call(who, 'GET', '/v1/runners/installations')).body.installations
    .map((i: any) => `${i.installation_id}:${i.repos}:${i.enabled_repos}`);
  const own = (await pg`SELECT count(*)::int AS n, count(*) FILTER (WHERE enabled)::int AS on FROM runner_repos WHERE org_id = ${orgA} AND installation_id = ${INST}`)[0];
  expect(await counts(ownerA())).toEqual([`${INST}:${own.n}:${own.on}`, '7003:1:0']);
  expect(await counts(ownerB())).toEqual(['7004:3:2']);
  await pg`DELETE FROM runner_repos WHERE installation_id IN (7003, 7004)`;
  await pg`DELETE FROM runner_installations WHERE installation_id IN (7003, 7004)`;
}, 30_000);
