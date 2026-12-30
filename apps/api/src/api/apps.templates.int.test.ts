// Templates in the API (apps/templates.ts has what a file may say).
// Run: bun test src/api/apps.templates.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { flushAudit } from '../audit';
import { decrypt } from '../secrets';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from '../apps/testRig';
import { appTemplates, parseTemplate, templateView } from '../apps/templates';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
beforeAll(async () => { if (DB_READY) await rig.up(); });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

dbTest('are listed for an organization that has Apps, and for no other', async () => {
  // Not read as the id of an app.
  expect(await rig.call('GET', '/templates')).toMatchObject({ status: 200, body: { templates: appTemplates().map(templateView) } });
  const { K, resetConfig, setConfig } = await import('../config');
  await resetConfig(K.APPS_ENABLED, 'templates-test');
  expect((await rig.call('GET', '/templates')).status).toBe(404);
  await setConfig(K.APPS_ENABLED, true, 'templates-test');
});

// Beside the real ones, one that uses every kind of variable.
const SHOP = parseTemplate('test-shop', `name = "Shop"
about = "Sells things"
docs = "https://example.com"
image = "shop:1.2.3"
port = 3000
health_path = "/healthz"
cpu = 2
ram = 1024
sleep = 20
access = "password"
[env]
LOG_LEVEL = "info"
DATABASE_URL = { ask = "The address of a database" }
SESSION_KEY = { generate = "hex32" }
BASE_URL = { url = true }
`);
const withShop = async (work: () => Promise<void>) => { appTemplates().push(SHOP); try { await work(); } finally { appTemplates().splice(appTemplates().indexOf(SHOP), 1); } };
const deploy = (id: string, body: object) => rig.call('POST', `/templates/${id}/deploy`, body);
const mine = async () => Number((await pg`SELECT count(*)::int AS n FROM apps WHERE org_id = ${rig.org}`)[0]!.n);

dbTest('every template there is deploys as it is, with an answer to what it asks for', async () => {
  for (const t of appTemplates()) {
    const r = await deploy(t.id, { slug: rig.slug(), env: Object.fromEntries(templateView(t).asks.map((a) => [a.key, 'https://example.com'])) });
    expect([t.id, r.status, r.body.name, r.body.access_mode]).toEqual([t.id, 201, t.name, t.access]);
    expect([t.id, (await rig.ended(r.body.deployment.id)).status]).toEqual([t.id, 'live']);
    await rig.call('DELETE', `/${r.body.id}`); await rig.settled(r.body.id, 30_000);
  }
});

