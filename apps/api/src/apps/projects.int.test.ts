// Projects over the real routes and a real Postgres (apps/testRig.ts).
// Run: bun test src/apps/projects.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import { cleanupOrg, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let other = '';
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
  expect([shop.status, shop.body]).toEqual([201, { id: expect.stringMatching(/^prj_/), name: 'Shop', created_at: expect.any(String), created_by: null, updated_at: expect.any(String) }]);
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

dbTest('no app can be put in one yet, and is told so', async () => {
  const p = (await make('later')).body, slug = rig.slug();
  expect(await rig.call('POST', '/', { slug, port: 80, project_id: p.id })).toMatchObject({ status: 400, body: { issues: [{ path: ['project_id'], message: expect.stringContaining('not available yet') }] } });
  const app = (await rig.call('POST', '/', { slug, port: 80, project_id: null })).body;
  expect((await rig.call('PATCH', `/${app.id}`, { project_id: p.id })).status).toBe(400);
  expect((await pg`SELECT project_id FROM apps WHERE id = ${app.id}`)[0]!.project_id).toBeNull();
  await rig.call('DELETE', `/projects/${p.id}`);
});

dbTest('a project that a newer control plane put an app in is not deleted', async () => {
  const p = (await make('held')).body, slug = rig.slug();
  const app = (await rig.call('POST', '/', { slug, port: 80 })).body;
  await pg`UPDATE apps SET project_id = ${p.id} WHERE id = ${app.id}`;
  expect(await rig.call('DELETE', `/projects/${p.id}`)).toMatchObject({ status: 409, body: { code: 'project_has_apps', apps: [slug] } });
  expect(await names()).toEqual(['held']);
  // A deleted app does not hold its project.
  await rig.call('DELETE', `/${app.id}`);
  expect((await rig.call('DELETE', `/projects/${p.id}`)).status).toBe(200);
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
