// GET /v1/browsers on a multi-region deployment. A browser's row lives in its sandbox's region
// (db/ownership.ts) and api.platinum.dev is anycast, so the region that answers holds only part
// of the list. Before this, a browser in the other region was simply missing from it.
//
// The route merges every region exactly as GET /v1/sandboxes does (regionFanout.ts). These tests
// drive the real route and the real fan-out against a real HTTP peer: EU is local (the browser
// service is mocked to return its rows), us-east answers over HTTP, us-west does not answer.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { z } from 'zod';

process.env.PT_REGION = 'eu-west';
process.env.PT_REGIONAL_API = '1';

type Row = { id: string; created_at: string };
const at = (day: string) => `2026-01-${day}T00:00:00.000Z`;
// Newest first across both regions: u5 e4 u3 e2 tie_b tie_a u0. The two "tie" rows share a
// millisecond, so the id decides (descending), the same tie-break the SQL uses.
const EU: Row[] = [{ id: 'brw_e4', created_at: at('04') }, { id: 'brw_e2', created_at: at('02') }, { id: 'brw_tie_a', created_at: at('01') }];
const US: Row[] = [{ id: 'brw_u5', created_at: at('05') }, { id: 'brw_u3', created_at: at('03') },
  { id: 'brw_tie_b', created_at: at('01') }, { id: 'brw_u0', created_at: '2025-12-31T00:00:00.000Z' }];

const peerCalls: Array<{ path: string; query: Record<string, string>; authorization: string | null; hop: string | null }> = [];
const us = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
  const url = new URL(req.url);
  peerCalls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), authorization: req.headers.get('authorization'), hop: req.headers.get('x-pt-proxied') });
  if (req.headers.get('authorization') !== 'Bearer pt_live_fixture') return Response.json({ code: 'unauthorized' }, { status: 401 });
  const limit = Number(url.searchParams.get('limit') ?? 50), offset = Number(url.searchParams.get('offset') ?? 0);
  const rows = US.slice(offset, offset + limit);
  return Response.json({ rows, total: US.length, has_more: offset + rows.length < US.length });
} });
// A region that does not answer: nothing listens on this origin any more.
const gone = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
const goneOrigin = gone.url.origin;
gone.stop(true);
afterAll(() => us.stop(true));

let multiRegion = true;        // false: a single-region deployment (myDatacenters() null)
let granted = true;            // the org is enabled for the US regions
const config = await import('../config');
mock.module('../config', () => ({
  ...config,
  browsersEnabled: () => true,
  orgGrantedRegions: () => granted ? ['eu-west', 'us-east', 'us-west'] : [],
  orgMayUseRegion: (_org: string, region: string) => region === 'eu-west' || granted,
  cfgJson: (key: string) => key === config.K.REGIONS ? {
    'eu-west': { label: 'EU', datacenters: ['eu-west'] },
    'us-east': { label: 'US East', datacenters: ['us-east'], api_origin: us.url.origin },
    'us-west': { label: 'US West', datacenters: ['us-west'], api_origin: goneOrigin },
  } : config.cfgJson(key),
}));
const regions = await import('../regions');
mock.module('../regions', () => ({ ...regions, myDatacenters: () => multiRegion ? ['eu-west'] : null }));

class BrowserError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
const listCalls: Array<[number, number]> = [];
mock.module('../browsers/service', () => ({
  BrowserError, DEFAULT_CDP_TTL_S: 3600,
  listBrowsers: async (_auth: unknown, limit: number, offset: number) => {
    listCalls.push([limit, offset]);
    const rows = EU.slice(offset, offset + limit);
    return { rows, total: EU.length, has_more: offset + rows.length < EU.length };
  },
  buildTemplate: async () => ({ status: 200, body: {} }), cdpUrl: async () => ({}), createBrowser: async () => ({ status: 201, body: {} }),
  deleteBrowser: async () => ({}), getBrowser: async () => ({}), pauseBrowser: async () => ({}), resumeBrowser: async () => ({}),
}));
mock.module('../browsers/profiles', () => ({
  profileLoader: async () => async () => {}, MAX_PROFILE_STATE_BYTES: 4 * 1024 * 1024,
  createProfile: async () => ({}), deleteProfile: async () => ({}), getProfile: async () => ({}),
  getProfileState: async () => ({ json: '{}' }), listProfiles: async () => ({ rows: [] }),
  putProfileState: async () => ({}), saveProfile: async () => ({}),
}));
mock.module('../browsers/proxy', () => ({ ProxyInput: z.object({ type: z.string() }).passthrough(), checkProxy: () => {} }));
// Browser live/expiry imports use the context-free audit boundary as well.
mock.module('../audit', () => ({ audit: async () => {}, auditRaw: async () => {} }));

