// Apps: the places outside the platform that log lines are sent to.
import { describe, test, expect } from 'bun:test';
import { Platinum, ValidationError, type AppLogTarget } from '../src/index.js';

type Call = { method: string; path: string; body?: any };

function client(answer: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}
const TOKEN = 'Bearer dummy', ROOT = '/v1/apps/log-targets';
const target = {
  id: 'alt_1', format: 'otlp', host: 'logs.example', header_names: ['authorization'], app_id: null, status: 'off', since: '2026-12-25T09:00:00.000Z', http_status: null, error: 'certificate',
  last_sent_at: null, sent_lines: 0, sent_bytes: 0, dropped_lines: 12, waiting_bytes: 0, oldest_waiting_at: null, created_at: '2026-12-20T09:00:00.000Z', updated_at: '2026-12-20T09:00:00.000Z',
} satisfies AppLogTarget;

describe('apps: log targets', () => {
  test('each call hits its route with what was given, and answers as the API does', async () => {
    const list = client({ log_targets: [target], limit: 3 }), one = client(target), said = client({ ok: false, http_status: 401, error: null });
    expect(await list.pt.apps.logTargets.list()).toEqual({ log_targets: [target], limit: 3 });
    const { logTargets } = one.pt.apps, headers = { authorization: TOKEN };
    expect(await logTargets.create({ format: 'jsonl', url: 'https://logs.example/in', headers, app_id: 'app_1' })).toEqual(target);
    await logTargets.update('alt_1', { url: 'https://new.example/', headers: {} });
    await logTargets.update('alt_1', { resume: true });
    await logTargets.delete('alt_1');
    // It did not take the line: that is what was asked, and no error.
    expect(await said.pt.apps.logTargets.test('alt_1')).toEqual({ ok: false, http_status: 401, error: null });
    expect([...list.calls, ...one.calls, ...said.calls]).toEqual([
      { method: 'GET', path: ROOT, body: undefined },
      { method: 'POST', path: ROOT, body: { format: 'jsonl', url: 'https://logs.example/in', headers, app_id: 'app_1' } },
      { method: 'PATCH', path: `${ROOT}/alt_1`, body: { url: 'https://new.example/', headers: {} } },
      { method: 'PATCH', path: `${ROOT}/alt_1`, body: { resume: true } },
      { method: 'DELETE', path: `${ROOT}/alt_1`, body: undefined },
      { method: 'POST', path: `${ROOT}/alt_1/test`, body: {} },
    ]);
  });

  test('what would arrive as something else never leaves, and is not repeated: a Map of headers, a value that is no text, an edit of nothing, a bad id', async () => {
    const { pt, calls } = client(target), { logTargets } = pt.apps, url = 'https://logs.example/';
    const bad = [
      () => logTargets.create({ format: 'otlp', url, headers: new Map([['authorization', TOKEN]]) as any }),
      () => logTargets.update('alt_1', { headers: new Headers({ authorization: TOKEN }) as any }),
      () => logTargets.update('alt_1', { headers: { authorization: [TOKEN] as any } }),
      () => logTargets.update('alt_1', {}),
      () => logTargets.create(undefined as any),
      ...['../alt_1', '', 'a/b'].flatMap((id) => [() => logTargets.update(id, { resume: true }), () => logTargets.delete(id), () => logTargets.test(id)]),
    ];
    for (const f of bad) {
      const e = await f().catch((x) => x);
      expect(e).toBeInstanceOf(ValidationError);
      expect(`${e.message} ${JSON.stringify(e.body)}`).not.toContain('dummy');
    }
    expect(calls).toHaveLength(0);
  });

  test('a change and a test line are sent once though the client retries, and a refusal keeps its code', async () => {
    const down = client({ error: 'unavailable', code: 'unavailable' }, 503);
    await expect(down.pt.apps.logTargets.create({ format: 'otlp', url: 'https://logs.example/' })).rejects.toMatchObject({ status: 503 });
    await expect(down.pt.apps.logTargets.test('alt_1')).rejects.toMatchObject({ status: 503 });
    expect(down.calls).toHaveLength(2);
    const no = client({ error: 'send the headers again with a new `url` (authorization), or `headers: {}` for none', code: 'headers_required' }, 400);
    await expect(no.pt.apps.logTargets.update('alt_1', { url: 'https://new.example/' })).rejects.toMatchObject({ status: 400, code: 'headers_required' });
  });
});
