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
import { reconcileInstallations } from '../runners/service';
import { handleDelivery } from '../runners/webhooks';
import { flushAudit } from '../audit';

const pg = intPg();
const INST = 7001, OTHER = 7002;

type Repo = { id: number; full_name: string; private: boolean; default_branch: string; owner: { id: number; type: string } };
const repo = (id: number, name: string): Repo => ({ id, full_name: `acme/${name}`, private: true, default_branch: 'main', owner: { id: 900, type: 'Organization' } });
// What GitHub says: the repositories INST grants, and which user tokens may see
// the installation and administer its repositories.
let granted: Repo[] = [];
// The other installation's repositories, and how GitHub answers INST's list when not as it should.
let grantedOther: Repo[] = [];
// How GitHub answers one path when not as it should.
let brokenPath: { path: string; answer: () => Response } | null = null;
let brokenList: ((page: number) => Response | Promise<Response>) | null = null;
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
  if (brokenPath?.path === p) return brokenPath.answer();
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
    const page = Number(url.searchParams.get('page'));
    if (auth === `ghs_${OTHER}`) return json({ total_count: grantedOther.length, repositories: grantedOther });
    if (auth === `ghs_${INST}` && brokenList) return brokenList(page);
    if (auth !== `ghs_${INST}`) return json({ message: 'Bad credentials' }, 401);
    return json({ total_count: granted.length, repositories: granted.slice((page - 1) * 100, page * 100) });
  }
  const user = access[auth];
  if (!user) return json({ message: 'Bad credentials' }, 401);
  if (p === '/user/installations') return json({ installations: user.installations.map((id) => ({ id })) });
  if ((m = /^\/user\/installations\/(\d+)\/repositories$/.exec(p))) {
    if (!user.installations.includes(Number(m[1]))) return json({ message: 'Not Found' }, 404);
    return json({ total_count: granted.length, repositories: granted.map((r) => ({ ...r, permissions: { admin: user.admin } })) });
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

dbTest('an installation whose repositories could not be saved is not linked, so linking it again takes them in', async () => {
  await configure(true);
  await pg`DELETE FROM runner_repos WHERE org_id = ${orgA}`;
  await pg`DELETE FROM runner_installations WHERE org_id = ${orgA}`;
  granted = [repo(1, 'api'), repo(2, 'we\u0000b')];   // a name the database refuses
  await link(ownerA(), 'owner').catch(() => null);
  expect((await pg`SELECT 1 FROM runner_installations WHERE installation_id = ${INST}`).length).toBe(0);
  granted = [repo(1, 'api'), repo(2, 'web')];
  expect((await link(ownerA(), 'owner')).body).toEqual({ linked: true, installation_id: INST, account: 'acme', repos: 2 });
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

// A page of 100 repositories GitHub would call full.
const fullPage = (page: number) => Array.from({ length: 100 }, (_, i) => repo(10_000 + page * 100 + i, `bulk-${page}-${i}`));
const LISTS: Record<string, (page: number) => Response | Promise<Response>> = {
  'no repositories array': () => json({}),
  'no count': () => json({ repositories: [] }),
  'a count that is no whole number': () => json({ total_count: '0', repositories: [] }),
  'repositories of the wrong type': () => json({ total_count: 2, repositories: { 0: 'acme/api' } }),
  'an entry that is no repository': () => json({ total_count: 2, repositories: [repo(1, 'api'), null] }),
  'a body cut off': () => new Response(JSON.stringify({ total_count: 2, repositories: [repo(1, 'api')] }).slice(0, -20), { status: 200 }),
  'a body that is not JSON': () => new Response('<html>try again</html>', { status: 200 }),
  'an empty body': () => new Response('', { status: 200 }),
  'a body that fails while it is read': () => new Response(new ReadableStream({ pull(c) { c.error(new Error('connection reset')); } }), { status: 200 }),
  'a count that moves every time': (() => { let n = 100; return (page: number) => json({ total_count: ++n, repositories: page === 1 ? fullPage(1) : [] }); })(),
  'one repository twice': (page) => json({ total_count: 101, repositories: page === 1 ? fullPage(1) : fullPage(1).slice(0, 1) }),
  'one the database refuses': () => json({ total_count: 1, repositories: [repo(1, 'a\u0000b')] }),
  'fewer than it counts': () => json({ total_count: 2, repositories: [repo(1, 'api')] }),
  'a failed second page': (page) => page === 1 ? json({ total_count: 150, repositories: fullPage(1) }) : json({ message: 'Server Error' }, 500),
  'an unreadable second page': (page) => page === 1 ? json({ total_count: 150, repositories: fullPage(1) }) : new Response('{"repositor', { status: 200 }),
  'no connection': () => Promise.reject(new TypeError('Unable to connect')),
  'more than 5,000 repositories': (page) => json({ total_count: 6_000, repositories: fullPage(page) }),
};

dbTest('a repository list that is not whole changes no grant, and the other installations still sync', async () => {
  await configure(true);
  await pg`DELETE FROM runner_repos WHERE org_id IN (${orgA}, ${orgB})`;
  granted = [repo(1, 'api'), repo(2, 'web')];
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).status).toBe(200);
  expect((await call(ownerA(), 'PATCH', '/v1/runners/repos/acme/web', { enabled: false })).status).toBe(200);
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method) VALUES (${OTHER}, ${orgB}, 'other', 'verified')`;
  const rows = async (org: string) => (await pg`SELECT full_name, enabled, installation_id::int AS inst FROM runner_repos WHERE org_id = ${org} ORDER BY full_name`)
    .map((r: any) => `${r.full_name}:${r.enabled ? 'on' : 'off'}:${r.inst ?? '-'}`);
  const before = [`acme/api:on:${INST}`, `acme/web:off:${INST}`];
  expect(await rows(orgA)).toEqual(before);
  try {
    let n = 0;
    for (const [what, answer] of Object.entries(LISTS)) {
      brokenList = answer;
      const synced = await call(ownerA(), 'POST', '/v1/runners/repos/sync');
      expect({ what, status: synced.status, errors: synced.body.errors?.map((e: any) => e.installation_id), rows: await rows(orgA) })
        .toEqual({ what, status: 200, errors: [INST], rows: before });
      // The background pass: the same, and the other org's installation is applied.
      grantedOther = [{ ...repo(50 + ++n, `new-${n}`), full_name: `other/new-${n}` }];
      const pass = await reconcileInstallations();
      expect({ what, errors: pass.errors.map((e) => e.installation_id).filter((i) => i === INST || i === OTHER), rows: await rows(orgA) })
        .toEqual({ what, errors: [INST], rows: before });
      expect(await rows(orgB)).toContain(`other/new-${n}:on:${OTHER}`);
    }
    // The next whole list applies as ever: the switched-off one stays off, and an empty one is a real answer.
    brokenList = null;
    expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).body.errors).toEqual([]);
    expect(await rows(orgA)).toEqual(before);
    granted = [];
    expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).body.errors).toEqual([]);
    expect(await rows(orgA)).toEqual(['acme/api:off:-', 'acme/web:off:-']);
  } finally {
    brokenList = null;
    await pg`DELETE FROM runner_repos WHERE org_id = ${orgB}`;
    await pg`DELETE FROM runner_installations WHERE installation_id = ${OTHER}`;
  }
}, 60_000);

dbTest('a repository that leaves while the pages are read moves no other: the list is read again', async () => {
  await configure(true);
  await pg`DELETE FROM runner_repos WHERE org_id = ${orgA}`;
  const all = Array.from({ length: 101 }, (_, i) => repo(i + 1, `r${i + 1}`));
  granted = all.slice(0, 100);
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  granted = all;
  expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).body.errors).toEqual([]);
  expect((await call(ownerA(), 'PATCH', '/v1/runners/repos/acme/r101', { enabled: false })).status).toBe(200);
  let asked = 0;
  // r1 loses access after page 1: r101 moves onto it, and page 2 is empty.
  brokenList = (page) => {
    const now = asked++ === 0 ? all : all.slice(1);
    return json({ total_count: now.length, repositories: now.slice((page - 1) * 100, page * 100) });
  };
  try {
    expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).body.errors).toEqual([]);
    const rows = await pg`SELECT full_name, enabled, installation_id::int AS inst FROM runner_repos WHERE org_id = ${orgA} AND full_name IN ('acme/r1', 'acme/r2', 'acme/r101') ORDER BY repo_id`;
    expect(rows.map((r: any) => `${r.full_name}:${r.enabled ? 'on' : 'off'}:${r.inst ?? '-'}`)).toEqual(['acme/r1:off:-', `acme/r2:on:${INST}`, `acme/r101:off:${INST}`]);
    expect(asked).toBe(3);
  } finally { brokenList = null; }
}, 60_000);

dbTest('a grant is taken away only when two reads of a list of several pages agree; nothing else is read twice', async () => {
  await configure(true);
  await pg`DELETE FROM runner_repos WHERE org_id = ${orgA}`;
  const before = Array.from({ length: 101 }, (_, i) => repo(i + 1, `r${i + 1}`));
  // r1 leaves and r102 arrives: still 101 of them, and r101 is on page 1 now.
  const after = [...before.slice(1), repo(102, 'r102')];
  let asked = 0, now = before, onAsk = () => {};
  const serve = (page: number) => {
    onAsk();
    const from = now;
    return json({ total_count: from.length, repositories: from.slice((page - 1) * 100, page * 100) });
  };
  const sync = async () => { asked = 0; return (await call(ownerA(), 'POST', '/v1/runners/repos/sync')).body.errors.length; };
  const rows = async () => (await pg`SELECT full_name, enabled, installation_id::int AS inst FROM runner_repos
    WHERE org_id = ${orgA} AND full_name IN ('acme/r1', 'acme/r2', 'acme/r101', 'acme/r102') ORDER BY repo_id`)
    .map((r: any) => `${r.full_name.slice(5)}:${r.enabled ? 'on' : 'off'}:${r.inst ? 'linked' : '-'}`);
  granted = before.slice(0, 100);
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  brokenList = serve;
  try {
    onAsk = () => { asked++; };
    expect([await sync(), asked]).toEqual([0, 2]);
    expect((await call(ownerA(), 'PATCH', '/v1/runners/repos/acme/r101', { enabled: false })).status).toBe(200);
    const kept = ['r1:on:linked', 'r2:on:linked', 'r101:off:linked', 'r102:on:linked'];

    // They swap after page 1, and the second read fails: nothing changes, and the sync says why.
    onAsk = () => { if (++asked === 2) now = after; };
    brokenList = (page) => asked < 2 ? serve(page) : (asked++, json({ message: 'Server Error' }, 500));
    expect([await sync(), asked]).toEqual([1, 3]);
    expect(await rows()).toEqual(kept.slice(0, 3));

    // The same with a second read that answers.
    now = before; brokenList = serve;
    expect([await sync(), asked]).toEqual([0, 4]);
    expect(await rows()).toEqual(kept);

    // r1 is in neither read of the next sync. After it, nothing is to be taken away and the list is read once.
    expect([await sync(), asked]).toEqual([0, 4]);
    const settled = ['r1:off:-', ...kept.slice(1)];
    expect(await rows()).toEqual(settled);
    expect([await sync(), asked]).toEqual([0, 2]);
    expect(await rows()).toEqual(settled);

    // A list of one page is never read twice.
    now = after.slice(0, 100);
    expect([await sync(), asked]).toEqual([0, 1]);
    expect(await rows()).toEqual([...settled.slice(0, 3), 'r102:off:-']);
  } finally { brokenList = null; }
}, 60_000);

dbTest('what a webhook changed while the list was read a second time stays as the webhook left it', async () => {
  await configure(true);
  await pg`DELETE FROM runner_repos WHERE org_id = ${orgA}`;
  const all = Array.from({ length: 102 }, (_, i) => repo(i + 1, `r${i + 1}`));
  granted = all.slice(0, 100);
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  granted = all;
  expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).body.errors).toEqual([]);
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method) VALUES (7003, ${orgA}, 'labs', 'verified')`;
  const news = async (event: string, installation: number, payload: object) =>
    expect(await handleDelivery({ id: `reread-${event}-${installation}-${Math.random()}`, event, payload: { ...payload, installation: { id: installation } } })).toMatchObject({ ok: true, event });
  // r102 is in neither read. r1 and r2 leave after the first; r3, r4 and r105 change after the second has listed them.
  const first = all.slice(0, 101), second = all.slice(2, 101).concat([repo(103, 'r103'), repo(104, 'r104')]);
  let asked = 0;
  brokenList = async (page) => {
    const now = asked++ < 2 ? first : second;
    if (asked === 3) {
      await news('installation_repositories', INST, { action: 'removed', repositories_added: [], repositories_removed: [all[0]] });
      await news('repository', 7003, { action: 'transferred', repository: { ...all[1]!, full_name: 'labs/r2' }, changes: { owner: { from: { organization: { login: 'acme' } } } } });
    }
    if (asked === 4) {
      await news('installation_repositories', INST, { action: 'removed', repositories_added: [], repositories_removed: [all[2]] });
      await news('repository', INST, { action: 'renamed', repository: { ...all[3]!, full_name: 'acme/r4-new' }, changes: { repository: { name: { from: 'r4' } } } });
      await news('installation_repositories', INST, { action: 'added', repositories_added: [repo(105, 'r105')], repositories_removed: [] });
    }
    return json({ total_count: now.length, repositories: now.slice((page - 1) * 100, page * 100) });
  };
  try {
    // The other installation of the org is not faked, and fails.
    expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).body.errors.map((e: any) => e.installation_id)).toEqual([7003]);
    expect(asked).toBe(4);
    const rows = await pg`SELECT full_name, enabled, installation_id::int AS inst FROM runner_repos
                          WHERE org_id = ${orgA} AND repo_id IN (1, 2, 3, 4, 5, 102, 103, 105) ORDER BY repo_id`;
    expect(rows.map((r: any) => `${r.full_name}:${r.enabled ? 'on' : 'off'}:${r.inst ?? '-'}`)).toEqual(['acme/r1:off:-', 'labs/r2:on:7003', 'acme/r3:off:-',
      `acme/r4-new:on:${INST}`, `acme/r5:on:${INST}`, 'acme/r102:off:-', `acme/r103:on:${INST}`, `acme/r105:on:${INST}`]);
  } finally {
    brokenList = null;
    await pg`DELETE FROM runner_repos WHERE installation_id = 7003`;
    await pg`DELETE FROM runner_installations WHERE installation_id = 7003`;
  }
}, 60_000);

