// A sandbox another region owns: discovered once, then delivered straight to
// its owner while the memory is fresh.
//
// Regional rows are not replicated, so before this the entry control plane
// discovered the owner on EVERY call (a caller-authenticated GET to each peer)
// and then forwarded: two trips to the owner per request. Measured 2026-10-02,
// one Kortix Dev session: 35 calls into the EU control plane, 70 served by the
// US one. These tests pin that the LOCATION is remembered, that nothing about
// the caller is, and that memory never changes an answer: a refusal on a
// remembered route falls back to the caller's own discovery.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

mock.module('./db/client', () => ({ db: { execute: async () => [] }, sql: {}, url: '' }));
const realRegions = await import('./regions');
const origins: Record<string, string> = {};
mock.module('./regions', () => ({
  ...realRegions,
  myDatacenters: () => ['eu-west'],
  listRegions: () => [
    { key: 'eu-west', label: 'EU', datacenters: ['eu-west'] },
    { key: 'us-east', label: 'US East', datacenters: ['us-east'] },
    { key: 'us-west', label: 'US West', datacenters: ['us-west'] },
  ],
  apiOriginForRegion: (region: string) => origins[region] ?? 'http://127.0.0.1:9',
}));
const { sandboxRegionRouter, PROXY_HEADER, __resetProxyDecisionCacheForTests, __setRememberedOwnerTtlForTests } = await import('./crossRegionProxy');

const id = 'sbx_remembered_fixture';
type Mode = 'owner' | 'absent' | 'down';
type Call = { peer: string; method: string; path: string; authorization: string | null; hop: string | null; body: string; discovery: boolean };
const calls: Call[] = [];

function peer(region: string) {
  const state = { mode: 'absent' as Mode };
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname;
    // discoverSandboxProxy asks with `accept: application/json` and nothing else
    // of the caller's; a forwarded request carries the caller's own headers.
    const discovery = req.method === 'GET' && req.headers.get('accept') === 'application/json';
    calls.push({ peer: region, method: req.method, path, authorization: req.headers.get('authorization'), hop: req.headers.get(PROXY_HEADER), body: await req.text(), discovery });
    if (state.mode === 'down') return new Response(null, { status: 503 });
    if (state.mode === 'absent' || req.headers.get('authorization') !== 'Bearer fixture-owner') {
      return Response.json({ code: 'sandbox_not_found' }, { status: 404 });
    }
    if (path.endsWith('/files/missing')) return Response.json({ code: 'file_not_found' }, { status: 404 });
    if (req.method === 'GET') return Response.json({ id, region, state: 'running' });
    return Response.json({ executedBy: region, body: calls.at(-1)!.body });
  } });
  origins[region] = server.url.origin;
  return { state, server, origin: server.url.origin };
}
const east = peer('us-east');
const west = peer('us-west');
afterAll(() => { east.server.stop(true); west.server.stop(true); });

const priorFlag = process.env.PT_REGIONAL_API;
afterAll(() => { if (priorFlag === undefined) delete process.env.PT_REGIONAL_API; else process.env.PT_REGIONAL_API = priorFlag; });
beforeEach(() => {
  calls.length = 0;
  east.state.mode = 'owner'; west.state.mode = 'absent';
  process.env.PT_REGIONAL_API = '1';
  __resetProxyDecisionCacheForTests();
});

const app = new Hono();
app.use('/v1/sandboxes/:id/*', sandboxRegionRouter);
// The local handler: what a miss on this control plane answers. It echoes the
// body to prove a fallback hands it over untouched.
app.all('/v1/sandboxes/:id/*', async c => c.json({ servedBy: 'local', body: await c.req.text() }, 404));

const BODY = '{"cmd":["printf","kept"]}';
const get = (token = 'fixture-owner', path = '') =>
  app.request(new Request(`https://eu.example/v1/sandboxes/${id}${path}`, { headers: { authorization: `Bearer ${token}` } }));
const exec = (token = 'fixture-owner', body = BODY, headers: Record<string, string> = { 'content-length': String(body.length) }) =>
  app.request(new Request(`https://eu.example/v1/sandboxes/${id}/exec`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, ...headers }, body,
  }));
// Peers are asked in parallel, so within one discovery round the order is
// not meaningful: each round is rendered as one sorted entry.
const trail = () => {
  const out: string[] = [];
  for (let i = 0; i < calls.length; i++) {
    const c = calls[i];
    if (!c.discovery) { out.push(`${c.peer} ${c.method} ${c.path.replace(`/v1/sandboxes/${id}`, '')}`); continue; }
    const round = [c.peer];
    while (calls[i + 1]?.discovery && !round.includes(calls[i + 1].peer)) round.push(calls[++i].peer);
    out.push(`discover ${round.sort().join('+')}`);
  }
  return out;
};

test('the second call goes straight to the owner: one trip, not two', async () => {
  expect((await get()).status).toBe(200);
  expect((await get()).status).toBe(200);
  const first = await exec();
  expect(await first.json()).toEqual({ executedBy: 'us-east', body: BODY });
  expect(first.headers.get('x-pt-served-by')).toBe(east.origin);
  await exec();
  expect(trail()).toEqual([
    'discover us-east+us-west',              // once, as the caller
    'us-east GET ',                          // the first request itself
    'us-east GET ',                          // remembered: no discovery
    'us-east POST /exec',
    'us-east POST /exec',
  ]);
  // Every hop still carries the caller's own credential and the loop guard.
  expect(calls.every(c => c.authorization === 'Bearer fixture-owner' && c.hop === '1')).toBe(true);
});

