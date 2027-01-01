// A browser created through this control plane in another region is released at its owner directly,
// against a REAL Postgres and the REAL browsers routes (api/browsers.ts create, browserRegionRouter,
// crossRegionProxy.ts forwardCreateToRegion and forwardRemembered).
//
// Prod, 2026-12-07: a us-east browser created and released through api.platinum.dev (the EU control
// plane). Its DELETE took 310-344 ms on the EU control plane: a discovery GET to us-east (119-133 ms
// there) to find the browser, then the DELETE itself (18-25 ms there), two Atlantic crossings. The
// create had just been forwarded to us-east and answered by it, so where the browser lives was known.
// Here this control plane is eu-west; us-east and us-west are local servers that answer as their APIs do.
//
// Installs module mocks and sets PT_REGION before any import: run in its own process
// (scripts/test-files.sh does).
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { ulid } from 'ulid';

process.env.PT_REGION = 'eu-west';
process.env.PT_REGIONAL_API = '1';
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

type Call = { region: string; method: string; path: string; authorization: string | null; hop: string | null; acceptEncoding: string | null; discovery: boolean };
const calls: Call[] = [];
/** Which browsers each peer owns: it answers for those, and 404 for any other. */
const owns: Record<string, Set<string>> = { 'us-east': new Set(), 'us-west': new Set() };
/** What the next create answer looks like: a chunked JSON body, as the edge in front of a region sends. */
let createPadding = 0;

function peer(region: string) {
  return Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname;
    // Nothing here forwards a GET: every GET a peer sees is discoverOwner looking for the browser.
    const discovery = req.method === 'GET';
    calls.push({ region, method: req.method, path, authorization: req.headers.get('authorization'),
      hop: req.headers.get('x-pt-proxied'), acceptEncoding: req.headers.get('accept-encoding'), discovery });
    if (req.headers.get('authorization') !== 'Bearer fixture-owner') return Response.json({ code: 'unauthorized' }, { status: 401 });
    if (req.method === 'POST' && path === '/v1/browsers') {
      const id = `brw_${ulid()}`;
      owns[region].add(id);
      const json = JSON.stringify({ id, status: 'running', region, cdp_url: `wss://3000-x.${region}.sbx.example/`, pad: 'p'.repeat(createPadding) });
      // No content-length: a chunked answer, as a region's edge sends one.
      const bytes = new TextEncoder().encode(json);
      const body = new ReadableStream<Uint8Array>({ start(ctl) {
        for (let i = 0; i < bytes.length; i += 1024) ctl.enqueue(bytes.subarray(i, i + 1024));
        ctl.close();
      } });
      return new Response(body, { status: 201, headers: { 'content-type': 'application/json' } });
    }
    const id = path.split('/')[3] ?? '';
    if (!owns[region].has(id)) return Response.json({ error: 'browser not found', code: 'not_found' }, { status: 404 });
    if (req.method === 'GET') return Response.json({ id, status: 'running', region });
    if (req.method === 'DELETE') { owns[region].delete(id); return Response.json({ id, status: 'deleting', region }); }
    return Response.json({ code: 'not_faked' }, { status: 404 });
  } });
}
const usEast = peer('us-east');
const usWest = peer('us-west');

const { dbTest, intPg, DB_READY } = await import('./test/integration');
const { makeOrg, cleanupOrg } = await import('./test/factories');
const { browsersRoute, browsersGate } = await import('./api/browsers');
const { browserRegionRouter, __resetProxyDecisionCacheForTests } = await import('./crossRegionProxy');
const { K, __setConfigValueForTest, loadConfig } = await import('./config');
const { Hono } = await import('hono');
const pg = intPg(2);

let org = '';
const CONFIG = [K.REGIONS, K.BROWSERS_ENABLED, K.ORG_OVERRIDES, K.BILLING_ENFORCED];

