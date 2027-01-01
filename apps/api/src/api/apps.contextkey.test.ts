// An app's `source` build-context key works only for the org that asked for it.
//
// POST /v1/apps and POST /v1/apps/:id/deploy took any build-contexts/ key as a
// `source` and stored it, and every later deploy built from it. A key presign
// minted for another org (buildContextKey.ts) is now a 400 before anything is
// stored; untagged keys, which existing apps already store, still pass.
// Run: `bun test src/api/apps.contextkey.test.ts`
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

// First: db/global.ts keeps the handle it was loaded with.
const dialect = new PgDialect();
const inserted: any[] = [];
const updated: any[] = [];
const appRow = { id: 'app_test', orgId: 'org_a', slug: 'ctx-app', source: { kind: 'image', image: 'x:1.0.0' }, port: 8080, deletedAt: null };
mock.module('../db/client', () => {
  const chain: any = { from() { return this; }, innerJoin() { return this; }, leftJoin() { return this; }, where() { return this; }, orderBy() { return this; }, limit: async () => [appRow] };
  return {
    db: {
      execute: async (q: any) => (/count\(\*\)/.test(dialect.sqlToQuery(q).sql) ? [{ count: 0 }] : []),
      select: () => chain,
      insert: () => ({ values: async (v: any) => { inserted.push(v); } }),
      update: () => ({ set: (v: any) => ({ where: async () => { updated.push(v); } }) }),
    },
    sql: {}, url: '',
  };
});

const actualConfig = await import('../config');
mock.module('../config', () => ({ ...actualConfig, appsEnabled: () => true }));

const deploys: Array<{ appId: string }> = [];
const actualAudit = await import('../audit');
mock.module('../audit', () => ({ ...actualAudit, audit: async () => {} }));

const actualDeploys = await import('../apps/deploys');
const actingQueue = async (appId: string) => { deploys.push({ appId }); return { id: 'dpl_test', seq: 1, status: 'queued' }; };
mock.module('../apps/deploys', () => ({
  ...actualDeploys,
  createApp: async (row: any, first: unknown) => { inserted.push(row); return first ? actingQueue(row.id) : null; },
  act: async (appId: string, work: any) => work({
    app: appRow, commitOf: async () => null, save: async (v: any) => { updated.push(v); }, queue: () => actingQueue(appId),
  }),
}));

const { appsRoute } = await import('./apps');
const { apiOnError } = await import('../apiOnError');
const { mintBuildContextKey, FOREIGN_CONTEXT_KEY } = await import('../buildContextKey');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: c.req.header('x-role') ?? 'org', orgId: c.req.header('x-org') ?? 'org_a', userId: 'u_test', apiKeyId: 'key_test' });
  await next();
});
app.route('/', appsRoute);
app.onError(apiOnError);

async function call(path: string, body: unknown, org = 'org_a', role = 'org') {
  inserted.length = 0; updated.length = 0; deploys.length = 0;
  const res = await app.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-org': org, 'x-role': role }, body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) as any };
}
const create = (key: string, org?: string, role?: string) =>
  call('/', { slug: 'ctx-app', port: 8080, source: { kind: 'source', context_s3_key: key } }, org, role);
const redeploy = (key: string, org?: string) => call('/app_test/deploy', { source: { kind: 'source', context_s3_key: key } }, org);

const ULID = '01JDZ8Q3S7M5X2N4P6R8T0V1W3';
const MINE = mintBuildContextKey('org_a', ULID);

test('create: another org\'s key is a 400 and nothing is stored or deployed', async () => {
  const r = await create(MINE, 'org_b');
  expect(r.status).toBe(400);
  expect(r.json).toEqual(FOREIGN_CONTEXT_KEY);
  expect(inserted).toEqual([]);
  expect(deploys).toEqual([]);
});

test('create: the minting org, an admin, and untagged keys are stored as before', async () => {
  for (const [key, org, role] of [[MINE, 'org_a', 'org'], [MINE, 'org_admin', 'admin'], [`build-contexts/${ULID}.tar.gz`, 'org_b', 'org'], ['build-contexts/x.tar.gz', 'org_b', 'org']] as const) {
    const r = await create(key, org, role);
    expect({ key, org, status: r.status }).toEqual({ key, org, status: 201 });
    expect(inserted[0].source).toEqual({ kind: 'source', context_s3_key: key });
  }
});

test('deploy with a source: another org\'s key is a 400 before the app\'s source is replaced', async () => {
  const r = await redeploy(mintBuildContextKey('org_b', ULID));
  expect(r.status).toBe(400);
  expect(r.json).toEqual(FOREIGN_CONTEXT_KEY);
  expect(updated).toEqual([]);
  expect(deploys).toEqual([]);

  const ok = await redeploy(MINE);
  expect(ok.status).toBe(202);
  expect(updated[0].source).toEqual({ kind: 'source', context_s3_key: MINE });
});

test('a "/" or ".." after the prefix is a 400 bad_request', async () => {
  for (const key of ['build-contexts/a/b.tar.gz', 'build-contexts/../x.tar.gz', 'build-contexts/x..tar.gz']) {
    const r = await create(key);
    expect({ key, status: r.status, code: r.json.code }).toEqual({ key, status: 400, code: 'bad_request' });
    expect(inserted).toEqual([]);
  }
});
