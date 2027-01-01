// Apps: what an app printed, served and traced, and which of its VMs is asked.
import { describe, test, expect } from 'bun:test';
import { NotFoundError, Platinum, ValidationError, type AppLogsPage, type AppLogsTail } from '../src/index.js';

type Call = { method: string; path: string; query: Record<string, string>; body?: any; redirect?: string };

function client(answer: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    calls.push({ method: init?.method ?? 'GET', path: u.pathname, query: Object.fromEntries(u.searchParams), body: init?.body ? JSON.parse(init.body) : undefined, redirect: init?.redirect });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}
const TRACE = 'a'.repeat(32), SINCE = '2026-12-28T10:00:00+05:30';

describe('apps: saved logs, visits and traces', () => {
  test('each read hits its route with every filter it was given', async () => {
    const { pt, calls } = client({ any: 'answer' });
    const { apps } = pt, filters = { q: 'a b&c', vm: 'sbx_1', release: 3, trace: TRACE }, range = { since: SINCE, until: SINCE };
    const answers = [
      await apps.logsSearch('app_1'),
      await apps.logsSearch('app_1', { ...filters, ...range, level: ['warn', 'error'], limit: 5, cursor: 'c', q: 'a b&c' }),
      await apps.logsSearch('app_1', { tail: 't', level: 'error', limit: 9 }),
      await apps.logsSummary('app_1', { ...filters, ...range, level: 'info' }),
      await apps.requests('app_1', { range: '7d', vm: 'sbx_1', release: 3 }),
      await apps.traces('app_1', { ...range, min_ms: 0, errors: true, route: 'GET /users/:id', vm: 'sbx_1', release: 3, sort: 'slow', limit: 5, cursor: 'c' }),
      await apps.trace('app_1', TRACE, { span: 'b'.repeat(16) }),
      await apps.telemetry('app_1'),
    ];
    expect(new Set(answers.map((a) => JSON.stringify(a)))).toEqual(new Set(['{"any":"answer"}']));
    const saved = { q: 'a b&c', vm: 'sbx_1', release: '3', trace: TRACE, since: SINCE, until: SINCE };
    expect(calls.map((c) => [c.path, c.query])).toEqual([
      ['/v1/apps/app_1/logs/search', {}],
      ['/v1/apps/app_1/logs/search', { ...saved, level: 'warn,error', limit: '5', cursor: 'c' }],
      ['/v1/apps/app_1/logs/search', { tail: 't', level: 'error', limit: '9' }],
      ['/v1/apps/app_1/logs/summary', { ...saved, level: 'info' }],
      ['/v1/apps/app_1/requests', { range: '7d', vm: 'sbx_1', release: '3' }],
      ['/v1/apps/app_1/traces', { since: SINCE, until: SINCE, min_ms: '0', errors: 'true', route: 'GET /users/:id', vm: 'sbx_1', release: '3', sort: 'slow', limit: '5', cursor: 'c' }],
      [`/v1/apps/app_1/traces/${TRACE}`, { span: 'b'.repeat(16) }],
      ['/v1/apps/app_1/telemetry', {}],
    ]);
    expect(calls.every((c) => c.method === 'GET' && c.redirect === 'error')).toBe(true);
  });

  test('a page and a live view have types of their own', async () => {
    const line = { id: '1', t: SINCE, level: 'info', source: 'app', text: 'hi', vm: 'sbx_1', release: 1, trace: null, cut: 0 } as const;
    const { pt } = client({ lines: [line], older: null, searched_to: SINCE, tail: 't', kept_since: SINCE, capped: [] } satisfies AppLogsPage);
    const page = await pt.apps.logsSearch('app_1', { q: 'hi' });
    expect([page.lines[0]!.text, page.older, page.tail]).toEqual(['hi', null, 't']);
    const live: AppLogsTail = await client({ lines: [line], tail: 'u', more: false, skipped: false }).pt.apps.logsSearch('app_1', { tail: page.tail! });
    expect([live.more, live.tail]).toEqual([false, 'u']);
  });

  test('an empty filter is refused, as without it the answer would be of everything', async () => {
    const { pt, calls } = client();
    const { apps } = pt;
    for (const p of [
      apps.logsSearch('app_1', { vm: '' }), apps.logsSearch('app_1', { level: [] }), apps.logsSearch('app_1', { tail: null as any }), apps.logsSearch('app_1', { tail: '' }),
      apps.logsSummary('app_1', { trace: '' }), apps.requests('app_1', { vm: '' }), apps.requests('app_1', { release: null as any }), apps.traces('app_1', { route: '' }),
      apps.metrics('app_1', { vm: '' }), apps.metrics('app_1', { vm: null as any }),
      apps.trace('app_1', TRACE, { span: '' }), apps.traces('app_1', new Map([['vm', 'sbx_1']]) as any), apps.logsSearch('app_1', 'error' as any),
      apps.logsSearch('../a'), apps.logsSummary('../a'), apps.requests('../a'), apps.traces('../a'), apps.trace('../a', TRACE), apps.trace('app_1', '../x'), apps.trace('app_1', ''), apps.telemetry('../a'),
    ]) await expect(p).rejects.toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);
    await apps.logsSearch('app_1', { q: '', vm: undefined });
    await apps.metrics('app_1', { range: '6h', vm: 'sbx_1' });
    expect(calls.map((c) => c.query)).toEqual([{}, { range: '6h', vm: 'sbx_1' }]);
  });
});

describe('apps: one of its VMs', () => {
  test('a command and a log go to the VM that is named, and to the app without one', async () => {
    const { pt, calls } = client({ vm: 'sbx_2', other_vms: 1 });
    expect((await pt.apps.exec('app_1', { cmd: ['ls'], vm: 'sbx_2', cwd: '/' })).vm).toBe('sbx_2');
    expect((await pt.apps.logs('app_1', { lines: 5, vm: 'sbx_2' })).other_vms).toBe(1);
    await pt.apps.exec('app_1', { cmd: ['ls'] });
    await pt.apps.logs('app_1');
    expect(calls.map((c) => [c.method, c.path, c.query, c.body])).toEqual([
      ['POST', '/v1/apps/app_1/vms/sbx_2/exec', {}, { cmd: ['ls'], cwd: '/' }],
      ['GET', '/v1/apps/app_1/vms/sbx_2/logs', { lines: '5' }, undefined],
      ['POST', '/v1/apps/app_1/exec', {}, { cmd: ['ls'] }],
      ['GET', '/v1/apps/app_1/logs', {}, undefined],
    ]);
  });

  test('a VM that is no id never leaves, and never means another VM', async () => {
    const { pt, calls } = client();
    for (const vm of ['', '../x', null as any]) {
      await expect(pt.apps.exec('app_1', { cmd: ['ls'], vm })).rejects.toBeInstanceOf(ValidationError);
      await expect(pt.apps.logs('app_1', { vm })).rejects.toBeInstanceOf(ValidationError);
    }
    expect(calls).toHaveLength(0);
  });

  test('a VM that does not serve the app is an error that names those that do', async () => {
    const { pt } = client({ error: 'no VM of this app that serves it now has this id', code: 'vm_not_found', vms: ['sbx_1'] }, 404);
    const e = await pt.apps.exec('app_1', { cmd: ['ls'], vm: 'sbx_9' }).catch((x) => x);
    expect(e).toBeInstanceOf(NotFoundError);
    expect([e.code, e.body.vms]).toEqual(['vm_not_found', ['sbx_1']]);
  });
});
