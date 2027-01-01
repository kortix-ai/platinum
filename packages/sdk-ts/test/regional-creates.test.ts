// Learned creates (src/regional.ts LEARNED CREATES): a create that names no
// region goes to the default host until one such create has shown where they
// land; later ones go to that region's host with the region named, and fall
// back to the default host, as the caller wrote them, on a regional failure.
//
// Every test talks through a recording fetch on the hosted API's own hosts
// (routing is on only for the hosted default URL). Nothing leaves the process.
//
// The server here predates GET /v1/me's create_region: the client's one round of
// reads of it (regional.ts CREATE REGION LOOKUP) teaches nothing, so these tests are the
// learning they always were. The reads are kept apart (`me`), out of `calls`.
// With the field: regional-create-region.test.ts.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Platinum } from '../src/index';
import {
  __resetRegionalRoutes, callerTag, createShape, learnedCreateFallback, regionalRuntime,
  DOWN_MS, LANDED_SESSION_TTL_MS, LANDED_TTL_MS, MAX_LANDINGS, RegionalRoutes, landedTtlFor,
} from '../src/regional';
import { PlatinumConnectionError, PlatinumError, PlatinumTimeoutError } from '../src/errors';
import { REFUSED_BEFORE_CREATE, retryRuntime } from '../src/retry';

const HOME = 'https://api.platinum.dev';
const US = 'https://us-east.api.platinum.dev';

type Call = { method: string; origin: string; path: string; auth: string; key: string | null; body: any };
type Handler = (c: Call) => Response | Promise<Response>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refused = () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); };
const reset = () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };

function recorder(handler: Handler) {
  const calls: Call[] = [];
  const me: Call[] = [];
  const fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    const h = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? 'GET', origin: u.origin, path: u.pathname,
      auth: h.get('authorization') ?? '', key: h.get('idempotency-key'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    if (call.method === 'GET' && call.path === '/v1/me') {
      me.push(call);
      return json(200, { orgId: 'org_1', role: 'org' });
    }
    calls.push(call);
    return handler(call);
  }) as typeof globalThis.fetch;
  // "POST origin/path region" per call: where it went and the region its body named.
  const seen = () => calls.map((c) => `${c.method} ${c.origin}${c.path}${c.body?.region ? ' ' + c.body.region : ''}`);
  return { calls, me, fetch, seen };
}

let seq = 0;
// The server as it is on Prod for an organization whose default browser region
// is us-east and whose template "us-tpl" lives in us-east: a region-less create
// lands in us-east whichever host takes it, eu-west only when the template is
// global ("eu-tpl").
const prod: Handler = (c) => {
  if (c.path === '/v1/regions') return json(200, [{ region: 'eu-west', api_url: HOME }, { region: 'us-east', api_url: US }]);
  if (c.method === 'POST' && c.path === '/v1/browsers') {
    return json(201, { id: `brw_${++seq}`, status: 'running', sandbox_id: `sbx_b${seq}`, region: c.body?.region ?? 'us-east', cdp_url: 'wss://x/cdp' });
  }
  if (c.method === 'POST' && c.path === '/v1/sandboxes') {
    const region = c.body?.region ?? (c.body?.template === 'eu-tpl' ? 'eu-west' : 'us-east');
    return json(201, { id: `sbx_${++seq}`, state: 'running', host_id: 'h1', region, api_url: region === 'us-east' ? US : HOME });
  }
  if (c.method === 'DELETE') return json(200, { id: c.path.split('/').pop(), status: 'deleted' });
  return json(200, { id: c.path.split('/').pop(), status: 'running', region: 'us-east' });
};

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

// An API key (pt_live_…): its landings last LANDED_TTL_MS. A session token's last LANDED_SESSION_TTL_MS.
const hosted = (fetch: typeof globalThis.fetch, extra: object = {}) => new Platinum({ token: 'pt_live_tok', fetch, ...extra });

