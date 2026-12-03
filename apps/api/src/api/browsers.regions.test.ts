// GET /v1/browsers on a multi-region deployment. A browser's row lives in its sandbox's region
// (db/ownership.ts) and api.platinum.dev is anycast, so the region that answers holds only part
// of the list. Before this, a browser in the other region was simply missing from it.
//
// The route merges every region (regionFanout.ts). A keyset page asks each region the same
// question (cursor, filters, limit) and merges by the key the pages were cut on; the legacy
// offset path merges every region's prefix as GET /v1/sandboxes does. These tests drive the real
// route, the real fan-out and the real cursor against a real HTTP peer: EU is local (the browser
// service is mocked to page its rows), us-east answers over HTTP, us-west does not answer.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { z } from 'zod';
import { parseListQuery, type ListQuery } from '../browsers/list';

process.env.PT_REGION = 'eu-west';
process.env.PT_REGIONAL_API = '1';

type Row = { id: string; created_at: string };
const at = (day: string) => `2026-01-${day}T00:00:00.000Z`;
// Newest first across both regions: u5 e4 u3 e2 tie_b tie_a u0. The two "tie" rows share a
// millisecond, so the id decides (descending), the same tie-break the SQL uses.
const EU: Row[] = [{ id: 'brw_e4', created_at: at('04') }, { id: 'brw_e2', created_at: at('02') }, { id: 'brw_tie_a', created_at: at('01') }];
const US: Row[] = [{ id: 'brw_u5', created_at: at('05') }, { id: 'brw_u3', created_at: at('03') },
  { id: 'brw_tie_b', created_at: at('01') }, { id: 'brw_u0', created_at: '2025-12-31T00:00:00.000Z' }];
const ORDER = ['brw_u5', 'brw_e4', 'brw_u3', 'brw_e2', 'brw_tie_b', 'brw_tie_a', 'brw_u0'];

/** One region's page, as listBrowsers answers it: keyset after the cursor, or the legacy offset. */
function regionPage(rows: Row[], q: Pick<ListQuery, 'limit' | 'offset' | 'after' | 'total'>) {
  const after = q.after;
  const rest = after ? rows.filter((r) => r.created_at < after.t || (r.created_at === after.t && r.id < after.i)) : rows;
  const from = q.offset ?? 0;
  const page = rest.slice(from, from + q.limit);
  return { rows: page, has_more: rest.length > from + q.limit, ...(q.total ? { total: rows.length } : {}) };
}

const peerCalls: Array<{ path: string; query: Record<string, string>; authorization: string | null; hop: string | null }> = [];
const us = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
  const url = new URL(req.url);
  peerCalls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), authorization: req.headers.get('authorization'), hop: req.headers.get('x-pt-proxied') });
  if (req.headers.get('authorization') !== 'Bearer pt_live_fixture') return Response.json({ code: 'unauthorized' }, { status: 401 });
  // The peer reads the same query the caller sent, the cursor included, exactly as the real route does.
  const queries: Record<string, string[]> = {};
  for (const [k, v] of url.searchParams) (queries[k] ??= []).push(v);
  const q = parseListQuery(queries, 'org_fixture');
  if ('error' in q) return Response.json({ error: q.error, code: q.code }, { status: 400 });
  return Response.json(regionPage(US, q));
} });
// A region that does not answer: nothing listens on this origin any more.
const gone = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
const goneOrigin = gone.url.origin;
gone.stop(true);
afterAll(() => us.stop(true));

let multiRegion = true;        // false: a single-region deployment (myDatacenters() null)
let granted = true;            // the org is enabled for the US regions
let westUp = false;            // us-west answers (at the us-east origin's fake)
const config = await import('../config');
mock.module('../config', () => ({
  ...config,
  browsersEnabled: () => true,
  orgGrantedRegions: () => granted ? ['eu-west', 'us-east', 'us-west'] : [],
  orgMayUseRegion: (_org: string, region: string) => region === 'eu-west' || granted,
  cfgJson: (key: string) => key === config.K.REGIONS ? {
    'eu-west': { label: 'EU', datacenters: ['eu-west'] },
    'us-east': { label: 'US East', datacenters: ['us-east'], api_origin: us.url.origin },
    'us-west': { label: 'US West', datacenters: ['us-west'], api_origin: westUp ? us.url.origin : goneOrigin },
  } : config.cfgJson(key),
}));
const regions = await import('../regions');
mock.module('../regions', () => ({ ...regions, myDatacenters: () => multiRegion ? ['eu-west'] : null }));

