// CREATE REGION LOOKUP (src/regional.ts): before the first region-less create of
// a caller, the client reads GET /v1/me once (single flight) and, when its
// create_region / browser_create_region names a region with a host in the map,
// sends that create, and every create waiting with it, straight to that region's
// host with the region named. Without an answer it behaves as before: the
// default host, region-less, learning from the answer (regional-creates.test.ts).
//
// Every test talks through a recording fetch on the hosted API's own hosts.
// Nothing leaves the process.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Platinum } from '../src/index';
import { __resetRegionalRoutes, regionalRuntime, LANDED_TTL_MS, createRegionKind } from '../src/regional';
import { retryRuntime } from '../src/retry';

const HOME = 'https://api.platinum.dev';
const US = 'https://us-east.api.platinum.dev';
const N = 100;

type Call = { method: string; origin: string; path: string; auth: string; body: any };
type Handler = (c: Call) => Response | Promise<Response>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refused = () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); };

function recorder(handler: Handler) {
  const calls: Call[] = [];
  const fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    const call: Call = {
      method: init?.method ?? 'GET', origin: u.origin, path: u.pathname,
      auth: new Headers(init?.headers).get('authorization') ?? '',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return handler(call);
  }) as typeof globalThis.fetch;
  const seen = () => calls.map((c) => `${c.method} ${c.origin}${c.path}${c.body?.region ? ' ' + c.body.region : ''}`);
  const me = () => calls.filter((c) => c.path === '/v1/me');
  const creates = () => calls.filter((c) => c.method === 'POST');
  return { calls, fetch, seen, me, creates };
}

let seq = 0;
/** Prod for an organization whose default template and default browser region are in us-east: a region-less
 *  create lands in us-east whichever host takes it. GET /v1/me answers `me` after a macrotask, so every create
 *  of a burst is already waiting when it does. */
function prod(me: Record<string, unknown> | (() => Response | Promise<Response>) = { create_region: 'us-east', browser_create_region: 'us-east' }): Handler {
  return async (c) => {
    if (c.path === '/v1/me') {
      await new Promise((res) => setTimeout(res, 1));
      return typeof me === 'function' ? me() : json(200, { orgId: 'org_1', role: 'org', ...me });
    }
    if (c.path === '/v1/regions') return json(200, [{ region: 'eu-west', api_url: HOME }, { region: 'us-east', api_url: US }]);
    if (c.method === 'POST' && c.path === '/v1/browsers') {
      return json(201, { id: `brw_${++seq}`, status: 'running', region: c.body?.region ?? 'us-east', cdp_url: 'wss://x/cdp' });
    }
    if (c.method === 'POST' && c.path === '/v1/sandboxes') {
      const region = c.body?.region ?? 'us-east';
      return json(201, { id: `sbx_${++seq}`, state: 'running', host_id: 'h1', region, api_url: region === 'us-east' ? US : HOME });
    }
    return json(200, { id: c.path.split('/').pop(), status: 'running', region: 'us-east' });
  };
}

