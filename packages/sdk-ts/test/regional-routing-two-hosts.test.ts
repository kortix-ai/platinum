// Regional routing against two real HTTP servers on loopback: a default host
// (the api.platinum.dev role) and a regional host (us-east.api.platinum.dev).
// Real fetch, real sockets, one shared store, like the two control planes that
// share an organization. The default host serves eu-west itself and FORWARDS
// every us-east call to the regional host, counting each forward: the hop the
// SDK exists to skip. No mock fetch: what crosses the wire is what is asserted.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Server } from 'bun';
import { Platinum } from '../src/index';
import { __resetRegionalRoutes } from '../src/regional';

type Row = { id: string; region: string; kind: 'sandbox' | 'browser'; deleted: boolean };

const rows = new Map<string, Row>();
const hits = { home: [] as string[], regional: [] as string[] };
let forwards = 0;
let regionalStatus = 0;     // when set, the regional EDGE answers every client request with it (no Platinum code)
let cpStatus = 0;           // when set, the regional CONTROL PLANE answers every request with it (a Platinum code)
let cpCode = 'no_capacity'; // the code it answers with
let seq = 0;
// Where a create that names no region lands, read alike by both control planes (the server's config):
// the organization's default browser region, and each template's region. Unset: the serving control plane's.
let browserDefault: string | null = null;
const templateRegion: Record<string, string> = { 'us-tpl': 'us-east' };
let usGranted = true;       // false: the organization may no longer use us-east (403 region_not_enabled)
let saveThen500 = false;    // the us-east control plane commits a create, then answers 500 (api/sandboxes.ts, 2026-11-13)

let home: Server;
let regional: Server;
let HOME = '';
let REGIONAL = '';          // where the regional control plane listens (the default host forwards here)
let PUBLIC_REGIONAL = '';   // the regional host the API advertises to clients (api_url)

const json = (status: number, body: unknown) => Response.json(body, { status });

function view(r: Row) {
  if (r.kind === 'browser') return { id: r.id, status: r.deleted ? 'deleted' : 'running', region: r.region, sandbox_id: `sbx_of_${r.id}` };
  return { id: r.id, state: r.deleted ? 'deleted' : 'running', region: r.region, api_url: r.region === 'us-east' ? PUBLIC_REGIONAL : HOME, host_id: 'h1' };
}

// One control plane. `mine` is the region it owns; anything else it forwards.
function controlPlane(mine: 'eu-west' | 'us-east', log: string[]) {
  return async (req: Request): Promise<Response> => {
    if (req.headers.get('authorization') !== 'Bearer tok') return json(401, { code: 'unauthorized' });
    const url = new URL(req.url);
    log.push(`${req.method} ${url.pathname}`);
    // A failing regional edge: requests from clients fail, the control planes' own hop does not.
    if (mine === 'us-east' && regionalStatus && req.headers.get('x-pt-proxied') !== '1') {
      return new Response(`<html>${regionalStatus} Bad Gateway</html>`, { status: regionalStatus, headers: { 'content-type': 'text/html' } });
    }
    // The regional control plane itself refusing: every caller, forwarded or not, gets the same answer.
    if (mine === 'us-east' && cpStatus) return json(cpStatus, { code: cpCode, error: 'no placeable host' });
    if (url.pathname === '/v1/regions') return json(200, [{ region: 'eu-west', label: 'EU West', api_url: HOME }, { region: 'us-east', label: 'US East', api_url: PUBLIC_REGIONAL }]);
    const m = /^\/v1\/(sandboxes|browsers)(?:\/([^/]+))?(\/.*)?$/.exec(url.pathname);
    if (!m) return json(404, { code: 'not_found' });
    const kind = m[1] === 'sandboxes' ? 'sandbox' : 'browser';
    if (!m[2]) {
      if (req.method === 'GET') return json(200, { rows: [...rows.values()].filter((r) => r.kind === kind && !r.deleted).map(view), total: 0, has_more: false });
      const body = await req.json() as { region?: string; template?: string };
      // A default the organization may no longer use is no default (api/browsers.ts).
      const preset = kind === 'browser' ? (browserDefault === 'us-east' && !usGranted ? null : browserDefault) : templateRegion[body.template ?? ''];
      const region = body.region ?? preset ?? mine;
      if (region === 'us-east' && !usGranted) return json(403, { code: 'region_not_enabled', error: "region 'us-east' is not enabled for this organization", region });
      if (region !== mine) { forwards++; return forward(req, url, body); }
      const id = `${kind === 'sandbox' ? 'sbx' : 'brw'}_${mine === 'us-east' ? 'US' : 'EU'}${++seq}`;
      rows.set(id, { id, region, kind, deleted: false });
      if (saveThen500 && mine === 'us-east') return json(500, { code: 'internal', error: 'committed, then failed to answer' });
      return json(201, view(rows.get(id)!));
    }
    const row = rows.get(m[2]);
    const missing = () => json(404, { code: kind === 'sandbox' ? 'sandbox_not_found' : 'not_found' });
    if (!row) return missing();
    // The regional control plane's database holds only its own region's rows.
    if (row.region !== mine && mine === 'us-east') return missing();
    if (row.region !== mine) { forwards++; return forward(req, url); }
    if (req.method === 'DELETE') { row.deleted = true; return json(200, { id: row.id, status: 'deleted' }); }
    if (m[3] === '/exec') return json(200, { result: { stdout: `ran in ${mine}`, exit_code: 0 } });
    if (m[3] === '/cdp-url') return json(200, { id: row.id, cdp_url: `ws://${mine}.invalid/cdp`, expires_at: new Date().toISOString() });
    return json(200, view(row));
  };
}

