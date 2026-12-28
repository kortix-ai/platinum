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
