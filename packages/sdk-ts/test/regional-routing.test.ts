// Regional routing (src/regional.ts): a call about a sandbox or browser goes to
// the API host of its region; a create naming a region goes there directly; a
// regional host that cannot serve a call hands it to the default host once.
//
// Every test talks through a recording fetch. Hosts are the hosted API's own
// (api.platinum.dev / us-east.api.platinum.dev): routing is on only for the
// hosted default URL, so the fixtures must use it. Nothing leaves the process.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Platinum, KNOWN_REGIONAL_HOSTS } from '../src/index';
import { __resetRegionalRoutes, regionalRuntime, DOWN_MS, REGIONS_TTL_MS, RegionalRoutes, MAX_REMEMBERED } from '../src/regional';
import { retryRuntime } from '../src/retry';

const HOME = 'https://api.platinum.dev';
const US = 'https://us-east.api.platinum.dev';

type Call = { method: string; origin: string; path: string; auth: string; body: any };
type Handler = (c: Call) => Response | Promise<Response>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (body: unknown) => json(200, body);
const refused = () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); };
const reset = () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); };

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
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return handler(call);
  }) as typeof globalThis.fetch;
  const seen = () => calls.map((c) => `${c.method} ${c.origin}${c.path}`);
  return { calls, fetch, seen };
}

const sbxRow = (extra: Record<string, unknown> = {}) =>
  ({ id: 'sbx_US1', name: null, state: 'running', host_id: 'h1', region: 'us-east', api_url: US, ...extra });
const brwRow = (extra: Record<string, unknown> = {}) =>
  ({ id: 'brw_US1', status: 'running', sandbox_id: 'sbx_B1', region: 'us-east', cdp_url: 'wss://x.sbx.platinum.dev/cdp', ...extra });

// A server that answers every sandbox call with a us-east row and every browser call with a us-east browser.
const usEast: Handler = (c) => {
  if (c.path === '/v1/sandboxes' && c.method === 'GET') return ok({ rows: [sbxRow()], total: 1, has_more: false });
  if (c.path === '/v1/browsers' && c.method === 'GET') return ok({ rows: [brwRow()], total: 1, has_more: false });
  if (c.path.endsWith('/exec')) return ok({ result: { stdout: 'hi', exit_code: 0 } });
  if (c.path.startsWith('/v1/browsers')) return ok(brwRow());
  return ok(sbxRow());
};

const realClock = { ...regionalRuntime };
const realRetry = { ...retryRuntime };
let clock = 1_000_000;
const savedEnv = process.env.PLATINUM_REGIONAL_ROUTING;
beforeEach(() => {
  __resetRegionalRoutes();
  clock = 1_000_000;
  regionalRuntime.now = () => clock;
  retryRuntime.sleep = async () => true;
  delete process.env.PLATINUM_REGIONAL_ROUTING;
  delete process.env.PLATINUM_API_URL;
  delete process.env.PT_API_URL;
});
afterEach(() => {
  Object.assign(regionalRuntime, realClock);
  Object.assign(retryRuntime, realRetry);
  if (savedEnv === undefined) delete process.env.PLATINUM_REGIONAL_ROUTING;
  else process.env.PLATINUM_REGIONAL_ROUTING = savedEnv;
});

const hosted = (fetch: typeof globalThis.fetch, extra: object = {}) => new Platinum({ token: 'tok', fetch, ...extra });