describe('browser creates that name no region', () => {
  test('the first goes to the default host; once it answered us-east, the next go to us-east naming it', async () => {
    const r = recorder(prod);
    const c = hosted(r.fetch);
    const first = await c.browsers.create({ name: 'a' });
    const second = await c.browsers.create({ name: 'b' });
    const third = await c.browsers.create({ name: 'c' });
    expect(r.seen()).toEqual([
      `POST ${HOME}/v1/browsers`,
      `POST ${US}/v1/browsers us-east`,
      `POST ${US}/v1/browsers us-east`,
    ]);
    // The body is the caller's, plus the region; the answer is the server's as is.
    expect(r.calls[1].body).toEqual({ name: 'b', region: 'us-east' });
    expect(r.calls[1].auth).toBe('Bearer pt_live_tok');
    expect([first.region, second.region, third.region]).toEqual(['us-east', 'us-east', 'us-east']);
    // One round of GET /v1/me, before the first, on every host of the region map:
    // neither answered a browser_create_region.
    expect(r.me.map((x) => x.origin)).toEqual([HOME, US]);
  });

  test('a client made per call uses what another client of the same token learned', async () => {
    const r = recorder(prod);
    await hosted(r.fetch).browsers.create();
    await hosted(r.fetch).browsers.create();
    expect(r.seen()).toEqual([`POST ${HOME}/v1/browsers`, `POST ${US}/v1/browsers us-east`]);
  });

  test('another token in the same process learns for itself', async () => {
    const r = recorder(prod);
    await new Platinum({ token: 'org-a', fetch: r.fetch }).browsers.create();
    await new Platinum({ token: 'org-b', fetch: r.fetch }).browsers.create();
    await new Platinum({ token: 'org-a', fetch: r.fetch }).browsers.create();
    expect(r.seen()).toEqual([`POST ${HOME}/v1/browsers`, `POST ${HOME}/v1/browsers`, `POST ${US}/v1/browsers us-east`]);
  });

  test('an organization whose creates land in eu-west stays on the default host, region-less', async () => {
    const r = recorder((c) => c.method === 'POST' ? json(201, { id: `brw_${++seq}`, status: 'running', region: 'eu-west' }) : prod(c));
    const c = hosted(r.fetch);
    await c.browsers.create();
    await c.browsers.create();
    expect(r.seen()).toEqual([`POST ${HOME}/v1/browsers`, `POST ${HOME}/v1/browsers`]);
    expect(r.calls[1].body).toEqual({});
  });

  test('a create that names a region is the caller\'s: it goes where it names, and teaches nothing', async () => {
    const r = recorder(prod);
    const c = hosted(r.fetch);
    await c.browsers.create({ region: 'eu-west' });
    await c.browsers.create();
    expect(r.seen()).toEqual([`POST ${HOME}/v1/browsers eu-west`, `POST ${HOME}/v1/browsers`]);
  });

  test('an answer without a region teaches nothing', async () => {
    const r = recorder((c) => c.method === 'POST' ? json(201, { id: `brw_${++seq}`, status: 'running' }) : prod(c));
    const c = hosted(r.fetch);
    await c.browsers.create();
    await c.browsers.create();
    expect(r.seen()).toEqual([`POST ${HOME}/v1/browsers`, `POST ${HOME}/v1/browsers`]);
  });

  test('after LANDED_TTL_MS one create asks the default host again, and follows a default that moved', async () => {
    let home = 'us-east';
    const r = recorder((c) => c.method === 'POST' && c.path === '/v1/browsers'
      ? json(201, { id: `brw_${++seq}`, status: 'running', region: c.body?.region ?? home }) : prod(c));
    const c = hosted(r.fetch);
    await c.browsers.create();
    clock += LANDED_TTL_MS - 1;
    await c.browsers.create();
    home = 'eu-west';           // the organization's default browser region changed
    clock += 2;
    await c.browsers.create();
    await c.browsers.create();
    expect(r.seen()).toEqual([
      `POST ${HOME}/v1/browsers`,
      `POST ${US}/v1/browsers us-east`,
      `POST ${HOME}/v1/browsers`,
      `POST ${HOME}/v1/browsers`,
    ]);
  });

  test('a session token (not a pt_live_ key) re-learns after LANDED_SESSION_TTL_MS: its active organization can change', async () => {
    const r = recorder(prod);
    const c = new Platinum({ token: 'session-token-abc', fetch: r.fetch });
    await c.browsers.create();
    clock += LANDED_SESSION_TTL_MS - 1;
    await c.browsers.create();
    clock += 2;
    await c.browsers.create();
    expect(r.seen()).toEqual([`POST ${HOME}/v1/browsers`, `POST ${US}/v1/browsers us-east`, `POST ${HOME}/v1/browsers`]);
    expect(landedTtlFor('pt_live_x')).toBe(LANDED_TTL_MS);
    expect(landedTtlFor('session-token-abc')).toBe(LANDED_SESSION_TTL_MS);
  });

  test('the browser a learned create made is then reached on its region\'s host', async () => {
    const r = recorder(prod);
    const c = hosted(r.fetch);
    await c.browsers.create();
    const b = await c.browsers.create();
    await c.browsers.delete(b.id);
    expect(r.seen()[2]).toBe(`DELETE ${US}/v1/browsers/${b.id}`);
  });

  test('an Idempotency-Key rides along unchanged (a browser replays by its key alone)', async () => {
    const r = recorder(prod);
    const c = hosted(r.fetch);
    await c.browsers.create();
    await c.browsers.create({ idempotencyKey: 'same-create-again' });
    expect(r.seen()[1]).toBe(`POST ${US}/v1/browsers us-east`);
    expect(r.calls[1].key).toBe('same-create-again');
  });
});

