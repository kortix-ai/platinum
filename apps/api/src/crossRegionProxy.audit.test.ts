// A mutation forwarded to the region that owns it is audited once, by the owner.
//
// The /v1/* audit safety net (audit.ts auditSafetyNet) writes `unaudited_mutation` for any
// mutating request no handler audited. When ownerRouter forwards a browser or sandbox call, the
// local handler never runs, while the owner region's handler (or its own net) writes the real row
// (browser.pause, sandbox.delete, ...). So the forwarding region must not add a second one. A call
// that never reached the owner (a refusal of our own, a forward that threw, a gateway 5xx between
// the regions) wrote nothing anywhere, and the net here must still record it.
//
// Mounted as server.ts mounts it: auth, auditSafetyNet on /v1/*, then the region routers.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const inserted: any[] = [];
const fakeDb: any = {
  execute: async () => [],   // no local row: every id lives in another region
  insert: () => ({ values: (v: any) => { inserted.push(...(Array.isArray(v) ? v : [v])); return Promise.resolve(); } }),
};
mock.module('./db/client', () => ({ db: fakeDb, sql: {}, url: '' }));
mock.module('./db/global', () => ({
  dbGlobal: fakeDb, sqlGlobal: {}, GLOBAL_DB_IS_SEPARATE: false,
  onGlobalDbRecovered: () => {}, globalDbBreaker: () => null, inGlobalHalf: async (t: any, f: any) => f(t),
}));

const BROWSER = 'brw_01JEASTAUDITFIXTURE';
const SANDBOX = 'sbx_01JEASTAUDITFIXTURE';
const GATEWAY_FAILS = 'brw_01JEASTGATEWAYFIXTURE';
const peerCalls: Array<[string, string]> = [];

/** The owner region (us-east). Its own handlers audit what it serves; here it only answers. */
function owner(owns: string[]) {
  return Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    const path = new URL(req.url).pathname;
    peerCalls.push([req.method, path]);
    const id = path.split('/')[3];
    const token = req.headers.get('authorization');
    if (!['Bearer fixture-owner', 'Bearer fixture-reader'].includes(token ?? '') || !owns.includes(id)) {
      return Response.json({ code: 'not_found' }, { status: 404 });
    }
    if (req.method === 'GET') return Response.json({ id, region: 'us-east' });
    // A key that may read but not write: the owner's own scope check refuses it (and records it).
    if (token === 'Bearer fixture-reader') return Response.json({ code: 'forbidden' }, { status: 403 });
    // A gateway between the regions that failed: the owner's API never saw the call.
    if (id === GATEWAY_FAILS) return new Response('bad gateway', { status: 502 });
    return Response.json({ id, servedBy: 'us-east' });
  } });
}
const east = owner([BROWSER, SANDBOX, GATEWAY_FAILS]);
let eastOrigin = east.url.origin;
afterAll(() => east.stop(true));

const realRegions = await import('./regions');
mock.module('./regions', () => ({
  ...realRegions,
  myDatacenters: () => ['eu-west'],
  listRegions: () => [
    { key: 'eu-west', label: 'EU', datacenters: ['eu-west'] },
    { key: 'us-east', label: 'US East', datacenters: ['us-east'] },
  ],
  apiOriginForRegion: () => eastOrigin,
}));
const priorFlag = process.env.PT_REGIONAL_API;
process.env.PT_REGIONAL_API = '1';
afterAll(() => { if (priorFlag === undefined) delete process.env.PT_REGIONAL_API; else process.env.PT_REGIONAL_API = priorFlag; });

const { auditSafetyNet, flushAudit } = await import('./audit');
const { browserRegionRouter, sandboxRegionRouter, __resetProxyDecisionCacheForTests } = await import('./crossRegionProxy');

const app = new Hono();
app.use('/v1/*', async (c: any, next) => { c.set('auth', { orgId: 'org_audit_fixture', apiKeyId: 'key_audit_fixture', role: 'org' }); await next(); });
app.use('/v1/*', auditSafetyNet);
app.use('/v1/sandboxes/:id/*', sandboxRegionRouter);
app.use('/v1/browsers/:id/*', browserRegionRouter);
// The local handlers, standing in for browsersRoute and sandboxesRoute: they audit what they serve.
const local = (c: any) => { c.set('audited', true); return c.json({ servedBy: 'local' }, 404); };
app.all('/v1/browsers/:id', local);
app.all('/v1/browsers/:id/*', local);
app.all('/v1/sandboxes/:id', local);
app.all('/v1/sandboxes/:id/*', local);