dbTest('the audit entry of a sync says how many installations failed', async () => {
  await configure(true);
  granted = [repo(1, 'api')];
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  await flushAudit();
  await pg`DELETE FROM audit_events WHERE org_id = ${orgA}`;
  try {
    for (const answer of [null, () => json({})]) {
      brokenList = answer;
      expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).status).toBe(200);
    }
    await flushAudit();
    const rows = await pg`SELECT status, metadata FROM audit_events WHERE org_id = ${orgA} AND action = 'runner.repos.sync'`;
    expect(rows.map((r: any) => `${r.status}:${r.metadata.failed_installations}`).sort()).toEqual(['ok:0', 'ok:1']);
  } finally { brokenList = null; }
}, 30_000);

dbTest('a sync says why GitHub refused in our words, never in what GitHub wrote', async () => {
  await configure(true);
  granted = [repo(1, 'api')];
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  const why: Record<string, [status: number, wrote: string]> = {
    "GitHub 401: the App's credentials were not accepted": [401, 'Bad credentials ghs_secret'],
    'GitHub 403: the App has no access, it may be suspended': [403, 'Resource not accessible ghs_secret'],
    'GitHub 403: too many requests for now, try again later': [403, 'API rate limit exceeded for ghs_secret'],
    'GitHub 404: the installation is gone': [404, 'Not Found ghs_secret'],
    'GitHub 422: GitHub refused the request': [422, 'ghs_secret'],
    'GitHub 429: too many requests for now, try again later': [429, 'ghs_secret'],
    'GitHub 502: GitHub had a problem, try again later': [502, 'ghs_secret'],
  };
  try {
    for (const [error, [status, message]] of Object.entries(why)) {
      brokenList = () => json({ message }, status);
      expect((await call(ownerA(), 'POST', '/v1/runners/repos/sync')).body.errors).toEqual([{ installation_id: INST, error }]);
    }
  } finally { brokenList = null; }
}, 30_000);

