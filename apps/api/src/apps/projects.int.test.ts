// Projects over the real routes and a real Postgres (apps/testRig.ts).
// Run: bun test src/apps/projects.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import { RESPONSES } from '../openapi/registry';
import { unlike } from '../openapi/unlike.fixture';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let other = '';

/** Every answer of a project's routes, and every good one of an app that says something of its project, is as openapi/registry.ts describes it. */
const asked = rig.call.bind(rig);
rig.call = async (method, path, body) => {
  const r = await asked(method, path, body), [a, b, c] = path.split('?')[0]!.split('/').filter(Boolean), ofProject = a === 'projects';
  const op = `${method} /v1/apps${ofProject ? `/projects${b ? '/{id}' : ''}${c ? `/${c}` : ''}` : `${a ? '/{id}' : ''}${b ? `/${b}` : ''}${c ? '/{d}' : ''}`}`, by = RESPONSES[op];
  if (by && (ofProject || (r.status < 300 && SAYS_PROJECT.includes(op)))) expect([op, r.status, by[r.status] ? unlike(by[r.status]!, r.body) : 'not described']).toEqual([op, r.status, []]);
  return r;
};
const SAYS_PROJECT = ['POST /v1/apps', 'PATCH /v1/apps/{id}', 'POST /v1/apps/{id}/rollback', 'GET /v1/apps/{id}/deployments/{d}'];

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  other = await makeOrg(pg);
});
afterAll(async () => { if (DB_READY) { await cleanupOrg(pg, other); await rig.down(); } await pg.end(); });

const make = (name: unknown) => rig.call('POST', '/projects', { name });
const names = async () => (await rig.call('GET', '/projects')).body.map((p: any) => p.name);

dbTest('a project is made, listed, renamed and deleted, under a name the organization has once', async () => {
  const shop = await make(' Shop ');
  expect([shop.status, shop.body]).toEqual([201, { id: expect.stringMatching(/^prj_/), name: 'Shop', runtime_env: {}, build_env: {}, apps: [], created_at: expect.any(String), created_by: null, updated_at: expect.any(String) }]);
  const blog = (await make('blog')).body;
  expect(await names()).toEqual(['blog', 'Shop']);
  expect((await rig.call('GET', `/projects/${shop.body.id}`)).body).toEqual(shop.body);

  expect(await make('SHOP')).toMatchObject({ status: 409, body: { code: 'project_name_taken' } });
  expect(await rig.call('PATCH', `/projects/${blog.id}`, { name: 'shop' })).toMatchObject({ status: 409, body: { code: 'project_name_taken' } });
  expect(await rig.call('PATCH', `/projects/${shop.body.id}`, { name: 'shop' })).toMatchObject({ status: 200, body: { id: shop.body.id, name: 'shop' } });
  for (const name of ['', '  ', 'x'.repeat(65), 'a\0b', 7, undefined]) expect([name, (await make(name)).status]).toEqual([name, 400]);
  expect((await rig.call('PATCH', `/projects/${blog.id}`, { nmae: 'x' })).status).toBe(400);

  for (const p of [shop.body, blog]) expect((await rig.call('DELETE', `/projects/${p.id}`)).body).toEqual({ id: p.id, deleted: true });
  expect(await names()).toEqual([]);
  for (const [method, body] of [['GET'], ['PATCH', { name: 'x' }], ['DELETE']] as const) {
    expect(await rig.call(method, `/projects/${shop.body.id}`, body)).toMatchObject({ status: 404, body: { code: 'project_not_found' } });
  }
});

const inProject = (id: string) => rig.call('GET', `/projects/${id}`).then((r) => r.body.apps.map((a: any) => a.slug));

dbTest('an app is made in a project or put in one, moved and taken out, and none of it makes a release', async () => {
  const [shop, blog] = [(await make('shop')).body, (await make('blog')).body];
  expect(shop.apps).toEqual([]);
  const a = await rig.create('web:1', 'one', { project_id: shop.id });
  expect((await rig.ended(a.d)).status).toBe('live');
  const b = (await rig.call('POST', '/', { slug: rig.slug(), port: 80, name: 'B' })).body;
  expect([(await rig.call('GET', `/${a.id}`)).body.project_id, b.project_id]).toEqual([shop.id, null]);

  expect(await rig.call('PATCH', `/${b.id}`, { project_id: shop.id })).toMatchObject({ status: 200, body: { project_id: shop.id, redeploy_queued: false } });
  const { slug } = (await rig.call('GET', `/${a.id}`)).body;
  expect(await inProject(shop.id)).toEqual([slug, b.slug].sort());
  const all = (await rig.call('GET', '/projects')).body;
  expect(all.map((p: any) => [p.name, p.apps.length])).toEqual([['blog', 0], ['shop', 2]]);
  expect(all[1].apps).toContainEqual({ id: b.id, slug: b.slug, name: 'B' });

  // An edit that does not name the project leaves the app in it.
  expect((await rig.call('PATCH', `/${b.id}`, { name: 'C' })).body.project_id).toBe(shop.id);
  expect(await rig.call('PATCH', `/${a.id}`, { project_id: blog.id })).toMatchObject({ status: 200, body: { project_id: blog.id, redeploy_queued: false } });
  expect([await inProject(shop.id), await inProject(blog.id)]).toEqual([[b.slug], [slug]]);
  expect((await rig.call('GET', `/${a.id}/deployments`)).body.length).toBe(1);

  // A project with apps is not deleted. Without them it is, and they are as they were.
  expect(await rig.call('DELETE', `/projects/${blog.id}`)).toMatchObject({ status: 409, body: { code: 'project_has_apps', apps: [slug] } });
  expect((await rig.call('PATCH', `/${a.id}`, { project_id: null })).body.project_id).toBeNull();
  expect((await rig.call('DELETE', `/projects/${blog.id}`)).status).toBe(200);
  expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ state: 'running', project_id: null });
  // A deleted app does not hold its project.
  await rig.call('DELETE', `/${b.id}`);
  expect(await inProject(shop.id)).toEqual([]);
  expect((await rig.call('DELETE', `/projects/${shop.id}`)).status).toBe(200);
  await rig.call('DELETE', `/${a.id}`);
  await rig.settled(a.id, 30_000);
});