describe('sandbox creates that name no region', () => {
  test('learned per template: a us-east template\'s creates go to us-east; a global one\'s stay home', async () => {
    const r = recorder(prod);
    const c = hosted(r.fetch);
    await c.sandboxes.create({ template: 'us-tpl' });
    const s = await c.sandboxes.create({ template: 'us-tpl', name: 'x', metadata: { a: 1 } });
    await c.sandboxes.create({ template: 'eu-tpl' });
    await c.sandboxes.create({ template: 'eu-tpl' });
    await c.sandboxes.create({ template: 'other' });
    expect(r.seen()).toEqual([
      `POST ${HOME}/v1/sandboxes`,
      `POST ${US}/v1/sandboxes us-east`,
      `POST ${HOME}/v1/sandboxes`,
      `POST ${HOME}/v1/sandboxes`,
      `POST ${HOME}/v1/sandboxes`,
    ]);
    expect(r.calls[1].body).toEqual({ template: 'us-tpl', name: 'x', metadata: { a: 1 }, region: 'us-east' });
    expect(s.client.apiUrl).toBe(US);
  });

  test('a body with a field that can move the create (image, volumes, pool, runner, parent, gpus…) stays home, region-less', async () => {
    const r = recorder(prod);
    const c = hosted(r.fetch);
    await c.sandboxes.create({ template: 'us-tpl' });
    const moving: Record<string, unknown>[] = [
      { volumes: [{ volume: 'v', path: '/data' }] }, { image: { base_image: 'node:22' } }, { pool: 'gpu' },
      { parent_id: 'sbx_1' }, { gpus: 1 }, { runtime: 'cell' }, { worker: 'w' }, { scratch_from: 'x' }, { brand_new_field: true },
    ];
    for (const extra of moving) await c.sandboxes.create({ template: 'us-tpl', ...extra } as any);
    expect(r.calls.slice(1).map((x) => x.origin)).toEqual(moving.map(() => HOME));
    expect(r.calls.slice(1).every((x) => x.body.region === undefined)).toBe(true);
  });

  test('a sandbox create with an Idempotency-Key stays as written (the key is bound to the body)', async () => {
    const r = recorder(prod);
    const c = hosted(r.fetch);
    await c.sandboxes.create({ template: 'us-tpl' });
    await c.request('POST', '/v1/sandboxes', { template: 'us-tpl' }, { headers: { 'idempotency-key': 'same-create-again' } });
    expect(r.seen()).toEqual([`POST ${HOME}/v1/sandboxes`, `POST ${HOME}/v1/sandboxes`]);
  });

  test('runners (POST /v1/sandboxes { runner }) never follow a learned region', async () => {
    const r = recorder(prod);
    const c = hosted(r.fetch);
    await c.sandboxes.create({});
    await c.runners.create({ size: '2vcpu' });
    expect(r.seen()).toEqual([`POST ${HOME}/v1/sandboxes`, `POST ${HOME}/v1/sandboxes`]);
  });
});

