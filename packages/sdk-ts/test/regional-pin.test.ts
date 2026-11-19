// A sandbox handle talks to the control plane that OWNS the sandbox.
//
// The API puts `api_url` on every sandbox object: the origin of the region's
// control plane. Only that control plane may dial the sandbox's host, and a
// WebSocket cannot be proxied between control planes, so the handle pins itself
// to it. The client object itself keeps using the global endpoint for everything
// region-agnostic (create, list, templates, billing). On a single-region
// deployment `api_url` is absent or equal to the client's URL and nothing changes.
//
// Fixture hosts mirror production (api.platinum.dev ↔ us-east.api.platinum.dev)
// on the reserved .test TLD. They were https://api.platinum.test ↔ https://us-east.api.platinum.test: a
// cleartext pin to an unrelated domain, which the SDK no longer hands a bearer
// to (security review 2026-10-22; rule in src/origin.ts, pinned by
// test/origin-pin.test.ts). What each test asserts is unchanged.

import { describe, test, expect } from 'bun:test';
import { Platinum } from '../src/index';

type Call = { method: string; url: URL };

function client(routes: (call: Call) => Response) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    const call: Call = { method: init?.method ?? 'GET', url: new URL(String(url)) };
    calls.push(call);
    return routes(call);
  }) as typeof fetch;
  return { dn: new Platinum({ token: 'tok', apiUrl: 'https://api.platinum.test', fetch: f }), calls };
}
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const US = 'https://us-east.api.platinum.test';
const row = (extra: Record<string, unknown> = {}) => ({ id: 'sbx_01', name: null, state: 'running', host_id: 'h1', hostId: 'h1', region: 'us-east', ...extra });

describe('create()', () => {
  test('the handle pins to api_url; the client stays on the apex', async () => {
    const { dn, calls } = client((c) => json(row({ api_url: US })));
    const sbx = await dn.sandboxes.create({ template: 't' });
    await sbx.rename('renamed');                 // a per-sandbox call → the owning region
    await dn.sandboxes.list();                   // region-agnostic → the apex

    expect(calls.map((c) => `${c.method} ${c.url.origin}${c.url.pathname}`)).toEqual([
      'POST https://api.platinum.test/v1/sandboxes',
      'PATCH https://us-east.api.platinum.test/v1/sandboxes/sbx_01',
      'GET https://api.platinum.test/v1/sandboxes',
    ]);
    expect(sbx.client.apiUrl).toBe(US);
    expect(dn.apiUrl).toBe('https://api.platinum.test');
  });

  test('the pinned handle keeps the token and the injected fetch', async () => {
    let auth = '';
    const calls: Call[] = [];
    const f = (async (url: any, init?: any) => {
      calls.push({ method: init?.method ?? 'GET', url: new URL(String(url)) });
      auth = new Headers(init?.headers).get('authorization') ?? '';
      return json(row({ api_url: US }));
    }) as typeof fetch;
    const dn = new Platinum({ token: 'secret-tok', apiUrl: 'https://api.platinum.test', fetch: f });
    const sbx = await dn.sandboxes.create({ template: 't' });
    await sbx.rename('x');
    expect(calls[1].url.origin).toBe(US);
    expect(auth).toBe('Bearer secret-tok');
  });

  test('processes started from the handle follow the pin too', async () => {
    const { dn, calls } = client((c) => c.url.pathname.endsWith('/process') ? json({ handle: 'p1', pid: 1 }) : json(row({ api_url: US })));
    const sbx = await dn.sandboxes.create({ template: 't' });
    await sbx.process.start({ cmd: ['sleep', '1'] });
    expect(calls.at(-1)!.url.origin).toBe(US);
  });
});

