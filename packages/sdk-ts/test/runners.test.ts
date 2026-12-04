// Runners as compute + OIDC exchange + sandbox ttl_seconds: what each call
// sends and how the answer is read. Offline: every request goes through an
// injected fetch.
import { describe, test, expect } from 'bun:test';
import { Platinum, Sandbox, runnerCreateBody } from '../src/index.js';

type Call = { method: string; url: URL; body?: any; headers: Headers };

function client(respond: (c: Call) => unknown, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    const c: Call = { method: init?.method ?? 'GET', url: new URL(String(url)), body: init?.body ? JSON.parse(init.body) : undefined, headers: new Headers(init?.headers) };
    calls.push(c);
    return new Response(JSON.stringify(respond(c)), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f, retries: 0 }), calls, fetch: f };
}

const created = {
  id: 'sbx_r1', state: 'running', host_id: 'h1', expires_at: '2026-12-03T23:00:00Z',
  runner: {
    size: '4vcpu', image: 'ubuntu-2404', expires_at: '2026-12-03T23:00:00Z',
    caches: [{ tag: 'npm', path: '/root/.npm', volume_id: 'vol_c', fork_volume_id: 'vol_f' }],
  },
};

describe('runners.create', () => {
  test('sends the runner block and the normal fields; returns the runner info and a sandbox handle', async () => {
    const { pt, calls } = client(() => created);
    const r = await pt.runners.create({
      size: '4vcpu', caches: [{ tag: 'npm', path: '/root/.npm', size_gb: 20 }], ttl_seconds: 1800,
      name: 'ci-1', env: { CI: '1' }, ssh_keys: ['ssh-ed25519 AAA'],
    }, { waitForRunning: true });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url.pathname).toBe('/v1/sandboxes');
    expect(calls[0].url.searchParams.get('wait_for_state')).toBe('running');
    expect(calls[0].body).toEqual({
      runner: { size: '4vcpu', caches: [{ tag: 'npm', path: '/root/.npm', size_gb: 20 }], ttl_seconds: 1800 },
      name: 'ci-1', env: { CI: '1' }, ssh_keys: ['ssh-ed25519 AAA'],
    });
    expect(r.id).toBe('sbx_r1');
    expect(r.expires_at).toBe('2026-12-03T23:00:00Z');
    expect(r.runner.caches[0].fork_volume_id).toBe('vol_f');
    expect(r.sandbox).toBeInstanceOf(Sandbox);
    expect(r.sandbox.id).toBe('sbx_r1');
  });

  test('bad size, image, cache or ttl is refused before any request', async () => {
    const { pt, calls } = client(() => created);
    await expect(pt.runners.create({ size: '3vcpu' as any })).rejects.toThrow(/size must be one of/);
    await expect(pt.runners.create({ size: '2vcpu', image: 'debian' as any })).rejects.toThrow(/image must be one of/);
    await expect(pt.runners.create({ size: '2vcpu', caches: [{ tag: 'x', path: 'rel' }] })).rejects.toThrow(/absolute path/);
    await expect(pt.runners.create({ size: '2vcpu', caches: [{ tag: 'a', path: '/c' }, { tag: 'b', path: '/c' }] })).rejects.toThrow(/mounted twice/);
    await expect(pt.runners.create({ size: '2vcpu', ttl_seconds: 59 })).rejects.toThrow(/ttl_seconds/);
    await expect(pt.runners.create({ size: '2vcpu', ttl_seconds: 86_401 })).rejects.toThrow(/ttl_seconds/);
    expect(calls).toHaveLength(0);
  });

  test('a create answer without a runner block still yields the asked size and default image', async () => {
    const { pt } = client(() => ({ id: 'sbx_2', state: 'provisioning', host_id: null }));
    const r = await pt.runners.create({ size: '2vcpu' });
    expect(r.runner).toEqual({ size: '2vcpu', image: 'ubuntu-2404', expires_at: null, caches: [] });
  });

  test('runnerCreateBody only carries what was given', () => {
    expect(runnerCreateBody({ size: '8vcpu', image: 'ubuntu-2204' })).toEqual({ runner: { size: '8vcpu', image: 'ubuntu-2204' } });
  });
});