describe('falling back to the default host', () => {
  async function learnedThen(fail: (c: Call) => Response) {
    let failing = true;
    const r = recorder((c) => c.origin === US && c.method === 'POST' && failing ? fail(c) : prod(c));
    const c = hosted(r.fetch);
    await c.browsers.create({ name: 'a' });
    const out = await c.browsers.create({ name: 'b' }).then((v) => v, (e) => e);
    failing = false;
    return { r, c, out };
  }

  test('a regional host it cannot connect to: the caller\'s body goes home once; the host is skipped for DOWN_MS', async () => {
    const { r, c, out } = await learnedThen(refused);
    expect(out.region).toBe('us-east');
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/browsers us-east`, `POST ${HOME}/v1/browsers`]);
    expect(r.calls[2].body).toEqual({ name: 'b' });
    await c.browsers.create();
    expect(r.seen()[3]).toBe(`POST ${HOME}/v1/browsers`);
    clock += DOWN_MS + 1;
    await c.browsers.create();
    expect(r.seen()[4]).toBe(`POST ${US}/v1/browsers us-east`);
  });

  test.each([
    ...[...REFUSED_BEFORE_CREATE].map((code) => [`a 503 ${code} (answered only before anything is made)`, () => json(503, { code, error: 'refused' })] as const),
    ['a 500 that says Should-Retry: true', () => new Response(JSON.stringify({ code: 'internal', error: 'x' }), { status: 500, headers: { 'should-retry': 'true' } })],
    ['a 502 marked retryable: true', () => json(502, { code: 'upstream', error: 'x', retryable: true })],
  ])('%s: the caller\'s body goes home once; the learned region stays', async (_n, fail) => {
    const { r, c, out } = await learnedThen(fail);
    expect(out.region).toBe('us-east');
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/browsers us-east`, `POST ${HOME}/v1/browsers`]);
    await c.browsers.create();
    expect(r.seen()[3]).toBe(`POST ${US}/v1/browsers us-east`);
  });

  test.each([
    ['a 500 (the create may be saved)', () => json(500, { code: 'internal', error: 'boom' })],
    ['a 503 tcp_ports_exhausted (created without its exposures)', () => json(503, { code: 'tcp_ports_exhausted', error: 'x; sandbox sbx_1 was created without its exposures', sandbox_id: 'sbx_1' })],
    ['a 503 browser_not_ready (the browser is kept)', () => json(503, { code: 'browser_not_ready', error: 'browser brw_1 started, but its CDP URL could not be issued' })],
    ['a 503 unavailable (a lost COMMIT ack)', () => json(503, { code: 'unavailable', error: 'database connection reset, retry' })],
    ['a 503 with a code not on the list', () => json(503, { code: 'no_capacity', error: 'x' })],
    ['an edge 502 with no Platinum code (the API process died mid-request)', () => new Response('<html>502</html>', { status: 502 })],
    ['a 503 with no code (an edge, not the control plane\'s refusal)', () => new Response('<html>503</html>', { status: 503 })],
    ['an edge 520', () => new Response('<html>520</html>', { status: 520 })],
  ])('%s stands: sent once, never again, here or at home', async (_n, fail) => {
    const { r, out } = await learnedThen(fail);
    expect(out).toBeInstanceOf(PlatinumError);
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/browsers us-east`]);
  });

  test.each([
    ['sandboxes', 500, 'internal'],
    ['sandboxes', 503, 'tcp_ports_exhausted'],
    ['sandboxes', 503, 'unavailable'],
    ['browsers', 503, 'browser_not_ready'],
  ] as const)('a %s create saved in us-east that answers %i %s: exactly one is made, and that answer is the caller\'s', async (kind, status, code) => {
    const saved: string[] = [];
    const r = recorder((c) => {
      if (c.method !== 'POST' || c.path !== `/v1/${kind}`) return prod(c);
      saved.push(c.body?.region ?? 'us-east');              // committed in us-east, whichever host took it
      if (saved.length === 1) return prod(c);               // the learning create answers normally
      return json(status, { code, error: 'committed, then failed to answer' });
    });
    const c = hosted(r.fetch);
    const make = () => kind === 'sandboxes' ? c.sandboxes.create({ template: 'us-tpl' }) : c.browsers.create();
    await make();
    const out = await make().then((v) => v, (e) => e);
    expect(out).toBeInstanceOf(PlatinumError);
    expect([(out as PlatinumError).status, (out as PlatinumError).code]).toEqual([status, code]);
    expect(saved).toEqual(['us-east', 'us-east']);          // two creates asked for, two made: no third
    expect(r.seen()).toEqual([`POST ${HOME}/v1/${kind}`, `POST ${US}/v1/${kind} us-east`]);
  });

  test('retries: 0: no 5xx is sent again, not even a refusal before anything was made', async () => {
    let failing = true;
    const r = recorder((c) => c.origin === US && c.method === 'POST' && failing ? json(503, { code: 'capacity', error: 'no room' }) : prod(c));
    const c = hosted(r.fetch, { retries: 0 });
    await c.browsers.create();
    const out = await c.browsers.create().then((v) => v, (e) => e);
    failing = false;
    expect((out as PlatinumError).code).toBe('capacity');
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/browsers us-east`]);
  });

  test.each([
    ['a connection that never opened', () => refused()],
    ['403 region_not_enabled (the region the SDK added)', () => json(403, { code: 'region_not_enabled', error: 'x', region: 'us-east' })],
  ])('retries: 0: %s still goes home once: nothing was made, and the default host serves the create as written', async (_n, fail) => {
    let failing = true;
    const r = recorder((c) => c.origin === US && c.method === 'POST' && failing ? fail() : prod(c));
    const c = hosted(r.fetch, { retries: 0 });
    await c.browsers.create();
    const b = await c.browsers.create({ name: 'b' });
    failing = false;
    expect(b.region).toBe('us-east');
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/browsers us-east`, `POST ${HOME}/v1/browsers`]);
  });

  test.each([
    ['403 region_not_enabled', () => json(403, { code: 'region_not_enabled', error: "region 'us-east' is not enabled for this organization", region: 'us-east' })],
    ['400 unknown region', () => json(400, { error: "unknown region 'us-east'", valid_regions: ['eu-west'] })],
    ['409 template_not_resident', () => json(409, { code: 'template_not_resident', error: 'template t is being copied', region: 'us-east' })],
  ])('%s: the caller\'s body goes home, and the learned region is forgotten', async (_n, fail) => {
    let failing = true;
    const r = recorder((c) => c.origin === US && c.method === 'POST' && failing ? fail() : prod(c));
    const c = hosted(r.fetch);
    await c.browsers.create();
    const b = await c.browsers.create({ name: 'b' });
    expect(b.region).toBe('us-east');
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/browsers us-east`, `POST ${HOME}/v1/browsers`]);
    expect(r.calls[2].body).toEqual({ name: 'b' });
    failing = false;
    // The default host's answer was learned afresh (still us-east), so the next one is routed again.
    await c.browsers.create();
    expect(r.seen()[3]).toBe(`POST ${US}/v1/browsers us-east`);
  });

  test('a regional 503 the server says not to retry stands', async () => {
    const { r, out } = await learnedThen(() => json(503, { code: 'browser_failed', error: 'x', retryable: false }));
    expect(out).toBeInstanceOf(PlatinumError);
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/browsers us-east`]);
  });

  test('a connection dropped after the request went out stands: the create may have been made; the host is skipped after it', async () => {
    const { r, c, out } = await learnedThen(reset);
    expect(out).toBeInstanceOf(PlatinumConnectionError);
    expect(r.calls.slice(1).filter((x) => x.origin === HOME)).toEqual([]);
    await c.browsers.create();
    expect(r.seen().at(-1)).toBe(`POST ${HOME}/v1/browsers`);
  });

  test('a gateway timeout (504) stands: the control plane may still be making it', async () => {
    const { r, out } = await learnedThen(() => new Response('<html>504 Gateway Time-out</html>', { status: 504 }));
    expect(out).toBeInstanceOf(PlatinumError);
    expect((out as PlatinumError).status).toBe(504);
    expect(r.calls.slice(1).every((x) => x.origin === US)).toBe(true);
  });

  test.each([
    ['404', () => json(404, { code: 'not_found', error: 'no such profile' })],
    ['409 profile held', () => json(409, { code: 'profile_in_use', error: 'held' })],
    ['429', () => new Response(JSON.stringify({ code: 'rate_limited', error: 'slow down' }), { status: 429, headers: { 'retry-after': '0', 'should-retry': 'false' } })],
  ])('a regional %s stands: the default host would have sent the create to the same region', async (_n, fail) => {
    const { r, out } = await learnedThen(fail);
    expect(out).toBeInstanceOf(PlatinumError);
    expect(r.calls.slice(1).every((x) => x.origin === US)).toBe(true);
  });

  test('when the default host fails too, its own answer stands (one hop home, never back)', async () => {
    let failing = true;
    const r = recorder((c) => c.method === 'POST' && failing && c.path === '/v1/browsers' && r.calls.length > 1
      ? (c.origin === US ? refused() : json(400, { code: 'bad_request', error: 'nope' })) : prod(c));
    const c = hosted(r.fetch);
    await c.browsers.create();
    const out = await c.browsers.create().then((v) => v, (e) => e);
    failing = false;
    expect(out).toBeInstanceOf(PlatinumError);
    expect((out as PlatinumError).status).toBe(400);
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/browsers us-east`, `POST ${HOME}/v1/browsers`]);
  });
});