const realClock = { ...regionalRuntime };
const realRetry = { ...retryRuntime };
let clock = 1_000_000;
const saved = { routing: process.env.PLATINUM_REGIONAL_ROUTING, creates: process.env.PLATINUM_REGIONAL_CREATES };
beforeEach(() => {
  __resetRegionalRoutes();
  clock = 1_000_000;
  seq = 0;
  regionalRuntime.now = () => clock;
  retryRuntime.sleep = async () => true;
  delete process.env.PLATINUM_REGIONAL_ROUTING;
  delete process.env.PLATINUM_REGIONAL_CREATES;
  delete process.env.PLATINUM_API_URL;
  delete process.env.PT_API_URL;
});
afterEach(() => {
  Object.assign(regionalRuntime, realClock);
  Object.assign(retryRuntime, realRetry);
  for (const [k, v] of [['PLATINUM_REGIONAL_ROUTING', saved.routing], ['PLATINUM_REGIONAL_CREATES', saved.creates]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

const hosted = (fetch: typeof globalThis.fetch, extra: object = {}) => new Platinum({ token: 'pt_live_tok', fetch, ...extra });

describe('a fresh client\'s first burst', () => {
  test(`${N} concurrent region-less sandbox creates: one GET /v1/me, then all ${N} straight to us-east, naming it`, async () => {
    const r = recorder(prod());
    const c = hosted(r.fetch);
    const made = await Promise.all(Array.from({ length: N }, (_, i) => c.sandboxes.create({ name: `s${i}` })));
    const where = new Map<string, number>();
    for (const x of r.creates()) where.set(`${x.origin} ${x.body.region ?? '(no region)'}`, (where.get(`${x.origin} ${x.body.region ?? '(no region)'}`) ?? 0) + 1);
    expect(Object.fromEntries(where)).toEqual({ [`${US} us-east`]: N });
    expect(r.me().map((x) => `${x.method} ${x.origin}${x.path}`)).toEqual([`GET ${HOME}/v1/me`]);
    expect(r.me()[0].auth).toBe('Bearer pt_live_tok');
    // The body is the caller's plus the region; each handle is pinned to us-east.
    expect(r.creates().find((x) => x.body.name === 's7')!.body).toEqual({ name: 's7', region: 'us-east' });
    expect(made.every((s) => s.client.apiUrl === US)).toBe(true);
  });

  test(`${N} concurrent region-less browser creates from clients made per call: one GET /v1/me, all to us-east`, async () => {
    const r = recorder(prod());
    await Promise.all(Array.from({ length: N }, () => hosted(r.fetch).browsers.create()));
    expect(r.me().length).toBe(1);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region}`)).toEqual(Array(N).fill(`${US} us-east`));
  });

  test('sandboxes and browsers of one caller share the one read', async () => {
    const r = recorder(prod());
    const c = hosted(r.fetch);
    await Promise.all([c.sandboxes.create({}), c.browsers.create(), c.sandboxes.create({ template: 'pt-base' })]);
    expect(r.me().length).toBe(1);
    expect(r.creates().map((x) => x.origin)).toEqual([US, US, US]);
  });

  test('two tokens in one process: one read each, never shared', async () => {
    const r = recorder(prod());
    await Promise.all([
      new Platinum({ token: 'pt_live_a', fetch: r.fetch }).sandboxes.create({}),
      new Platinum({ token: 'pt_live_b', fetch: r.fetch }).sandboxes.create({}),
      new Platinum({ token: 'pt_live_a', fetch: r.fetch }).sandboxes.create({}),
    ]);
    expect(r.me().map((x) => x.auth).sort()).toEqual(['Bearer pt_live_a', 'Bearer pt_live_b']);
  });

  test('only one kind answered: the other kind learns as before', async () => {
    const r = recorder(prod({ create_region: 'us-east' }));
    const c = hosted(r.fetch);
    await c.sandboxes.create({});
    await c.browsers.create();
    await c.browsers.create();
    expect(r.seen().filter((x) => !x.endsWith('/v1/me'))).toEqual([
      `POST ${US}/v1/sandboxes us-east`,
      `POST ${HOME}/v1/browsers`,
      `POST ${US}/v1/browsers us-east`,
    ]);
    expect(r.me().length).toBe(1);
  });

  test('a region served by the default host changes nothing: region-less, to the default host', async () => {
    const r = recorder(prod({ create_region: 'eu-west', browser_create_region: 'eu-west' }));
    const c = hosted(r.fetch);
    await Promise.all([c.sandboxes.create({}), c.browsers.create()]);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual([`${HOME} -`, `${HOME} -`]);
  });
});

describe('falls back to what it did before', () => {
  test.each([
    ['a 500', () => json(500, { code: 'internal', error: 'x' })],
    ['a 404 (an API without the route)', () => json(404, { code: 'not_found', error: 'no such route' })],
    ['a connection that never opened', () => refused()],
    ['an answer without the fields (an API before them)', () => json(200, { orgId: 'org_1', role: 'org' })],
    ['a value that is not a region name', () => json(200, { create_region: 'https://evil.example', browser_create_region: 42 })],
    ['not JSON', () => new Response('<html>oops</html>', { status: 200 })],
  ])('%s: one read, and the burst goes to the default host, region-less', async (_n, me) => {
    const r = recorder(prod(me));
    const c = hosted(r.fetch);
    await Promise.all(Array.from({ length: 10 }, () => c.sandboxes.create({})));
    expect(r.me().length).toBe(1);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual(Array(10).fill(`${HOME} -`));
    // The first answer taught where they land, as before: the next goes to us-east.
    await c.sandboxes.create({});
    expect(r.seen().at(-1)).toBe(`POST ${US}/v1/sandboxes us-east`);
    expect(r.me().length).toBe(1);
  });

  test('a region the map holds no host for teaches nothing: the burst goes as before, with no wait for GET /v1/regions', async () => {
    const r = recorder(prod({ create_region: 'ap-south' }));
    const c = hosted(r.fetch);
    await Promise.all(Array.from({ length: 5 }, () => c.sandboxes.create({})));
    expect(r.seen().slice(0, 2)).toEqual([`GET ${HOME}/v1/me`, `POST ${HOME}/v1/sandboxes`]);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual(Array(5).fill(`${HOME} -`));
  });

  test('a read that does not answer in time: the create goes on to the default host; the late answer teaches the next', async () => {
    let answer: (r: Response) => void = () => {};
    let asked: () => void = () => {};
    const reached = new Promise<void>((res) => { asked = res; });
    const base = prod(() => new Promise<Response>((res) => { answer = res; asked(); }));
    // The default host's answer names no region: only the late GET /v1/me answer can teach where creates land.
    const r = recorder((c) => c.method === 'POST' && c.origin === HOME
      ? json(201, { id: `sbx_${++seq}`, state: 'running', host_id: 'h1' }) : base(c));
    // CREATE_REGION_READ_MS passes at once.
    regionalRuntime.after = () => ({ wait: Promise.resolve(), cancel: () => {} });
    const c = hosted(r.fetch);
    await c.sandboxes.create({ name: 'first' });
    expect(r.creates().map((x) => x.origin)).toEqual([HOME]);
    await reached;                                     // the read reached the server, unanswered
    answer(json(200, { create_region: 'us-east' }));
    await new Promise((res) => setTimeout(res, 5));
    await c.sandboxes.create({});
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual([`${HOME} -`, `${US} us-east`]);
    expect(r.me().length).toBe(1);
  });

  test('the wait for the read does not use up the create\'s retries: a short timeout, a read that hangs, a retryable 503', async () => {
    let posts = 0;
    const base = prod(() => new Promise<Response>(() => {}));
    const r = recorder((c) => c.method === 'POST' && ++posts === 1
      ? new Response(JSON.stringify({ code: 'capacity', error: 'no room', retryable: true }), { status: 503, headers: { 'retry-after': '0' } })
      : base(c));
    const c = hosted(r.fetch, { timeoutMs: 300 });
    const s = await c.sandboxes.create({});
    expect(s.id).toBeDefined();
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual([`${HOME} -`, `${HOME} -`]);
  });

  test('a create never waits past its own deadline for the read', async () => {
    const r = recorder(prod(() => new Promise<Response>(() => {})));
    const c = hosted(r.fetch, { timeoutMs: 50 });
    const t0 = Date.now();
    const out = await c.sandboxes.create({}).then((v) => v, (e) => e);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r.creates().map((x) => x.origin)).toEqual([HOME]);
    expect(out.id).toBeDefined();
  });

  test('a learned create refused for its region drops what the read said: the next goes to the default host, not back', async () => {
    let usRefuses = true;
    const base = prod();
    const r = recorder((c) => {
      if (c.method === 'POST' && c.origin === US && usRefuses) return json(403, { code: 'region_not_enabled', error: 'x', region: 'us-east' });
      // The default host's own answer carries no region: nothing to learn from it.
      if (c.method === 'POST' && c.origin === HOME) return json(201, { id: `sbx_${++seq}`, state: 'running', host_id: 'h1' });
      return base(c);
    });
    const c = hosted(r.fetch);
    await c.sandboxes.create({});
    await c.sandboxes.create({});
    expect(r.seen().filter((x) => !x.endsWith('/v1/me'))).toEqual([
      `POST ${US}/v1/sandboxes us-east`,
      `POST ${HOME}/v1/sandboxes`,
      `POST ${HOME}/v1/sandboxes`,
    ]);
    expect(r.me().length).toBe(1);
    usRefuses = false;
  });
});

describe('when it reads, and when it does not', () => {
  test('one read per LANDED_TTL_MS: a fresh landing never waits for it; after it, the next create reads again', async () => {
    const r = recorder(prod());
    const c = hosted(r.fetch);
    await c.sandboxes.create({});
    clock += LANDED_TTL_MS - 1;
    await c.sandboxes.create({});
    expect(r.me().length).toBe(1);
    clock += 2;
    await c.sandboxes.create({});
    expect(r.me().length).toBe(2);
    expect(r.creates().map((x) => x.origin)).toEqual([US, US, US]);
  });

  test('a create that names a region, a template other than pt-base, or a field that can move it: no read', async () => {
    const r = recorder(prod());
    const c = hosted(r.fetch);
    await c.sandboxes.create({ region: 'eu-west' });
    await c.sandboxes.create({ template: 'my-template' });
    await c.sandboxes.create({ image: { base_image: 'node:22' } } as any);
    await c.browsers.create({ region: 'us-east' });
    await c.request('POST', '/v1/sandboxes', {}, { headers: { 'idempotency-key': 'k-12345678' } });
    expect(r.me()).toEqual([]);
  });

  test.each([
    ['regionalRouting: false', () => ({ extra: { regionalRouting: false } })],
    ['PLATINUM_REGIONAL_ROUTING=0', () => { process.env.PLATINUM_REGIONAL_ROUTING = '0'; return { extra: {} }; }],
    ['PLATINUM_REGIONAL_CREATES=0', () => { process.env.PLATINUM_REGIONAL_CREATES = '0'; return { extra: {} }; }],
    ['another apiUrl', () => ({ extra: { apiUrl: 'https://api-dev.platinum.dev' } })],
  ])('%s: no read, every create as written', async (_n, setup) => {
    const { extra } = setup();
    const r = recorder(prod());
    const c = hosted(r.fetch, extra);
    await Promise.all([c.sandboxes.create({}), c.browsers.create(), c.sandboxes.create({})]);
    expect(r.me()).toEqual([]);
    expect(r.creates().every((x) => x.body.region === undefined && x.origin !== US)).toBe(true);
  });

  test('another apiUrl with regionalRouting: true, before its region map has a regional host: no read (nothing it said could steer)', async () => {
    const r = recorder(prod());
    const c = hosted(r.fetch, { apiUrl: 'https://api-dev.platinum.dev', regionalRouting: true });
    await Promise.all([c.sandboxes.create({}), c.sandboxes.create({})]);
    expect(r.me()).toEqual([]);
    expect(r.creates().map((x) => x.origin)).toEqual(['https://api-dev.platinum.dev', 'https://api-dev.platinum.dev']);
  });

  test('a client pinned to a regional host (a handle\'s) never reads', async () => {
    const r = recorder(prod());
    await hosted(r.fetch).forOrigin(US).sandboxes.create({});
    expect(r.me()).toEqual([]);
  });

  test('createRegionKind: browsers, and sandboxes naming no template or pt-base; nothing else', () => {
    expect(createRegionKind('browsers')).toBe('browsers');
    expect(createRegionKind('sandboxes\u0000')).toBe('sandboxes');
    expect(createRegionKind('sandboxes\u0000pt-base')).toBe('sandboxes');
    expect(createRegionKind('sandboxes\u0000PT-Base')).toBe('sandboxes');
    expect(createRegionKind('sandboxes\u0000us-tpl')).toBeNull();
  });
});