dbTest('a project that is not there takes no app, and one refused is not made', async () => {
  await pg`INSERT INTO app_projects (id, org_id, name) VALUES (${`prj_${other}`}, ${other}, 'theirs')`;
  const a = (await rig.call('POST', '/', { slug: rig.slug(), port: 80 })).body;
  for (const project_id of [`prj_${other}`, 'prj_nope', 'a\0b']) {
    for (const source of [undefined, { kind: 'image', image: 'web:1' }]) {
      const slug = rig.slug();
      expect(await rig.call('POST', '/', { slug, port: 80, project_id, source })).toMatchObject({ status: 404, body: { code: 'project_not_found' } });
      expect((await pg`SELECT count(*)::int AS n FROM apps WHERE slug = ${slug}`)[0]!.n).toBe(0);
    }
    expect(await rig.call('PATCH', `/${a.id}`, { project_id, name: 'x' })).toMatchObject({ status: 404, body: { code: 'project_not_found' } });
  }
  expect((await rig.call('GET', `/${a.id}`)).body).toMatchObject({ project_id: null, name: null });
  await rig.call('DELETE', `/${a.id}`);
  await pg`DELETE FROM app_projects WHERE org_id = ${other}`;
});

dbTest('an app put in a project while that is deleted: one of the two is refused, every time', async () => {
  const a = (await rig.call('POST', '/', { slug: rig.slug(), port: 80 })).body;
  for (let i = 0; i < 20; i++) {
    const p = (await make(`race ${i}`)).body;
    const [put, gone] = await Promise.all([rig.call('PATCH', `/${a.id}`, { project_id: p.id }), rig.call('DELETE', `/projects/${p.id}`)]);
    expect([[200, 409], [404, 200]]).toContainEqual([put.status, gone.status]);
    if (put.status === 200) await rig.call('PATCH', `/${a.id}`, { project_id: null });
    if (gone.status === 409) await rig.call('DELETE', `/projects/${p.id}`);
  }
  await rig.call('DELETE', `/${a.id}`);
});

dbTest("another organization's project is not there, and its name is free", async () => {
  await pg`INSERT INTO app_projects (id, org_id, name) VALUES (${`prj_${other}`}, ${other}, 'theirs')`;
  for (const [method, body] of [['GET'], ['PATCH', { name: 'x' }], ['DELETE']] as const) {
    expect((await rig.call(method, `/projects/prj_${other}`, body)).status).toBe(404);
  }
  expect(await names()).toEqual([]);
  const mine = await make('theirs');
  expect(mine.status).toBe(201);
  expect((await pg`SELECT name FROM app_projects WHERE org_id = ${other}`)[0]!.name).toBe('theirs');
  await rig.call('DELETE', `/projects/${mine.body.id}`);
  await pg`DELETE FROM app_projects WHERE org_id = ${other}`;
});

dbTest('an organization has at most 50, also when the last two are made at once', async () => {
  await pg`INSERT INTO app_projects (id, org_id, name) SELECT 'prj_' || ${rig.org} || g, ${rig.org}, 'p' || g FROM generate_series(1, 49) g`;
  const two = await Promise.all([make('a'), make('b')]);
  expect(two.map((r) => r.status).sort()).toEqual([201, 429]);
  expect(two.find((r) => r.status === 429)!.body.code).toBe('project_limit_exceeded');
  await pg`DELETE FROM app_projects WHERE org_id = ${rig.org}`;
});

dbTest('an organization without apps has no projects either', async () => {
  const { appProjectsRoute } = await import('../api/appProjects');
  const api = new Hono<{ Variables: { auth: any } }>();
  api.use('*', async (c, next) => { c.set('auth', { orgId: other, role: 'org' }); await next(); });
  api.route('/', appProjectsRoute);
  expect((await api.request('/')).status).toBe(404);
});