describe('switches', () => {
  test('PLATINUM_REGIONAL_CREATES=0 keeps region-less creates home; calls on a resource still route', async () => {
    process.env.PLATINUM_REGIONAL_CREATES = '0';
    const r = recorder(prod);
    const c = hosted(r.fetch);
    await c.browsers.create();
    const b = await c.browsers.create();
    await c.browsers.get(b.id);
    expect(r.seen()).toEqual([`POST ${HOME}/v1/browsers`, `POST ${HOME}/v1/browsers`, `GET ${US}/v1/browsers/${b.id}`]);
    expect(r.me).toEqual([]);
  });

  test('regionalRouting: false and a custom apiUrl learn nothing', async () => {
    const r = recorder(prod);
    const off = hosted(r.fetch, { regionalRouting: false });
    await off.browsers.create();
    await off.browsers.create();
    const other = new Platinum({ token: 'tok', fetch: r.fetch, apiUrl: 'https://api-dev.platinum.dev' });
    await other.browsers.create();
    await other.browsers.create();
    expect(r.calls.map((x) => x.origin)).toEqual([HOME, HOME, 'https://api-dev.platinum.dev', 'https://api-dev.platinum.dev']);
    expect(r.me).toEqual([]);
  });

  test('regionalRouting: true on another apiUrl: the region map comes from GET /v1/regions, read in the background after the first create', async () => {
    const DEV = 'https://api-dev.platinum.dev';
    const DEV_US = 'https://us-east.api-dev.platinum.dev';
    const r = recorder((c) => c.path === '/v1/regions'
      ? json(200, [{ region: 'eu-west', api_url: DEV }, { region: 'us-east', api_url: DEV_US }]) : prod(c));
    const c = new Platinum({ token: 'tok', fetch: r.fetch, apiUrl: DEV, regionalRouting: true });
    await c.browsers.create();
    await new Promise((res) => setTimeout(res, 0));
    await c.browsers.create();
    expect(r.seen()).toEqual([`POST ${DEV}/v1/browsers`, `GET ${DEV}/v1/regions`, `POST ${DEV_US}/v1/browsers us-east`]);
  });

  test('a client pinned to a regional host (a handle\'s) never learns or steers creates', async () => {
    const r = recorder(prod);
    const c = hosted(r.fetch);
    const pinned = c.forOrigin(US);
    await pinned.browsers.create();
    await c.browsers.create();
    expect(r.seen()).toEqual([`POST ${US}/v1/browsers`, `POST ${HOME}/v1/browsers`]);
  });
});

