// What the /v1/apps handlers answer is what the reference says (openapi/registry.ts), against a real Postgres.
// Run: bun test src/api/apps.reference.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { RESPONSES } from '../openapi/registry';
import { unlike } from '../openapi/unlike.fixture';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const { appsRoute } = await import('./apps');
const { apiOnError } = await import('../apiOnError');
const { K, __setConfigValueForTest: set } = await import('../config');

const pg = intPg(2);
let org = '';
const api = new Hono<{ Variables: { auth: any } }>();
api.use('*', async (c, next) => { c.set('auth', { orgId: org, role: 'org', userId: null, apiKeyId: null }); await next(); });
api.route('/v1/apps', appsRoute);
api.onError(apiOnError);

/** Asks, and holds the answer to what the reference says of `op` for that status. */
async function ask(op: string, path: string, body?: unknown, status = 200): Promise<any> {
  const [method, route] = op.split(' ');
  const r = await api.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const answer = await r.json() as any;
  expect({ op, status: r.status, answer }).toMatchObject({ op, status });
  const said = RESPONSES[`${method} ${route}`]?.[String(status)];
  expect(said, `${op} describes a ${status}`).toBeTruthy();
  // A refusal can say more than ApiError does: which field, which limit.
  const wrong = unlike(said!, answer).filter((w) => status < 400 || !w.endsWith('is not described'));
  expect({ op, status, wrong }).toEqual({ op, status, wrong: [] });
  return answer;
}

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  set(K.APPS_ENABLED, true);
  set(K.ORG_OVERRIDES, { [org]: { apps: true } });
});
afterAll(async () => {
  for (const k of [K.APPS_ENABLED, K.ORG_OVERRIDES]) set(k, undefined);
  if (DB_READY) {
    await pg`DELETE FROM apps WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});
const uniq = () => `ref-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const IMAGE = { kind: 'image', image: 'nginx:1.27' };

dbTest('an app: made, listed, changed, refused and deleted', async () => {
  const env = { TOKEN: { value: 's3cr3t', secret: true }, MODE: { value: 'a' } };
  const slug = uniq();
  const bare = await ask('POST /v1/apps', '/v1/apps', { slug, port: 80 }, 201);
  expect(bare).not.toHaveProperty('deployment');
  const full = await ask('POST /v1/apps', '/v1/apps', {
    slug: uniq(), name: 'full', source: IMAGE, port: 8080, runtime_env: env, build_env: env, release_cmd: ['true'], start_cmd: ['sleep', '1'],
    cpu: 2, ram_mb: 1024, disk_gb: 4, sleep_after_minutes: 5, access_mode: 'password', access_secret: 'a-password',
  }, 201);
  expect(full.deployment).toMatchObject({ seq: 1, status: 'queued' });
  expect((await ask('GET /v1/apps', '/v1/apps')).map((a: any) => a.id).sort()).toEqual([bare.id, full.id].sort());
  // It was never deployed: the source waits for that.
  expect((await ask('PATCH /v1/apps/{id}', `/v1/apps/${bare.id}`, { name: 'renamed', source: IMAGE, access_mode: 'token', access_secret: 'a-token-of-it' })).redeploy_queued).toBe(false);
  expect((await ask('PATCH /v1/apps/{id}', `/v1/apps/${full.id}`, { port: 8081, sleep_after_minutes: null })).redeploy_queued).toBe(true);

  expect((await ask('POST /v1/apps', '/v1/apps', { slug, port: 80 }, 409)).code).toBe('slug_taken');
  expect((await ask('POST /v1/apps', '/v1/apps', { slug: uniq(), port: 80, access_mode: 'token' }, 400)).code).toBe('access_secret_required');
  expect((await ask('PATCH /v1/apps/{id}', `/v1/apps/${bare.id}`, { runtime_env: { NOPE: { keep: true } } }, 400)).code).toBe('env_key_not_stored');
  await ask('PATCH /v1/apps/{id}', '/v1/apps/app_none', { name: 'x' }, 404);

  expect(await ask('DELETE /v1/apps/{id}', `/v1/apps/${full.id}`)).toEqual({ id: full.id, state: 'deleted' });
  await ask('DELETE /v1/apps/{id}', `/v1/apps/${full.id}`, undefined, 404);
});

/** The release as it is after the deploy worker took it to where it serves: here there is none. */
async function served(app: string, seq: number) {
  await pg`UPDATE app_deployments SET status = 'superseded' WHERE app_id = ${app} AND status = 'live'`;
  await pg`UPDATE app_deployments SET status = 'live', template_id = ${`tpl_${app}_${seq}`}, started_at = now(), finished_at = now(), steps = ${pg.json(['build', 'release', 'boot', 'health', 'switch'].map((name) => ({ name, status: 'done', started_at: new Date().toISOString(), finished_at: new Date().toISOString() })))} WHERE app_id = ${app} AND seq = ${seq}`;
  await pg`UPDATE apps SET current_seq = ${seq}, current_deployment_id = (SELECT id FROM app_deployments WHERE app_id = ${app} AND seq = ${seq}) WHERE id = ${app}`;
}

dbTest('its releases: deployed, read, cancelled and brought back', async () => {
  const { id } = await ask('POST /v1/apps', '/v1/apps', { slug: uniq(), port: 80 }, 201), at = `/v1/apps/${id}`;
  expect((await ask('POST /v1/apps/{id}/deploy', `${at}/deploy`, {}, 409)).code).toBe('no_source');
  expect((await ask('POST /v1/apps/{id}/rollback', `${at}/rollback`, {}, 409)).code).toBe('no_rollback_target');
  const first = (await ask('POST /v1/apps/{id}/deploy', `${at}/deploy`, { source: IMAGE }, 202)).deployment;
  await served(id, first.seq);
  const { deployment } = await ask('POST /v1/apps/{id}/deploy', `${at}/deploy`, { source: { kind: 'image', image: 'nginx:1.28' } }, 202);

  expect((await ask('GET /v1/apps/{id}', at)).deployments.map((d: any) => [d.seq, d.status])).toEqual([[2, 'queued'], [1, 'live']]);
  expect(await ask('GET /v1/apps/{id}/deployments', `${at}/deployments`)).toHaveLength(2);
  expect((await ask('GET /v1/apps/deployments', '/v1/apps/deployments')).filter((d: any) => d.app.id === id)).toHaveLength(2);
  expect(await ask('GET /v1/apps/{id}/deployments/{d}', `${at}/deployments/${deployment.id}`)).toMatchObject({ seq: 2, build_logs: '' });
  await ask('GET /v1/apps/{id}/deployments/{d}', `${at}/deployments/dpl_none`, undefined, 404);
  expect((await ask('GET /v1/apps/{id}/deployments/{d}/logs', `${at}/deployments/${deployment.id}/logs?cursor=0`)).done).toBe(false);

  expect((await ask('POST /v1/apps/{id}/deployments/{d}/cancel', `${at}/deployments/${deployment.id}/cancel`, undefined, 202)).deployment.status).toBe('cancelled');
  expect((await ask('POST /v1/apps/{id}/deployments/{d}/cancel', `${at}/deployments/${deployment.id}/cancel`, undefined, 409)).code).toBe('not_cancellable');
  // Waited for, a release that is over by then is the answer. This one is told as it ends.
  const ends = setInterval(() => void pg`UPDATE app_deployments SET status = 'failed', error_message = 'no' WHERE app_id = ${id} AND status = 'queued'`.catch(() => {}), 100);
  try { expect((await ask('POST /v1/apps/{id}/deploy', `${at}/deploy?wait_for_state=live`, {}, 502)).deployment.status).toBe('failed'); } finally { clearInterval(ends); }

  const { seq } = (await ask('POST /v1/apps/{id}/deploy', `${at}/deploy`, {}, 202)).deployment;
  await served(id, seq);
  expect((await ask('POST /v1/apps/{id}/rollback', `${at}/rollback`, { to_release: seq }, 409)).code).toBe('already_live');
  expect((await ask('POST /v1/apps/{id}/rollback', `${at}/rollback`, {}, 202)).rolling_back_to).toBe(first.seq);
});

dbTest('an app built from a git repository tells of its webhook', async () => {
  const { id } = await ask('POST /v1/apps', '/v1/apps', { slug: uniq(), port: 80 }, 201);
  await pg`UPDATE apps SET source = ${pg.json({ kind: 'git', repo: 'https://git.example/a/b', ref: 'main' })} WHERE id = ${id}`;
  expect((await ask('GET /v1/apps/{id}', `/v1/apps/${id}`)).git_webhook.path).toBe(`/v1/apps/${id}/git-push`);
});

dbTest('stopped, started and restarted: a static site, and an app whose VM is gone', async () => {
  const { id } = await ask('POST /v1/apps', '/v1/apps', { slug: uniq(), port: 80, source: IMAGE }, 201), at = `/v1/apps/${id}`;
  expect((await ask('POST /v1/apps/{id}/stop', `${at}/stop`, undefined, 409)).code).toBe('no_release');
  await served(id, 1);
  await pg`UPDATE app_deployments SET site_id = 'site_none' WHERE app_id = ${id}`;
  expect(await ask('POST /v1/apps/{id}/restart', `${at}/restart`)).toMatchObject({ op: 'restart', sandbox: null });
  expect(await ask('POST /v1/apps/{id}/stop', `${at}/stop`)).toEqual({ id, op: 'stop', state: 'stopped', sandbox: null });
  expect((await ask('POST /v1/apps/{id}/restart', `${at}/restart`, undefined, 409)).code).toBe('app_stopped');
  expect(await ask('POST /v1/apps/{id}/start', `${at}/start`)).toMatchObject({ op: 'start', sandbox: null });

  await pg`UPDATE app_deployments SET site_id = NULL WHERE app_id = ${id}`;
  expect((await ask('POST /v1/apps/{id}/restart', `${at}/restart`, undefined, 202)).deployment.seq).toBe(2);
  expect(await ask('POST /v1/apps/{id}/stop', `${at}/stop`)).toMatchObject({ state: 'stopped', sandbox: null });
  expect((await ask('POST /v1/apps/{id}/start', `${at}/start`, undefined, 202)).deployment.seq).toBe(3);
  await ask('POST /v1/apps/{id}/start', '/v1/apps/app_none/start', undefined, 404);
});

dbTest('a hostname of its own: added, refused, verified and taken away', async () => {
  const { __setDomainsDnsResolverForTests: resolver } = await import('../apps/domains');
  const app = await ask('POST /v1/apps', '/v1/apps', { slug: uniq(), port: 80 }, 201), at = `/v1/apps/${app.id}/domains`, hostname = `${uniq()}.example.com`;
  const none = () => Promise.reject(Object.assign(new Error('none'), { code: 'ENOTFOUND' }));
  try {
    const d = await ask('POST /v1/apps/{id}/domains', at, { hostname }, 201);
    expect((await ask('POST /v1/apps/{id}/domains', at, { hostname }, 409)).code).toBe('domain_exists');
    expect((await ask('POST /v1/apps/{id}/domains', at, { hostname: 'no' }, 400)).code).toBe('invalid_hostname');
    resolver({ resolveTxt: none, resolveCname: none, resolve4: none, resolve6: none });
    expect((await ask('POST /v1/apps/{id}/domains/{did}/verify', `${at}/${d.id}/verify`, undefined, 422)).code).toBe('txt_missing');
    const { txt, cname } = d.dns_instructions;
    const slow = () => Promise.reject(Object.assign(new Error('slow'), { code: 'ETIMEOUT' }));
    resolver({ resolveTxt: slow, resolveCname: slow, resolve4: slow, resolve6: slow });
    expect((await ask('POST /v1/apps/{id}/domains/{did}/verify', `${at}/${d.id}/verify`, undefined, 503)).code).toBe('dns_timeout');
    resolver({ resolveTxt: async () => [[txt.value]], resolveCname: async () => [cname.target], resolve4: none, resolve6: none });
    expect((await ask('POST /v1/apps/{id}/domains/{did}/verify', `${at}/${d.id}/verify`)).status).toBe('verified');
    // Once it serves, what is wrong with it is told in the list too.
    resolver({ resolveTxt: none, resolveCname: none, resolve4: none, resolve6: none });
    await ask('POST /v1/apps/{id}/domains/{did}/verify', `${at}/${d.id}/verify`, undefined, 422);
    expect((await ask('GET /v1/apps/{id}/domains', at)).map((x: any) => [x.id, x.reason?.code])).toEqual([[d.id, 'txt_missing']]);
    await ask('DELETE /v1/apps/{id}/domains/{did}', `${at}/${d.id}`);
    await ask('DELETE /v1/apps/{id}/domains/{did}', `${at}/${d.id}`, undefined, 404);
  } finally { resolver(null); }
});

dbTest('a connection to GitHub, and the address a static site is uploaded to', async () => {
  const real = globalThis.fetch, repo = { full_name: 'acme/web', private: true, default_branch: 'main', clone_url: 'https://github.com/acme/web.git' };
  let taken = true;
  // GitHub, stood in for.
  globalThis.fetch = (async (to: any, init: any) => {
    const u = new URL(to?.url ?? String(to));
    if (u.hostname !== 'api.github.com') return real(to, init);
    if (!taken) return Response.json({ message: 'Bad credentials' }, { status: 401 });
    return Response.json(u.pathname === '/user' ? { login: 'acme' } : [{ ...repo, id: 1, permissions: { admin: true } }]);
  }) as any;
  const kept = Object.fromEntries(['PT_S3_BUCKET', 'PT_S3_ENDPOINT', 'PT_S3_ACCESS_KEY', 'PT_S3_SECRET_KEY'].map((k) => [k, process.env[k]]));
  try {
    const { id } = await ask('POST /v1/apps/connections', '/v1/apps/connections', { token: 'a-token' }, 201);
    expect((await ask('GET /v1/apps/connections', '/v1/apps/connections')).connections.map((c: any) => c.id)).toEqual([id]);
    expect(await ask('GET /v1/apps/connections/{cid}/repos', `/v1/apps/connections/${id}/repos`)).toEqual({ repos: [repo], next_cursor: null });
    taken = false;
    expect((await ask('POST /v1/apps/connections', '/v1/apps/connections', { token: 'another' }, 400)).code).toBe('bad_token');
    expect((await ask('GET /v1/apps/connections/{cid}/repos', `/v1/apps/connections/${id}/repos`, undefined, 502)).code).toBe('github_error');
    await ask('DELETE /v1/apps/connections/{cid}', `/v1/apps/connections/${id}`);
    await ask('GET /v1/apps/connections/{cid}/repos', `/v1/apps/connections/${id}/repos`, undefined, 404);
    expect((await ask('GET /v1/apps/github/install', '/v1/apps/github/install', undefined, 400)).code).toMatch(/^(github_app_unconfigured|user_required)$/);

    for (const k of Object.keys(kept)) delete process.env[k];
    expect((await ask('POST /v1/apps/static/presign', '/v1/apps/static/presign', {}, 503)).code).toBe('unavailable');
    Object.assign(process.env, { PT_S3_BUCKET: 'b', PT_S3_ENDPOINT: 'http://127.0.0.1:9', PT_S3_ACCESS_KEY: 'a', PT_S3_SECRET_KEY: 's' });
    expect((await ask('POST /v1/apps/static/presign', '/v1/apps/static/presign', { size_bytes: 250 * 1024 * 1024 + 1 }, 413)).code).toBe('upload_too_large');
    expect((await ask('POST /v1/apps/static/presign', '/v1/apps/static/presign', { size_bytes: 10 })).upload_url).toStartWith('http://127.0.0.1:9/');
  } finally {
    globalThis.fetch = real;
    for (const [k, v] of Object.entries(kept)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await pg`DELETE FROM git_connections WHERE org_id = ${org}`;
  }
});