// The default host's hop to the region that owns the resource.
async function forward(req: Request, url: URL, body?: unknown): Promise<Response> {
  const res = await fetch(REGIONAL + url.pathname + url.search, {
    method: req.method,
    headers: { authorization: req.headers.get('authorization')!, 'content-type': 'application/json', 'x-pt-proxied': '1' },
    body: body !== undefined ? JSON.stringify(body) : req.method === 'GET' || req.method === 'DELETE' ? undefined : await req.text(),
  });
  return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json' } });
}

beforeAll(() => {
  regional = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: controlPlane('us-east', hits.regional) });
  home = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: controlPlane('eu-west', hits.home) });
  // Loopback names on both sides: pinnableOrigin() accepts loopback ↔ loopback over http.
  HOME = `http://127.0.0.1:${home.port}`;
  REGIONAL = `http://localhost:${regional.port}`;
});
// A loopback port nothing listens on: connecting is refused at once.
function closedPort(): string {
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
  const port = s.port;
  s.stop(true);
  return `http://localhost:${port}`;
}
afterAll(() => { home.stop(true); regional.stop(true); });
beforeEach(() => {
  __resetRegionalRoutes();
  hits.home.length = 0; hits.regional.length = 0;
  forwards = 0; regionalStatus = 0; cpStatus = 0;
  browserDefault = null; usGranted = true; saveThen500 = false; cpCode = 'no_capacity';
  PUBLIC_REGIONAL = REGIONAL;
});

const client = (extra: object = {}) => new Platinum({ token: 'tok', apiUrl: HOME, regionalRouting: true, retries: 0, ...extra });