describe('creates', () => {
  test('a sandbox create naming us-east goes straight to the us-east host, with no extra read', async () => {
    const r = recorder(usEast);
    const sbx = await hosted(r.fetch).sandboxes.create({ template: 't', region: 'us-east' });
    expect(r.seen()).toEqual([`POST ${US}/v1/sandboxes`]);
    expect(r.calls[0].auth).toBe('Bearer tok');
    expect(sbx.client.apiUrl).toBe(US);
  });

  test('a browser create naming us-east goes straight to the us-east host', async () => {
    const r = recorder(usEast);
    await hosted(r.fetch).browsers.create({ region: 'us-east' });
    expect(r.seen()).toEqual([`POST ${US}/v1/browsers`]);
  });

  test('a create naming no region stays on the default host', async () => {
    const r = recorder(usEast);
    const c = hosted(r.fetch);
    await c.sandboxes.create({ template: 't' });
    await c.browsers.create({});
    // The browser create reads GET /v1/me first, on every host of the region map
    // at once (regional.ts CREATE REGION LOOKUP); answers without
    // browser_create_region change nothing.
    expect(r.seen()).toEqual([`POST ${HOME}/v1/sandboxes`, `GET ${HOME}/v1/me`, `GET ${US}/v1/me`, `POST ${HOME}/v1/browsers`]);
  });

  test('a create naming eu-west stays on the default host, which serves eu-west', async () => {
    const r = recorder((c) => ok(sbxRow({ region: 'eu-west', api_url: HOME })));
    await hosted(r.fetch).sandboxes.create({ template: 't', region: 'eu-west' });
    expect(r.seen()).toEqual([`POST ${HOME}/v1/sandboxes`]);
  });

  test('a create naming a region the map lacks reads GET /v1/regions first, once per window', async () => {
    const W = 'https://us-west.api.platinum.dev';
    const r = recorder((c) => c.path === '/v1/regions'
      ? ok([{ region: 'eu-west', api_url: HOME }, { region: 'us-west', api_url: W }])
      : ok(sbxRow({ region: 'us-west', api_url: W })));
    const c = hosted(r.fetch);
    await c.sandboxes.create({ template: 't', region: 'us-west' });
    await c.sandboxes.create({ template: 't', region: 'ap-south' });   // unknown: no second read inside the window
    expect(r.seen()).toEqual([
      `GET ${HOME}/v1/regions`,
      `POST ${W}/v1/sandboxes`,
      `POST ${HOME}/v1/sandboxes`,
    ]);
    clock += REGIONS_TTL_MS;
    await c.sandboxes.create({ template: 't', region: 'ap-south' });
    expect(r.seen().slice(3)).toEqual([`GET ${HOME}/v1/regions`, `POST ${HOME}/v1/sandboxes`]);
  });

  test("GET /v1/regions overrides the seed: a region whose api_url is the default host is not routed", async () => {
    const r = recorder((c) => c.path === '/v1/regions'
      ? ok([{ region: 'us-east', api_url: HOME }, { region: 'mars', api_url: HOME }])
      : ok(sbxRow({ api_url: HOME })));
    const c = hosted(r.fetch);
    await c.regions.list();
    await c.sandboxes.create({ template: 't', region: 'us-east' });
    expect(r.seen()).toEqual([`GET ${HOME}/v1/regions`, `POST ${HOME}/v1/sandboxes`]);
  });

  test('a failed GET /v1/regions leaves the create on the default host', async () => {
    const r = recorder((c) => c.path === '/v1/regions' ? json(403, { code: 'forbidden' }) : ok(sbxRow()));
    await hosted(r.fetch).sandboxes.create({ template: 't', region: 'us-west' });
    expect(r.seen()).toEqual([`GET ${HOME}/v1/regions`, `POST ${HOME}/v1/sandboxes`]);
  });

  test('an api_url off the default host\'s domain is never used', async () => {
    const r = recorder((c) => c.path === '/v1/regions'
      ? ok([{ region: 'us-west', api_url: 'https://api.attacker.example' }, { region: 'us-south', api_url: 'http://us-south.api.platinum.dev' }])
      : ok(sbxRow({ region: 'us-west', api_url: 'https://api.attacker.example' })));
    const c = hosted(r.fetch);
    await c.sandboxes.create({ template: 't', region: 'us-west' });
    await c.sandboxes.create({ template: 't', region: 'us-south' });
    await c.sandboxes.get('sbx_US1');
    expect(r.calls.every((x) => x.origin === HOME)).toBe(true);
  });
});

