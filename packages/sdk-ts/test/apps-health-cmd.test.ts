// Apps: how an app is asked whether it is well.
import { test, expect } from 'bun:test';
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

test('a health command, no path and no port are sent as given, and each alone is an edit', async () => {
  const { pt, calls } = client();
  const health_cmd = ['pg_isready', '-q', ' a  b '];
  await pt.apps.create({ slug: 'db', access_mode: 'none', health_cmd });
  await pt.apps.update('app_1', { health_cmd });
  await pt.apps.update('app_1', { health_cmd: null });
  await pt.apps.update('app_1', { health_path: null });
  expect(calls.map((c) => c.body)).toEqual([{ slug: 'db', access_mode: 'none', health_cmd }, { health_cmd }, { health_cmd: null }, { health_path: null }]);
});

test('an API that cannot set it yet: its own words, once', async () => {
  const says = 'health_cmd: not available yet; the app is asked for its health path';
  const { pt, calls } = client({ error: says, code: 'bad_request' }, 400);
  const e = await pt.apps.update('app_1', { health_cmd: ['x'] }).catch((x) => x);
  expect(e).toBeInstanceOf(ValidationError);
  expect([e.status, e.message.includes(says), calls.length]).toEqual([400, true, 1]);
});