// Every mock keeps the module's real exports (the route needs, say, cursorAfter from the service).
const real = {
  service: await import('../browsers/service'),
  profiles: await import('../browsers/profiles'),
  proxy: await import('../browsers/proxy'),
  audit: await import('../audit'),
};
const listCalls: Array<Pick<ListQuery, 'limit' | 'offset' | 'after'>> = [];
mock.module('../browsers/service', () => ({
  ...real.service,
  listBrowsers: async (_auth: unknown, q: ListQuery) => {
    listCalls.push({ limit: q.limit, offset: q.offset, after: q.after });
    const page = regionPage(EU, q);
    return { ...page, next_cursor: null };
  },
}));
mock.module('../browsers/profiles', () => ({ ...real.profiles, profileLoader: async () => async () => {} }));
mock.module('../browsers/proxy', () => ({ ...real.proxy, ProxyInput: z.object({ type: z.string() }).passthrough(), checkProxy: () => {} }));
mock.module('../audit', () => ({ ...real.audit, audit: async () => {} }));

const { browsersRoute } = await import('./browsers');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_fixture', role: 'member', apiKeyId: 'key_fixture' }); await next(); });
app.route('/v1/browsers', browsersRoute);

const list = (query = '', headers: Record<string, string> = {}) =>
  app.request(`https://eu.example.test/v1/browsers${query}`, { headers: { authorization: 'Bearer pt_live_fixture', ...headers } });

beforeEach(() => { peerCalls.length = 0; listCalls.length = 0; multiRegion = true; granted = true; westUp = false; });

// ── keyset ──────────────────────────────────────────────────────────────────

test('a cursor pages the merged list in order: every row once, each page the global top n', async () => {
  westUp = true;      // both US regions answer (from the same fake), so nothing is missing
  const seen: string[] = [];
  let query = '?limit=2';
  const cursors: string[] = [];
  for (let i = 0; i < 10; i++) {
    const res = await list(query);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.rows.length).toBeLessThanOrEqual(2);
    seen.push(...body.rows.map((r: Row) => r.id));
    expect(body.regions.unavailable).toEqual([]);
    if (!body.has_more) { expect(body.next_cursor).toBeNull(); break; }
    cursors.push(body.next_cursor);
    query = `?limit=2&cursor=${encodeURIComponent(body.next_cursor)}`;
  }
  expect(seen).toEqual(ORDER);
  // Every region was asked the caller's own question: the same cursor and limit, its credential, the hop header.
  const withCursor = peerCalls.filter((p) => p.query.cursor);
  expect(withCursor.length).toBeGreaterThan(0);
  for (const p of peerCalls) expect(p).toMatchObject({ path: '/v1/browsers', authorization: 'Bearer pt_live_fixture', hop: '1' });
  expect(new Set(withCursor.map((p) => p.query.cursor))).toEqual(new Set(cursors));
  expect(peerCalls.every((p) => p.query.limit === '2' && p.query.offset === undefined)).toBe(true);
  // The local page had the cursor's position, not an offset.
  expect(listCalls.every((c) => c.limit === 2 && c.offset === null)).toBe(true);
  expect(listCalls.slice(1).every((c) => c.after !== null)).toBe(true);
});

test('a live list carries the total of every region that answered; a silent region is named', async () => {
  const res = await list('?limit=3');
  const body = await res.json() as any;
  expect(body.rows.map((r: Row) => r.id)).toEqual(['brw_u5', 'brw_e4', 'brw_u3']);
  expect(body.total).toBe(EU.length + US.length);
  expect(body.has_more).toBe(true);
  expect(body.regions.asked).toEqual(['us-east', 'us-west']);
  expect(body.regions.unavailable.map((r: { region: string }) => r.region)).toEqual(['us-west']);
  expect(res.headers.get('x-pt-unavailable-regions')).toBe('us-west');
  // A history list counts only when asked.
  const hist = await (await list('?limit=3&status=all')).json() as any;
  expect(hist.total).toBeUndefined();
  expect((await (await list('?limit=3&status=all&include=total')).json() as any).total).toBe(EU.length + US.length);
});

test('the filters reach every region with the page', async () => {
  await list('?limit=5&status=paused,running&metadata[owner]=u1&profile_id=bpf_1&created_after=2026-01-01');
  expect(peerCalls).toHaveLength(1);
  expect(peerCalls[0].query).toMatchObject({
    limit: '5', status: 'paused,running', 'metadata[owner]': 'u1', profile_id: 'bpf_1', created_after: '2026-01-01',
  });
});

