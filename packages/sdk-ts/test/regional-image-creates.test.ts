// Region-less sandbox creates from an IMAGE (src/regional.ts LEARNED CREATES,
// CREATE REGION LOOKUP): a shape of their own, "images". While GET /v1/me names
// `image_create_region` (the API does only while flags.image_creates_follow_placement
// moves such a create, apps/api/src/createRegion.ts), they go straight to that
// region's host, naming it. Without the field they go to the default host as
// before, and an answer that landed in another region teaches the later ones.
// A recording fetch on the hosted API's own hosts: nothing leaves the process.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Platinum } from '../src/index';
import { __resetRegionalRoutes, createRegionKind, createRegionsIn, createShape, IMAGE_SHAPE, regionalRuntime } from '../src/regional';
import { retryRuntime } from '../src/retry';

const HOME = 'https://api.platinum.dev';
const US = 'https://us-east.api.platinum.dev';
const IMAGE = { base_image: 'ubuntu:24.04' };

type Call = { method: string; origin: string; path: string; body: any; headers: Headers };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Prod for an organization whose default template is in us-east. `me`: GET /v1/me's extra fields. `follows`: the
 *  API forwards a region-less image create to us-east (the flag on), else it lands where it is received. */
function api(me: Record<string, unknown> | ((origin: string) => Promise<Record<string, unknown>>), follows: boolean, refuse?: (c: Call) => Response | null) {
  const calls: Call[] = [];
  let seq = 0;
  const fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    const c: Call = { method: init?.method ?? 'GET', origin: u.origin, path: u.pathname, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, headers: new Headers(init?.headers) };
    calls.push(c);
    if (c.path === '/v1/me') {
      if (typeof me === 'function') return json(200, { orgId: 'org_1', role: 'org', ...(await me(c.origin)) });
      await new Promise((r) => setTimeout(r, 1));
      return json(200, { orgId: 'org_1', role: 'org', ...me });
    }
    if (c.path === '/v1/regions') return json(200, [{ region: 'eu-west', api_url: HOME }, { region: 'us-east', api_url: US }]);
    if (c.method === 'POST' && c.path === '/v1/sandboxes') {
      const refused = refuse?.(c);
      if (refused) return refused;
      const here = c.origin === US ? 'us-east' : 'eu-west';
      const region = c.body?.region ?? (c.body?.image && !c.body?.template ? (follows ? 'us-east' : here) : 'us-east');
      return json(201, { id: `sbx_${++seq}`, state: 'running', region, api_url: region === 'us-east' ? US : HOME });
    }
    if (c.method === 'POST' && c.path.endsWith('/exec')) return json(200, { result: { stdout: 'ok', stderr: '', exit_code: 0 } });
    if (c.method === 'DELETE') return json(200, { ok: true });
    return json(404, { error: 'not found', code: 'not_found' });
  }) as typeof globalThis.fetch;
  const creates = () => calls.filter((c) => c.method === 'POST' && c.path === '/v1/sandboxes').map((c) => `${c.origin} ${c.body.region ?? '-'}`);
  return { calls, fetch, creates };
}