describe('two hosts, real sockets', () => {
  test('without routing, every us-east call takes the forwarding hop', async () => {
    const c = client({ regionalRouting: false });
    const sbx = await c.sandboxes.create({ template: 't', region: 'us-east' });
    await c.sandboxes.get(sbx.id);
    await c.sandboxes.delete(sbx.id);
    const b = await c.browsers.create({ region: 'us-east' });
    await c.browsers.cdpUrl(b.id);
    await c.browsers.delete(b.id);
    expect(forwards).toBe(6);
  });

  test('with routing, a us-east sandbox and browser never take the hop: create, get, exec, cdp-url, delete', async () => {
    const c = client();
    const sbx = await c.sandboxes.create({ template: 't', region: 'us-east' });
    expect(sbx.client.apiUrl).toBe(REGIONAL);
    expect((await sbx.exec('true')).stdout).toBe('ran in us-east');
    await client().sandboxes.get(sbx.id);              // a fresh client, as an adapter makes per call
    await client().sandboxes.delete(sbx.id);
    const b = await c.browsers.create({ region: 'us-east' });
    expect((await c.browsers.cdpUrl(b.id)).cdp_url).toBe('ws://us-east.invalid/cdp');
    await c.browsers.delete(b.id);
    expect(forwards).toBe(0);
    // The default host was asked once, for the region map; nothing about us-east resources.
    expect(hits.home).toEqual(['GET /v1/regions']);
  });

  test('eu-west resources and region-less creates stay on the default host', async () => {
    const c = client();
    const sbx = await c.sandboxes.create({ template: 't' });
    await c.sandboxes.delete(sbx.id);
    const b = await c.browsers.create({ region: 'eu-west' });
    await c.browsers.delete(b.id);
    expect(hits.regional).toEqual([]);
    expect(hits.home.filter((h) => h !== 'GET /v1/regions')).toEqual([
      'POST /v1/sandboxes', `DELETE /v1/sandboxes/${sbx.id}`, 'POST /v1/browsers', `DELETE /v1/browsers/${b.id}`,
    ]);
  });

  test('a regional host that cannot be reached: the create and the reads go through the default host and succeed', async () => {
    PUBLIC_REGIONAL = closedPort();       // its DNS or edge is down; the control planes still talk
    const c = client();
    const sbx = await c.sandboxes.create({ template: 't', region: 'us-east' });
    expect((await c.sandboxes.get(sbx.id)).state).toBe('running');
    await c.sandboxes.delete(sbx.id);
    // Refused before anything was sent, so even the create could go to the default host,
    // and the down host is skipped after that: no second refused connect.
    expect(hits.home).toEqual(['GET /v1/regions', 'POST /v1/sandboxes', `GET /v1/sandboxes/${sbx.id}`, `DELETE /v1/sandboxes/${sbx.id}`]);
    expect(forwards).toBe(3);
  });

  test('a regional 5xx on a read: the default host serves it, once', async () => {
    const c = client();
    const sbx = await c.sandboxes.create({ template: 't', region: 'us-east' });
    regionalStatus = 502;
    const got = await c.sandboxes.get(sbx.id);
    expect(got.state).toBe('running');
    expect(hits.home.at(-1)).toBe(`GET /v1/sandboxes/${sbx.id}`);
    // A 5xx is not "down": the next call tries the regional host again.
    regionalStatus = 0;
    await c.sandboxes.get(sbx.id);
    expect(hits.regional.at(-1)).toBe(`GET /v1/sandboxes/${sbx.id}`);
    expect(hits.home.filter((h) => h.startsWith('GET /v1/sandboxes/')).length).toBe(1);
  });

  test("the regional control plane's own 503 stands: the default host would only forward it back", async () => {
    const c = client();
    const sbx = await c.sandboxes.create({ template: 't', region: 'us-east' });
    cpStatus = 503;
    const before = hits.home.length;
    await expect(c.sandboxes.get(sbx.id)).rejects.toMatchObject({ status: 503, code: 'no_capacity' });
    expect(hits.home.length).toBe(before);
  });

  test('a regional 5xx on exec does not resend it: the command may have run', async () => {
    const c = client();
    const sbx = await c.sandboxes.create({ template: 't', region: 'us-east' });
    regionalStatus = 500;
    await expect(sbx.exec('true')).rejects.toMatchObject({ status: 500 });
    expect(hits.home.filter((h) => h.endsWith('/exec'))).toEqual([]);
  });

  test('a resource the regional host does not have: 404 there, found through the default host', async () => {
    const c = client();
    await c.regions.list();                       // the region map: us-east → the regional host
    const eu = await c.sandboxes.create({ template: 't' });
    // Teach the SDK a wrong home for it, as a stale list row would.
    c._routes!.learn('GET', '/v1/sandboxes', { rows: [{ id: eu.id, region: 'us-east', api_url: REGIONAL }] });
    const got = await c.sandboxes.get(eu.id);
    expect(got.id).toBe(eu.id);
    expect(hits.regional).toEqual([`GET /v1/sandboxes/${eu.id}`]);
    expect(hits.home.at(-1)).toBe(`GET /v1/sandboxes/${eu.id}`);
  });
});

