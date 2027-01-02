// Apps: how long an app may take to start, and its release command to run.
import { test, expect } from 'bun:test';
import { Platinum, ValidationError } from '../src/index.js';

function client(answer: unknown = {}, status = 200) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

test('create and update send the minutes, either alone is an edit, and null goes back to the usual time', async () => {
  const { pt, calls } = client();
  const both = { start_timeout_minutes: 10, release_timeout_minutes: 30 };
  await pt.apps.create({ slug: 'a', port: 1, ...both });
  await pt.apps.update('app_1', { start_timeout_minutes: 10 });
  await pt.apps.update('app_1', { release_timeout_minutes: null });
  expect(calls).toEqual([
    { method: 'POST', path: '/v1/apps', body: { slug: 'a', port: 1, ...both } },
    { method: 'PATCH', path: '/v1/apps/app_1', body: { start_timeout_minutes: 10 } },
    { method: 'PATCH', path: '/v1/apps/app_1', body: { release_timeout_minutes: null } },
  ]);
});

test('an API that cannot set them yet: its own words, once', async () => {
  const says = 'start_timeout_minutes: not available yet; an app has 3 minutes to start, and a release command 5';
  const { pt, calls } = client({ error: says, code: 'bad_request' }, 400);
  const e = await pt.apps.update('app_1', { start_timeout_minutes: 10 }).catch((x) => x);
  expect(e).toBeInstanceOf(ValidationError);
  expect([e.status, e.message.includes(says), calls.length]).toEqual([400, true, 1]);
});