describe('every call made through the handle', () => {
  // forOrigin() used to return Object.create(client). The namespace objects
  // (`sandboxes`, `volumes`, …) are fields whose arrow functions captured the
  // ORIGINAL client, so a pinned handle's refresh/waitRunning/waitState/delete
  // — everything that goes through `client.sandboxes.*` — still went to the
  // global endpoint: +120–200 ms per call for a US sandbox, and a 503 for a fork
  // the global endpoint could not place (measured on prod 2026-10-04).
  test('get → refresh → waitRunning → exec → delete all reach the owning region', async () => {
    const { dn, calls } = client((c) => c.url.pathname.endsWith('/exec')
      ? json({ result: { stdout: 'hi', exit_code: 0 } })
      : json(row({ api_url: US })));
    const sbx = await dn.sandboxes.connect('sbx_01');
    await sbx.refresh();
    await sbx.waitRunning({ timeoutMs: 1000 });
    await sbx.exec('echo hi');
    await sbx.delete();
    expect(calls.map((c) => `${c.method} ${c.url.origin}${c.url.pathname}`)).toEqual([
      'GET https://api.platinum.test/v1/sandboxes/sbx_01',
      'GET https://us-east.api.platinum.test/v1/sandboxes/sbx_01',
      'GET https://us-east.api.platinum.test/v1/sandboxes/sbx_01',
      'POST https://us-east.api.platinum.test/v1/sandboxes/sbx_01/exec',
      'DELETE https://us-east.api.platinum.test/v1/sandboxes/sbx_01',
    ]);
  });

  test("the pinned client's namespaces address the region too", async () => {
    const { dn, calls } = client(() => json(row({ api_url: US })));
    const sbx = await dn.sandboxes.create({ template: 't' });
    await sbx.client.sandboxes.get('sbx_01');
    await sbx.client.templates.list();
    expect(calls.slice(1).map((c) => c.url.origin)).toEqual([US, US]);
    expect(dn.apiUrl).toBe('https://api.platinum.test');
  });

  test('one client per origin: handles of the same region share it', async () => {
    const { dn } = client(() => json(row({ api_url: US })));
    const a = await dn.sandboxes.create({ template: 't' });
    const b = await dn.sandboxes.connect('sbx_01');
    expect(a.client).toBe(b.client);
  });
});

describe('connect()', () => {
  test('hydrating an existing sandbox pins the same way', async () => {
    const { dn, calls } = client(() => json(row({ api_url: US })));
    const sbx = await dn.sandboxes.connect('sbx_01');
    await sbx.rename('x');
    expect(calls.map((c) => c.url.origin)).toEqual(['https://api.platinum.test', US]);
  });
});

describe('single-region deployments are untouched', () => {
  test('no api_url → the handle IS the client', async () => {
    const { dn, calls } = client(() => json(row()));
    const sbx = await dn.sandboxes.create({ template: 't' });
    await sbx.rename('x');
    expect(sbx.client).toBe(dn);
    expect(calls.every((c) => c.url.origin === 'https://api.platinum.test')).toBe(true);
  });

  test('api_url equal to the client URL (trailing slash tolerated) → no clone', async () => {
    const { dn } = client(() => json(row({ api_url: 'https://api.platinum.test/' })));
    const sbx = await dn.sandboxes.create({ template: 't' });
    expect(sbx.client).toBe(dn);
  });
});

describe('forOrigin()', () => {
  test('token, timeout and fetch carry over; only the origin differs', () => {
    const { dn } = client(() => json({}));
    const pinned = dn.forOrigin('https://elsewhere.platinum.test/');
    expect(pinned).not.toBe(dn);
    expect(pinned.apiUrl).toBe('https://elsewhere.platinum.test');
    expect(pinned.token).toBe(dn.token);
    expect(pinned.timeoutMs).toBe(dn.timeoutMs);
    expect(dn.forOrigin(null)).toBe(dn);
    expect(dn.forOrigin('')).toBe(dn);
  });
});

describe('pause()', () => {
  // pause() used to return while the sandbox was still `stopping`, so an
  // immediate resume() 409'd. It now returns once the pause has settled, even
  // against a server that ignores wait_for_state on /pause.
  test('waits for the settled state', async () => {
    let gets = 0;
    const { dn, calls } = client((c) => {
      if (c.url.pathname.endsWith('/pause')) return json({ id: 'sbx_01', state: 'stopping' });
      if (c.method === 'GET') return json(row({ state: ++gets < 2 ? 'stopping' : 'stopped' }));
      return json(row());
    });
    const sbx = await dn.sandboxes.create({ template: 't' });
    await sbx.pause();
    const pause = calls.find((c) => c.url.pathname.endsWith('/pause'))!;
    expect(pause.url.searchParams.get('wait_for_state')).toBe('stopped');
    expect(gets).toBe(2);
    expect((await sbx.waitState('paused', { timeoutMs: 1000 })).state).toBe('stopped');
  });
});