dbTest('a link that GitHub does not answer says so in our words, whichever read failed', async () => {
  await configure(true);
  await pg`DELETE FROM runner_repos WHERE org_id = ${orgA}`;
  await pg`DELETE FROM runner_installations WHERE org_id = ${orgA}`;
  granted = [repo(1, 'api')];
  const down = () => json({ message: 'a body with ghs_secret' }, 500);
  const cut = (): Response => { throw new TypeError('no route to ghs_secret'); };
  try {
    for (const path of ['/login/oauth/access_token', '/user/installations', `/app/installations/${INST}`, `/app/installations/${INST}/access_tokens`, '/installation/repositories', `/user/installations/${INST}/repositories`]) {
      for (const [answer, why] of [[down, 'GitHub 500: GitHub had a problem, try again later'], [cut, 'GitHub could not be reached (TypeError)']] as const) {
        resetRunnerTokens();
        brokenPath = { path, answer };
        const r = await link(ownerA(), 'owner').catch((e) => ({ status: 0, body: { error: String(e), code: null } }));
        expect({ path, status: r.status, code: r.body.code, error: r.body.error }).toEqual({ path, status: 502, code: 'github_error', error: expect.stringMatching(/^could not read /) });
        expect(r.body.error).toEndWith(`: ${why}`);
      }
    }
    // Connections lost inside the body, whose start says nothing yet.
    for (const [path, why] of [['/login/oauth/access_token', 'has no token'], ['/user/installations', 'has no list of installations'], [`/app/installations/${INST}`, 'does not describe the installation']] as const) {
      brokenPath = { path, answer: () => new Response('{"id":') };
      const r = await link(ownerA(), 'owner').catch((e) => ({ status: 0, body: { error: String(e), code: null } }));
      expect([path, r.status, r.body.code, r.body.error.endsWith(`: GitHub's answer ${why}`)]).toEqual([path, 502, 'github_error', true]);
    }
    // GitHub's own refusals stay refusals.
    for (const [path, answer] of [
      ['/login/oauth/access_token', () => json({ error: 'bad_verification_code' })], ['/login/oauth/access_token', () => json({}, 404)],
      ['/user/installations', () => json({ message: 'Bad credentials' }, 401)], ['/user/installations', () => json({ total_count: 0, installations: [] })],
    ] as const) {
      brokenPath = { path, answer };
      const r = await link(ownerA(), 'owner');
      expect([path, r.status, r.body.code]).toEqual([path, 403, 'not_verified']);
    }
    expect(await pg`SELECT 1 FROM runner_installations WHERE org_id = ${orgA}`).toHaveLength(0);
  } finally { brokenPath = null; }
  expect((await link(ownerA(), 'owner')).status).toBe(200);
}, 30_000);

dbTest('the background pass logs why an installation failed once while the reason stays, without what GitHub said', async () => {
  await configure(true);
  const warned: string[] = [], warn = console.warn;
  console.warn = (...a: unknown[]) => { if (String(a[0]).includes(`installation ${INST} `)) warned.push(a.join(' ')); };
  const pass = async (answer: typeof brokenList) => { brokenList = answer; await reconcileInstallations(); return warned.length; };
  granted = [repo(1, 'api')];
  expect((await link(ownerA(), 'owner')).status).toBe(200);
  try {
    await pass(null);
    const down = () => json({ message: 'a body with ghs_secret' }, 500);
    expect([await pass(down), await pass(down), await pass(() => json({})), await pass(null), await pass(down)]).toEqual([1, 1, 2, 2, 3]);
    expect(warned.join()).not.toContain('ghs_');
    expect(warned[0]).toEndWith(': GitHub 500: GitHub had a problem, try again later');
  } finally { console.warn = warn; brokenList = null; }
}, 60_000);
