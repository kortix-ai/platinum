// Apps: what an app's owner is alerted about.
import { describe, test, expect } from 'bun:test';
import { Platinum, ValidationError, type AppAlert, type AppAlerts } from '../src/index.js';

type Call = { method: string; path: string; body?: any; redirect?: string };

function client(answer: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(init.body) : undefined, redirect: init?.redirect });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

const cpu = {
  kind: 'cpu', on: true, is_default: false, threshold: 80, unit: '%', for_minutes: 5, email: true, webhook: true, state: 'no_data', since: null, value: null,
} satisfies AppAlert;

describe('apps: alerts', () => {
  test('list, set and reset hit their routes and answer as the API does', async () => {
    const list = client({ alerts: [cpu], events: [], channels: { email: true, webhook: false } });
    const its: AppAlerts = await list.pt.apps.alerts.list('app_1');
    expect([its.alerts[0]!.threshold, its.channels.webhook]).toEqual([80, false]);
    const { pt, calls } = client(cpu);
    expect(await pt.apps.alerts.set('app_1', 'cpu', { on: true, threshold: 80, for_minutes: 5 })).toEqual(cpu);
    await pt.apps.alerts.set('app_1', 'app_down', { on: false, email: undefined });
    expect(await pt.apps.alerts.reset('app_1', 'cpu')).toEqual(cpu);
    expect([...list.calls, ...calls]).toEqual([
      { method: 'GET', path: '/v1/apps/app_1/alerts', body: undefined, redirect: 'error' },
      { method: 'PUT', path: '/v1/apps/app_1/alerts/cpu', body: { on: true, threshold: 80, for_minutes: 5 }, redirect: 'error' },
      { method: 'PUT', path: '/v1/apps/app_1/alerts/app_down', body: { on: false }, redirect: 'error' },
      { method: 'DELETE', path: '/v1/apps/app_1/alerts/cpu', body: undefined, redirect: 'error' },
    ]);
  });

  test('a bad id or kind and an edit naming nothing never leave', async () => {
    const { pt, calls } = client();
    const { list, set, reset } = pt.apps.alerts;
    for (const p of [
      list('../a'), set('../a', 'cpu', { on: true }), set('app_1', '../cpu' as any, { on: true }), reset('../a', 'cpu'), reset('app_1', '' as any),
      ...[undefined, null, {}, { on: undefined }, [], 'on', new Map([['on', true]])].map((o) => set('app_1', 'cpu', o as any)),
    ]) await expect(p).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
  });

  test('a change is sent once though the client retries', async () => {
    const { pt, calls } = client({ error: 'unavailable', code: 'unavailable' }, 503);
    await expect(pt.apps.alerts.set('app_1', 'disk', { threshold: 70 })).rejects.toMatchObject({ status: 503 });
    await expect(pt.apps.alerts.reset('app_1', 'disk')).rejects.toMatchObject({ status: 503 });
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'DELETE']);
  });
});
