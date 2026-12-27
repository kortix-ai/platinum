// PATCH /v1/apps/:id and the create's slug, against a real Postgres.
// Run: bun test src/api/apps.edit.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const { appsRoute, pushTarget } = await import('./apps');
const { apiOnError } = await import('../apiOnError');
const { decryptEnv } = await import('../apps/env');
const { releaseTemplateName } = await import('../apps/platform');
const { K, patchOrgOverride, resetConfig, setConfig } = await import('../config');

const ACTOR = 'apps-edit-int-test';
const pg = intPg(2);
let org = '';
const api = new Hono<{ Variables: { auth: any } }>();
api.use('*', async (c, next) => { c.set('auth', { orgId: org, role: 'org', userId: null, apiKeyId: null }); await next(); });
api.route('/', appsRoute);
api.onError(apiOnError);
const call = async (method: string, path: string, body?: unknown) => {
  const r = await api.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  await setConfig(K.APPS_ENABLED, true, ACTOR);
  await patchOrgOverride(org, { set: { apps: true } }, ACTOR);
});
afterAll(async () => {
  if (DB_READY) {
    await resetConfig(K.APPS_ENABLED, ACTOR).catch(() => {});
    await patchOrgOverride(org, { unset: ['apps'] }, ACTOR).catch(() => {});
    await pg`DELETE FROM apps WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});
const uniq = () => `edit-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

dbTest('saving one plain variable keeps every secret the client could not send back', async () => {
  const a = await call('POST', '/', { slug: uniq(), port: 80, runtime_env: { TOKEN: { value: 's3cr3t', secret: true }, MODE: { value: 'a' } } });
  expect(a.status).toBe(201);
  // What the dashboard sends: the values it can see, the edited one changed.
  const r = await call('PATCH', `/${a.body.id}`, { runtime_env: { MODE: { value: 'b' } } });
  expect(r.status).toBe(200);
  expect(r.body.runtime_env).toEqual({ TOKEN: { secret: true }, MODE: { secret: false, value: 'b' } });
  const [row] = await pg`SELECT runtime_env FROM apps WHERE id = ${a.body.id}`;
  expect(decryptEnv(row!.runtime_env)).toEqual({ TOKEN: 's3cr3t', MODE: 'b' });
  const gone = await call('PATCH', `/${a.body.id}`, { runtime_env: { MODE: { keep: true }, TOKEN: null } });
  expect(gone.body.runtime_env).toEqual({ MODE: { secret: false, value: 'b' } });
  expect((await call('PATCH', `/${a.body.id}`, { runtime_env: { NOPE: { keep: true } } })).body.code).toBe('env_key_not_stored');
});

dbTest('an app and the list leave its alert settings to their own route', async () => {
  const a = await call('POST', '/', { slug: uniq(), port: 80 });
  const list = await call('GET', '/');
  for (const x of [a.body, (await call('GET', `/${a.body.id}`)).body, list.body.find((r: any) => r.id === a.body.id)]) {
    expect(x.id).toBe(a.body.id);
    expect(x).not.toHaveProperty('alerts');
  }
});

dbTest('no answer shows what an app keeps for previews: its variables for them; a preview says which app and pull request it is of', async () => {
  const { id } = (await call('POST', '/', { slug: uniq(), port: 80 })).body, of = (await call('POST', '/', { slug: uniq(), port: 80 })).body;
  const shown = (x: any) => [x.id, Object.keys(x).filter((k) => /preview/i.test(k))];
  try {
    await pg`UPDATE apps SET previews = ${pg.json({ on_since: null, repo: { repositoryId: 700, installationId: 90 }, runtime_env: { KEY: { value: 'plain' } } })} WHERE id = ${id}`;
    const list = (await call('GET', '/')).body;
    for (const x of [(await call('GET', `/${id}`)).body, list.find((r: any) => r.id === id), (await call('PATCH', `/${id}`, { name: 'n' })).body]) expect(shown(x)).toEqual([id, []]);
    await pg`UPDATE apps SET previews = NULL, preview_of = ${of.id}, preview_repository = 700, preview_number = 12 WHERE id = ${id}`;
    const its = async () => (await call('GET', `/${id}`)).body, preview = await its();
    expect(shown(preview)).toEqual([id, ['preview_of']]);
    expect(preview.preview_of).toEqual({ app_id: of.id, app_slug: of.slug, pull_request: 12 });
    // Deleted, the app keeps its name until its previews are gone too; after that there is none to give.
    await pg`UPDATE apps SET deleted_at = now() WHERE id = ${of.id}`;
    expect((await its()).preview_of.app_slug).toBe(of.slug);
    await pg`DELETE FROM apps WHERE id = ${of.id}`;
    expect((await its()).preview_of).toEqual({ app_id: of.id, app_slug: null, pull_request: 12 });
  } finally {
    await pg`DELETE FROM apps WHERE id IN ${pg([id, of.id])}`;
  }
});

dbTest('a 63-character slug is accepted and names a template the build accepts; a longer or dash-ended one is refused', async () => {
  const slug = `${uniq()}-`.padEnd(63, 'x');
  const a = await call('POST', '/', { slug, port: 80 });
  expect(a.status).toBe(201);
  const name = releaseTemplateName({ id: a.body.id, slug }, 1_000_000);
  expect(name.length).toBeLessThanOrEqual(64);
  expect(name).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
  for (const bad of [slug + 'x', 'ends-', '-starts', 'Upper']) {
    const r = await call('POST', '/', { slug: bad, port: 80 });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('slug');
  }
});

dbTest('a blank branch deploys the default branch only, and a deleted branch or a tag never deploys', () => {
  const push = (ref: string, extra = {}) => ({ ref, repository: { default_branch: 'trunk' }, ...extra });
  expect(pushTarget(push('refs/heads/trunk'), undefined)).toEqual({ branch: 'trunk' });
  expect(pushTarget(push('refs/heads/feature'), undefined).ignored).toBe('branch feature');
  expect(pushTarget(push('refs/heads/feature'), 'feature')).toEqual({ branch: 'feature' });
  expect(pushTarget(push('refs/heads/trunk', { deleted: true }), undefined).ignored).toContain('deleted');
  expect(pushTarget(push('refs/tags/v1'), undefined).ignored).toBe('ref refs/tags/v1');
});

dbTest('GET /deployments lists every app\'s releases newest first, and no other organization\'s', async () => {
  const other = await makeOrg(pg);
  const release = (appId: string, orgId: string, seq: number, ago: number) => pg`
    INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, created_at)
    VALUES (${`dpl_${appId}_${seq}`}, ${appId}, ${orgId}, ${seq}, ${pg.json({ kind: 'image', image: 'x:1' })}, 'live', now() - make_interval(secs => ${ago}))`;
  try {
    const a = (await call('POST', '/', { slug: uniq(), port: 80 })).body, b = (await call('POST', '/', { slug: uniq(), port: 80 })).body;
    const theirs = `app_other_${process.pid}`;
    await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${theirs}, ${other}, ${uniq()}, ${pg.json({ kind: 'image', image: 'x:1' })}, 80)`;
    await release(a.id, org, 1, 30); await release(b.id, org, 1, 20); await release(a.id, org, 2, 10); await release(theirs, other, 1, 5);
    const r = await call('GET', '/deployments');
    expect(r.status).toBe(200);
    expect(r.body.map((d: any) => [d.app.slug, d.seq])).toEqual([[a.slug, 2], [b.slug, 1], [a.slug, 1]]);
  } finally {
    await pg`DELETE FROM app_deployments WHERE org_id IN (${org}, ${other})`;
    await pg`DELETE FROM apps WHERE org_id = ${other}`;
    await cleanupOrg(pg, other);
  }
});
