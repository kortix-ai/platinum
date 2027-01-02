// Apps: a range in which the platform chooses how many VMs run one.
import { test, expect } from 'bun:test';
import { Platinum, ValidationError } from '../src/index.js';

function client(answer: unknown = {}, status = 200) {
  const calls: { method: string; body?: any }[] = [];
  const f = (async (_url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

test('create and update send a range as given, off with a number or without, and it alone is an edit', async () => {
  const { pt, calls } = client();
  const autoscale = { min: 1, max: 5, cpu: 60 };
  await pt.apps.create({ slug: 'a', port: 1, autoscale });
  await pt.apps.update('app_1', { autoscale: null });
  await pt.apps.update('app_1', { autoscale: { min: 2, max: 4 } });
  await pt.apps.update('app_1', { autoscale: null, replicas: 2 });
  expect(calls).toEqual([
    { method: 'POST', body: { slug: 'a', port: 1, autoscale } },
    { method: 'PATCH', body: { autoscale: null } },
    { method: 'PATCH', body: { autoscale: { min: 2, max: 4 } } },
    { method: 'PATCH', body: { autoscale: null, replicas: 2 } },
  ]);
});

test('an API that cannot take a range yet: its own words, once', async () => {
  const says = 'autoscale: not available yet; set `replicas`';
  const { pt, calls } = client({ error: says, code: 'bad_request' }, 400);
  const e = await pt.apps.update('app_1', { autoscale: { min: 1, max: 5 } }).catch((x) => x);
  expect(e).toBeInstanceOf(ValidationError);
  expect([e.status, e.message.includes(says), calls.length]).toEqual([400, true, 1]);
});