dbTest('makes an ordinary app: what the template says, the answers as secrets, and what was made up told once', () => withShop(async () => {
  const slug = rig.slug(), db = 'postgres://me:hunter22@db.example.com/shop';
  const r = await deploy('test-shop', { slug, env: { DATABASE_URL: db } });
  expect(r.status).toBe(201);
  expect(r.body).toMatchObject({ slug, name: 'Shop', port: 3000, healthPath: '/healthz', cpu: 2, ramMb: 1024, sleep_after_minutes: 20, access_mode: 'password', source: { kind: 'image', image: 'shop:1.2.3' } });
  expect((await rig.ended(r.body.deployment.id)).status).toBe('live');
  const { generated } = r.body;
  expect(generated).toEqual({ env: { SESSION_KEY: expect.stringMatching(/^[0-9a-f]{64}$/) }, access_secret: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(JSON.stringify(r.body)).not.toContain('hunter22');

  const [row] = await pg`SELECT runtime_env AS env, access_secret_enc AS secret FROM apps WHERE id = ${r.body.id}`;
  expect(row!.env).toMatchObject({ LOG_LEVEL: { value: 'info' }, BASE_URL: { value: r.body.url.replace(/\/$/, '') } });
  expect([decrypt(row!.env.DATABASE_URL.secret), decrypt(row!.env.SESSION_KEY.secret), decrypt(row!.secret)]).toEqual([db, generated.env.SESSION_KEY, generated.access_secret]);
  const seen = await rig.call('GET', `/${r.body.id}`);
  expect(seen.body).not.toHaveProperty('generated');
  for (const secret of ['hunter22', generated.env.SESSION_KEY, generated.access_secret]) expect(JSON.stringify(seen.body)).not.toContain(secret);
  await rig.call('DELETE', `/${r.body.id}`); await rig.settled(r.body.id, 30_000);
}));

dbTest('refuses what a create refuses, and an answer that is missing or not asked for, and makes nothing', () => withShop(async () => {
  const { K, setConfig } = await import('../config');
  const env = { DATABASE_URL: 'postgres://x' }, was = await mine();
  for (const [id, body, status, code] of [
    ['nothing', { slug: rig.slug() }, 404, 'template_not_found'],
    ['test-shop', { slug: rig.slug() }, 400, 'template_needs_env'],
    ['test-shop', { slug: rig.slug(), env: { ...env, LOG_LEVEL: 'debug' } }, 400, 'template_env_unknown'],
    ['test-shop', { slug: rig.slug(), env, image: 'other:1' }, 400, undefined],
    ['test-shop', { slug: 'a--b', env }, 400, undefined],
    ['test-shop', { env }, 400, undefined],
    ['test-shop', { slug: rig.slug(), env, access_secret: 'short' }, 400, undefined],
  ] as const) {
    const r = await deploy(id, body);
    expect([id, body, r.status, ...(code ? [r.body.code] : [])]).toEqual([id, body, status, ...(code ? [code] : [])]);
  }
  const a = await rig.call('POST', '/', { slug: rig.slug(), port: 80 });
  expect(await deploy('test-shop', { slug: a.body.slug, env })).toMatchObject({ status: 409, body: { code: 'slug_taken' } });
  await setConfig(K.ORG_OVERRIDES, { [rig.org]: { tier: 'enterprise', apps: 1 } }, 'templates-test');
  expect(await deploy('test-shop', { slug: rig.slug(), env })).toMatchObject({ status: 429, body: { code: 'org_app_quota_exceeded' } });
  await setConfig(K.ORG_OVERRIDES, { [rig.org]: { tier: 'enterprise', apps: 20 } }, 'templates-test');
  expect(await mine()).toBe(was + 1);
  await rig.call('DELETE', `/${a.body.id}`);
}));

dbTest('what was made is one row in the audit log, by a create and from a template, whether it went live or not; a refusal is none', () => withShop(async () => {
  const env = { DATABASE_URL: 'postgres://x' };
  const plain = (extra: object = {}) => ({ slug: rig.slug(), port: 3000, source: { kind: 'image', image: 'shop:1.2.3' }, ...extra });
  const rows = async () => { await flushAudit(); return (await pg`SELECT resource_id FROM audit_events WHERE org_id = ${rig.org} AND action = 'app.create' ORDER BY created_at, id`).map((r) => r.resource_id); };
  const had = await rows(), made: string[] = [];
  for (const [path, body] of [['/', plain], ['/templates/test-shop/deploy', () => ({ slug: rig.slug(), env })]] as const) {
    rig.builds.set('docker.io/library/shop:1.2.3', { fail: 'no such image' });
    const failed = await rig.call('POST', `${path}?wait_for_state=live`, body());
    expect([path, failed.status, failed.body.deployment?.status ?? failed.body]).toEqual([path, 502, 'failed']);
    rig.builds.delete('docker.io/library/shop:1.2.3');
    const live = await rig.call('POST', path, body());
    expect([path, live.status]).toEqual([path, 201]);
    expect((await rig.ended(live.body.deployment.id)).status).toBe('live');
    made.push(failed.body.id, live.body.id);
    expect((await rig.call('POST', path, { ...body(), slug: live.body.slug })).status).toBe(409);
    expect((await rig.call('POST', path, { ...body(), slug: 'a--b' })).status).toBe(400);
  }
  expect((await rows()).slice(had.length)).toEqual(made);
  for (const id of made) await rig.call('DELETE', `/${id}`);
}));
