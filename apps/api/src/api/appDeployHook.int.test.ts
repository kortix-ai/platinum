// The deploy hook of an app over the real routes, the queue and a real Postgres (apps/testRig.ts says what stands in for
// a host). No key of ours is sent with a deploy by hook. Run: bun test src/api/appDeployHook.int.test.ts
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from '../apps/testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg), open = new Hono<any>();
const SOURCE = { kind: 'git', repo: 'https://github.com/acme/site' };
const A = 'a'.repeat(40), B = 'b'.repeat(40);
let head = A, branch: { mockRestore(): void } | undefined, hooks: typeof import('./appDeployHook');

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  branch = spyOn(await import('../apps/git'), 'resolveCommit').mockImplementation(async () => ({ sha: head, branch: 'main', message: null, author: null }));
  const { TUNING } = await import('../apps/worker');
  Object.assign(TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  hooks = await import('./appDeployHook');
  open.post('/v1/apps/:id/deploy-hook/run', hooks.runHook);
});
beforeEach(() => { head = A; });
afterAll(async () => { branch?.mockRestore(); if (DB_READY) { await pg`DELETE FROM api_keys WHERE org_id = ${rig.org}`; await rig.down(); } await pg.end(); });

const app = async (extra: object = {}) => {
  const r = (await rig.call('POST', '/', { slug: rig.slug(), port: 3000, source: SOURCE, ...extra })).body;
  await rig.ended(r.deployment.id);
  return r.id as string;
};
const make = async (id: string) => (await rig.call('POST', `/${id}/deploy-hook`)).body.path as string;
async function run(path: string, init: RequestInit = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const r = await open.request(path, { method: 'POST', ...init });
  return { status: r.status, body: await r.json(), headers: r.headers };
}
const said = async (path: string) => { const r = await run(path); return [r.status, r.body.code]; };
const releases = async (id: string) => (await pg`SELECT trigger, commit->>'sha' AS sha FROM app_deployments WHERE app_id = ${id} ORDER BY seq`).map((d) => `${d.trigger} ${d.sha?.[0]}`);
const NONE = [404, 'not_found'];

dbTest('is shown once, deploys what the branch holds, and takes nothing from the request', async () => {
  const id = await app();
  expect((await rig.call('GET', `/${id}`)).body.deploy_hook).toBeNull();
  const made = await rig.call('POST', `/${id}/deploy-hook`);
  expect([made.status, made.body]).toEqual([201, { path: expect.stringMatching(new RegExp(`^/v1/apps/${id}/deploy-hook/run\\?key=[\\w-]{43}$`)), created_at: expect.any(String) }]);
  const key = made.body.path.split('key=')[1];
  // From then on the app says that it has one, and nobody can read its key: not in the API, not in the database.
  const seen = [await rig.call('GET', `/${id}`), await rig.call('GET', '/')], [row] = await pg`SELECT deploy_hook::text AS hook FROM apps WHERE id = ${id}`;
  expect(seen[0]!.body.deploy_hook).toEqual({ created_at: made.body.created_at });
  expect([JSON.stringify(seen), row!.hook].filter((s) => s.includes(key) || /"hash"/.test(s))).toEqual([row!.hook]);
  expect(row!.hook).not.toContain(key);

  head = B;
  const r = await run(made.body.path, { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source: { kind: 'image', image: 'evil:1' }, port: 1, start_cmd: ['sh'] }) });
  expect([r.status, r.body.queued]).toEqual([202, true]);
  const d = await rig.ended(r.body.deployment.id);
  expect([d.status, d.trigger, d.commit.sha, d.source.repo, d.config.port, d.created_by]).toEqual(['live', 'hook', B, SOURCE.repo, 3000, null]);
  // The same commit once more is a deploy too: what the build reads can have changed.
  expect((await run(made.body.path)).status).toBe(202);
  expect(await releases(id)).toEqual(['create a', 'hook b', 'hook b']);
});

dbTest('a wrong key, another app\'s, a GET, one that was replaced or removed, and one of a deleted app do nothing', async () => {
  const id = await app(), other = await app(), first = await make(id), theirs = await make(other);
  const keyOf = (p: string) => p.split('key=')[1], at = (key: string) => `/v1/apps/${id}/deploy-hook/run?key=${key}`;
  for (const path of [at(''), at('x'), at(keyOf(theirs)!), at(keyOf(first)!.slice(1)), `/v1/apps/${id}/deploy-hook/run`, `/v1/apps/app_none/deploy-hook/run?key=${keyOf(first)}`]) expect([path, await said(path)]).toEqual([path, NONE]);
  expect((await open.request(first)).status).toBe(404);
  const second = await make(id);
  expect(await said(first)).toEqual(NONE);
  expect((await rig.call('DELETE', `/${id}/deploy-hook`)).body).toEqual({ deploy_hook: null });
  expect(await said(second)).toEqual(NONE);
  expect((await rig.call('DELETE', `/${id}/deploy-hook`)).status).toBe(200);
  expect(await releases(id)).toEqual(['create a']);
  await rig.call('DELETE', `/${other}`);
  expect(await said(theirs)).toEqual(NONE);
  expect((await rig.call('POST', `/${other}/deploy-hook`)).status).toBe(404);
});

