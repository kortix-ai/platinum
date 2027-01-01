// Two regional stores: EU has NO US sandbox row. Resolve the owner with a
// caller-authenticated read, then deliver the original mutation exactly once.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

let localRows: Array<{ host_region: string | null }> = [];
mock.module('./db/client', () => ({ db: { execute: async () => localRows }, sql: {}, url: '' }));
const realRegions = await import('./regions');
let origin = '';
mock.module('./regions', () => ({
  ...realRegions,
  myDatacenters: () => ['eu-west'],
  listRegions: () => [
    { key: 'eu-west', label: 'EU', datacenters: ['eu-west'] },
    { key: 'us-east', label: 'US', datacenters: ['us-east'] },
  ],
  apiOriginForRegion: () => origin,
}));
const { decideProxy, discoverSandboxProxy, forwardToRegion, PROXY_HEADER, __resetProxyDecisionCacheForTests } = await import('./crossRegionProxy');

const id = 'sbx_regional_fixture';
const calls: Array<{ method: string; path: string; authorization: string | null; cookie: string | null; hop: string | null; body: string }> = [];
let status = 200, region = 'us-east', responseId = id, delayMs = 0;
const peer = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  calls.push({ method: req.method, path: new URL(req.url).pathname, authorization: req.headers.get('authorization'),
    cookie: req.headers.get('cookie'), hop: req.headers.get(PROXY_HEADER), body: await req.text() });
  if (delayMs) await Bun.sleep(delayMs);
  if (status !== 200) return new Response(null, { status, headers: status === 302 ? { location: '/must-not-follow' } : {} });
  if (req.headers.get('authorization') !== 'Bearer fixture-owner' && req.headers.get('cookie') !== 'session=fixture-owner') {
    return Response.json({ code: 'sandbox_not_found' }, { status: 404 });
  }
  return Response.json(req.method === 'GET' ? { id: responseId, region, state: 'running' } : { stdout: 'executed once' });
} });
origin = peer.url.origin;
const priorFlag = process.env.PT_REGIONAL_API;
afterAll(() => { peer.stop(true); if (priorFlag === undefined) delete process.env.PT_REGIONAL_API; else process.env.PT_REGIONAL_API = priorFlag; });
beforeEach(() => {
  calls.length = 0; localRows = []; status = 200; region = 'us-east'; responseId = id; delayMs = 0;
  process.env.PT_REGIONAL_API = '1'; __resetProxyDecisionCacheForTests();
});
const request = (token = 'fixture-owner', method = 'POST') => new Request(`https://eu.example/v1/sandboxes/${id}/exec`, {
  method, headers: { authorization: `Bearer ${token}` }, body: method === 'POST' ? '{"cmd":["printf","kept"]}' : undefined,
});

test('missing local row discovers US, preserving the body for exactly one authenticated mutation', async () => {
  const app = new Hono();
  app.post(`/v1/sandboxes/${id}/exec`, async c => {
    const decision = await decideProxy(id, false, c.req.raw);
    expect(decision).toEqual({ kind: 'proxy', region: 'us-east', origin });
    if (decision.kind !== 'proxy') return c.text('no owner', 404);
    return forwardToRegion(c, decision.origin);
  });
  const response = await app.request(request());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ stdout: 'executed once' });
  expect(calls.map(c => [c.method, c.path, c.body])).toEqual([
    ['GET', `/v1/sandboxes/${id}`, ''],
    ['POST', `/v1/sandboxes/${id}/exec`, '{"cmd":["printf","kept"]}'],
  ]);
  expect(calls.every(c => c.authorization === 'Bearer fixture-owner' && c.hop === '1')).toBe(true);
});

// These requests carry no Content-Length, so a remembered owner is never used
// for them (the body could not be held for a re-check): every caller here runs
// its own discovery. How a REMEMBERED route keeps tenants apart is pinned in
// crossRegionProxy.remembered.test.ts.
test('a successful discovery never gives another tenant or revoked token an ownership verdict', async () => {
  expect((await decideProxy(id, false, request())).kind).toBe('proxy');
  expect(await decideProxy(id, false, request('different-tenant'))).toEqual({ kind: 'local' });
  expect(await decideProxy(id, false, request('revoked-fixture'))).toEqual({ kind: 'local' });
  expect(calls).toHaveLength(3);
  expect(calls.every(c => c.method === 'GET')).toBe(true);
});

test('cookie sessions discover without minting an admin credential', async () => {
  const r = new Request(`https://eu.example/v1/sandboxes/${id}`, { headers: { cookie: 'session=fixture-owner' } });
  expect((await decideProxy(id, false, r)).kind).toBe('proxy');
  expect(calls[0].authorization).toBeNull();
  expect(calls[0].cookie).toBe('session=fixture-owner');
});

test('local unplaced and hostless rows stay local and never ask peers', async () => {
  localRows = [{ host_region: null }];
  expect(await decideProxy(id, false, request())).toEqual({ kind: 'local' });
  expect(calls).toHaveLength(0);
});

test('second-hop misses, disabled routing and anonymous discovery never recurse', async () => {
  expect(await decideProxy(id, true, request())).toEqual({ kind: 'local' });
  delete process.env.PT_REGIONAL_API;
  expect(await decideProxy(id, false, request())).toEqual({ kind: 'local' });
  process.env.PT_REGIONAL_API = '1';
  const anonymous = new Request(`https://eu.example/v1/sandboxes/${id}`);
  expect(await decideProxy(id, false, anonymous)).toEqual({ kind: 'local' });
  const hopped = new Request(anonymous, { headers: { authorization: 'Bearer fixture-owner', [PROXY_HEADER]: '1' } });
  expect(await discoverSandboxProxy(id, hopped, [{ region, origin }])).toEqual({ kind: 'local' });
  expect(calls).toHaveLength(0);
});

test('peer 404/401/403 returns a local miss without disclosing remote identity', async () => {
  for (const code of [404, 401, 403]) {
    status = code;
    expect(await decideProxy(id, false, request())).toEqual({ kind: 'local' });
  }
});

test('peer outage and redirects fail closed; credentials never follow redirects', async () => {
  for (const code of [503, 302]) {
    status = code;
    expect(await decideProxy(id, false, request())).toEqual({ kind: 'unavailable' });
  }
  expect(calls).toHaveLength(2);
  expect(calls.every(c => c.path === `/v1/sandboxes/${id}`)).toBe(true);
});

test('a wrong sandbox or wrong regional response cannot select an owner', async () => {
  responseId = 'sbx_other';
  expect(await decideProxy(id, false, request())).toEqual({ kind: 'unavailable' });
  responseId = id; region = 'eu-west';
  expect(await decideProxy(id, false, request())).toEqual({ kind: 'unavailable' });
});

test('ambiguous ownership never dispatches a mutation', async () => {
  const result = await discoverSandboxProxy(id, request(), [{ region, origin }, { region, origin }]);
  expect(result).toEqual({ kind: 'ambiguous' });
  expect(calls.every(c => c.method === 'GET')).toBe(true);
});

test('peer deadline bounds discovery instead of hanging the original operation', async () => {
  delayMs = 100;
  expect(await discoverSandboxProxy(id, request(), [{ region, origin }], 20)).toEqual({ kind: 'unavailable' });
});