describe('runners.finish / delete / caches', () => {
  test('finish posts success, delete deletes the sandbox', async () => {
    const { pt, calls } = client(() => ({ success: true, deleted: true }));
    expect((await pt.runners.finish('sbx_r1', { success: true })).deleted).toBe(true);
    await pt.runners.finish('sbx_r1', { success: false });
    await pt.runners.delete('sbx_r1');
    expect(calls.map((c) => [c.method, c.url.pathname, c.body])).toEqual([
      ['POST', '/v1/sandboxes/sbx_r1/runner/finish', { success: true }],
      ['POST', '/v1/sandboxes/sbx_r1/runner/finish', { success: false }],
      ['DELETE', '/v1/sandboxes/sbx_r1', undefined],
    ]);
    await expect(pt.runners.finish('sbx_r1', {} as any)).rejects.toThrow(/success: boolean/);
    await expect(pt.runners.finish('../x', { success: true })).rejects.toThrow();
  });

  test('caches.list reads a bare array or { caches }; delete encodes the tag', async () => {
    const row = { tag: 'npm', size: 1024, last_used: '2026-12-01T00:00:00Z', versions: 3 };
    expect(await client(() => [row]).pt.runners.caches.list()).toEqual([row]);
    const { pt, calls } = client(() => ({ caches: [row] }));
    expect(await pt.runners.caches.list()).toEqual([row]);
    await pt.runners.caches.delete('node:20');
    expect(calls[1].method).toBe('DELETE');
    expect(calls[1].url.pathname).toBe('/v1/runners/caches/node%3A20');
    await expect(pt.runners.caches.delete('a/b')).rejects.toThrow(/slash/);
    await expect(pt.runners.caches.delete('..')).rejects.toThrow();
  });

  test('caches.list maps the API\'s used_bytes and last_used_at to size and last_used', async () => {
    const api = { tag: 'npm', volume_id: 'vol_1', size_gb: 100, used_bytes: 2048, versions: 1, open_copies: 0, last_used_at: '2026-12-04T03:20:32.481Z', committed_at: null };
    expect(await client(() => [api]).pt.runners.caches.list()).toEqual([{ ...api, size: 2048, last_used: '2026-12-04T03:20:32.481Z' }]);
  });
});

describe('auth.oidcExchange', () => {
  const minted = { api_key: 'pt_live_short', expires_at: '2026-12-03T22:00:00Z', org_id: 'org_1', scopes: ['sandboxes:write'] };

  test('posts the token without the client key', async () => {
    const { pt, calls } = client(() => minted);
    expect(await pt.auth.oidcExchange(' eyJ.a.b ')).toEqual(minted);
    expect(calls[0].url.pathname).toBe('/v1/auth/oidc/exchange');
    expect(calls[0].body).toEqual({ token: 'eyJ.a.b' });
    expect(calls[0].headers.get('authorization')).toBeNull();
    await expect(pt.auth.oidcExchange('')).rejects.toThrow(/OIDC token/);
  });

  test('Platinum.fromOidc returns a client holding the minted key', async () => {
    const { calls, fetch } = client((c) => (c.url.pathname === '/v1/auth/oidc/exchange' ? minted : []));
    const pt = await Platinum.fromOidc('eyJ.a.b', { apiUrl: 'http://t', fetch });
    expect(pt.token).toBe('pt_live_short');
    await pt.runners.caches.list();
    expect(calls[1].headers.get('authorization')).toBe('Bearer pt_live_short');
  });
});

describe('sandbox ttl_seconds', () => {
  test('create sends it, out-of-range is refused; update moves it', async () => {
    const { pt, calls } = client(() => ({ id: 'sbx_t', state: 'running', host_id: 'h', expires_at: 'x' }));
    await pt.sandboxes.create({ template: 'pt-base', ttl_seconds: 600 });
    expect(calls[0].body).toEqual({ template: 'pt-base', ttl_seconds: 600 });
    await expect(pt.sandboxes.create({ ttl_seconds: 10 })).rejects.toThrow(/ttl_seconds/);
    await pt.sandboxes.update('sbx_t', { ttl_seconds: 7200 });
    expect([calls[1].method, calls[1].body]).toEqual(['PATCH', { ttl_seconds: 7200 }]);
  });
});
