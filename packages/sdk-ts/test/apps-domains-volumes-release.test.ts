// Apps: custom domains, volumes and the release command.
import { describe, test, expect } from 'bun:test';
import { AppDeploymentNotLiveError, Platinum, ValidationError } from '../src/index.js';

type Call = { method: string; path: string; body?: any };

function client(answer: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

describe('apps: volumes and the release command', () => {
  test('create and update send them as given, and either alone is an edit', async () => {
    const { pt, calls } = client();
    const volumes = { '/data': 'my-vol', '/ref': { volume: 'vol_2', read_only: true, subdir: 'x' } };
    await pt.apps.create({ slug: 'a', port: 1, volumes, release_cmd: ['bun', 'migrate'] });
    for (const edit of [{ volumes }, { volumes: null }, { volumes: {} }, { release_cmd: ['bun', 'migrate'] }, { release_cmd: null }]) await pt.apps.update('app_1', edit);
    expect(calls.map((c) => c.body)).toEqual([
      { slug: 'a', port: 1, volumes, release_cmd: ['bun', 'migrate'] },
      { volumes }, { volumes: null }, { volumes: {} }, { release_cmd: ['bun', 'migrate'] }, { release_cmd: null },
    ]);
  });

  test('a Map or list of volumes is refused before any request: it would arrive as {} and remove every mount', async () => {
    const { pt, calls } = client();
    await expect(pt.apps.update('app_1', { volumes: new Map([['/d', 'v']]) as any })).rejects.toThrow(/volumes must be a plain object/);
    await expect(pt.apps.create({ slug: 'x', port: 1, volumes: [] as any })).rejects.toThrow(/volumes must be a plain object/);
    expect(calls).toHaveLength(0);
  });

  test('a waited release that failed after its command was sent says it may have run', async () => {
    const { pt } = client({ redeploy_queued: true, deployment: { id: 'dpl_2', seq: 2, status: 'failed', error: 'x', release_cmd_may_have_run: true } });
    const e = await pt.apps.update('app_1', { port: 2 }, { waitForLive: true }).catch((x) => x);
    expect(e).toBeInstanceOf(AppDeploymentNotLiveError);
    expect(e.deployment.release_cmd_may_have_run).toBe(true);
  });
});

describe('apps: custom domains', () => {
  test('list, add, verify and remove hit their routes', async () => {
    const { pt, calls } = client({ id: 'dom_1', hostname: 'app.example.com' });
    await pt.apps.domains.list('app_1');
    expect((await pt.apps.domains.add('app_1', ' app.example.com ')).hostname).toBe('app.example.com');
    await pt.apps.domains.verify('app_1', 'dom_1');
    await pt.apps.domains.remove('app_1', 'dom_1');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/apps/app_1/domains', 'POST /v1/apps/app_1/domains',
      'POST /v1/apps/app_1/domains/dom_1/verify', 'DELETE /v1/apps/app_1/domains/dom_1',
    ]);
    expect(calls[1].body).toEqual({ hostname: 'app.example.com' });
  });

  test('a bad id or hostname never leaves, and a change is sent once though the client retries', async () => {
    const { pt, calls } = client({ error: 'unavailable', code: 'unavailable' }, 503);
    for (const p of [pt.apps.domains.list('../a'), pt.apps.domains.verify('app_1', '../d'), pt.apps.domains.remove('app_1', 'd%2F'), pt.apps.domains.add('app_1', '  ')]) {
      await expect(p).rejects.toBeInstanceOf(ValidationError);
    }
    expect(calls).toHaveLength(0);
    await expect(pt.apps.domains.add('app_1', 'a.example.com')).rejects.toMatchObject({ status: 503 });
    await expect(pt.apps.domains.verify('app_1', 'dom_1')).rejects.toMatchObject({ status: 503 });
    await expect(pt.apps.domains.remove('app_1', 'dom_1')).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(3);
  });
});
