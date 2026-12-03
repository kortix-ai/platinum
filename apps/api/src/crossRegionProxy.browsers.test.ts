// /v1/browsers/brw_… on a multi-region deployment. The browsers table is regional (a browser's
// row lives in its sandbox's region, db/ownership.ts) and its id names no region, so a call
// that lands on the other control plane used to answer 404 for a browser that exists. The
// router finds the owner the way the sandbox router does (a caller-authenticated read on each
// peer), remembers where it lives, and forwards the caller's own request there.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

let localRows: unknown[] = [];
let dbReads = 0;
mock.module('./db/client', () => ({ db: { execute: async () => { dbReads++; return localRows; } }, sql: {}, url: '' }));
const realRegions = await import('./regions');
let multiRegion = true;
const origins: Record<string, string> = {};
mock.module('./regions', () => ({
  ...realRegions,
  myDatacenters: () => multiRegion ? ['eu-west'] : null,
  listRegions: () => [
    { key: 'eu-west', label: 'EU', datacenters: ['eu-west'] },
    { key: 'us-east', label: 'US East', datacenters: ['us-east'] },
    { key: 'us-west', label: 'US West', datacenters: ['us-west'] },
  ],
  apiOriginForRegion: (region: string) => origins[region] ?? 'http://127.0.0.1:9',
}));
const { browserRegionRouter, discoverSandboxProxy, PROXY_HEADER, __resetProxyDecisionCacheForTests } = await import('./crossRegionProxy');

const OWNED = 'brw_01JEASTFIXTURE';
type Call = { peer: string; method: string; path: string; authorization: string | null; hop: string | null; body: string };
const calls: Call[] = [];

/** A peer control plane. `owns` lists the browsers in its table; only the owner's token sees them. */
function peer(region: string) {
  const state = { owns: [] as string[], down: false, region: region as string | null };
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname;
    calls.push({ peer: region, method: req.method, path, authorization: req.headers.get('authorization'), hop: req.headers.get(PROXY_HEADER), body: await req.text() });
    if (state.down) return new Response(null, { status: 503 });
    const id = path.split('/')[3];
    if (!state.owns.includes(id) || req.headers.get('authorization') !== 'Bearer fixture-owner') {
      return Response.json({ error: 'browser not found', code: 'not_found' }, { status: 404 });
    }
    if (req.method === 'GET') return Response.json({ id, region: state.region, status: 'running' });
    return Response.json({ servedBy: region, method: req.method, path, body: calls.at(-1)!.body });
  } });
  origins[region] = server.url.origin;
  return { state, server, origin: server.url.origin };
}
const east = peer('us-east');
const west = peer('us-west');
const priorFlag = process.env.PT_REGIONAL_API;
afterAll(() => {
  east.server.stop(true); west.server.stop(true);
  if (priorFlag === undefined) delete process.env.PT_REGIONAL_API; else process.env.PT_REGIONAL_API = priorFlag;
});
beforeEach(() => {
  calls.length = 0; localRows = []; dbReads = 0; multiRegion = true;
  east.state.owns = [OWNED]; east.state.down = false; east.state.region = 'us-east';
  west.state.owns = []; west.state.down = false;
  process.env.PT_REGIONAL_API = '1';
  __resetProxyDecisionCacheForTests();
});

// Mounted as server.ts mounts it; the handlers behind it stand in for browsersRoute and answer
// as this region would: 200 for a browser in its table, 404 for anything else.
const app = new Hono();
app.use('/v1/browsers/:id/*', browserRegionRouter);
const local = (c: any) => c.json({ servedBy: 'local', path: new URL(c.req.url).pathname }, localRows.length ? 200 : 404);
app.all('/v1/browsers', local);
app.all('/v1/browsers/:id', local);
app.all('/v1/browsers/:id/*', local);

const call = (path: string, { method = 'GET', token = 'fixture-owner', body, headers = {} }: { method?: string; token?: string; body?: string; headers?: Record<string, string> } = {}) =>
  app.request(new Request(`https://eu.example/v1/browsers${path}`, {
    method, body,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {}), ...headers },
  }));
const discovery = (id: string) => calls.filter((c) => c.method === 'GET' && c.path === `/v1/browsers/${id}` && c.body === '').map((c) => c.peer).sort();

test('a browser another region holds is forwarded there with the caller\'s own credential, then remembered', async () => {
  const body = '{"ttl_seconds":600}';
  const res = await call(`/${OWNED}/cdp-url`, { method: 'POST', body });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ servedBy: 'us-east', method: 'POST', path: `/v1/browsers/${OWNED}/cdp-url`, body });
  expect(res.headers.get('x-pt-served-by')).toBe(east.origin);
  // One read on each peer to find the owner, then the call itself, once, to the owner only.
  expect(calls.map((c) => [c.peer, c.method, c.path]).sort()).toEqual([
    ['us-east', 'GET', `/v1/browsers/${OWNED}`],
    ['us-east', 'POST', `/v1/browsers/${OWNED}/cdp-url`],
    ['us-west', 'GET', `/v1/browsers/${OWNED}`],
  ]);
  expect(calls.every((c) => c.authorization === 'Bearer fixture-owner' && c.hop === '1')).toBe(true);
  expect(dbReads).toBe(1);

  // The owner is remembered: the next call (the bare id, which `/:id/*` also matches) goes
  // straight there, with no discovery and no local read.
  calls.length = 0;
  const again = await call(`/${OWNED}`);
  expect(again.status).toBe(200);
  expect(calls.map((c) => [c.peer, c.method, c.path])).toEqual([['us-east', 'GET', `/v1/browsers/${OWNED}`]]);
  expect(dbReads).toBe(1);
});

