// Apps: the command an app starts with.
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

describe('apps: the start command', () => {
  test('create and update send its words as given, and it alone is an edit', async () => {
    const { pt, calls } = client();
    const start_cmd = ['node', 'server.js', '', ' a  b ', '$HOME', "it's", 'two\nlines'];
    await pt.apps.create({ slug: 'a', port: 1, start_cmd });
    await pt.apps.update('app_1', { start_cmd });
    await pt.apps.update('app_1', { start_cmd: null });
    expect(calls).toEqual([
      { method: 'POST', path: '/v1/apps', body: { slug: 'a', port: 1, start_cmd } },
      { method: 'PATCH', path: '/v1/apps/app_1', body: { start_cmd } },
      { method: 'PATCH', path: '/v1/apps/app_1', body: { start_cmd: null } },
    ]);
  });

  test('an API that cannot set it yet: its own words, once', async () => {
    const says = 'start_cmd: not available yet; the app starts with the command its image names';
    for (const send of [(pt: Platinum) => pt.apps.create({ slug: 'a', port: 1, start_cmd: ['x'] }), (pt: Platinum) => pt.apps.update('app_1', { start_cmd: ['x'] })]) {
      const { pt, calls } = client({ error: says, code: 'bad_request' }, 400);
      const e = await send(pt).catch((x) => x);
      expect(e).toBeInstanceOf(ValidationError);
      expect([e.status, e.message.includes(says), calls.length]).toEqual([400, true, 1]);
    }
  });
});