dbTest('the key goes in a header as well, which then counts alone; a key of our own there opens nothing', async () => {
  const id = await app(), hook = await make(id), [bare, key] = hook.split('?key=') as [string, string];
  const { authenticateRequest } = await import('../auth'), prefix = `pt_live_hook${process.pid}`, ours = `${prefix}_${randomUUID().replaceAll('-', '')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name) VALUES (${`key_${ulid()}`}, ${rig.org}, ${prefix}, ${createHash('sha256').update(ours).digest('hex')}, ${pg.json(['*'])}, 'deploy-hook-test')`;
  expect((await authenticateRequest(`Bearer ${ours}`, undefined))?.orgId).toBe(rig.org);   // it is one, of the app's own organization
  const sent = async (path: string, authorization: string) => { const r = await run(path, { headers: { authorization } }); return [r.status, r.body.code ?? 'queued']; };
  for (const [path, header] of [[bare, `Bearer ${ours}`], [hook, `Bearer ${ours}`], [bare, `Bearer ${key.slice(1)}`], [hook, 'Bearer x'], [hook, `Basic ${key}`], [hook, ''], [bare, key]] as const)
    expect([header.slice(0, 9), await sent(path, header)]).toEqual([header.slice(0, 9), NONE]);
  expect(await releases(id)).toEqual(['create a']);
  expect(await sent(bare, `Bearer ${key}`)).toEqual([202, 'queued']);
  expect(await sent(`${bare}?key=x`, `bearer ${key}`)).toEqual([202, 'queued']);
});

dbTest('it is refused as a push is: no credit, a stopped app, one that was rolled back; and more often than it may', async () => {
  const id = await app(), hook = await make(id);
  const { K, setConfig, resetConfig } = await import('../config');
  await pg`UPDATE credit_accounts SET balance_micros = 0 WHERE org_id = ${rig.org}`;
  await setConfig(K.BILLING_ENFORCED, true, 'deploy-hook-test');
  try { expect(await said(hook)).toEqual([402, 'insufficient_credits']); }
  finally { await resetConfig(K.BILLING_ENFORCED, 'deploy-hook-test'); await pg`UPDATE credit_accounts SET balance_micros = 1000000000 WHERE org_id = ${rig.org}`; }
  await pg`UPDATE apps SET stopped_at = now() WHERE id = ${id}`;
  expect(await said(hook)).toEqual([409, 'app_stopped']);
  await pg`UPDATE apps SET stopped_at = NULL, auto_deploy_hold = 'rollback' WHERE id = ${id}`;
  expect(await said(hook)).toEqual([409, 'rolled_back']);
  // Deploys on push that are off do not stop it: that is when a hook is wanted.
  await pg`UPDATE apps SET auto_deploy_hold = NULL, auto_deploy = false WHERE id = ${id}`;
  expect(await releases(id)).toEqual(['create a']);
  const answers = [];
  for (let i = 0; i < 4; i++) answers.push((await run(hook)).status);
  expect(answers).toEqual([202, 202, 429, 429]);
  expect(Number((await run(hook)).headers.get('retry-after'))).toBeGreaterThan(0);
  // It is counted for the app: another key of it has no more.
  expect((await run(await make(id))).status).toBe(429);
});

dbTest('only who may mount the app\'s volumes makes one, and one made with a key for some ends when they change', async () => {
  const id = await app(), vol = `vol_${ulid()}`;
  const as = async (scopes: string[] | undefined, method = 'POST') => {
    const api = new Hono<any>();
    api.use('*', async (c: any, next: any) => { c.set('auth', { orgId: rig.org, role: 'org', userId: null, apiKeyId: 'k', scopes }); await next(); });
    api.route('/v1/apps', (await import('./apps')).appsRoute);
    const r = await api.request(`/v1/apps/${id}/deploy-hook`, { method });
    return { status: r.status, body: await r.json() as any };
  };
  const few = (await as(['apps:write'])).body.path, all = async (scopes: string[] | undefined) => (await as(scopes)).body.path;
  await pg`UPDATE apps SET volumes = ${pg.json({ '/data': { volume: vol, read_only: true } })} WHERE id = ${id}`;
  expect(await said(few)).toEqual([409, 'volumes_changed']);
  expect((await as(['apps:write'])).status).toBe(403);
  for (const scopes of [undefined, ['*']]) {
    await pg`UPDATE apps SET volumes = '{}' WHERE id = ${id}`;
    const hook = await all(scopes);
    await pg`UPDATE apps SET volumes = ${pg.json({ '/data': { volume: vol, read_only: true } })} WHERE id = ${id}`;
    // It goes on to the volumes, of which this one is not there.
    expect((await said(hook))[1]).not.toBe('volumes_changed');
  }
});