test('a malformed list is a 400 before any region is asked', async () => {
  for (const q of ['?limit=0', '?status=bogus', '?cursor=c1.forged.sig', '?offset=1&cursor=x']) {
    const res = await list(q);
    expect([q, res.status]).toEqual([q, 400]);
  }
  expect(peerCalls).toHaveLength(0);
  expect(listCalls).toHaveLength(0);
});

// ── legacy offset ───────────────────────────────────────────────────────────

test('offset: newest first, offset after the merge, totals summed, a silent region named', async () => {
  const res = await list('?limit=2&offset=2');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  // Offsetting each region separately would give [tie_b, tie_a]; the global page is u3, e2.
  expect(body.rows.map((r: Row) => r.id)).toEqual(['brw_u3', 'brw_e2']);
  expect(body.total).toBe(EU.length + US.length);
  expect(body.has_more).toBe(true);
  expect(typeof body.next_cursor).toBe('string');
  expect(body.regions.asked).toEqual(['us-east', 'us-west']);
  expect(body.regions.unavailable.map((r: { region: string }) => r.region)).toEqual(['us-west']);
  expect(typeof body.regions.unavailable[0].error).toBe('string');
  expect(res.headers.get('x-pt-unavailable-regions')).toBe('us-west');
  // Each region is asked for the whole prefix (offset + limit) from its start.
  expect(listCalls).toEqual([{ limit: 4, offset: 0, after: null }]);
  expect(peerCalls).toHaveLength(1);
  expect(peerCalls[0]).toMatchObject({ path: '/v1/browsers', authorization: 'Bearer pt_live_fixture', hop: '1' });
  expect(peerCalls[0].query).toMatchObject({ limit: '4', offset: '0' });
  // Its next_cursor continues where the offset page ended.
  const next = await (await list(`?limit=2&cursor=${encodeURIComponent(body.next_cursor)}`)).json() as any;
  expect(next.rows.map((r: Row) => r.id)).toEqual(['brw_tie_b', 'brw_tie_a']);
});

test('offset: the last page ends the merged list, and a tie on created_at is broken by id', async () => {
  const body = await (await list('?limit=3&offset=4')).json() as any;
  expect(body.rows.map((r: Row) => r.id)).toEqual(['brw_tie_b', 'brw_tie_a', 'brw_u0']);
  expect(body.total).toBe(7);
  expect(body.has_more).toBe(false);
  expect(body.next_cursor).toBeNull();
  const all = await (await list('?limit=50&offset=0')).json() as any;
  expect(all.rows.map((r: Row) => r.id)).toEqual(ORDER);
});

test('a merged offset past 10000 rows is refused, as GET /v1/sandboxes refuses it', async () => {
  const res = await list('?limit=50&offset=9990');
  expect(res.status).toBe(400);
  expect(((await res.json()) as any).code).toBe('pagination_limit');
  expect(peerCalls).toHaveLength(0);
});

// ── who is asked ────────────────────────────────────────────────────────────

test('?regions=all asks every region for an org that is not enabled for them', async () => {
  granted = false;
  const body = await (await list('?regions=all&limit=50')).json() as any;
  expect(body.rows).toHaveLength(7);
  expect(peerCalls).toHaveLength(1);
  expect(peerCalls[0].query.regions).toBeUndefined();     // the target answers for itself
});

test('an org enabled only for this region, or ?regions=local, gets the local list', async () => {
  granted = false;
  const res = await list('?limit=2');
  expect(await res.json()).toEqual({ rows: EU.slice(0, 2), total: 3, has_more: true, next_cursor: null });
  expect(res.headers.get('x-pt-unavailable-regions')).toBeNull();
  granted = true;
  expect(await (await list('?regions=local&limit=2&offset=1')).json()).toEqual({ rows: EU.slice(1, 3), total: 3, has_more: false, next_cursor: null });
  expect(listCalls.map((c) => [c.limit, c.offset])).toEqual([[2, null], [2, 1]]);
  expect(peerCalls).toHaveLength(0);
});

test('a single-region deployment never fans out, even when asked to', async () => {
  multiRegion = false;
  const body = await (await list('?regions=all&limit=2&offset=1')).json();
  expect(body).toEqual({ rows: EU.slice(1, 3), total: 3, has_more: false, next_cursor: null });
  expect(peerCalls).toHaveLength(0);
});

test('a list that already hopped answers for its own region only (the loop guard)', async () => {
  const body = await (await list('?regions=all&limit=2', { 'x-pt-proxied': '1' })).json();
  expect(body).toEqual({ rows: EU.slice(0, 2), total: 3, has_more: true, next_cursor: null });
  expect(peerCalls).toHaveLength(0);
});
