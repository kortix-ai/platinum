// /v1/volumes/vol_… on a multi-region deployment (flags.volumes_follow_placement). A volume's row lives
// in one region; the global volume directory (vol/directory.ts) names which. A call by id that reached a
// control plane holding no row of it answered 409 volume_in_other_region, so an org whose volumes are
// made where its sandboxes land (us-east) could not use them through api.platinum.dev (eu-west). The
// router reads the directory row and forwards the caller's own request to the volume's region.
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

let directoryRows: Array<{ region: string | null; here: boolean | string }> = [];
let dbReads = 0;
mock.module('./db/client', () => ({ db: { execute: async () => { dbReads++; return directoryRows; } }, sql: {}, url: '' }));
const realRegions = await import('./regions');
let multiRegion = true;
const origins: Record<string, string> = {};
mock.module('./regions', () => ({
  ...realRegions,
  myDatacenters: () => multiRegion ? ['eu-west'] : null,
  apiOriginForRegion: (region: string) => origins[region] ?? 'http://127.0.0.1:9',
}));
const { volumeRegionRouter, forwardCreateToRegion, PROXY_HEADER, __resetProxyDecisionCacheForTests } = await import('./crossRegionProxy');
const { __setConfigValueForTest } = await import('./config');
const { internalRequest } = await import('./internalRequest');

const VOL = 'vol_' + '01JEAST'.padEnd(26, '0');
const OTHER = 'vol_' + '01JWEST'.padEnd(26, '0');
type Call = { method: string; path: string; authorization: string | null; hop: string | null; body: string; length?: string | null; chunked?: boolean };
const calls: Call[] = [];

/** The us-east control plane: it answers every call as the volume's owner would. */
const east = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  const url = new URL(req.url);
  const body = await req.text();
  calls.push({ method: req.method, path: url.pathname + url.search, authorization: req.headers.get('authorization'), hop: req.headers.get(PROXY_HEADER), body,
    length: req.headers.get('content-length'), chunked: /chunked/i.test(req.headers.get('transfer-encoding') ?? '') });
  if (url.pathname.endsWith('/files/content') && req.method === 'GET') return new Response('0123456789', { headers: { 'content-type': 'application/octet-stream', 'content-length': '10' } });
  if (url.pathname === '/v1/volumes' && req.method === 'POST') return Response.json({ id: VOL, name: 'made', region: 'us-east' }, { status: 201 });
  if (url.pathname.startsWith('/v1/volumes/') && req.method === 'PUT' && !url.pathname.includes('/files')) return Response.json({ id: VOL, name: url.pathname.split('/')[3], region: 'us-east' }, { status: 201 });
  return Response.json({ servedBy: 'us-east', method: req.method, path: url.pathname, body });
} });
origins['us-east'] = east.url.origin;
afterAll(() => { east.stop(true); });

const ORG = 'org_follows';
let auth: Record<string, unknown> = { role: 'member', orgId: ORG, userId: 'usr_1', sessionId: 'ses_1' };
beforeEach(() => {
  calls.length = 0; directoryRows = []; dbReads = 0; multiRegion = true;
  auth = { role: 'member', orgId: ORG, userId: 'usr_1', sessionId: 'ses_1' };
  __setConfigValueForTest('flags.volumes_follow_placement', true);
  __setConfigValueForTest('limits.org_overrides', {});
  __resetProxyDecisionCacheForTests();
});
afterEach(() => {
  __setConfigValueForTest('flags.volumes_follow_placement', false);
  __setConfigValueForTest('limits.org_overrides', {});
});

// Mounted as server.ts mounts it, behind an auth step; the handlers behind it stand in for
// volumesRoute and answer as this region would for a volume it does not hold.
const app = new Hono();
app.use('*', async (c: any, next) => { c.set('auth', auth); await next(); });
app.use('/v1/volumes/:id/*', volumeRegionRouter);
const local = (c: any) => c.json({ servedBy: 'local', path: new URL(c.req.url).pathname, code: 'volume_in_other_region' }, 409);
app.post('/v1/volumes', (c: any) => forwardCreateToRegion(c, east.url.origin, 'us-east'));
app.put('/v1/volumes/:id', (c: any) => (new URL(c.req.url).searchParams.get('forward') ? forwardCreateToRegion(c, east.url.origin, 'us-east') : local(c)));
app.all('/v1/volumes', local);
app.all('/v1/volumes/:id', local);
app.all('/v1/volumes/:id/*', local);

