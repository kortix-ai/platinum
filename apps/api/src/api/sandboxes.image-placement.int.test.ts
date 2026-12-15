// POST /v1/sandboxes with an image and no region on an eu-west control plane, for an org whose default
// template lives in us-east (flags.image_creates_follow_placement; imageCreateRegion.ts). Real router,
// real Postgres. With the org following placement the create goes to us-east whole, with the caller's own
// credential, before any image build here; without it, or for a body that names a region or mounts a
// volume, an in-process create, or a request that already hopped, it is made here as before.
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';

type Seen = { method: string; path: string; authorization: string | null; hop: string | null; body: string };
const seen: Seen[] = [];
const usEast = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  const url = new URL(req.url);
  const body = await req.text();
  seen.push({ method: req.method, path: url.pathname, authorization: req.headers.get('authorization'), hop: req.headers.get('x-pt-proxied'), body });
  return Response.json({ id: 'sbx_01JIMAGEPLACEMENTFIXTURE', state: 'running', region: 'us-east', api_url: url.origin }, { status: 201 });
} });

const realRegions = await import('../regions');
mock.module('../regions', () => ({
  ...realRegions,
  myDatacenters: () => ['eu-west'],
  apiOriginForRegion: (r: string) => (r === 'us-east' ? usEast.url.origin : 'http://127.0.0.1:9'),
}));
const { Hono } = await import('hono');
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { makeOrg, makeTemplate, cleanupOrg } = await import('../test/factories');
const { loadConfig, __setConfigValueForTest } = await import('../config');
const { PROXY_HEADER } = await import('../crossRegionProxy');
const { sandboxesRoute } = await import('./sandboxes');

const pg = intPg(2);
let org = '', tpl = '';
let scopes: string[] | null = null;
const TEMPLATE = `img-place-${process.pid}`;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_image_placement', userId: null, scopes });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const IMAGE = { image: { base_image: 'ubuntu:24.04' } };
const create = (body: unknown, headers: Record<string, string> = {}, env?: Record<string, unknown>) => app.request(new Request('https://eu.example/v1/sandboxes', {
  method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer caller-own', 'content-type': 'application/json', ...headers },
}), undefined, env);
const follows = (on: boolean | undefined) => __setConfigValueForTest('limits.org_overrides', {
  [org]: { defaultTemplate: TEMPLATE, regions: ['us-east'], ...(on === undefined ? {} : { imageCreatesFollowPlacement: on }) },
});
const forwarded = (r: Response) => r.headers.get('x-pt-served-by') === usEast.url.origin;
const inlineRowsHere = async () => (await pg`SELECT count(*)::int AS n FROM templates WHERE org_id = ${org} AND name LIKE 'inline-%'`)[0].n;

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg);
  tpl = await makeTemplate(pg, { state: 'ready', hostId: null, region: 'us-east' });
  await pg`UPDATE templates SET name = ${TEMPLATE}, org_id = ${org} WHERE id = ${tpl}`;
});
beforeEach(() => { seen.length = 0; scopes = null; follows(true); __setConfigValueForTest('flags.image_creates_follow_placement', false); });
/** Made here: not forwarded, and not refused as a forward this control plane tried and could not make. */
const madeHere = async (r: Response) => {
  expect(forwarded(r)).toBe(false);
  const b = await r.json().catch(() => ({})) as any;
  expect(b.code).not.toBe('region_loop');
  expect(b.code).not.toBe('cross_region_in_process');
};
afterAll(async () => {
  usEast.stop(true);
  __setConfigValueForTest('limits.org_overrides', {});
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM host_commands WHERE template_id IN (SELECT id FROM templates WHERE org_id = ${org})`.catch(() => {});
  await pg`DELETE FROM templates WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest("an image create naming no region goes to the default template's region, whole, with the caller's own credential, before any build here", async () => {
  const body = { ...IMAGE, name: 'oci-tti', cpu: 1, ram_mb: 512 };
  const r = await create(body);
  expect(r.status).toBe(201);
  expect(forwarded(r)).toBe(true);
  expect(((await r.json()) as any).region).toBe('us-east');
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ method: 'POST', path: '/v1/sandboxes', authorization: 'Bearer caller-own', hop: '1' });
  expect(JSON.parse(seen[0].body)).toEqual(body);
  expect(await inlineRowsHere()).toBe(0);
});

dbTest('the flag turns it on for every org; the org\'s own false wins', async () => {
  follows(undefined);
  __setConfigValueForTest('flags.image_creates_follow_placement', true);
  expect(forwarded(await create(IMAGE))).toBe(true);
  follows(false);
  const r = await create(IMAGE);
  expect(forwarded(r)).toBe(false);
  expect(seen).toHaveLength(1);
});

dbTest('off (the default): made here, as before', async () => {
  follows(undefined);
  const r = await create(IMAGE);
  expect(forwarded(r)).toBe(false);
  expect(seen).toHaveLength(0);
});

dbTest('a create that names a region, or mounts a volume, is not moved by the org\'s placement', async () => {
  expect(forwarded(await create({ ...IMAGE, region: 'eu-west' }))).toBe(false);
  expect(forwarded(await create({ ...IMAGE, volumes: { '/data': { volume: 'held-here' } } }))).toBe(false);
  expect(seen).toHaveLength(0);
});

dbTest('a request that already hopped, or an in-process create, is made here', async () => {
  await madeHere(await create(IMAGE, { [PROXY_HEADER]: '1' }));
  const auth = { role: 'org', orgId: org, apiKeyId: null, userId: null, scopes: null };
  await madeHere(await create(IMAGE, {}, { __auth: auth }));
  expect(seen).toHaveLength(0);
});

dbTest('a create bound to this region\'s rows stays: a sandbox-scoped key\'s child, a create with an Idempotency-Key', async () => {
  await madeHere(await create(IMAGE, { 'idempotency-key': `img-place-${process.pid}-0001` }));
  scopes = ['sandbox:sbx_01JIMAGEPLACEMENTPARENT'];
  await madeHere(await create(IMAGE));
  expect(seen).toHaveLength(0);
});
