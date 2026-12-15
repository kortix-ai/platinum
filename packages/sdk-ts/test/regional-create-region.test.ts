// CREATE REGION LOOKUP (src/regional.ts): before the first region-less create of
// a caller, the client reads GET /v1/me once (single flight), from every host of
// the region map at once, and, when the first answer that names a create region
// names one with a host in the map, sends that create, and every create waiting
// with it, straight to that region's host with the region named. Without such an
// answer it behaves as before: the default host, region-less, learning from the
// create's answer (regional-creates.test.ts).
//
// Every test talks through a recording fetch on the hosted API's own hosts.
// Nothing leaves the process.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Platinum } from '../src/index';
import { __resetRegionalRoutes, regionalRuntime, regionalRoutesFor, CREATE_REGION_READ_MS, KNOWN_REGIONAL_HOSTS, LANDED_TTL_MS, createRegionKind, createRegionsIn } from '../src/regional';
import { retryRuntime } from '../src/retry';

const HOME = 'https://api.platinum.dev';
const US = 'https://us-east.api.platinum.dev';
const N = 100;
/** One round of the lookup: GET /v1/me on every host of the hosted API's region map, the default host first. */
const ROUND = [HOME, US];

type Call = { method: string; origin: string; path: string; auth: string; body: any; signal?: AbortSignal };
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
      signal: init?.signal,
    };
    calls.push(call);
    // As fetch does: a request whose signal already fired is never sent.
    if (call.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    return handler(call);
  }) as typeof globalThis.fetch;
  const seen = () => calls.map((c) => `${c.method} ${c.origin}${c.path}${c.body?.region ? ' ' + c.body.region : ''}`);
  const me = () => calls.filter((c) => c.path === '/v1/me');
  const meHosts = () => me().map((c) => c.origin);
  const creates = () => calls.filter((c) => c.method === 'POST');
  return { calls, fetch, seen, me, meHosts, creates };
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
  test(`${N} concurrent region-less sandbox creates: one round of GET /v1/me, then all ${N} straight to us-east, naming it`, async () => {
    const r = recorder(prod());
    const c = hosted(r.fetch);
    const made = await Promise.all(Array.from({ length: N }, (_, i) => c.sandboxes.create({ name: `s${i}` })));
    const where = new Map<string, number>();
    for (const x of r.creates()) where.set(`${x.origin} ${x.body.region ?? '(no region)'}`, (where.get(`${x.origin} ${x.body.region ?? '(no region)'}`) ?? 0) + 1);
    expect(Object.fromEntries(where)).toEqual({ [`${US} us-east`]: N });
    expect(r.me().map((x) => `${x.method} ${x.origin}${x.path}`)).toEqual([`GET ${HOME}/v1/me`, `GET ${US}/v1/me`]);
    expect(r.me().map((x) => x.auth)).toEqual(['Bearer pt_live_tok', 'Bearer pt_live_tok']);
    // The body is the caller's plus the region; each handle is pinned to us-east.
    expect(r.creates().find((x) => x.body.name === 's7')!.body).toEqual({ name: 's7', region: 'us-east' });
    expect(made.every((s) => s.client.apiUrl === US)).toBe(true);
  });

  test(`${N} concurrent region-less browser creates from clients made per call: one round of GET /v1/me, all to us-east`, async () => {
    const r = recorder(prod());
    await Promise.all(Array.from({ length: N }, () => hosted(r.fetch).browsers.create()));
    expect(r.meHosts()).toEqual(ROUND);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region}`)).toEqual(Array(N).fill(`${US} us-east`));
  });

  test('sandboxes and browsers of one caller share the one read', async () => {
    const r = recorder(prod());
    const c = hosted(r.fetch);
    await Promise.all([c.sandboxes.create({}), c.browsers.create(), c.sandboxes.create({ template: 'pt-base' })]);
    expect(r.meHosts()).toEqual(ROUND);
    expect(r.creates().map((x) => x.origin)).toEqual([US, US, US]);
  });

  test('two tokens in one process: one round each, never shared', async () => {
    const r = recorder(prod());
    await Promise.all([
      new Platinum({ token: 'pt_live_a', fetch: r.fetch }).sandboxes.create({}),
      new Platinum({ token: 'pt_live_b', fetch: r.fetch }).sandboxes.create({}),
      new Platinum({ token: 'pt_live_a', fetch: r.fetch }).sandboxes.create({}),
    ]);
    expect(r.me().map((x) => x.auth).sort()).toEqual(['Bearer pt_live_a', 'Bearer pt_live_a', 'Bearer pt_live_b', 'Bearer pt_live_b']);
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
    expect(r.meHosts()).toEqual(ROUND);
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
    ['a 500', () => json(500, { code: 'internal', error: 'x' }), US],
    ['a 404 (an API without the route)', () => json(404, { code: 'not_found', error: 'no such route' }), US],
    // The read could not connect to us-east: it is marked down, as after any call, so the next create stays home.
    ['a connection that never opened', () => refused(), HOME],
    ['an answer without the fields (an API before them)', () => json(200, { orgId: 'org_1', role: 'org' }), US],
    ['a value that is not a region name', () => json(200, { create_region: 'https://evil.example', browser_create_region: 42 }), US],
    ['not JSON', () => new Response('<html>oops</html>', { status: 200 }), US],
  ])('%s on every host: one round, and the burst goes to the default host, region-less', async (_n, me, next) => {
    const r = recorder(prod(me));
    const c = hosted(r.fetch);
    await Promise.all(Array.from({ length: 10 }, () => c.sandboxes.create({})));
    expect(r.meHosts()).toEqual(ROUND);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual(Array(10).fill(`${HOME} -`));
    // The first answer taught where they land, as before: the next goes to us-east, unless it is down.
    await c.sandboxes.create({});
    expect(r.seen().at(-1)).toBe(next === US ? `POST ${US}/v1/sandboxes us-east` : `POST ${HOME}/v1/sandboxes`);
    expect(r.meHosts()).toEqual(ROUND);
  });

  test('a region the map holds no host for teaches nothing: the burst goes as before, with no wait for GET /v1/regions', async () => {
    const r = recorder(prod({ create_region: 'ap-south' }));
    const c = hosted(r.fetch);
    await Promise.all(Array.from({ length: 5 }, () => c.sandboxes.create({})));
    expect(r.seen().slice(0, 3)).toEqual([`GET ${HOME}/v1/me`, `GET ${US}/v1/me`, `POST ${HOME}/v1/sandboxes`]);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual(Array(5).fill(`${HOME} -`));
  });

  test('reads that do not answer in time: the create goes on to the default host; a late answer teaches the next', async () => {
    const answers = new Map<string, (r: Response) => void>();
    let asked: () => void = () => {};
    const reached = new Promise<void>((res) => { asked = res; });
    const base: Handler = (c) => c.path === '/v1/me'
      ? new Promise<Response>((res) => { answers.set(c.origin, res); if (answers.size === ROUND.length) asked(); })
      : prod()(c);
    // The default host's answer names no region: only the late GET /v1/me answer can teach where creates land.
    const r = recorder((c) => c.method === 'POST' && c.origin === HOME
      ? json(201, { id: `sbx_${++seq}`, state: 'running', host_id: 'h1' }) : base(c));
    // CREATE_REGION_READ_MS passes at once.
    regionalRuntime.after = () => ({ wait: Promise.resolve(), cancel: () => {} });
    const c = hosted(r.fetch);
    await c.sandboxes.create({ name: 'first' });
    expect(r.creates().map((x) => x.origin)).toEqual([HOME]);
    await reached;                                     // both reads reached their servers, unanswered
    answers.get(US)!(json(200, { create_region: 'us-east' }));
    await new Promise((res) => setTimeout(res, 5));
    await c.sandboxes.create({});
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual([`${HOME} -`, `${US} us-east`]);
    expect(r.meHosts()).toEqual(ROUND);
    // A regional answer never aborts the default host's read: its answer, when it comes, stands.
    expect(r.me().find((x) => x.origin === HOME)!.signal!.aborted).toBe(false);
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
    expect(r.meHosts()).toEqual(ROUND);
    usRefuses = false;
  });
});

describe('every host of the region map, at once: the first answer that names a create region decides', () => {
  /** GET /v1/me answering `body` after `ms`, unless the client aborts it first (as fetch does). */
  const after = (c: Call, ms: number, res: () => Response) => new Promise<Response>((resolve, reject) => {
    const t = setTimeout(() => resolve(res()), ms);
    c.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('The operation was aborted.', 'AbortError')); });
  });
  const named = () => json(200, { orgId: 'org_1', role: 'org', create_region: 'us-east', browser_create_region: 'us-east' });
  const bare = () => json(200, { orgId: 'org_1', role: 'org' });
  /** prod(), with GET /v1/me answered per host. */
  const perHost = (me: Record<string, (c: Call) => Response | Promise<Response>>): Handler => {
    const base = prod();
    return (c) => c.path === '/v1/me' ? me[c.origin](c) : base(c);
  };

  test(`a slow default host (400 ms, as from a US client) does not hold the burst: all ${N} creates leave for us-east before it answers`, async () => {
    const events: string[] = [];
    let homeAnswered: () => void = () => {};
    const heard = new Promise<void>((res) => { homeAnswered = res; });
    const base = perHost({
      [HOME]: (c) => after(c, 400, () => { events.push('default host answered'); homeAnswered(); return named(); }),
      [US]: (c) => after(c, 1, named),
    });
    const r = recorder((c) => { if (c.method === 'POST') events.push('create sent'); return base(c); });
    const c = hosted(r.fetch);
    await Promise.all(Array.from({ length: N }, (_, i) => c.sandboxes.create({ name: `s${i}` })));
    await heard;
    expect(events).toEqual([...Array(N).fill('create sent'), 'default host answered']);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region}`)).toEqual(Array(N).fill(`${US} us-east`));
    expect(r.meHosts()).toEqual(ROUND);
    // The default host's read was not aborted: it answered, and agreed, so nothing changed.
    expect(r.me().map((x) => x.signal!.aborted)).toEqual([false, false]);
    await c.sandboxes.create({});
    expect(r.seen().at(-1)).toBe(`POST ${US}/v1/sandboxes us-east`);
    expect(r.meHosts()).toEqual(ROUND);
  });

  test('a slow regional host (400 ms, as from an EU client) does not hold it either: the default host decides, the us-east read is aborted', async () => {
    const r = recorder(perHost({ [HOME]: (c) => after(c, 1, named), [US]: (c) => after(c, 400, named) }));
    const c = hosted(r.fetch);
    const t0 = performance.now();
    await Promise.all(Array.from({ length: 10 }, () => c.browsers.create()));
    expect(performance.now() - t0).toBeLessThan(300);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region}`)).toEqual(Array(10).fill(`${US} us-east`));
    expect(r.me().map((x) => x.signal!.aborted)).toEqual([false, true]);
  });

  test.each([
    ['the default host answers 500, us-east names us-east', { [HOME]: () => json(500, { code: 'internal', error: 'x' }), [US]: (c: Call) => after(c, 5, named) }],
    ['the default host never connects, us-east names us-east', { [HOME]: () => refused(), [US]: (c: Call) => after(c, 5, named) }],
    ['us-east answers 401, the default host names us-east', { [HOME]: (c: Call) => after(c, 5, named), [US]: () => json(401, { code: 'unauthorized', error: 'x' }) }],
    ['us-east answers first without the fields (an API before them), the default host names us-east later', { [HOME]: (c: Call) => after(c, 20, named), [US]: (c: Call) => after(c, 1, bare) }],
    ['the default host answers first without the fields, us-east names us-east later', { [HOME]: (c: Call) => after(c, 1, bare), [US]: (c: Call) => after(c, 20, named) }],
    ['the default host answers first with a value that is not a region name, us-east names us-east later', { [HOME]: (c: Call) => after(c, 1, () => json(200, { create_region: 'https://evil.example' })), [US]: (c: Call) => after(c, 20, named) }],
  ])('%s: that one decides nothing, the other does', async (_n, me) => {
    const r = recorder(perHost(me));
    const c = hosted(r.fetch);
    await Promise.all([...Array.from({ length: 5 }, () => c.sandboxes.create({})), c.browsers.create()]);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region}`)).toEqual(Array(6).fill(`${US} us-east`));
    expect(r.meHosts()).toEqual(ROUND);
  });

  test('us-east never connects for the read, the default host names us-east: us-east is marked down, no create is sent there', async () => {
    const r = recorder(perHost({ [HOME]: (c) => after(c, 5, named), [US]: () => refused() }));
    const c = hosted(r.fetch);
    await Promise.all([...Array.from({ length: 5 }, () => c.sandboxes.create({})), c.browsers.create()]);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual(Array(6).fill(`${HOME} -`));
    expect(r.meHosts()).toEqual(ROUND);
  });

  test('the default host contradicts a regional answer (a lagging replica): the burst that waited followed us-east, every create after its answer follows the default host', async () => {
    let homeAnswered: () => void = () => {};
    const heard = new Promise<void>((res) => { homeAnswered = res; });
    const r = recorder(perHost({
      [HOME]: (c) => after(c, 30, () => { homeAnswered(); return json(200, { orgId: 'org_1', role: 'org', create_region: 'eu-west', browser_create_region: 'eu-west' }); }),
      [US]: (c) => after(c, 1, named),
    }));
    const c = hosted(r.fetch);
    await Promise.all([c.sandboxes.create({}), c.browsers.create()]);
    await heard;
    await new Promise((res) => setTimeout(res, 1));
    await Promise.all([c.sandboxes.create({}), c.browsers.create()]);
    expect(r.creates().map((x) => `${x.origin} ${x.path} ${x.body.region ?? '-'}`)).toEqual([
      `${US} /v1/sandboxes us-east`, `${US} /v1/browsers us-east`,
      // eu-west is the default host's own region: region-less, as before.
      `${HOME} /v1/sandboxes -`, `${HOME} /v1/browsers -`,
    ]);
    expect(r.meHosts()).toEqual(ROUND);
  });

  test('a regional answer with one field releases the burst; the default host fills the other for the creates after it', async () => {
    let homeAnswered: () => void = () => {};
    const heard = new Promise<void>((res) => { homeAnswered = res; });
    const r = recorder(perHost({
      [HOME]: (c) => after(c, 30, () => { homeAnswered(); return named(); }),
      // us-east's template read took over the server's 500 ms: it left create_region out.
      [US]: (c) => after(c, 1, () => json(200, { orgId: 'org_1', role: 'org', browser_create_region: 'us-east' })),
    }));
    const c = hosted(r.fetch);
    await Promise.all([c.sandboxes.create({}), c.browsers.create()]);
    await heard;
    await new Promise((res) => setTimeout(res, 1));
    await c.sandboxes.create({});
    expect(r.creates().map((x) => `${x.origin} ${x.path} ${x.body.region ?? '-'}`)).toEqual([
      `${HOME} /v1/sandboxes -`, `${US} /v1/browsers us-east`, `${US} /v1/sandboxes us-east`,
    ]);
  });

  test('a learned create refused for its region: a later answer of the default host does not set it again', async () => {
    let homeAnswered: () => void = () => {};
    const heard = new Promise<void>((res) => { homeAnswered = res; });
    const base = perHost({ [HOME]: (c) => after(c, 30, () => { homeAnswered(); return named(); }), [US]: (c) => after(c, 1, named) });
    const r = recorder((c) => {
      if (c.method === 'POST' && c.origin === US) return json(403, { code: 'region_not_enabled', error: 'x', region: 'us-east' });
      if (c.method === 'POST') return json(201, { id: `sbx_${++seq}`, state: 'running', host_id: 'h1' });
      return base(c);
    });
    const c = hosted(r.fetch);
    await c.sandboxes.create({});
    await heard;
    await new Promise((res) => setTimeout(res, 1));
    await c.sandboxes.create({});
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual([`${US} us-east`, `${HOME} -`, `${HOME} -`]);
  });

  test('one create\'s own abort ends only its wait: the round goes on for the creates beside it', async () => {
    const r = recorder(perHost({ [HOME]: (c) => after(c, 400, named), [US]: (c) => after(c, 20, named) }));
    const c = hosted(r.fetch);
    const ac = new AbortController();
    const mine = c.request('POST', '/v1/sandboxes', {}, { signal: ac.signal }).then(() => 'made', (e) => String(e?.message ?? e));
    const theirs = Promise.all(Array.from({ length: 5 }, () => c.sandboxes.create({})));
    setTimeout(() => ac.abort(), 2);
    expect(await mine).toMatch(/aborted by caller/);
    await theirs;
    // Its own create stopped waiting before anything was learned; the others waited for us-east's answer.
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual([`${HOME} -`, ...Array(5).fill(`${US} us-east`)]);
    expect(r.me().map((x) => x.signal!.aborted)).toEqual([false, false]);
  });

  test('every host fails or answers without the fields: exactly as before, and a create\'s answer teaches', async () => {
    const r = recorder(perHost({ [HOME]: () => json(500, { code: 'internal', error: 'x' }), [US]: (c) => after(c, 1, bare) }));
    const c = hosted(r.fetch);
    await Promise.all(Array.from({ length: 5 }, () => c.sandboxes.create({})));
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual(Array(5).fill(`${HOME} -`));
    await c.sandboxes.create({});
    expect(r.seen().at(-1)).toBe(`POST ${US}/v1/sandboxes us-east`);
    expect(r.meHosts()).toEqual(ROUND);
  });

  test('a regional host that was unreachable (marked down) is not asked', async () => {
    const base = perHost({ [HOME]: (c) => after(c, 1, named), [US]: (c) => after(c, 1, named) });
    const r = recorder((c) => c.origin === US && c.method === 'POST' ? refused() : base(c));
    const c = hosted(r.fetch);
    await c.sandboxes.create({ region: 'us-east' });   // never connects: us-east is marked down, the create goes to the default host
    await c.sandboxes.create({});
    expect(r.meHosts()).toEqual([HOME]);
    // What it said cannot steer a create to a host that is down: the default host, region-less.
    expect(r.creates().map((x) => `${x.origin} ${x.body.region ?? '-'}`)).toEqual([`${US} us-east`, `${HOME} us-east`, `${HOME} -`]);
  });

  test('only hosts of the region map: GET /v1/regions hosts that regionalHost() refuses are never asked, nor sent anything', async () => {
    const DEV = 'https://api-dev.platinum.dev';
    const DEV_US = 'https://us-east.api-dev.platinum.dev';
    const r = recorder((c) => {
      if (c.path === '/v1/regions') {
        return json(200, [
          { region: 'eu-west', api_url: DEV },
          { region: 'us-east', api_url: DEV_US },
          { region: 'ap-south', api_url: 'https://evil.example' },                   // another domain
          { region: 'sa-east', api_url: 'https://sa-east.platinum.dev' },            // the parent domain, not under the default host
          { region: 'us-west', api_url: 'http://us-west.api-dev.platinum.dev' },     // cleartext
          { region: 'eu-north', api_url: 'https://eu-north.api-dev.platinum.dev:8443' }, // another port
          { region: 'ap-east', api_url: 'https://user:pw@ap-east.api-dev.platinum.dev' }, // userinfo
        ]);
      }
      if (c.path === '/v1/me') return json(200, { orgId: 'org_1', role: 'org', create_region: 'us-east', browser_create_region: 'us-east' });
      if (c.method === 'POST') return json(201, { id: `sbx_${++seq}`, state: 'running', host_id: 'h1', region: c.body?.region ?? 'us-east' });
      return json(200, {});
    });
    const c = hosted(r.fetch, { apiUrl: DEV, regionalRouting: true });
    await c.request('GET', '/v1/regions');
    await Promise.all(Array.from({ length: 5 }, () => c.sandboxes.create({})));
    expect(r.meHosts()).toEqual([DEV, DEV_US]);
    expect([...new Set(r.calls.map((x) => x.origin))].sort()).toEqual([DEV, DEV_US]);
    expect(r.creates().map((x) => `${x.origin} ${x.body.region}`)).toEqual(Array(5).fill(`${DEV_US} us-east`));
  });

  test('createRegionHosts: the default host first, then the map\'s other hosts, once each', () => {
    const routes = regionalRoutesFor('https://api.platinum.dev', 'https://api.platinum.dev', undefined, undefined)!;
    expect(routes.createRegionHosts()).toEqual([HOME, US]);
    expect(Object.values(KNOWN_REGIONAL_HOSTS).sort()).toEqual([HOME, US]);
    const other = regionalRoutesFor('https://api-dev.platinum.dev', 'https://api.platinum.dev', true, undefined)!;
    expect(other.createRegionHosts()).toEqual(['https://api-dev.platinum.dev']);
    expect(CREATE_REGION_READ_MS).toBe(2_000);
  });

  test('createRegionsIn: region names only, null when it names neither', () => {
    expect(createRegionsIn({ create_region: 'us-east', browser_create_region: 'eu-west' })).toEqual({ sandboxes: 'us-east', browsers: 'eu-west' });
    expect(createRegionsIn({ browser_create_region: 'us-east' })).toEqual({ browsers: 'us-east' });
    expect(createRegionsIn({ create_region: 'https://evil.example', browser_create_region: 42 })).toBeNull();
    expect(createRegionsIn({ orgId: 'org_1' })).toBeNull();
    expect(createRegionsIn(null)).toBeNull();
    expect(createRegionsIn([{ create_region: 'us-east' }])).toBeNull();
  });
});

describe('when it reads, and when it does not', () => {
  test('one read per LANDED_TTL_MS: a fresh landing never waits for it; after it, the next create reads again', async () => {
    const r = recorder(prod());
    const c = hosted(r.fetch);
    await c.sandboxes.create({});
    clock += LANDED_TTL_MS - 1;
    await c.sandboxes.create({});
    expect(r.meHosts()).toEqual(ROUND);
    clock += 2;
    await c.sandboxes.create({});
    expect(r.meHosts()).toEqual([...ROUND, ...ROUND]);
    expect(r.creates().map((x) => x.origin)).toEqual([US, US, US]);
  });

  test('a create that names a region, a template other than pt-base, or a field that can move it: no read', async () => {
    const r = recorder(prod());
    const c = hosted(r.fetch);
    await c.sandboxes.create({ region: 'eu-west' });
    await c.sandboxes.create({ template: 'my-template' });
    // (A region-less create from an image does read: image_create_region, regional-image-creates.test.ts.)
    await c.request('POST', '/v1/sandboxes', { image: { base_image: 'node:22' }, volumes: [{ name: 'v', path: '/d' }] });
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