const call = (path: string, { method = 'GET', body, headers = {}, raw }: { method?: string; body?: string; headers?: Record<string, string>; raw?: Request } = {}) =>
  app.request(raw ?? new Request(`https://eu.example/v1/volumes${path}`, {
    method, body,
    headers: { authorization: 'Bearer fixture-owner', ...(body ? { 'content-type': 'application/octet-stream', 'content-length': String(body.length) } : {}), ...headers },
  }));
const servedBy = async (res: Response) => ((await res.json()) as any).servedBy;

test('a volume the directory places in us-east is forwarded there with the caller\'s own credential, body and path', async () => {
  directoryRows = [{ region: 'us-east', here: false }];
  const body = 'hello from eu-west';
  const res = await call(`/${VOL}/files/content?path=%2Fa.txt`, { method: 'PUT', body });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ servedBy: 'us-east', method: 'PUT', path: `/v1/volumes/${VOL}/files/content`, body });
  expect(res.headers.get('x-pt-served-by')).toBe(east.url.origin);
  // The caller's Content-Length goes with the body (a volume's files API reads it), never a chunked stream.
  expect(calls).toEqual([{ method: 'PUT', path: `/v1/volumes/${VOL}/files/content?path=%2Fa.txt`, authorization: 'Bearer fixture-owner', hop: '1', body, length: String(body.length), chunked: false }]);
  expect(dbReads).toBe(1);

  // The bare id (GET, DELETE: `/:id/*` matches it too) goes there as well, from memory: no second read.
  calls.length = 0;
  expect(await servedBy(await call(`/${VOL}`))).toBe('us-east');
  expect(await servedBy(await call(`/${VOL}`, { method: 'DELETE' }))).toBe('us-east');
  expect(calls.map((c) => [c.method, c.path])).toEqual([['GET', `/v1/volumes/${VOL}`], ['DELETE', `/v1/volumes/${VOL}`]]);
  expect(dbReads).toBe(1);
});

test('a streamed upload keeps the caller\'s Content-Length on the hop, not a chunked body', async () => {
  directoryRows = [{ region: 'us-east', here: false }];
  const bytes = new TextEncoder().encode('x'.repeat(70_000));
  const stream = new ReadableStream<Uint8Array>({ start(ctl) { ctl.enqueue(bytes.slice(0, 30_000)); ctl.enqueue(bytes.slice(30_000)); ctl.close(); } });
  const raw = new Request(`https://eu.example/v1/volumes/${VOL}/files/content?path=%2Fbig.bin`, {
    method: 'PUT', body: stream, duplex: 'half',
    headers: { authorization: 'Bearer fixture-owner', 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) },
  } as RequestInit);
  const res = await call('', { raw });
  expect(res.status).toBe(200);
  expect(calls.map((c) => [c.method, c.length, c.chunked, c.body.length])).toEqual([['PUT', String(bytes.length), false, bytes.length]]);
});

test('a download keeps the owner\'s Content-Length', async () => {
  directoryRows = [{ region: 'us-east', here: false }];
  const res = await call(`/${VOL}/files/content?path=%2Fa.txt`);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-length')).toBe('10');
  expect(await res.text()).toBe('0123456789');
});

test('a local volume is remembered as local (one read); a volume neither here nor in the directory is read again', async () => {
  directoryRows = [{ region: null, here: true }];          // a temporary volume of this region: never in the directory
  for (let i = 0; i < 3; i++) expect(await servedBy(await call(`/${VOL}/heartbeat`, { method: 'POST' }))).toBe('local');
  expect(dbReads).toBe(1);
  directoryRows = [{ region: null, here: false }];         // made a moment ago elsewhere, or no such volume
  for (let i = 0; i < 2; i++) expect(await servedBy(await call(`/${OTHER}`))).toBe('local');
  expect(dbReads).toBe(3);
  expect(calls).toHaveLength(0);
});

test('a volume this region holds, one the directory does not name, or one it places here: served here', async () => {
  for (const rows of [[{ region: 'us-east', here: true }], [{ region: 'us-east', here: 't' }], [], [{ region: 'eu-west', here: false }]]) {
    __resetProxyDecisionCacheForTests();
    directoryRows = rows as any;
    const res = await call(`/${VOL}/commits`);
    expect(res.status).toBe(409);
    expect(await servedBy(res)).toBe('local');
  }
  expect(calls).toHaveLength(0);
});

test('a region the directory names in its datacenter form is normalized to the public region', async () => {
  // A datacenter of eu-west (DEFAULT_REGIONS) is served here; us-east's own datacenter goes to us-east.
  directoryRows = [{ region: 'nl-ams', here: false }];
  expect(await servedBy(await call(`/${VOL}`))).toBe('local');
  __resetProxyDecisionCacheForTests();
  directoryRows = [{ region: 'us-east', here: false }];
  expect(await servedBy(await call(`/${OTHER}`))).toBe('us-east');
});

