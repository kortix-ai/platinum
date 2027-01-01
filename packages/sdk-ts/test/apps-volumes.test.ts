// Apps: volumes.
import { describe, test, expect } from 'bun:test';
import { Platinum } from '../src/index.js';

type Call = { method: string; path: string; body?: any };

function client(answer: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

describe('apps: volumes', () => {
  test('create and update send them as given, and they alone are an edit', async () => {
    const { pt, calls } = client();
    const volumes = { '/data': 'my-vol', '/ref': { volume: 'vol_2', read_only: true, subdir: '/x' } };
    await pt.apps.create({ slug: 'a', port: 1, volumes });
    for (const edit of [{ volumes }, { volumes: null }, { volumes: {} }]) await pt.apps.update('app_1', edit);
    expect(calls.map((c) => c.body)).toEqual([
      { slug: 'a', port: 1, volumes },
      { volumes }, { volumes: null }, { volumes: {} },
    ]);
  });

  test('a Map or list of volumes is refused before any request: it would arrive as {} and remove every mount', async () => {
    const { pt, calls } = client();
    await expect(pt.apps.update('app_1', { volumes: new Map([['/d', 'v']]) as any })).rejects.toThrow(/volumes must be a plain object/);
    await expect(pt.apps.create({ slug: 'x', port: 1, volumes: [] as any })).rejects.toThrow(/volumes must be a plain object/);
    expect(calls).toHaveLength(0);
  });
});
