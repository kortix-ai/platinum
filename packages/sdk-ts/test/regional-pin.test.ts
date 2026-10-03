// A sandbox handle talks to the control plane that OWNS the sandbox.
//
// The API puts `api_url` on every sandbox object: the origin of the region's
// control plane. Only that control plane may dial the sandbox's host, and a
// WebSocket cannot be proxied between control planes, so the handle pins itself
// to it. The client object itself keeps using the global endpoint for everything
// region-agnostic (create, list, templates, billing). On a single-region
// deployment `api_url` is absent or equal to the client's URL and nothing changes.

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
  return { dn: new Platinum({ token: 'tok', apiUrl: 'http://apex', fetch: f }), calls };
}
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const US = 'http://us-east.example';
const row = (extra: Record<string, unknown> = {}) => ({ id: 'sbx_01', name: null, state: 'running', host_id: 'h1', hostId: 'h1', region: 'us-east', ...extra });

describe('create()', () => {
  test('the handle pins to api_url; the client stays on the apex', async () => {
    const { dn, calls } = client((c) => json(row({ api_url: US })));
    const sbx = await dn.sandboxes.create({ template: 't' });
    await sbx.rename('renamed');                 // a per-sandbox call → the owning region
    await dn.sandboxes.list();                   // region-agnostic → the apex

    expect(calls.map((c) => `${c.method} ${c.url.origin}${c.url.pathname}`)).toEqual([
      'POST http://apex/v1/sandboxes',
      'PATCH http://us-east.example/v1/sandboxes/sbx_01',
      'GET http://apex/v1/sandboxes',
    ]);
    expect(sbx.client.apiUrl).toBe(US);
    expect(dn.apiUrl).toBe('http://apex');
  });

  test('the pinned handle keeps the token and the injected fetch', async () => {
    let auth = '';
    const calls: Call[] = [];
    const f = (async (url: any, init?: any) => {
      calls.push({ method: init?.method ?? 'GET', url: new URL(String(url)) });
      auth = new Headers(init?.headers).get('authorization') ?? '';
      return json(row({ api_url: US }));
    }) as typeof fetch;
    const dn = new Platinum({ token: 'secret-tok', apiUrl: 'http://apex', fetch: f });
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

describe('connect()', () => {
  test('hydrating an existing sandbox pins the same way', async () => {
    const { dn, calls } = client(() => json(row({ api_url: US })));
    const sbx = await dn.sandboxes.connect('sbx_01');
    await sbx.rename('x');
    expect(calls.map((c) => c.url.origin)).toEqual(['http://apex', US]);
  });
});

describe('single-region deployments are untouched', () => {
  test('no api_url → the handle IS the client', async () => {
    const { dn, calls } = client(() => json(row()));
    const sbx = await dn.sandboxes.create({ template: 't' });
    await sbx.rename('x');
    expect(sbx.client).toBe(dn);
    expect(calls.every((c) => c.url.origin === 'http://apex')).toBe(true);
  });

  test('api_url equal to the client URL (trailing slash tolerated) → no clone', async () => {
    const { dn } = client(() => json(row({ api_url: 'http://apex/' })));
    const sbx = await dn.sandboxes.create({ template: 't' });
    expect(sbx.client).toBe(dn);
  });
});

describe('forOrigin()', () => {
  test('is a view, not a copy: token, timeout and fetch are shared', () => {
    const { dn } = client(() => json({}));
    const pinned = dn.forOrigin('http://elsewhere/');
    expect(pinned).not.toBe(dn);
    expect(pinned.apiUrl).toBe('http://elsewhere');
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
