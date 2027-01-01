// POST /v1/volumes, PUT /v1/volumes/{v} and POST /v1/volumes/s3-credentials on an eu-west control plane,
// for an org whose default template lives in us-east (flags.volumes_follow_placement, real Postgres).
// With the org following placement, a region-less create goes to us-east with the caller's own
// credential, after its name is checked here and in the volume directory; an open or a scoped credential
// of a volume the directory holds in us-east is answered there. A temporary volume, an in-process call,
// a request that already hopped and an org without the setting are made here, as before.
import { afterAll, beforeAll, beforeEach, expect, mock } from 'bun:test';
import { ulid } from 'ulid';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

type Seen = { method: string; path: string; authorization: string | null; hop: string | null; body: string };
const seen: Seen[] = [];
const VOL = `vol_${ulid()}`;
const usEast = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  const url = new URL(req.url);
  const body = await req.text();
  seen.push({ method: req.method, path: url.pathname, authorization: req.headers.get('authorization'), hop: req.headers.get('x-pt-proxied'), body });
  if (url.pathname === '/v1/volumes/s3-credentials') return Response.json({ access_key_id: 'PTV2fixture', endpoint: `${url.origin}/v1/s3` });
  return Response.json({ id: VOL, name: JSON.parse(body || '{}').name ?? url.pathname.split('/')[3], region: 'us-east' }, { status: 201 });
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
const { volumesRoute } = await import('./volumes');

const pg = intPg(2);
let org = '', tpl = '';
const TEMPLATE = `pt-place-${process.pid}`;
let inProcess = false;
const app = new Hono<{ Variables: { auth: any; inProcessCaller?: boolean } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org, apiKeyId: 'key_placement', userId: null, scopes: null });
  if (inProcess) c.set('inProcessCaller', true);
  await next();
});
app.route('/v1/volumes', volumesRoute);
const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) => app.request(new Request(`https://eu.example${path}`, {
  method, body: JSON.stringify(body), headers: { authorization: 'Bearer caller-own', 'content-type': 'application/json', ...headers },
}));
const follows = (on: boolean | undefined) => __setConfigValueForTest('limits.org_overrides', {
  [org]: { defaultTemplate: TEMPLATE, regions: ['us-east'], ...(on === undefined ? {} : { volumesFollowPlacement: on }) },
});
const forwarded = (r: Response) => r.headers.get('x-pt-served-by') === usEast.url.origin;
const localRows = async (name: string) => (await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${org} AND lower(name) = lower(${name})`)[0].n;

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg);
  tpl = await makeTemplate(pg, { state: 'ready', region: 'us-east' });
  await pg`UPDATE templates SET name = ${TEMPLATE}, org_id = ${org} WHERE id = ${tpl}`;
  await pg`INSERT INTO volume_directory (volume_id, org_id, name, region, created_at) VALUES (${VOL}, ${org}, 'held-in-us', 'us-east', now())`;
});
beforeEach(() => { seen.length = 0; inProcess = false; follows(true); });
afterAll(async () => {
  usEast.stop(true);
  __setConfigValueForTest('limits.org_overrides', {});
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volumes WHERE org_id = ${org}`;
  await pg`DELETE FROM volume_directory WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('a region-less create goes to the default template\'s region, with the caller\'s own credential and body', async () => {
  const body = { name: 'made-in-us', type: 'block' };
  const r = await send('POST', '/v1/volumes', body);
  expect(r.status).toBe(201);
  expect(forwarded(r)).toBe(true);
  expect(((await r.json()) as any).region).toBe('us-east');
  expect(seen).toEqual([{ method: 'POST', path: '/v1/volumes', authorization: 'Bearer caller-own', hop: '1', body: JSON.stringify(body) }]);
  expect(await localRows('made-in-us')).toBe(0);
});

dbTest('made here, as before: a temporary volume, an in-process call, a forwarded call, an org that does not follow placement', async () => {
  const cases: Array<[string, () => void, Record<string, unknown>, Record<string, string>?]> = [
    ['temporary', () => {}, { temporary: true, type: 'block' }],
    ['in-process', () => { inProcess = true; }, { name: 'made-in-process', type: 'block' }],
    ['hopped', () => {}, { name: 'made-after-hop', type: 'block' }, { 'x-pt-proxied': '1' }],
    ['override false', () => follows(false), { name: 'made-flag-off', type: 'block' }],
    ['no setting (flag off)', () => follows(undefined), { name: 'made-no-setting', type: 'block' }],
  ];
  for (const [what, arrange, body, headers] of cases) {
    seen.length = 0; inProcess = false; follows(true);
    arrange();
    const r = await send('POST', '/v1/volumes', body, headers);
    expect([what, forwarded(r), seen.length]).toEqual([what, false, 0]);
  }
});

dbTest('the agents provisioner\'s in-process volume call (no credential of its own) is made here, never sent', async () => {
  const { inProcessPlatform } = await import('../agents/provisioner');
  const r = await inProcessPlatform.volumes({ role: 'org', orgId: org, apiKeyId: null, userId: 'usr_agent', scopes: null } as any,
    'POST', '/', { name: 'agent-state-placement', type: 'block' });
  expect(r.body?.region ?? null).not.toBe('us-east');
  expect(seen).toHaveLength(0);
});

dbTest('a name taken here, or in the directory, is refused before anything is sent', async () => {
  await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver) VALUES (${`vol_${ulid()}`}, ${org}, 'taken-here', 1, 'available', 'vol', 'vold')`;
  const here = await send('POST', '/v1/volumes', { name: 'Taken-Here', type: 'block' });
  expect(here.status).toBe(409);
  expect(((await here.json()) as any).code).toBe('volume_exists');
  const r = await send('POST', '/v1/volumes', { name: 'held-in-us', type: 'block' });
  expect(r.status).toBe(409);
  expect(await r.json()).toMatchObject({ code: 'volume_exists', region: 'us-east' });
  expect(seen).toHaveLength(0);
});

dbTest('PUT: an open of a name us-east holds, and a new name, are sent there as PUT; off, the open is 409', async () => {
  const open = await send('PUT', '/v1/volumes/held-in-us', {});
  expect(forwarded(open)).toBe(true);
  const made = await send('PUT', '/v1/volumes/new-by-put', { type: 'block' });
  expect(forwarded(made)).toBe(true);
  expect(seen.map((s) => [s.method, s.path, s.authorization])).toEqual([
    ['PUT', '/v1/volumes/held-in-us', 'Bearer caller-own'],
    ['PUT', '/v1/volumes/new-by-put', 'Bearer caller-own'],
  ]);
  expect(await localRows('new-by-put')).toBe(0);
  follows(false);
  seen.length = 0;
  const off = await send('PUT', '/v1/volumes/held-in-us', {});
  expect(off.status).toBe(409);
  expect(((await off.json()) as any).code).toBe('volume_in_other_region');
  expect(seen).toHaveLength(0);
});

dbTest('a scoped S3 credential for a volume us-east holds is minted there; off, 409', async () => {
  const r = await send('POST', '/v1/volumes/s3-credentials', { volume: VOL, access: 'read' });
  expect(forwarded(r)).toBe(true);
  expect(seen.map((s) => [s.method, s.path, JSON.parse(s.body).volume])).toEqual([['POST', '/v1/volumes/s3-credentials', VOL]]);
  follows(false);
  seen.length = 0;
  const off = await send('POST', '/v1/volumes/s3-credentials', { volume: VOL, access: 'read' });
  expect(off.status).toBe(409);
  expect(seen).toHaveLength(0);
});