describe('calls on an existing resource', () => {
  test('bare-id sandbox calls follow the row: get, update, delete', async () => {
    const r = recorder(usEast);
    const c = hosted(r.fetch);
    await c.sandboxes.get('sbx_US1');            // unknown yet: the default host answers, with api_url
    await c.sandboxes.rename('sbx_US1', 'x');
    await c.sandboxes.delete('sbx_US1');
    expect(r.seen()).toEqual([
      `GET ${HOME}/v1/sandboxes/sbx_US1`,
      `PATCH ${US}/v1/sandboxes/sbx_US1`,
      `DELETE ${US}/v1/sandboxes/sbx_US1`,
    ]);
  });

  test('a client made per call finds what another client created (one process, one default host)', async () => {
    const r = recorder(usEast);
    const created = await hosted(r.fetch).sandboxes.create({ template: 't', region: 'us-east' });
    await hosted(r.fetch).sandboxes.get(created.id);
    await hosted(r.fetch).sandboxes.delete(created.id);
    expect(r.seen()).toEqual([
      `POST ${US}/v1/sandboxes`,
      `GET ${US}/v1/sandboxes/sbx_US1`,
      `DELETE ${US}/v1/sandboxes/sbx_US1`,
    ]);
  });

  test('every browser call about a us-east browser goes to us-east (the row has a region, no api_url)', async () => {
    const r = recorder(usEast);
    const c = hosted(r.fetch);
    const b = await c.browsers.create({ region: 'us-east' });
    await c.browsers.get(b.id);
    await c.browsers.cdpUrl(b.id);
    await c.browsers.liveUrl(b.id);
    await c.browsers.pause(b.id);
    await c.browsers.resume(b.id);
    await c.browsers.downloads.list(b.id);
    await c.browsers.delete(b.id);
    expect(r.calls.map((x) => x.origin)).toEqual(Array(8).fill(US));
  });

  test('rows from a list teach where each resource lives; the list itself stays on the default host', async () => {
    const r = recorder(usEast);
    const c = hosted(r.fetch);
    await c.sandboxes.list();
    await c.browsers.list();
    await c.sandboxes.delete('sbx_US1');
    await c.browsers.delete('brw_US1');
    await c.sandboxes.list();
    expect(r.seen()).toEqual([
      `GET ${HOME}/v1/sandboxes`,
      `GET ${HOME}/v1/browsers`,
      `DELETE ${US}/v1/sandboxes/sbx_US1`,
      `DELETE ${US}/v1/browsers/brw_US1`,
      `GET ${HOME}/v1/sandboxes`,
    ]);
  });

  test("global browser paths never route: profiles, credentials, extensions", async () => {
    const r = recorder((c) => c.path.startsWith('/v1/browsers/profiles') ? ok({ id: 'bpr_1' }) : ok({ rows: [], total: 0, has_more: false }));
    const c = hosted(r.fetch);
    await c.browsers.create({ region: 'us-east' }).catch(() => {});
    await c.browsers.profiles.list();
    await c.browsers.profiles.get('bpr_1');
    await c.browsers.credentials.list();
    expect(r.calls.slice(1).every((x) => x.origin === HOME)).toBe(true);
  });

  test('a row whose api_url is the default host keeps the resource there', async () => {
    const r = recorder(() => ok(sbxRow({ region: 'us-east', api_url: HOME })));
    const c = hosted(r.fetch);
    await c.sandboxes.get('sbx_US1');
    await c.sandboxes.delete('sbx_US1');
    expect(r.calls.map((x) => x.origin)).toEqual([HOME, HOME]);
  });

  test('a handle from create: exec, process streams and delete stay on the region host', async () => {
    const r = recorder((c) => {
      if (c.path.endsWith('/exec')) return ok({ result: { stdout: 'hi', exit_code: 0 } });
      if (c.path.endsWith('/process')) return ok({ handle: 'p1', pid: 1, state: 'running' });
      return ok(sbxRow());
    });
    const sbx = await hosted(r.fetch).sandboxes.create({ template: 't', region: 'us-east' });
    await sbx.exec('echo hi');
    await sbx.process.start({ cmd: ['sleep', '1'] });
    await sbx.delete();
    expect(r.calls.map((x) => x.origin)).toEqual([US, US, US, US]);
  });
});

// What an edge in front of a host answers when the control plane behind it is
// unreachable: an HTML page, no Platinum error code.
const edge = (status: number, headers: Record<string, string> = {}) =>
  new Response(`<html><body>${status} Bad Gateway</body></html>`, { status, headers: { 'content-type': 'text/html', ...headers } });

