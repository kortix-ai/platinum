// Apps: the previews of pull requests.
import { describe, test, expect } from 'bun:test';
import { ConflictError, Platinum, ValidationError, type AppPreviews, type AppPullRequest } from '../src/index.js';

type Call = { method: string; path: string; body?: any };

function client(answer: unknown = {}, status = 200) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body ? JSON.parse(init.body) : undefined });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

const waiting = {
  number: 7, url: 'https://github.com/acme/web/pull/7', title: 'Buy button', author: 'ada', branch: 'buy', sha: 'a'.repeat(40), updated_at: null,
  preview: null, waits: { code: 'turn', message: 'It is in line.', until: null }, held: false,
} satisfies AppPullRequest;

describe('apps: previews', () => {
  test('list and deploy hit their routes and answer as the API does', async () => {
    const list = client({ enabled: true, total: 1, pull_requests: [waiting] });
    const its: AppPreviews = await list.pt.apps.previews.list('app_1');
    expect([its.enabled, its.pull_requests[0]!.waits?.code]).toEqual([true, 'turn']);
    const deploy = client(waiting, 202);
    expect(await deploy.pt.apps.previews.deploy('app_1', 7)).toEqual(waiting);
    expect([...list.calls, ...deploy.calls].map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/apps/app_1/previews', 'POST /v1/apps/app_1/previews/7/deploy']);
  });

  test('a bad id or number never leaves, and a deploy is sent once though the client retries', async () => {
    const { pt, calls } = client({ error: 'unavailable', code: 'unavailable' }, 503);
    for (const p of [pt.apps.previews.list('../a'), pt.apps.previews.deploy('../a', 7), ...[0, -7, 1.5, NaN, '7' as any].map((n) => pt.apps.previews.deploy('app_1', n))]) {
      await expect(p).rejects.toBeInstanceOf(ValidationError);
    }
    expect(calls).toHaveLength(0);
    await expect(pt.apps.previews.deploy('app_1', 7)).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(1);
  });

  test('a pull request that can have no preview is an error that says why', async () => {
    const { pt } = client({ error: 'the pull request comes from a fork, and those get no preview', code: 'no_preview', reason: 'fork' }, 409);
    const e = await pt.apps.previews.deploy('app_1', 7).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictError);
    expect([e.code, e.body.reason]).toEqual(['no_preview', 'fork']);
  });
});