const { browsersRoute } = await import('./browsers');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_fixture', role: 'member', apiKeyId: 'key_fixture' }); await next(); });
app.route('/v1/browsers', browsersRoute);

const list = (query = '', headers: Record<string, string> = {}) =>
  app.request(`https://eu.example.test/v1/browsers${query}`, { headers: { authorization: 'Bearer pt_live_fixture', ...headers } });

beforeEach(() => { peerCalls.length = 0; listCalls.length = 0; multiRegion = true; granted = true; });

test('a multi-region org sees one list: newest first, offset after the merge, totals summed, a silent region named', async () => {
  const res = await list('?limit=2&offset=2');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  // Offsetting each region separately would give [tie_b, tie_a]; the global page is u3, e2.
  expect(body.rows.map((r: Row) => r.id)).toEqual(['brw_u3', 'brw_e2']);
  expect(body.total).toBe(EU.length + US.length);
  expect(body.has_more).toBe(true);
  expect(body.regions.asked).toEqual(['us-east', 'us-west']);
  expect(body.regions.unavailable.map((r: { region: string }) => r.region)).toEqual(['us-west']);
  expect(typeof body.regions.unavailable[0].error).toBe('string');
  expect(res.headers.get('x-pt-unavailable-regions')).toBe('us-west');
  // Each region is asked for the whole prefix (offset + limit) from its start, with the
  // caller's own credential and the hop header, so the target never fans out again.
  expect(listCalls).toEqual([[4, 0]]);
  expect(peerCalls).toHaveLength(1);
  expect(peerCalls[0]).toMatchObject({ path: '/v1/browsers', authorization: 'Bearer pt_live_fixture', hop: '1' });
  expect(peerCalls[0].query).toMatchObject({ limit: '4', offset: '0' });
});

test('the last page ends the merged list, and a tie on created_at is broken by id', async () => {
  const body = await (await list('?limit=3&offset=4')).json() as any;
  expect(body.rows.map((r: Row) => r.id)).toEqual(['brw_tie_b', 'brw_tie_a', 'brw_u0']);
  expect(body.total).toBe(7);
  expect(body.has_more).toBe(false);
  const all = await (await list('?limit=50')).json() as any;
  expect(all.rows.map((r: Row) => r.id)).toEqual(['brw_u5', 'brw_e4', 'brw_u3', 'brw_e2', 'brw_tie_b', 'brw_tie_a', 'brw_u0']);
});

test('?regions=all asks every region for an org that is not enabled for them', async () => {
  granted = false;
  const body = await (await list('?regions=all&limit=50')).json() as any;
  expect(body.rows).toHaveLength(7);
  expect(peerCalls).toHaveLength(1);
  expect(peerCalls[0].query.regions).toBeUndefined();     // the target answers for itself
});

test('an org enabled only for this region, or ?regions=local, gets the local list exactly as before', async () => {
  granted = false;
  const res = await list('?limit=2&offset=1');
  expect(await res.json()).toEqual({ rows: EU.slice(1, 3), total: 3, has_more: false });
  expect(res.headers.get('x-pt-unavailable-regions')).toBeNull();
  granted = true;
  expect(await (await list('?regions=local&limit=2&offset=1')).json()).toEqual({ rows: EU.slice(1, 3), total: 3, has_more: false });
  expect(listCalls).toEqual([[2, 1], [2, 1]]);
  expect(peerCalls).toHaveLength(0);
});

test('a single-region deployment never fans out, even when asked to', async () => {
  multiRegion = false;
  const body = await (await list('?regions=all&limit=2&offset=1')).json();
  expect(body).toEqual({ rows: EU.slice(1, 3), total: 3, has_more: false });
  expect(listCalls).toEqual([[2, 1]]);
  expect(peerCalls).toHaveLength(0);
});

test('a list that already hopped answers for its own region only (the loop guard)', async () => {
  const body = await (await list('?regions=all&limit=2', { 'x-pt-proxied': '1' })).json();
  expect(body).toEqual({ rows: EU.slice(0, 2), total: 3, has_more: true });
  expect(peerCalls).toHaveLength(0);
});

test('a merged offset past 10000 rows is refused, as GET /v1/sandboxes refuses it', async () => {
  const res = await list('?limit=50&offset=9990');
  expect(res.status).toBe(400);
  expect(((await res.json()) as any).code).toBe('pagination_limit');
  expect(peerCalls).toHaveLength(0);
});