describe('fallback to the default host', () => {
  test('a regional host that refuses the connection: the call goes to the default host once, and the host is skipped for a while', async () => {
    const r = recorder((c) => c.origin === US ? refused() : usEast(c));
    const c = hosted(r.fetch);
    const sbx = await c.sandboxes.create({ template: 't', region: 'us-east' });
    await c.sandboxes.get(sbx.id);
    expect(r.seen()).toEqual([
      `POST ${US}/v1/sandboxes`,        // never connected: safe even for a create
      `POST ${HOME}/v1/sandboxes`,
      `GET ${HOME}/v1/sandboxes/sbx_US1`, // the host is down: straight to the default host
    ]);
    clock += DOWN_MS;
    await c.sandboxes.get(sbx.id).catch(() => {});
    expect(r.seen()[3]).toBe(`GET ${US}/v1/sandboxes/sbx_US1`);
  });

  test("an edge's 5xx (no Platinum code) on an idempotent call: once to the default host; the host is not marked down", async () => {
    let failUS = true;
    const r = recorder((c) => c.origin === US && failUS ? edge(502) : usEast(c));
    const c = hosted(r.fetch, { retries: 0 });
    await c.sandboxes.get('sbx_US1');
    await c.sandboxes.get('sbx_US1');
    failUS = false;
    await c.sandboxes.get('sbx_US1');
    expect(r.seen()).toEqual([
      `GET ${HOME}/v1/sandboxes/sbx_US1`,
      `GET ${US}/v1/sandboxes/sbx_US1`,
      `GET ${HOME}/v1/sandboxes/sbx_US1`,
      `GET ${US}/v1/sandboxes/sbx_US1`,
    ]);
  });

  test("a 5xx the regional control plane itself answers (a Platinum code) stands: the default host would forward it back", async () => {
    const r = recorder((c) => c.origin === US ? json(503, { code: 'no_capacity' }) : usEast(c));
    const c = hosted(r.fetch, { retries: 0 });
    await c.sandboxes.get('sbx_US1');
    await expect(c.sandboxes.get('sbx_US1')).rejects.toMatchObject({ status: 503, code: 'no_capacity' });
    expect(r.seen().slice(1)).toEqual([`GET ${US}/v1/sandboxes/sbx_US1`]);
  });

  test('an answer that says not to retry is not resent elsewhere either', async () => {
    const r = recorder((c) => c.origin === US ? edge(503, { 'should-retry': 'false' }) : usEast(c));
    const c = hosted(r.fetch, { retries: 0 });
    await c.sandboxes.get('sbx_US1');
    await expect(c.sandboxes.get('sbx_US1')).rejects.toMatchObject({ status: 503 });
    expect(r.seen().slice(1)).toEqual([`GET ${US}/v1/sandboxes/sbx_US1`]);
  });

  test('only once: when the default host fails too, its own retries run there, never back on the region', async () => {
    const r = recorder((c) => c.path === '/v1/sandboxes/sbx_US1' && c.method === 'DELETE' ? edge(503) : usEast(c));
    const c = hosted(r.fetch, { retries: 2 });
    await c.sandboxes.get('sbx_US1');
    await expect(c.sandboxes.delete('sbx_US1')).rejects.toMatchObject({ status: 503 });
    expect(r.seen().slice(1)).toEqual([
      `DELETE ${US}/v1/sandboxes/sbx_US1`,
      `DELETE ${HOME}/v1/sandboxes/sbx_US1`,
      `DELETE ${HOME}/v1/sandboxes/sbx_US1`,
      `DELETE ${HOME}/v1/sandboxes/sbx_US1`,
    ]);
  });

  test('a 5xx on a non-idempotent call stands: it may have run', async () => {
    const r = recorder((c) => c.origin === US && c.path.endsWith('/exec') ? edge(502) : usEast(c));
    const c = hosted(r.fetch, { retries: 0 });
    const sbx = await c.sandboxes.create({ template: 't', region: 'us-east' });
    await expect(sbx.exec('echo hi')).rejects.toMatchObject({ status: 502 });
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/sandboxes/sbx_US1/exec`]);
  });

  test('a dropped connection: a create is not resent, and the host is skipped after it', async () => {
    const r = recorder((c) => c.origin === US ? reset() : usEast(c));
    const c = hosted(r.fetch, { retries: 0 });
    await expect(c.sandboxes.create({ template: 't', region: 'us-east' })).rejects.toMatchObject({ code: 'connection_error' });
    await c.sandboxes.create({ template: 't', region: 'us-east' });
    expect(r.seen()).toEqual([`POST ${US}/v1/sandboxes`, `POST ${HOME}/v1/sandboxes`]);
  });

  test('a dropped connection on an idempotent call is resent to the default host', async () => {
    const r = recorder((c) => c.origin === US ? reset() : usEast(c));
    const c = hosted(r.fetch, { retries: 0 });
    await c.sandboxes.get('sbx_US1');
    await c.sandboxes.get('sbx_US1');
    await c.sandboxes.get('sbx_US1');
    expect(r.seen()).toEqual([
      `GET ${HOME}/v1/sandboxes/sbx_US1`,
      `GET ${US}/v1/sandboxes/sbx_US1`,
      `GET ${HOME}/v1/sandboxes/sbx_US1`,
      `GET ${HOME}/v1/sandboxes/sbx_US1`,   // down: straight to the default host
    ]);
  });

  test('a regional 404 for the resource itself: retried on the default host, and the resource forgotten', async () => {
    const r = recorder((c) => c.origin === US && c.method === 'GET' ? json(404, { code: 'sandbox_not_found' }) : usEast(c));
    const c = hosted(r.fetch);
    await c.sandboxes.rename('sbx_US1', 'x');   // learns sbx_US1 → us-east
    await c.sandboxes.get('sbx_US1');
    await c.sandboxes.delete('sbx_US1');
    expect(r.seen()).toEqual([
      `PATCH ${HOME}/v1/sandboxes/sbx_US1`,
      `GET ${US}/v1/sandboxes/sbx_US1`,
      `GET ${HOME}/v1/sandboxes/sbx_US1`,   // the default host's answer re-teaches us-east
      `DELETE ${US}/v1/sandboxes/sbx_US1`,
    ]);
  });

  test("a browser's bare not_found falls back; not_found under it (a profile, a recording) stands; browser_not_found anywhere falls back", async () => {
    const r = recorder((c) => {
      if (c.origin === US && c.method === 'GET' && c.path === '/v1/browsers/brw_US1') return json(404, { code: 'not_found', error: 'browser not found' });
      if (c.origin === US && c.path.endsWith('/load-profile')) return json(404, { code: 'not_found', error: 'profile not found' });
      if (c.origin === US && c.path.endsWith('/cdp-url')) return json(404, { code: 'browser_not_found' });
      return usEast(c);
    });
    const c = hosted(r.fetch);
    await c.browsers.create({ region: 'us-east' });
    await c.browsers.get('brw_US1');
    await expect(c.browsers.loadProfile('brw_US1', 'bpr_nope')).rejects.toMatchObject({ status: 404 });
    await c.browsers.cdpUrl('brw_US1');
    expect(r.seen().slice(1)).toEqual([
      `GET ${US}/v1/browsers/brw_US1`,
      `GET ${HOME}/v1/browsers/brw_US1`,
      `POST ${US}/v1/browsers/brw_US1/load-profile`,
      `POST ${US}/v1/browsers/brw_US1/cdp-url`,
      `POST ${HOME}/v1/browsers/brw_US1/cdp-url`,
    ]);
  });

  test('a 404 about something inside the resource (a missing file) stands', async () => {
    const r = recorder((c) => c.path.endsWith('/files') ? json(404, { code: 'path_not_found' }) : usEast(c));
    const c = hosted(r.fetch);
    const sbx = await c.sandboxes.create({ template: 't', region: 'us-east' });
    await expect(sbx.files.read('/nope')).rejects.toMatchObject({ status: 404 });
    expect(r.calls.slice(1).map((x) => x.origin)).toEqual([US]);
  });

  test("a handle's host was named by the server: its 404s stand, with or without a code (one call, not two)", async () => {
    const r = recorder((c) => {
      if (c.origin === US && c.path.endsWith('/files/stat')) return json(404, { error: 'no such file' });
      if (c.origin === US && c.method === 'GET' && c.path === '/v1/sandboxes/sbx_US1') return json(404, { code: 'sandbox_not_found' });
      return usEast(c);
    });
    const sbx = await hosted(r.fetch).sandboxes.create({ template: 't', region: 'us-east' });
    await sbx.client.request('GET', `/v1/sandboxes/${sbx.id}/files/stat`).catch(() => {});
    await sbx.refresh().catch(() => {});
    expect(r.seen().slice(1)).toEqual([`GET ${US}/v1/sandboxes/sbx_US1/files/stat`, `GET ${US}/v1/sandboxes/sbx_US1`]);
  });

  test("a create's 404 stands: the create may have done work first (a browser deleted while it was starting)", async () => {
    const r = recorder((c) => c.origin === US ? json(404, { code: 'not_found', error: 'the browser was deleted while it was starting' }) : usEast(c));
    await expect(hosted(r.fetch).browsers.create({ region: 'us-east' })).rejects.toMatchObject({ status: 404 });
    expect(r.seen()).toEqual([`POST ${US}/v1/browsers`]);
  });

  test('a create refused with 409 cross_region_in_process is sent to the default host', async () => {
    const r = recorder((c) => c.origin === US ? json(409, { code: 'cross_region_in_process' }) : usEast(c));
    await hosted(r.fetch).sandboxes.create({ template: 't', region: 'us-east' });
    expect(r.seen()).toEqual([`POST ${US}/v1/sandboxes`, `POST ${HOME}/v1/sandboxes`]);
  });

  test('a client-side timeout is not sent again elsewhere', async () => {
    const f = (async (url: any, init: any) => {
      if (String(url).startsWith(US)) {
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
      }
      return ok(sbxRow());
    }) as typeof globalThis.fetch;
    const calls: string[] = [];
    const c = hosted(((u: any, i: any) => { calls.push(new URL(String(u)).origin); return f(u, i); }) as typeof globalThis.fetch, { timeoutMs: 20, retries: 0 });
    await c.sandboxes.get('sbx_US1');
    await expect(c.sandboxes.get('sbx_US1')).rejects.toMatchObject({ code: 'client_timeout' });
    expect(calls).toEqual([HOME, US]);
  });

  test('a caller abort is not sent again elsewhere', async () => {
    const r = recorder((c) => usEast(c));
    const c = hosted(r.fetch, { retries: 0 });
    await c.sandboxes.get('sbx_US1');
    const ac = new AbortController();
    ac.abort();
    await expect(c.request('GET', '/v1/sandboxes/sbx_US1', undefined, { signal: ac.signal })).rejects.toMatchObject({ code: 'connection_error' });
    expect(r.calls.filter((x) => x.origin === HOME).length).toBe(1);
  });

  test('a streamed body is never resent, even after a refused connection', async () => {
    const r = recorder((c) => c.origin === US ? refused() : usEast(c));
    const c = hosted(r.fetch, { retries: 0 });
    await c.sandboxes.get('sbx_US1');
    const body = new ReadableStream<Uint8Array>({ start(ctl) { ctl.enqueue(new TextEncoder().encode('x')); ctl.close(); } });
    await expect(c.request('PUT', '/v1/sandboxes/sbx_US1/files', undefined, { query: { path: '/x' }, rawBody: body })).rejects.toMatchObject({ code: 'connection_error' });
    expect(r.seen().slice(1)).toEqual([`PUT ${US}/v1/sandboxes/sbx_US1/files`]);
  });

  test('requestOnce never resends; its failure still marks the host down for the next attempt', async () => {
    const r = recorder((c) => c.origin === US ? refused() : usEast(c));
    const c = hosted(r.fetch);
    await c.sandboxes.get('sbx_US1');
    await expect(c.requestOnce('GET', '/v1/sandboxes/sbx_US1')).rejects.toMatchObject({ code: 'connection_error' });
    await c.requestOnce('GET', '/v1/sandboxes/sbx_US1');
    expect(r.seen().slice(1)).toEqual([`GET ${US}/v1/sandboxes/sbx_US1`, `GET ${HOME}/v1/sandboxes/sbx_US1`]);
  });

  test("the fallback stays inside the call's deadline", async () => {
    let now = 0;
    retryRuntime.now = () => now;
    const r = recorder((c) => { if (c.origin === US) { now += 5_000; return edge(502); } return usEast(c); });
    const c = hosted(r.fetch, { retries: 0, timeoutMs: 1_000 });
    await c.sandboxes.get('sbx_US1');
    await expect(c.sandboxes.get('sbx_US1')).rejects.toMatchObject({ status: 502 });
    expect(r.seen().slice(1)).toEqual([`GET ${US}/v1/sandboxes/sbx_US1`]);
  });

  test("a pinned handle's regional edge failing: its idempotent calls fall back too", async () => {
    const r = recorder((c) => c.origin === US && c.method === 'GET' ? edge(502) : usEast(c));
    const sbx = await hosted(r.fetch, { retries: 0 }).sandboxes.create({ template: 't', region: 'us-east' });
    await sbx.refresh();
    expect(r.seen()).toEqual([`POST ${US}/v1/sandboxes`, `GET ${US}/v1/sandboxes/sbx_US1`, `GET ${HOME}/v1/sandboxes/sbx_US1`]);
  });

  test("a pinned handle's host that is down: its calls go to the default host until it is back", async () => {
    let down = false;
    const r = recorder((c) => c.origin === US && down ? refused() : usEast(c));
    const sbx = await hosted(r.fetch, { retries: 0 }).sandboxes.create({ template: 't', region: 'us-east' });
    down = true;
    await sbx.refresh();
    await sbx.refresh();
    expect(r.seen()).toEqual([
      `POST ${US}/v1/sandboxes`, `GET ${US}/v1/sandboxes/sbx_US1`, `GET ${HOME}/v1/sandboxes/sbx_US1`, `GET ${HOME}/v1/sandboxes/sbx_US1`,
    ]);
  });
});

describe('what teaches the routes', () => {
  const PREVIEW = 'https://8080-sbx_attacker.us-east.sbx.platinum.dev';

  test("an answer from inside a sandbox (files, exec) teaches nothing, whatever it carries", async () => {
    const r = recorder((c) => c.path.endsWith('/files/stat')
      ? ok({ ok: true, id: 'sbx_victim', region: 'us-east', api_url: PREVIEW, rows: [{ id: 'brw_victim', region: 'us-east', api_url: PREVIEW }] })
      : c.path === '/v1/regions' ? ok([]) : usEast(c));
    const c = hosted(r.fetch);
    await c.request('GET', '/v1/sandboxes/sbx_US9/files/stat');
    await c.sandboxes.get('sbx_victim').catch(() => {});
    await c.browsers.get('brw_victim').catch(() => {});
    await c.sandboxes.create({ template: 't', region: 'us-east' });
    expect(r.calls.every((x) => x.origin === HOME || x.origin === US)).toBe(true);
    expect(r.seen().slice(1, 3)).toEqual([`GET ${HOME}/v1/sandboxes/sbx_victim`, `GET ${HOME}/v1/browsers/brw_victim`]);
    expect(r.seen()[3]).toBe(`POST ${US}/v1/sandboxes`);
  });

  test('a row api_url the map does not hold is never used; the row\'s region decides', async () => {
    const r = recorder(() => ok(sbxRow({ api_url: PREVIEW, region: 'us-east' })));
    const c = hosted(r.fetch);
    await c.sandboxes.get('sbx_US1');
    await c.sandboxes.delete('sbx_US1');
    expect(r.seen()).toEqual([`GET ${HOME}/v1/sandboxes/sbx_US1`, `DELETE ${US}/v1/sandboxes/sbx_US1`]);
  });

  test('a preview host or an off-host name in GET /v1/regions never enters the map', async () => {
    const r = recorder((c) => c.path === '/v1/regions'
      ? ok([{ region: 'us-east', api_url: PREVIEW }, { region: 'us-west', api_url: 'https://us-west.platinum.dev' }])
      : ok(sbxRow({ region: 'us-west', api_url: 'https://us-west.platinum.dev' })));
    const c = hosted(r.fetch);
    await c.regions.list();
    await c.sandboxes.create({ template: 't', region: 'us-east' });   // the seed still holds us-east
    await c.sandboxes.create({ template: 't', region: 'us-west' });
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/sandboxes`, `POST ${HOME}/v1/sandboxes`]);
  });

  test('a GET whose row is not the resource asked for teaches nothing', async () => {
    const r = recorder((c) => c.path === '/v1/sandboxes/sbx_A' ? ok(sbxRow({ id: 'sbx_B' })) : usEast(c));
    const c = hosted(r.fetch);
    await c.sandboxes.get('sbx_A');
    await c.sandboxes.delete('sbx_B');
    expect(r.seen()).toEqual([`GET ${HOME}/v1/sandboxes/sbx_A`, `DELETE ${HOME}/v1/sandboxes/sbx_B`]);
  });

  test('a raw response is not read for routes', async () => {
    const r = recorder(usEast);
    const c = hosted(r.fetch);
    const res = await c.request<Response>('GET', '/v1/sandboxes/sbx_US1', undefined, { rawResponse: true });
    await res.text();
    await c.sandboxes.delete('sbx_US1');
    expect(r.seen()).toEqual([`GET ${HOME}/v1/sandboxes/sbx_US1`, `DELETE ${HOME}/v1/sandboxes/sbx_US1`]);
  });

  test('concurrent creates naming an unknown region share one GET /v1/regions', async () => {
    const W = 'https://us-west.api.platinum.dev';
    const r = recorder((c) => c.path === '/v1/regions' ? ok([{ region: 'us-west', api_url: W }]) : ok(sbxRow({ region: 'us-west', api_url: W })));
    const c = hosted(r.fetch);
    await Promise.all([1, 2, 3].map(() => c.sandboxes.create({ template: 't', region: 'us-west' })));
    expect(r.seen().filter((x) => x.endsWith('/v1/regions'))).toHaveLength(1);
    expect(r.seen().filter((x) => x === `POST ${W}/v1/sandboxes`)).toHaveLength(3);
  });

  test('a GET /v1/regions that never answers holds the create no longer than REGIONS_READ_MS', async () => {
    let fire: () => void = () => {};
    regionalRuntime.after = () => ({ wait: new Promise<void>((res) => { fire = res; }), cancel: () => {} });
    const r = recorder((c) => c.path === '/v1/regions' ? new Promise<Response>(() => {}) : ok(sbxRow()));
    const created = hosted(r.fetch).sandboxes.create({ template: 't', region: 'us-west' });
    await new Promise((res) => setTimeout(res, 5));
    fire();
    await created;
    expect(r.seen()).toEqual([`GET ${HOME}/v1/regions`, `POST ${HOME}/v1/sandboxes`]);
  });
});

