// Every operation of the Apps reference (openapi/apps.ts) is made to answer once and held to it (apps/documented.ts):
// the real routes, worker and Postgres (apps/testRig.ts says what stands in for a host).
// Run: bun test src/api/apps.openapi.int.test.ts
import { afterAll, beforeAll, expect, mock, setDefaultTimeout } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from '../apps/testRig';

setDefaultTimeout(60_000);
const realInvm = { ...(await import('../invmAgent')) };
let guest: () => Promise<any> = async () => ({ ok: true, exit_code: 0, stdout: 'hello\n', stderr: '' });
mock.module('../invmAgent', () => ({ ...realInvm, execInvm: () => guest() }));
// GitHub's API: whose token it is, and one repository.
const realFetch = globalThis.fetch;
let githubDown = false;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? input);
  if (url.host !== 'api.github.com') return realFetch(input, init);
  if (githubDown || new Headers(init?.headers).get('authorization')?.endsWith('bad')) return Response.json({ message: 'Bad credentials' }, { status: 401 });
  return Response.json(url.pathname === '/user' ? { login: 'me' } : [{ id: 1, full_name: 'me/shop', name: 'shop', private: true, default_branch: 'main', clone_url: 'https://github.com/me/shop.git', html_url: 'https://github.com/me/shop' }]);
}) as typeof fetch;

