// Apps: custom domains.
import { describe, test, expect } from 'bun:test';
import { Platinum, ValidationError } from '../src/index.js';

type Call = { method: string; path: string; body?: any };

function client(answer: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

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