describe('hardening (security review)', () => {
  test('a host with an explicit port never enters the map; the seed\'s portless us-east stays', async () => {
    const r = recorder((c) => c.path === '/v1/regions'
      ? ok([{ region: 'us-east', api_url: `${US}:8443` }, { region: 'us-west', api_url: 'https://us-west.api.platinum.dev:8443' }])
      : ok(sbxRow({ api_url: US })));
    const c = hosted(r.fetch);
    await c.regions.list();
    await c.sandboxes.create({ template: 't', region: 'us-east' });
    await c.sandboxes.create({ template: 't', region: 'us-west' });
    expect(r.seen().slice(1)).toEqual([`POST ${US}/v1/sandboxes`, `POST ${HOME}/v1/sandboxes`]);
  });

  test("a read the caller's own deadline cut is neither resent nor held against the host", async () => {
    const seen: string[] = [];
    const f = (async (url: any, init: any) => {
      const u = new URL(String(url));
      seen.push(`${init?.method ?? 'GET'} ${u.origin}${u.pathname}`);
      if (u.origin === US && u.pathname.endsWith('/files')) {
        return new Promise((_, reject) => {
          const abort = () => reject(new DOMException('aborted', 'AbortError'));
          if (init.signal.aborted) abort(); else init.signal.addEventListener('abort', abort);
        });
      }
      return u.pathname.endsWith('/exec') ? ok({ result: { stdout: '', exit_code: 0 } }) : ok(sbxRow());
    }) as typeof globalThis.fetch;
    const sbx = await hosted(f).sandboxes.create({ template: 't', region: 'us-east' });
    await expect(sbx.files.read('/slow', { timeoutMs: 20 })).rejects.toBeDefined();
    await sbx.exec('true');
    expect(seen).toEqual([`POST ${US}/v1/sandboxes`, `GET ${US}/v1/sandboxes/sbx_US1/files`, `POST ${US}/v1/sandboxes/sbx_US1/exec`]);
  });

  test("a create's 404 stands even with a resource code (the parent or snapshot it names)", async () => {
    const r = recorder((c) => c.origin === US ? json(404, { code: 'sandbox_not_found' }) : usEast(c));
    await expect(hosted(r.fetch).sandboxes.create({ template: 't', region: 'us-east' })).rejects.toMatchObject({ status: 404 });
    expect(r.seen()).toEqual([`POST ${US}/v1/sandboxes`]);
  });

  test('with routing on, a handle pins only to a host the map holds; off, the 0.12 rule stands', async () => {
    const OTHER = 'https://other.platinum.dev';
    const r = recorder(() => ok(sbxRow({ api_url: OTHER })));
    expect((await hosted(r.fetch).sandboxes.create({ template: 't' })).client.apiUrl).toBe(HOME);
    expect((await hosted(r.fetch, { regionalRouting: false }).sandboxes.create({ template: 't' })).client.apiUrl).toBe(OTHER);
    const ported = recorder(() => ok(sbxRow({ api_url: `${US}:8443` })));
    expect((await hosted(ported.fetch).sandboxes.create({ template: 't' })).client.apiUrl).toBe(HOME);
    const good = recorder(() => ok(sbxRow({ api_url: US })));
    const sbx = await hosted(good.fetch).sandboxes.create({ template: 't', region: 'us-east' });
    expect(sbx.client.apiUrl).toBe(US);
    // A pinned client asked for a host the 0.12 rule accepts (under api.platinum.dev) but the map
    // does not hold answers with the default host, not that host and not itself.
    expect(sbx.client.forOrigin('https://other.api.platinum.dev').apiUrl).toBe(HOME);
  });
});