const call = (method: string, path: string, body?: string, token = 'fixture-owner') => app.request(new Request(`https://eu.example${path}`, {
  method, body,
  headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {}) },
}));
const unaudited = async () => {
  await flushAudit();
  return inserted.filter((r) => r.action === 'unaudited_mutation').map((r) => ({ resource: r.resourceId, status: r.metadata?.http_status }));
};

beforeEach(() => { inserted.length = 0; peerCalls.length = 0; __resetProxyDecisionCacheForTests(); });

test('a browser pause and delete served by the owner region leave no row here', async () => {
  const pause = await call('POST', `/v1/browsers/${BROWSER}/pause`, '{}');
  expect(pause.status).toBe(200);
  expect(pause.headers.get('x-pt-served-by')).toBe(eastOrigin);
  const del = await call('DELETE', `/v1/browsers/${BROWSER}`);
  expect(del.status).toBe(200);
  expect(peerCalls.filter(([m]) => m !== 'GET')).toEqual([['POST', `/v1/browsers/${BROWSER}/pause`], ['DELETE', `/v1/browsers/${BROWSER}`]]);
  expect(await unaudited()).toEqual([]);
});

test('a forwarded sandbox action shares the router: a delete the owner served leaves no row here', async () => {
  const res = await call('DELETE', `/v1/sandboxes/${SANDBOX}`);
  expect(res.status).toBe(200);
  expect(res.headers.get('x-pt-served-by')).toBe(eastOrigin);
  expect(await unaudited()).toEqual([]);
});

test('a refusal the owner served itself (a key that may read but not write) is the owner\'s row, not ours', async () => {
  // Discovered on this call, then delivered along the remembered route (which re-checks the 403
  // with this caller's own discovery and returns the same owner's answer).
  for (let i = 0; i < 2; i++) {
    const res = await call('POST', `/v1/browsers/${BROWSER}/pause`, '{}', 'fixture-reader');
    expect(res.status).toBe(403);
    expect(res.headers.get('x-pt-served-by')).toBe(eastOrigin);
  }
  expect(peerCalls.filter(([m]) => m === 'POST')).toHaveLength(2);
  expect(await unaudited()).toEqual([]);
});

test('a call that never reached an owner is still recorded here', async () => {
  // 1. Our own refusal: the only peer cannot be reached, so discovery ends in 503.
  const dead = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(null, { status: 503 }) });
  const prior = east; eastOrigin = dead.url.origin;
  try {
    const res = await call('POST', `/v1/browsers/${BROWSER}/pause`, '{}');
    expect(res.status).toBe(503);
    expect(res.headers.get('x-pt-served-by')).toBeNull();
  } finally { dead.stop(true); eastOrigin = prior.url.origin; }

  // 2. A remembered owner that went away: the forward throws before any owner answers.
  const brief = owner([BROWSER]);
  eastOrigin = brief.url.origin;
  try {
    __resetProxyDecisionCacheForTests();
    expect((await call('GET', `/v1/browsers/${BROWSER}`)).status).toBe(200);   // discovered and remembered
    brief.stop(true);
    const res = await call('POST', `/v1/browsers/${BROWSER}/pause`, '{}');
    expect(res.status).toBe(503);
    expect(res.headers.get('x-pt-served-by')).toBeNull();
  } finally { brief.stop(true); eastOrigin = prior.url.origin; }

  // 3. A gateway 5xx between the regions: it came back through the forward, the owner never ran it.
  __resetProxyDecisionCacheForTests();
  const res = await call('POST', `/v1/browsers/${GATEWAY_FAILS}/pause`, '{}');
  expect(res.status).toBe(502);
  expect(res.headers.get('x-pt-served-by')).toBe(eastOrigin);

  expect(await unaudited()).toEqual([
    { resource: `POST /v1/browsers/${BROWSER}/pause`, status: 503 },
    { resource: `POST /v1/browsers/${BROWSER}/pause`, status: 503 },
    { resource: `POST /v1/browsers/${GATEWAY_FAILS}/pause`, status: 502 },
  ]);
});
