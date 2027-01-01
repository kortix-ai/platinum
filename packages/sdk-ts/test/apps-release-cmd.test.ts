// Apps: the release command.
import { describe, test, expect } from 'bun:test';
import { AppDeploymentNotLiveError, Platinum } from '../src/index.js';

type Call = { method: string; path: string; body?: any };

function client(answer: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

describe('apps: the release command', () => {
  test('create and update send it as given, and it alone is an edit', async () => {
    const { pt, calls } = client();
    await pt.apps.create({ slug: 'a', port: 1, release_cmd: ['bun', 'migrate'] });
    for (const release_cmd of [['bun', 'migrate'], null]) await pt.apps.update('app_1', { release_cmd });
    expect(calls.map((c) => c.body)).toEqual([{ slug: 'a', port: 1, release_cmd: ['bun', 'migrate'] }, { release_cmd: ['bun', 'migrate'] }, { release_cmd: null }]);
  });

  test('a waited release that failed after its command was sent says it may have run', async () => {
    const { pt } = client({ slug: 'web', id: 'dpl_2', seq: 2, status: 'failed', errorMessage: 'x', release_cmd_may_have_run: true, redeploy_queued: true, deployment: { id: 'dpl_2', seq: 2, status: 'queued' } });
    const e = await pt.apps.update('app_1', { port: 2 }, { waitForLive: true }).catch((x) => x);
    expect(e).toBeInstanceOf(AppDeploymentNotLiveError);
    expect(e.deployment.release_cmd_may_have_run).toBe(true);
  });
});