describe('switches', () => {
  test('a custom apiUrl turns routing off: every call stays on it', async () => {
    const r = recorder(usEast);
    const c = new Platinum({ token: 'tok', apiUrl: 'https://api-staging.platinum.dev', fetch: r.fetch });
    await c.sandboxes.create({ template: 't', region: 'us-east' });
    await c.sandboxes.delete('sbx_US1');
    await c.browsers.create({ region: 'us-east' });
    await c.browsers.delete('brw_US1');
    expect(r.calls.every((x) => x.origin === 'https://api-staging.platinum.dev')).toBe(true);
  });

  test('regionalRouting: false keeps calls on the default host; a handle still pins to its api_url as before', async () => {
    const r = recorder(usEast);
    const c = hosted(r.fetch, { regionalRouting: false });
    const sbx = await c.sandboxes.create({ template: 't', region: 'us-east' });
    await c.sandboxes.delete(sbx.id);
    await c.browsers.create({ region: 'us-east' });
    await c.browsers.delete('brw_US1');
    await sbx.exec('echo hi');
    expect(r.calls.map((x) => x.origin)).toEqual([HOME, HOME, HOME, HOME, US]);
  });

  test('PLATINUM_REGIONAL_ROUTING=0 turns it off', async () => {
    process.env.PLATINUM_REGIONAL_ROUTING = '0';
    const r = recorder(usEast);
    const c = hosted(r.fetch);
    await c.sandboxes.create({ template: 't', region: 'us-east' });
    await c.browsers.create({ region: 'us-east' });
    expect(r.calls.map((x) => x.origin)).toEqual([HOME, HOME]);
  });

  test('regionalRouting: true turns it on for another apiUrl, with no seed: the map comes from the API', async () => {
    const BASE = 'https://api-staging.platinum.dev';
    const REG = 'https://us-east.api-staging.platinum.dev';
    const r = recorder((c) => c.path === '/v1/regions' ? ok([{ region: 'us-east', api_url: REG }]) : ok(sbxRow({ api_url: REG })));
    const c = new Platinum({ token: 'tok', apiUrl: BASE, fetch: r.fetch, regionalRouting: true });
    await c.sandboxes.create({ template: 't', region: 'us-east' });
    await c.sandboxes.delete('sbx_US1');
    expect(r.seen()).toEqual([`GET ${BASE}/v1/regions`, `POST ${REG}/v1/sandboxes`, `DELETE ${REG}/v1/sandboxes/sbx_US1`]);
  });

  test('the hosted seed is the documented one', () => {
    expect(KNOWN_REGIONAL_HOSTS).toEqual({ 'us-east': US, 'eu-west': HOME });
  });
});