describe('pieces', () => {
  test('createShape: browsers by kind alone, sandboxes by template, null for anything that can move a create', () => {
    expect(createShape('POST', '/v1/browsers', {})).toBe('browsers');
    expect(createShape('POST', '/v1/browsers', { profile_id: 'p', proxy: { type: 'managed' } }, { 'idempotency-key': 'k' })).toBe('browsers');
    expect(createShape('POST', '/v1/browsers', { region: 'us-east' })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { template: 't', cpu: 1, gpus: 0 })).toBe('sandboxes\u0000t');
    expect(createShape('POST', '/v1/sandboxes', { templateID: 't' })).toBe('sandboxes\u0000t');
    expect(createShape('POST', '/v1/sandboxes', {})).toBe('sandboxes\u0000');
    expect(createShape('POST', '/v1/sandboxes', { template: 't' }, { 'Idempotency-Key': 'k' })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { template: 't', volume_ids: ['v'] })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes/from-snapshot', { snapshot_id: 's' })).toBeNull();
    expect(createShape('POST', '/v1/browsers/brw_1/resume', {})).toBeNull();
    expect(createShape('GET', '/v1/browsers', undefined)).toBeNull();
    expect(createShape('POST', '/v1/browsers', undefined)).toBeNull();
  });

  test('callerTag: stable per token, different across tokens, never the token', () => {
    expect(callerTag('pt_secret_a')).toBe(callerTag('pt_secret_a'));
    expect(callerTag('pt_secret_a')).not.toBe(callerTag('pt_secret_b'));
    expect(callerTag('pt_secret_a')).not.toContain('secret');
  });

  test('learnedCreateFallback: a timeout and a caller abort stand', () => {
    expect(learnedCreateFallback(new PlatinumTimeoutError(undefined, 'POST /v1/browsers timed out'))).toBeNull();
    expect(learnedCreateFallback(new PlatinumConnectionError(undefined, 'POST /v1/browsers aborted by caller', refusedErr()))).toBeNull();
    expect(learnedCreateFallback(new Error('x'))).toBeNull();
  });

  test('remembers at most MAX_LANDINGS create shapes, oldest dropped first', () => {
    const routes = new RegionalRoutes(HOME, { 'us-east': US });
    for (let i = 0; i <= MAX_LANDINGS; i++) routes.landed(`k${i}`, { region: 'us-east' });
    expect(routes.landedRegion('k0')).toBeNull();
    expect(routes.learnedCreate(`k${MAX_LANDINGS}`)).toEqual({ region: 'us-east', host: US });
  });
});

function refusedErr() { return Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); }