describe('creates that name no region, two hosts', () => {
  test("an organization whose browsers default to us-east: the first create takes the hop, the next go straight, naming us-east", async () => {
    browserDefault = 'us-east';
    const c = client();
    const first = await c.browsers.create();
    const later = [await client().browsers.create(), await client().browsers.create(), await c.browsers.create()];
    expect([first, ...later].map((b) => b.region)).toEqual(['us-east', 'us-east', 'us-east', 'us-east']);
    expect(forwards).toBe(1);
    expect(hits.home.filter((h) => h.startsWith('POST'))).toEqual(['POST /v1/browsers']);
    expect(hits.regional.filter((h) => h.startsWith('POST'))).toEqual(['POST /v1/browsers', 'POST /v1/browsers', 'POST /v1/browsers', 'POST /v1/browsers']);
    // And what they made is then served where it lives.
    await c.browsers.delete(later[0].id);
    expect(forwards).toBe(1);
  });

  test('a us-east template\'s sandboxes: the first create takes the hop, the next go straight; a global template\'s stay home', async () => {
    const c = client();
    await c.sandboxes.create({ template: 'us-tpl' });
    const s2 = await c.sandboxes.create({ template: 'us-tpl' });
    const eu = [await c.sandboxes.create({ template: 'pt-base' }), await c.sandboxes.create({ template: 'pt-base' })];
    expect(s2.client.apiUrl).toBe(REGIONAL);
    expect(eu.map((s) => s.client.apiUrl)).toEqual([HOME, HOME]);
    expect(forwards).toBe(1);
  });

  test('the regional host cannot be reached: learned creates go to the default host, region-less, and succeed', async () => {
    browserDefault = 'us-east';
    const c = client();
    await c.browsers.create();
    PUBLIC_REGIONAL = closedPort();
    c._routes!.learn('GET', '/v1/regions', [{ region: 'eu-west', api_url: HOME }, { region: 'us-east', api_url: PUBLIC_REGIONAL }]);
    const b = await c.browsers.create();
    expect(b.region).toBe('us-east');
    expect(forwards).toBe(2);
  });

  test('the regional edge answers 502: the learned create stands (it may have been made); the default host is not asked', async () => {
    browserDefault = 'us-east';
    const c = client();
    await c.browsers.create();
    regionalStatus = 502;
    await expect(c.browsers.create()).rejects.toMatchObject({ status: 502 });
    expect(forwards).toBe(1);
    expect(hits.home.filter((h) => h.startsWith('POST'))).toEqual(['POST /v1/browsers']);
  });

  test('a us-east control plane that saves the sandbox and answers 500: exactly one sandbox is made', async () => {
    const c = client();
    await c.sandboxes.create({ template: 'us-tpl' });
    const before = [...rows.values()].filter((r) => r.kind === 'sandbox' && r.region === 'us-east').length;
    saveThen500 = true;
    await expect(c.sandboxes.create({ template: 'us-tpl' })).rejects.toMatchObject({ status: 500 });
    saveThen500 = false;
    expect([...rows.values()].filter((r) => r.kind === 'sandbox' && r.region === 'us-east').length).toBe(before + 1);
    expect(forwards).toBe(1);
  });

  test("the us-east control plane refuses with 503 capacity (nothing made): the create goes home, which forwards it to the same refusal", async () => {
    browserDefault = 'us-east';
    const c = client({ retries: 1 });
    await c.browsers.create();
    cpStatus = 503; cpCode = 'capacity';
    const before = hits.regional.length;
    await expect(c.browsers.create()).rejects.toMatchObject({ status: 503, code: 'capacity' });
    expect(hits.home.filter((h) => h.startsWith('POST')).length).toBeGreaterThanOrEqual(2);
    expect(forwards).toBeGreaterThanOrEqual(2);
    expect(hits.regional.length).toBeGreaterThan(before);
  });

  test('retries: 0: the same refusal stands on the regional host; nothing is sent again', async () => {
    browserDefault = 'us-east';
    const c = client();                                   // retries: 0
    await c.browsers.create();
    cpStatus = 503; cpCode = 'capacity';
    await expect(c.browsers.create()).rejects.toMatchObject({ status: 503, code: 'capacity' });
    expect(hits.home.filter((h) => h.startsWith('POST'))).toEqual(['POST /v1/browsers']);
  });

  test('the organization lost its us-east grant: the learned create is refused there, goes home region-less, lands in eu-west, and that is learned', async () => {
    browserDefault = 'us-east';
    const c = client();
    await c.browsers.create();
    usGranted = false;
    const b = await c.browsers.create();
    expect(b.region).toBe('eu-west');
    const next = await c.browsers.create();
    expect(next.region).toBe('eu-west');
    expect(hits.regional.filter((h) => h.startsWith('POST'))).toEqual(['POST /v1/browsers', 'POST /v1/browsers']);
    expect(hits.home.filter((h) => h.startsWith('POST'))).toEqual(['POST /v1/browsers', 'POST /v1/browsers', 'POST /v1/browsers']);
  });
});