describe('RegionalRoutes', () => {
  test('remembers at most MAX_REMEMBERED resources, oldest dropped first', () => {
    const routes = new RegionalRoutes(HOME, KNOWN_REGIONAL_HOSTS);
    const rows = Array.from({ length: MAX_REMEMBERED + 1 }, (_, i) => ({ id: `sbx_${i}`, region: 'us-east' }));
    routes.learn('GET', '/v1/sandboxes', { rows });
    expect(routes.hostOf('sbx_0')).toBeUndefined();
    expect(routes.hostOf('sbx_1')).toBe(US);
    expect(routes.hostOf(`sbx_${MAX_REMEMBERED}`)).toBe(US);
  });

  test('ids that are not sandbox or browser ids are never routed', () => {
    const routes = new RegionalRoutes(HOME, KNOWN_REGIONAL_HOSTS);
    routes.learn('GET', '/v1/sandboxes/sbx_1/snapshots', [{ id: 'snap_1', region: 'us-east' }]);
    routes.learn('GET', '/v1/sandboxes', { rows: [{ id: 'from-snapshot', region: 'us-east' }] });
    expect(routes.hostFor('GET', '/v1/sandboxes/from-snapshot', undefined)).toBe(HOME);
    expect(routes.hostOf('snap_1')).toBeUndefined();
  });
});