test('another tenant is never answered from memory: the owner refuses, its own discovery decides, the local handler answers', async () => {
  await get();                                               // the owner's call remembers us-east
  calls.length = 0;
  const foreign = await exec('different-tenant');
  expect(foreign.status).toBe(404);
  expect(await foreign.json()).toEqual({ servedBy: 'local', body: BODY });   // body intact for the local handler
  expect(foreign.headers.get('x-pt-served-by')).toBeNull();                  // nothing says where it lives
  expect(trail()).toEqual(['us-east POST /exec', 'discover us-east+us-west']);
  // ...and the owner is still routed correctly afterwards.
  const owner = await exec();
  expect(await owner.json()).toEqual({ executedBy: 'us-east', body: BODY });
});

test('a revoked token on a remembered route ends exactly where an unremembered one would', async () => {
  await get();
  const revoked = await get('revoked-fixture');
  expect(revoked.status).toBe(404);
  expect(await revoked.json()).toEqual({ servedBy: 'local', body: '' });
  expect(revoked.headers.get('x-pt-served-by')).toBeNull();
});

test('a 404 on a remembered route drops the entry and re-discovers: a sandbox found elsewhere gets the held request once', async () => {
  await get();                                               // remembered: us-east
  east.state.mode = 'absent'; west.state.mode = 'owner';     // it now answers from us-west
  calls.length = 0;
  const moved = await exec();
  expect(await moved.json()).toEqual({ executedBy: 'us-west', body: BODY });
  expect(moved.headers.get('x-pt-served-by')).toBe(west.origin);
  expect(trail()).toEqual(['us-east POST /exec', 'discover us-east+us-west', 'us-west POST /exec']);
  calls.length = 0;
  await exec();                                              // the new owner is what is remembered now
  expect(trail()).toEqual(['us-west POST /exec']);
});

test("the owner's own 404 is returned as the owner's answer, and the route stays remembered", async () => {
  await get();
  calls.length = 0;
  const missing = await get('fixture-owner', '/files/missing');
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ code: 'file_not_found' });
  expect(missing.headers.get('x-pt-served-by')).toBe(east.origin);
  expect(trail()).toEqual(['us-east GET /files/missing', 'discover us-east+us-west']);
  calls.length = 0;
  await get();
  expect(trail()).toEqual(['us-east GET ']);
});

test('absent and unavailable discoveries are never remembered', async () => {
  east.state.mode = 'absent';
  expect((await get()).status).toBe(404);
  expect((await get()).status).toBe(404);
  expect(trail()).toEqual(['discover us-east+us-west', 'discover us-east+us-west']);
  calls.length = 0;
  east.state.mode = 'down';
  expect((await get()).status).toBe(503);
  expect((await get()).status).toBe(503);
  expect(trail()).toEqual(['discover us-east+us-west', 'discover us-east+us-west']);
});

test('an owner that stops answering on a remembered route is a 503, and is forgotten', async () => {
  const doomed = peer('us-east');                            // a us-east control plane that is about to go away
  doomed.state.mode = 'owner';
  try {
    await get();                                             // remembered: the doomed origin
    doomed.state.mode = 'down';
    // A 503 from the owner is the owner's answer, returned as-is (not an ownership miss).
    expect((await get()).status).toBe(503);
    doomed.server.stop(true);                                // now the connection itself fails
    const lost = await get();
    expect(lost.status).toBe(503);
    expect(await lost.json()).toEqual({ error: 'sandbox region could not be reached', code: 'region_unavailable' });
    origins['us-east'] = east.origin;                        // us-east answers from its replacement
    calls.length = 0;
    expect((await get()).status).toBe(200);                  // re-discovered, not served from a dead memory
    expect(trail()).toEqual(['discover us-east+us-west', 'us-east GET ']);
  } finally {
    doomed.server.stop(true);
    origins['us-east'] = east.origin;
  }
});

test('memory expires', async () => {
  __setRememberedOwnerTtlForTests(40);
  await get();
  await Bun.sleep(60);
  calls.length = 0;
  await get();
  expect(trail()).toEqual(['discover us-east+us-west', 'us-east GET ']);
});

test('a body that cannot be held (too large, or streamed without a length) takes the per-call discovery path', async () => {
  await get();
  calls.length = 0;
  const big = 'x'.repeat(1024 * 1024 + 1);
  expect((await exec('fixture-owner', big)).status).toBe(200);
  expect(trail()).toEqual(['discover us-east+us-west', 'us-east POST /exec']);
  calls.length = 0;
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(BODY)); c.close(); } });
  const r = await app.request(new Request(`https://eu.example/v1/sandboxes/${id}/exec`, {
    method: 'POST', headers: { authorization: 'Bearer fixture-owner' }, body: stream, duplex: 'half',
  } as RequestInit & { duplex: 'half' }));
  expect(r.status).toBe(200);
  expect(trail()).toEqual(['discover us-east+us-west', 'us-east POST /exec']);
});

test('a second hop never uses memory', async () => {
  await get();
  calls.length = 0;
  const hopped = await app.request(new Request(`https://eu.example/v1/sandboxes/${id}`, {
    headers: { authorization: 'Bearer fixture-owner', [PROXY_HEADER]: '1' },
  }));
  expect(await hopped.json()).toEqual({ servedBy: 'local', body: '' });
  expect(calls).toHaveLength(0);
});
