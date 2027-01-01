// Apps: a port beside the main one.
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

describe('apps: another port', () => {
  test('create and update send it, it alone is an edit, and its address is in the answer', async () => {
    const shown = { id: 'app_1', ports: { admin: 9000 }, port_urls: { admin: 'https://a--admin.apps.test/' } };
    const { pt, calls } = client(shown);
    const ports = { admin: 9000 };
    expect((await pt.apps.create({ slug: 'a', port: 1, ports })).port_urls?.admin).toBe('https://a--admin.apps.test/');
    await pt.apps.update('app_1', { ports });
    await pt.apps.update('app_1', { ports: null });
    expect(calls).toEqual([
      { method: 'POST', path: '/v1/apps', body: { slug: 'a', port: 1, ports } },
      { method: 'PATCH', path: '/v1/apps/app_1', body: { ports } },
      { method: 'PATCH', path: '/v1/apps/app_1', body: { ports: null } },
    ]);
  });

  test('an API that cannot set it yet: its own words, once', async () => {
    const says = 'ports: not available yet; the app answers on its main port';
    for (const send of [(pt: Platinum) => pt.apps.create({ slug: 'a', port: 1, ports: { admin: 9000 } }), (pt: Platinum) => pt.apps.update('app_1', { ports: { admin: 9000 } })]) {
      const { pt, calls } = client({ error: says, code: 'bad_request' }, 400);
      const e = await send(pt).catch((x) => x);
      expect(e).toBeInstanceOf(ValidationError);
      expect([e.status, e.message.includes(says), calls.length]).toEqual([400, true, 1]);
    }
  });
});
