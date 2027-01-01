// An app's image source must be pinned, read by the template build's parser.
//
// POST /v1/apps and /v1/apps/:id/deploy read the tag as `image.split(':')[1]`,
// so a registry port passed as a pin: `localhost:5000/img` (no tag, so
// :latest) was stored and deployed, and only the build refused it. They now
// share imageTag.ts with the template build, and answer its 400.
// Run: `bun test src/api/apps.imagepin.test.ts`
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

// First: db/global.ts keeps the handle it was loaded with.
const dialect = new PgDialect();
const inserted: any[] = [];
const updated: any[] = [];
const appRow = { id: 'app_test', orgId: 'org_a', slug: 'pin-app', source: { kind: 'image', image: 'x:1.0.0' }, port: 8080, deletedAt: null };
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
const create = (image: string) => call('/', { slug: 'pin-app', port: 8080, source: { kind: 'image', image } });
const redeploy = (image: string) => call('/app_test/deploy', { source: { kind: 'image', image } });
const DIGEST = 'ghcr.io/org/app@sha256:' + 'a'.repeat(64);

test('create and deploy: an untagged image or one behind a registry port is refused, nothing stored or deployed', async () => {
  for (const image of ['localhost:5000/img', 'registry.io:443/x/y', 'alpine', 'alpine:latest', 'registry.io:443/x/y:edge']) {
    for (const via of ['create', 'deploy'] as const) {
      const r = await (via === 'create' ? create(image) : redeploy(image));
      expect({ via, image, status: r.status, code: r.json.code, rejected: r.json.rejected })
        .toEqual({ via, image, status: 400, code: 'floating_tag_rejected', rejected: image });
      expect(String(r.json.error)).toContain('Pin a tag like alpine:3.20, or a @sha256 digest');
      expect(inserted).toEqual([]);
      expect(updated).toEqual([]);
      expect(deploys).toEqual([]);
    }
  }
});

test('create and deploy: a pinned tag, a tag after a port, or a digest is stored as before', async () => {
  for (const image of ['alpine:3.20', 'localhost:5000/img:v1', 'registry.io:443/x/y:1.2', DIGEST]) {
    const c = await create(image);
    expect({ image, status: c.status }).toEqual({ image, status: 201 });
    expect(inserted[0].source).toEqual({ kind: 'image', image });
    const d = await redeploy(image);
    expect({ image, status: d.status }).toEqual({ image, status: 202 });
    expect(updated[0].source).toEqual({ kind: 'image', image });
  }
});