test('flag off: today\'s answer (409 volume_in_other_region from here), with no read', async () => {
  __setConfigValueForTest('flags.volumes_follow_placement', false);
  directoryRows = [{ region: 'us-east', here: false }];
  const res = await call(`/${VOL}`);
  expect(res.status).toBe(409);
  expect(await servedBy(res)).toBe('local');
  expect(calls).toHaveLength(0);
  expect(dbReads).toBe(0);
});

test('the org\'s own volumesFollowPlacement wins over the flag either way', async () => {
  directoryRows = [{ region: 'us-east', here: false }];
  __setConfigValueForTest('limits.org_overrides', { [ORG]: { volumesFollowPlacement: false } });
  expect(await servedBy(await call(`/${VOL}`))).toBe('local');
  __setConfigValueForTest('flags.volumes_follow_placement', false);
  __setConfigValueForTest('limits.org_overrides', { [ORG]: { volumesFollowPlacement: true } });
  expect(await servedBy(await call(`/${VOL}`))).toBe('us-east');
});

test('never forwarded: a request that already hopped, an in-process request, a bare admin token, a name', async () => {
  directoryRows = [{ region: 'us-east', here: false }];
  // The loop guard.
  expect(await servedBy(await call(`/${VOL}`, { headers: { [PROXY_HEADER]: '1' } }))).toBe('local');
  // The volume S3 API sends its files-API calls through the app as the key, with no credential to forward.
  const internal = internalRequest(`/v1/volumes/${VOL}/files/stat?path=%2Fa`, { method: 'GET' }, auth as any);
  expect(await servedBy(await call('', { raw: internal }))).toBe('local');
  // A bare ADMIN_TOKEN has no org of its own.
  auth = { role: 'admin', orgId: ORG };
  expect(await servedBy(await call(`/${VOL}`))).toBe('local');
  auth = { role: 'member', orgId: ORG, userId: 'usr_1', sessionId: 'ses_1' };
  // A name keeps today's answer, and so does anything that is not a whole volume id.
  for (const ref of ['my-volume', 'vol_short', `${VOL}x`]) expect(await servedBy(await call(`/${ref}/files`))).toBe('local');
  expect(calls).toHaveLength(0);
  expect(dbReads).toBe(0);
});

test('a single-region deployment routes nothing: no read, no peer', async () => {
  multiRegion = false;
  directoryRows = [{ region: 'us-east', here: false }];
  expect(await servedBy(await call(`/${VOL}`))).toBe('local');
  expect(calls).toHaveLength(0);
  expect(dbReads).toBe(0);
});

test('a volume made in another region through here is routed from its create\'s own answer, before the directory has it', async () => {
  const res = await call('', { method: 'POST', body: '{"name":"made"}' });
  expect(res.status).toBe(201);
  expect(((await res.json()) as any).id).toBe(VOL);
  expect(calls.map((c) => [c.method, c.path, c.authorization])).toEqual([['POST', '/v1/volumes', 'Bearer fixture-owner']]);
  calls.length = 0;
  // The directory here has no row yet (directoryRows is empty): the create's answer routes the next call.
  expect(await servedBy(await call(`/${VOL}/files`))).toBe('us-east');
  expect(dbReads).toBe(0);
  // Another org's call about the same id learns nothing from it.
  auth = { role: 'member', orgId: 'org_other', userId: 'usr_2', sessionId: 'ses_2' };
  expect(await servedBy(await call(`/${VOL}/files`))).toBe('local');
});

test('flag off: a forwarded create\'s answer teaches the router nothing', async () => {
  __setConfigValueForTest('flags.volumes_follow_placement', false);
  expect((await call('', { method: 'POST', body: '{"name":"made","region":"us-east"}' })).status).toBe(201);
  __setConfigValueForTest('flags.volumes_follow_placement', true);
  calls.length = 0;
  // Nothing remembered: with no directory row here the call stays here.
  expect(await servedBy(await call(`/${VOL}/files`))).toBe('local');
  expect(calls).toHaveLength(0);
  expect(dbReads).toBe(1);
});

test('a PUT open forwarded to the volume\'s region is sent as a PUT, its body as the caller sent it', async () => {
  const res = await call('/shared-name?forward=1', { method: 'PUT', body: '{"type":"block"}' });
  expect(res.status).toBe(201);
  expect(calls.map((c) => [c.method, c.path, c.body, c.hop])).toEqual([['PUT', '/v1/volumes/shared-name?forward=1', '{"type":"block"}', '1']]);
});