/** This control plane's routes for /v1/browsers, mounted as server.ts mounts them. */
const app = new Hono<any>();
app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role: 'org', userId: 'user_owner_at_create' }); await next(); });
app.use('/v1/browsers', browsersGate);
app.use('/v1/browsers/*', browsersGate);
app.use('/v1/browsers/:id/*', browserRegionRouter);
app.route('/v1/browsers', browsersRoute);
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`https://eu.example${path}`, {
    method, headers: { authorization: 'Bearer fixture-owner', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, served: res.headers.get('x-pt-served-by'), text: await res.text() };
};
/** The calls the peers saw, one line each; a discovery round (both peers, in parallel) is one line. */
const trail = () => {
  const out: string[] = [];
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    if (!c.discovery) { out.push(`${c.region} ${c.method} ${c.path.replace(/brw_[0-9A-Z]+/, ':id')}`); continue; }
    const round = [c.region];
    while (calls[i + 1]?.discovery && !round.includes(calls[i + 1].region)) round.push(calls[++i].region);
    out.push(`discover ${round.sort().join('+')}`);
  }
  return out;
};

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  org = await makeOrg(pg);
  __setConfigValueForTest(K.REGIONS, {
    'eu-west': { label: 'EU West', datacenters: ['eu-west'] },
    'us-east': { label: 'US East', datacenters: ['us-east'], api_origin: usEast.url.origin },
    'us-west': { label: 'US West', datacenters: ['us-west'], api_origin: usWest.url.origin },
  });
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { regions: ['us-east', 'us-west'] } });
  __setConfigValueForTest(K.BILLING_ENFORCED, false);
});
beforeEach(() => {
  calls.length = 0;
  createPadding = 0;
  __resetProxyDecisionCacheForTests();
});
afterAll(async () => {
  usEast.stop(true);
  usWest.stop(true);
  for (const k of CONFIG) __setConfigValueForTest(k, undefined);
  if (DB_READY && org) await cleanupOrg(pg, org);
  await pg.end();
});

dbTest('a browser created here in another region is released at its owner at once: no discovery', async () => {
  const created = await call('POST', '/v1/browsers', { region: 'us-east', name: 'owner-at-create' });
  expect(created.status, created.text).toBe(201);
  const body = JSON.parse(created.text);
  // The caller gets the owner's answer byte for byte, read whole here only to learn its id.
  expect(body).toMatchObject({ status: 'running', region: 'us-east' });
  expect(created.served).toBe(usEast.url.origin);
  const released = await call('DELETE', `/v1/browsers/${body.id}`);
  expect(released.status, released.text).toBe(200);
  expect(JSON.parse(released.text)).toMatchObject({ id: body.id, status: 'deleting', region: 'us-east' });
  // Before: ['us-east POST /v1/browsers', 'discover us-east+us-west', 'us-east DELETE /v1/browsers/:id'].
  expect(trail()).toEqual(['us-east POST /v1/browsers', 'us-east DELETE /v1/browsers/:id']);
  // Every hop carries the caller's own credential and the loop mark; the create asked for its answer as is.
  expect(calls.every((c) => c.authorization === 'Bearer fixture-owner' && c.hop === '1')).toBe(true);
  expect(calls[0].acceptEncoding).toBe('identity');
});

dbTest('a stale owner is never trusted: the owner\'s 404 sends the release to discovery, and it lands where the browser is', async () => {
  const created = await call('POST', '/v1/browsers', { region: 'us-east' });
  const { id } = JSON.parse(created.text);
  // The browser is no longer us-east's (as after a peer answers 404 for it): us-west has it now.
  owns['us-east'].delete(id);
  owns['us-west'].add(id);
  calls.length = 0;
  const released = await call('DELETE', `/v1/browsers/${id}`);
  expect(released.status, released.text).toBe(200);
  expect(released.served).toBe(usWest.url.origin);
  expect(JSON.parse(released.text)).toMatchObject({ id, region: 'us-west' });
  expect(trail()).toEqual(['us-east DELETE /v1/browsers/:id', 'discover us-east+us-west', 'us-west DELETE /v1/browsers/:id']);
});

dbTest('a stale owner and no owner anywhere: the release ends where an unremembered one would, in this region\'s 404', async () => {
  const created = await call('POST', '/v1/browsers', { region: 'us-east' });
  const { id } = JSON.parse(created.text);
  owns['us-east'].delete(id);
  calls.length = 0;
  const released = await call('DELETE', `/v1/browsers/${id}`);
  expect(released.status, released.text).toBe(404);
  expect(released.served).toBeNull();
  expect(trail()).toEqual(['us-east DELETE /v1/browsers/:id', 'discover us-east+us-west']);
});

dbTest('an answer too large to hold is passed on whole, and its browser is found by discovery as before', async () => {
  createPadding = 70 * 1024;
  const created = await call('POST', '/v1/browsers', { region: 'us-east' });
  expect(created.status).toBe(201);
  const body = JSON.parse(created.text);
  expect(body.pad.length).toBe(70 * 1024);
  calls.length = 0;
  const released = await call('DELETE', `/v1/browsers/${body.id}`);
  expect(released.status, released.text).toBe(200);
  expect(trail()).toEqual(['discover us-east+us-west', 'us-east DELETE /v1/browsers/:id']);
});

dbTest('a refused create remembers nothing', async () => {
  const res = await app.request('https://eu.example/v1/browsers', {
    method: 'POST', headers: { authorization: 'Bearer someone-else', 'content-type': 'application/json' },
    body: JSON.stringify({ region: 'us-east' }),
  });
  expect(res.status).toBe(401);
  expect(trail()).toEqual(['us-east POST /v1/browsers']);
});