test('a delete reaches the owner even when the browser shows no region (its sandbox never came up)', async () => {
  east.state.region = null;
  const res = await call(`/${OWNED}`, { method: 'DELETE' });
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).servedBy).toBe('us-east');
  expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.peer)).toEqual(['us-east']);
});

test('a browser this region holds is served here, and no peer is asked', async () => {
  localRows = [{ here: 1 }];
  for (const path of [`/${OWNED}`, `/${OWNED}/pause`]) {
    const res = await call(path, { method: path.endsWith('pause') ? 'POST' : 'GET' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).servedBy).toBe('local');
  }
  expect(calls).toHaveLength(0);
  expect(dbReads).toBe(1);        // a browser never changes region: the local hit is remembered
});

test('an unknown id is still a 404 after every peer says no, and nothing is remembered', async () => {
  const id = 'brw_01JNOWHEREFIXTURE';
  for (let i = 0; i < 2; i++) {
    const res = await call(`/${id}/resume`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).servedBy).toBe('local');
  }
  // Each call asked both peers once and forwarded nothing.
  expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  expect(discovery(id)).toEqual(['us-east', 'us-east', 'us-west', 'us-west']);
});

test('another tenant\'s token gets a 404 here, never the owner\'s answer, even after the owner is remembered', async () => {
  expect((await call(`/${OWNED}`)).status).toBe(200);           // the owner, remembered
  calls.length = 0;
  const res = await call(`/${OWNED}/cdp-url`, { method: 'POST', token: 'other-tenant', body: '{}' });
  expect(res.status).toBe(404);
  expect(((await res.json()) as any).servedBy).toBe('local');
});

test('the loop guard: a request that already hopped is served here, with no read and no peer', async () => {
  const res = await call(`/${OWNED}/cdp-url`, { method: 'POST', body: '{}', headers: { [PROXY_HEADER]: '1' } });
  expect(res.status).toBe(404);
  expect(((await res.json()) as any).servedBy).toBe('local');
  expect(calls).toHaveLength(0);
  expect(dbReads).toBe(0);
});

test('a single-region deployment routes nothing: no read, no peer', async () => {
  multiRegion = false;
  const res = await call(`/${OWNED}`);
  expect(res.status).toBe(404);
  expect(calls).toHaveLength(0);
  expect(dbReads).toBe(0);
});

test('profiles, the template build and the create are not browser ids and pass straight through', async () => {
  for (const [method, path] of [['GET', '/profiles'], ['GET', '/profiles/bpr_fixture'], ['POST', '/profiles/bpr_fixture/state'], ['POST', '/template'], ['POST', '']]) {
    const res = await call(path, { method, body: method === 'POST' ? '{}' : undefined });
    expect(((await res.json()) as any).servedBy).toBe('local');
  }
  expect(calls).toHaveLength(0);
  expect(dbReads).toBe(0);
});

test('a peer that cannot answer is a 503 naming the browser, never a 404 for a browser that may exist', async () => {
  east.state.owns = [];
  west.state.down = true;
  const res = await call(`/${OWNED}`);
  expect(res.status).toBe(503);
  expect(await res.json()).toEqual({ error: 'browser region could not be reached', code: 'region_unavailable' });
});

// A browser id is minted once, by the region that holds its row, and the row never moves, so a
// peer that names it from its own table is its owner. Another region being down says nothing
// about that browser: it must not turn a reachable browser into a 503.
test('a browser one region proved it owns is reached while another region is down', async () => {
  west.state.down = true;                       // us-west answers 503
  const res = await call(`/${OWNED}/cdp-url`, { method: 'POST', body: '{}' });
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).servedBy).toBe('us-east');
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.peer)).toEqual(['us-east']);
  // and it is remembered like any verified owner
  calls.length = 0;
  expect((await call(`/${OWNED}`)).status).toBe(200);
  expect(calls.map((c) => [c.peer, c.method])).toEqual([['us-east', 'GET']]);
});

test('a region that hangs does not hold a browser another region proved it owns', async () => {
  const hang = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Promise<Response>(() => {}) });
  origins['us-west'] = hang.url.origin;
  try {
    const t0 = performance.now();
    const res = await call(`/${OWNED}`);
    const ms = performance.now() - t0;
    expect(res.status).toBe(200);
    expect(res.headers.get('x-pt-served-by')).toBe(east.origin);
    expect(((await res.json()) as any).id).toBe(OWNED);
    expect(ms).toBeLessThan(3_000);              // not the 8 s browser discovery deadline
  } finally { hang.stop(true); origins['us-west'] = west.origin; }
}, 20_000);

test('a sandbox id keeps failing closed when a region is down, even with an owner found', async () => {
  const SBX = 'sbx_01JEASTFIXTURE';
  east.state.owns = [OWNED, SBX];
  west.state.down = true;
  const peers = [{ region: 'us-east', origin: east.origin }, { region: 'us-west', origin: west.origin }];
  const req = (id: string) => new Request(`https://eu.example/v1/x/${id}`, { headers: { authorization: 'Bearer fixture-owner' } });
  expect(await discoverSandboxProxy(OWNED, req(OWNED), peers)).toEqual({ kind: 'proxy', region: 'us-east', origin: east.origin });
  expect(await discoverSandboxProxy(SBX, req(SBX), peers)).toEqual({ kind: 'unavailable' });
  // No owner anywhere and a region down is still a 503 for a browser too.
  expect(await discoverSandboxProxy('brw_01JNOWHEREFIXTURE', req('brw_01JNOWHEREFIXTURE'), peers)).toEqual({ kind: 'unavailable' });
});