const realClock = { ...regionalRuntime };
const realRetry = { ...retryRuntime };
let clock = 1_000_000;
const saved = { routing: process.env.PLATINUM_REGIONAL_ROUTING, creates: process.env.PLATINUM_REGIONAL_CREATES };
beforeEach(() => {
  __resetRegionalRoutes();
  clock = 1_000_000;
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

describe('region-less image creates', () => {
  test('GET /v1/me names image_create_region: the first image create, its exec and its delete go straight to us-east', async () => {
    const a = api({ create_region: 'us-east', image_create_region: 'us-east' }, true);
    const c = hosted(a.fetch);
    const s = await c.sandboxes.create({ image: IMAGE });
    await s.exec('true');
    await s.delete();
    expect(a.creates()).toEqual([`${US} us-east`]);
    expect(a.calls.find((x) => x.method === 'POST' && x.path === '/v1/sandboxes')!.body).toEqual({ image: IMAGE, region: 'us-east' });
    expect(a.calls.filter((x) => x.path !== '/v1/me' && x.path !== '/v1/regions').map((x) => x.origin)).toEqual([US, US, US]);
  });

  test('a burst of 20 image creates: one round of GET /v1/me, all 20 to us-east', async () => {
    const a = api({ create_region: 'us-east', image_create_region: 'us-east' }, true);
    await Promise.all(Array.from({ length: 20 }, () => hosted(a.fetch).sandboxes.create({ image: IMAGE, name: 'x' })));
    expect(a.creates()).toEqual(Array(20).fill(`${US} us-east`));
    expect(a.calls.filter((x) => x.path === '/v1/me').map((x) => x.origin)).toEqual([HOME, US]);
  });

  test('no image_create_region (the flag off, or an API before the field): the image create goes to the default host as before, though create_region says us-east', async () => {
    const a = api({ create_region: 'us-east' }, false);
    const c = hosted(a.fetch);
    await c.sandboxes.create({ image: IMAGE });
    await c.sandboxes.create({ image: IMAGE });
    await c.sandboxes.create({});
    // It landed in eu-west, the default host's own region: nothing to move. Template creates still follow create_region.
    expect(a.creates()).toEqual([`${HOME} -`, `${HOME} -`, `${US} us-east`]);
  });

  test('no field, but the default host forwarded the first image create to us-east (the flag on, an older read): the next ones go straight there', async () => {
    const a = api({}, true);
    const c = hosted(a.fetch);
    await c.sandboxes.create({ image: IMAGE });
    await c.sandboxes.create({ image: { base_image: 'python:3.12' }, name: 'other image, same shape' });
    expect(a.creates()).toEqual([`${HOME} -`, `${US} us-east`]);
  });

  test('a region the organization may not use is refused there: the create goes to the default host as written, and the next one asks it again', async () => {
    // (A stale read: the default host itself no longer moves image creates there.)
    const a = api({ create_region: 'us-east', image_create_region: 'us-east' }, false,
      (x) => (x.origin === US ? json(403, { error: 'region not enabled', code: 'region_not_enabled' }) : null));
    const c = hosted(a.fetch);
    await c.sandboxes.create({ image: IMAGE });
    await c.sandboxes.create({ image: IMAGE });
    expect(a.creates()).toEqual([`${US} us-east`, `${HOME} -`, `${HOME} -`]);
  });

  test('a regional answer releases the first image create; the default host\'s answer, when it says otherwise (the flag off), steers the next ones', async () => {
    const a = api(async (origin) => {
      if (origin === US) { await new Promise((r) => setTimeout(r, 1)); return { create_region: 'us-east', image_create_region: 'us-east' }; }
      await new Promise((r) => setTimeout(r, 30));
      return { create_region: 'us-east' };
    }, false);
    const c = hosted(a.fetch);
    await c.sandboxes.create({ image: IMAGE });
    await new Promise((r) => setTimeout(r, 40));
    await c.sandboxes.create({ image: IMAGE });
    expect(a.creates()).toEqual([`${US} us-east`, `${HOME} -`]);
  });

  test('503 image_build_pending on the region\'s host (nothing made): sent once, as written, to the default host', async () => {
    let pending = 1;
    const a = api({ create_region: 'us-east', image_create_region: 'us-east' }, true,
      (x) => (x.origin === US && pending-- > 0 ? json(503, { error: 'building', code: 'image_build_pending', retryable: true, retry_after: 1 }) : null));
    const s = await hosted(a.fetch).sandboxes.create({ image: IMAGE });
    expect(a.creates()).toEqual([`${US} us-east`, `${HOME} -`]);
    expect(s.id).toBe('sbx_1');
  });

  test('kept as written: a region named, an Idempotency-Key, a template beside the image, a volume, PLATINUM_REGIONAL_CREATES=0, another apiUrl', async () => {
    const me = { create_region: 'us-east', image_create_region: 'us-east' };
    let a = api(me, true);
    let c = hosted(a.fetch);
    await c.sandboxes.create({ image: IMAGE, region: 'eu-west' });
    await c.request('POST', '/v1/sandboxes', { image: IMAGE }, { headers: { 'idempotency-key': 'k1' } });
    await c.request('POST', '/v1/sandboxes', { image: IMAGE, template: 'node22-us' });
    await c.request('POST', '/v1/sandboxes', { image: IMAGE, volumes: [{ name: 'v', path: '/data' }] });
    expect(a.creates()).toEqual([`${HOME} eu-west`, `${HOME} -`, `${HOME} -`, `${HOME} -`]);

    __resetRegionalRoutes();
    process.env.PLATINUM_REGIONAL_CREATES = '0';
    a = api(me, true);
    await hosted(a.fetch).sandboxes.create({ image: IMAGE });
    expect(a.creates()).toEqual([`${HOME} -`]);
    delete process.env.PLATINUM_REGIONAL_CREATES;

    __resetRegionalRoutes();
    a = api(me, true);
    c = hosted(a.fetch, { apiUrl: 'https://platinum.internal.example' });
    await c.sandboxes.create({ image: IMAGE });
    expect(a.calls.filter((x) => x.method === 'POST').map((x) => x.origin)).toEqual(['https://platinum.internal.example']);
  });
});

describe('shape', () => {
  test('an image create is the "images" shape whatever the image; null fields are absent, as the API reads them', () => {
    expect(createShape('POST', '/v1/sandboxes', { image: IMAGE })).toBe(IMAGE_SHAPE);
    expect(createShape('POST', '/v1/sandboxes', { image: { base_image: 'node:22' }, name: 'n', cpu: 2, ram_mb: 2048, metadata: { a: 1 }, ttl_seconds: 60, wait: true, region: undefined, network: null })).toBe(IMAGE_SHAPE);
    expect(createRegionKind(IMAGE_SHAPE)).toBe('images');
  });
  test('not an image create the API moves: a template beside it, a string image, a volume, a pool, a region, an Idempotency-Key', () => {
    expect(createShape('POST', '/v1/sandboxes', { image: IMAGE, template: 'x' })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { image: IMAGE, templateID: 'x' })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { image: 'ubuntu:24.04' })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { image: [IMAGE] })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { image: IMAGE, volumes: [] })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { image: IMAGE, pool: 'p' })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { image: IMAGE, region: 'us-east' })).toBeNull();
    // Stricter than the API where it costs nothing: a null template or region keeps the create as written.
    expect(createShape('POST', '/v1/sandboxes', { image: IMAGE, template: null })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { image: IMAGE, region: null })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { image: IMAGE }, { 'Idempotency-Key': 'k' })).toBeNull();
    // A sandbox create that is not from an image is as before: a null image still keeps it on the default host.
    expect(createShape('POST', '/v1/sandboxes', { name: 'n', image: null })).toBeNull();
    expect(createShape('POST', '/v1/sandboxes', { name: 'n' })).toBe('sandboxes\u0000');
  });
  test('GET /v1/me: image_create_region only when it is a region name', () => {
    expect(createRegionsIn({ image_create_region: 'us-east' })).toEqual({ images: 'us-east' });
    expect(createRegionsIn({ image_create_region: 'https://evil.example' })).toBeNull();
    expect(createRegionsIn({ create_region: 'us-east', image_create_region: 'us-east' })).toEqual({ sandboxes: 'us-east', images: 'us-east' });
  });
});