const pg = intPg(4), rig = new Rig(pg);
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('../apps/worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 600, healthMaxMs: 1500, leaseMs: 3000 });
});
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM git_connections WHERE org_id = ${rig.org}`; await rig.down(); } globalThis.fetch = realFetch; await pg.end(); });

dbTest('every operation answers as the reference says', async () => {
  const { answered } = await import('../apps/documented');
  const { OPERATIONS } = await import('../openapi/apps');
  const { K, patchOrgOverride, resetConfig, setConfig } = await import('../config');
  const call = async (status: number, method: string, path: string, body?: unknown) => {
    const r = await rig.call(method, path, body);
    expect([method, path, r.status, r.status === status ? '' : r.body]).toEqual([method, path, status, '']);
    return r.body;
  };
  // Connections and GitHub.
  const conn = await call(201, 'POST', '/connections', { token: 'good', name: 'mine' });
  await call(400, 'POST', '/connections', { token: 'bad' });
  await call(400, 'POST', '/connections', {});
  await call(200, 'GET', '/connections');
  expect((await call(200, 'GET', `/connections/${conn.id}/repos`)).repos).toHaveLength(1);
  githubDown = true;
  await call(502, 'GET', `/connections/${conn.id}/repos`);
  await call(200, 'DELETE', `/connections/${conn.id}`);
  await call(404, 'DELETE', '/connections/gc_none');
  await call(404, 'GET', '/connections/gc_none/repos');
  await call(400, 'GET', '/github/install');

  // An app's life.
  const image = (tag: string) => ({ kind: 'image', image: `nginx:${tag}` });
  await call(200, 'GET', '/deployments');
  const empty = await call(201, 'POST', '/', { slug: rig.slug(), port: 80 });
  for (const [status, method, path] of [[409, 'POST', 'deploy'], [409, 'POST', 'rollback'], [409, 'POST', 'stop'], [409, 'POST', 'start'], [409, 'POST', 'restart'], [409, 'GET', 'logs'], [200, 'GET', 'metrics']] as const) await call(status, method, `/${empty.id}/${path}`, method === 'POST' ? {} : undefined);
  const a = await rig.create('nginx:1.27', 'one', { runtime_env: { RELEASE: { value: 'one' }, KEY: { value: 'k', secret: true } }, build_env: { B: { value: 'b' }, BS: { value: 'x', secret: true } }, cpu: 1, ram_mb: 512, name: 'Shop' });
  expect((await call(200, 'PATCH', `/${empty.id}`, { sleep_after_minutes: 15 })).sleep_after_minutes).toBe(15);
  await call(409, 'POST', '/', { slug: a.slug, port: 80 });
  await call(200, 'GET', `/${a.id}/deployments/${a.d}/logs`);
  await rig.ended(a.d);
  await call(409, 'POST', `/${a.id}/deployments/${a.d}/cancel`, {});
  await call(409, 'POST', `/${a.id}/rollback`, {});
  await call(200, 'PATCH', `/${a.id}`, { name: 'Shop 2' });
  await call(200, 'PATCH', `/${a.id}?wait_for_state=live`, { env_mode: 'merge', runtime_env: { RELEASE: { value: 'two' }, KEY: { keep: true } } });
  await call(400, 'PATCH', `/${a.id}`, { runtime_env: { NONE: { keep: true } } });
  await call(200, 'PATCH', `/${a.id}`, { access_mode: 'password', access_secret: 'long enough' });
  await call(400, 'PATCH', `/${a.id}`, { access_mode: 'public', access_secret: 'long enough' });
  await call(200, 'POST', `/${a.id}/deploy?wait_for_state=live`, { source: image('1.28') });
  const next = await call(202, 'POST', `/${a.id}/deploy`, {});
  await rig.ended(next.deployment.id);
  await call(200, 'POST', `/${a.id}/rollback?wait_for_state=live`, {});
  await call(409, 'POST', `/${a.id}/rollback`, { to_release: 999 });
  const back = await call(202, 'POST', `/${a.id}/rollback`, {});
  await rig.ended(back.deployment.id);
  for (const path of ['/', `/${a.id}`, `/${a.id}/deployments`, `/${a.id}/deployments/${a.d}`, '/deployments', `/${a.id}/metrics?range=24h`]) await call(200, 'GET', path);
  await call(400, 'GET', `/${a.id}/metrics?range=1y`);
  await call(200, 'GET', `/${a.id}/logs?lines=5`);
  await call(200, 'POST', `/${a.id}/exec`, { cmd: ['ls', '-la'], cwd: '/app', env: { A: '1' } });
  await call(400, 'POST', `/${a.id}/exec`, { cmd: [] });
  const answers = guest;
  guest = async () => ({ ok: false, exit_code: -1, stdout: '', stderr: '', error: 'timeout' });
  await call(200, 'POST', `/${a.id}/exec`, { cmd: ['sleep', '99'], timeout_ms: 100 });
  guest = async () => { throw new realInvm.RpcReplyTooLarge('oversized framed reply', 17_000_000); };
  await call(413, 'POST', `/${a.id}/exec`, { cmd: ['yes'] });
  guest = async () => { throw new Error('vsock dial: connection refused'); };
  await call(502, 'GET', `/${a.id}/logs`);
  await call(502, 'POST', `/${a.id}/exec`, { cmd: ['ls'] });
  guest = answers;
  await call(202, 'POST', `/${a.id}/restart`, {});
  // The app's own VM: one of a release before it can still be draining.
  const own = (await rig.app(a.id)).current_sandbox_id;
  const vmIs = async (state: string) => (await rig.vms()).some((v) => v.id === own && v.state === state);
  await rig.until('restarted', () => vmIs('running'));
  await rig.until('stopped', async () => (await rig.call('POST', `/${a.id}/stop`, {})).status === 200 && await vmIs('stopped'));
  await call(409, 'POST', `/${a.id}/restart`, {});
  await call(409, 'GET', `/${a.id}/logs`);
  await call(409, 'POST', `/${a.id}/exec`, { cmd: ['ls'] });
  await call(200, 'POST', `/${a.id}/start`, {});
  rig.builds.set('*', { ms: 60_000 });
  const slow = await call(202, 'POST', `/${a.id}/deploy`, { source: image('1.29') });
  await call(202, 'POST', `/${a.id}/deployments/${slow.deployment.id}/cancel`, {});
  rig.builds.set('*', { fail: 'no such image' });
  await call(502, 'POST', `/${a.id}/deploy?wait_for_state=live`, { source: image('1.30') });
  await call(502, 'POST', '/?wait_for_state=live', { slug: rig.slug(), port: 80, source: image('1.30') });
  await call(200, 'GET', `/${a.id}`);

  // Domains.
  const { __setDomainsDnsResolverForTests } = await import('../apps/domains');
  let txt: string[][] = [], cname: string[] = [];
  __setDomainsDnsResolverForTests({ resolveTxt: async () => txt, resolveCname: async () => cname, resolve4: async () => [], resolve6: async () => [] });
  try {
    await call(400, 'POST', `/${a.id}/domains`, { hostname: 'not a name' });
    const dom = await call(201, 'POST', `/${a.id}/domains`, { hostname: `www.${rig.slug()}.com` });
    await call(409, 'POST', `/${a.id}/domains`, { hostname: dom.hostname });
    await call(422, 'POST', `/${a.id}/domains/${dom.id}/verify`, {});
    txt = [[dom.dns_instructions.txt.value]]; cname = [dom.dns_instructions.cname.target];
    expect((await call(200, 'POST', `/${a.id}/domains/${dom.id}/verify`, {})).status).toBe('verified');
    await call(200, 'GET', `/${a.id}/domains`);
    await call(200, 'DELETE', `/${a.id}/domains/${dom.id}`);
    await call(404, 'DELETE', `/${a.id}/domains/${dom.id}`);
    await call(404, 'POST', `/${a.id}/domains/${dom.id}/verify`, {});
  } finally { __setDomainsDnsResolverForTests(null); }

  // Requests that cannot be used, and an app that is not there.
  for (const body of [{ slug: 'A B', port: 80 }, { slug: rig.slug(), port: 80, source: image('latest') }, { slug: rig.slug(), port: 80, source: { kind: 'git', repo: 'https://u:p@example.com/x' } }, { slug: rig.slug(), port: 80, access_mode: 'token' }]) await call(400, 'POST', '/', body);
  for (const [method, path] of [['GET', ''], ['PATCH', ''], ['DELETE', ''], ['POST', '/deploy'], ['GET', '/deployments'], ['GET', '/deployments/x'], ['GET', '/deployments/x/logs'], ['POST', '/deployments/x/cancel'], ['POST', '/rollback'], ['POST', '/stop'], ['POST', '/start'], ['POST', '/restart'], ['GET', '/metrics'], ['GET', '/logs'], ['POST', '/exec']] as const) await call(404, method, `/app_none${path}`, method === 'GET' ? undefined : {});
  await call(200, 'DELETE', `/${a.id}`);

  // What GitHub calls.
  const { handleGitPush, handleGithubCallback, signState } = await import('./apps');
  const { documented } = await import('../apps/documented');
  const hooks = new Hono<any>().use('*', documented).post('/v1/apps/:id/git-push', handleGitPush).get('/v1/apps/github/callback', handleGithubCallback);
  const gitApp = await call(201, 'POST', '/', { slug: rig.slug(), port: 80 });
  await pg`UPDATE apps SET source = ${pg.json({ kind: 'git', repo: 'https://example.com/x', ref: 'main' })} WHERE id = ${gitApp.id}`;
  const { git_webhook: hook } = await call(200, 'GET', `/${gitApp.id}`);
  const push = async (event: string, payload: string, secret = hook.secret) => (await hooks.request(hook.path, { method: 'POST', body: payload, headers: { 'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}` } })).status;
  const pushed = JSON.stringify({ ref: 'refs/heads/main', after: 'a'.repeat(40), head_commit: { id: 'a'.repeat(40), message: 'm', author: { name: 'n' } }, repository: { default_branch: 'main' } });
  expect([await push('ping', '{}'), await push('issues', '{}'), await push('push', pushed), await push('push', pushed, 'wrong')]).toEqual([200, 200, 200, 401]);
  expect((await hooks.request('/v1/apps/app_none/git-push', { method: 'POST', body: '{}' })).status).toBe(404);
  await rig.call('DELETE', `/${gitApp.id}`);
  expect((await hooks.request('/v1/apps/github/callback')).status).toBe(404);
  for (const [k, v] of [[K.GITHUB_APP_ID, '1'], [K.GITHUB_APP_PRIVATE_KEY, 'k'], [K.GITHUB_APP_SLUG, 'platinum']] as const) await setConfig(k, v, 'apps-openapi');
  try {
    expect((await hooks.request('/v1/apps/github/callback?setup_action=request')).status).toBe(200);
    expect((await hooks.request('/v1/apps/github/callback?installation_id=1&state=x')).status).toBe(400);
    expect((await hooks.request(`/v1/apps/github/callback?installation_id=1&state=${signState(rig.org, 'user_x')}`)).status).toBe(403);
    await call(400, 'GET', '/github/install');
    const { appsRoute } = await import('./apps');
    const person = new Hono<any>().use('*', async (c, next) => { c.set('auth', { orgId: rig.org, role: 'org', userId: 'user_x', apiKeyId: null }); await next(); }).use('*', documented).route('/', appsRoute);
    expect((await person.request('/github/install')).status).toBe(200);
  } finally { for (const k of [K.GITHUB_APP_ID, K.GITHUB_APP_PRIVATE_KEY, K.GITHUB_APP_SLUG]) await resetConfig(k, 'apps-openapi').catch(() => {}); }

  // Without Apps the whole of it is not there.
  await patchOrgOverride(rig.org, { unset: ['apps'] }, 'apps-openapi');
  for (const path of ['/', '/deployments', '/connections', '/github/install', '/app_x']) await call(404, 'GET', path);
  await call(404, 'POST', '/', {});

  const ok = (op: string) => [...answered].some((a) => a.startsWith(`${op} 2`));
  expect(Object.keys(OPERATIONS).filter((op) => !ok(op))).toEqual([]);
}, 120_000);
