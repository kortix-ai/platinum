// Apps: `waitForLive`. The change is sent once, without waiting; its release is then read until it has ended. Offline,
// with a clock that only the waits move.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { AppDeploymentNotLiveError, NotFoundError, Platinum, PlatinumConnectionError } from '../src/index.js';
import { retryRuntime } from '../src/retry.js';

const real = { ...retryRuntime };
let clock = 0;
beforeEach(() => {
  clock = 1_000_000;
  retryRuntime.now = () => clock;
  retryRuntime.sleep = async (ms, signal) => { if (signal?.aborted) return false; clock += ms; return true; };
});
afterEach(() => { Object.assign(retryRuntime, real); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const RELEASE = '/v1/apps/app_1/deployments/dpl_2', APP = '/v1/apps/app_1';
const queued = { id: 'dpl_2', seq: 2, status: 'queued' };
const appView = (over: object = {}) => ({ id: 'app_1', slug: 'web', state: 'deploying', start_timeout_minutes: null, release_timeout_minutes: null, ...over });
/** An API whose release goes through `reads`, the last of them from then on, and whose change answers `changed`. */
function api(reads: Array<object | (() => Response)>, changed: unknown, { app = appView({ state: 'running' }) as unknown, status = 202 } = {}) {
  const calls: string[] = [];
  let n = 0;
  const f = (async (u: any, init?: any) => {
    const url = new URL(String(u)), method = init?.method ?? 'GET';
    if (init?.signal?.aborted) throw new Error('aborted');
    calls.push(`${method} ${url.pathname}${url.search}`);
    if (method !== 'GET') return typeof changed === 'string' ? new Response(changed, { status }) : json(changed, status);
    if (url.pathname === APP) return app instanceof Response ? app.clone() : json(app);
    const r = reads[Math.min(n++, reads.length - 1)]!;
    return typeof r === 'function' ? r() : json({ errorMessage: null, build_logs: '', ...queued, ...r });
  }) as typeof fetch;
  const { apps } = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f, retries: 0 });
  return { apps, calls, changes: () => calls.filter((c) => !c.startsWith('GET ')) };
}
const wait = { waitForLive: true }, failure = (p: Promise<unknown>) => p.then(() => { throw new Error('it did not throw'); }, (e) => e);
const image = { kind: 'image' as const, image: 'nginx:1.27' };

describe('apps: waitForLive', () => {
  test('sends the change once, without waiting, and answers as an API that waits itself does', async () => {
    const on = [{ status: 'building' }, { status: 'checking' }, { status: 'live' }];
    const edit = api(on, appView({ redeploy_queued: true, deployment: queued }), { status: 200 });
    expect(await edit.apps.update('app_1', { port: 81 }, wait) as unknown).toEqual(appView({ state: 'running', redeployed: true, redeploy_queued: true, deployment: { id: 'dpl_2', seq: 2, status: 'live', error: null } }));
    expect(edit.calls).toEqual(['PATCH /v1/apps/app_1', ...Array(3).fill(`GET ${RELEASE}`), `GET ${APP}`]);

    const made = api(on, appView({ deployment: queued }), { status: 201 });
    expect(await made.apps.create({ slug: 'web', port: 80, source: image }, wait) as unknown).toEqual(appView({ state: 'running', deployment: { id: 'dpl_2', seq: 2, status: 'live', error: null } }));
    expect(made.changes()).toEqual(['POST /v1/apps']);

    const live = { id: 'dpl_2', seq: 2, status: 'live' };
    const sent = api(on, { queued: true, deployment: queued });
    expect(await sent.apps.deploy('app_1', undefined, wait) as unknown).toEqual({ ...live, error: null, deployment: live });
    expect(sent.calls).toEqual(['POST /v1/apps/app_1/deploy', ...Array(3).fill(`GET ${RELEASE}`)]);

    const back = api(on, { queued: true, rolling_back_to: 1, release_cmd_may_have_run: true, deployment: queued });
    expect(await back.apps.rollback('app_1', { to_release: 1 }, wait) as unknown).toEqual({ ...live, error: null, rolled_back_to: 1, release_cmd_may_have_run: true, deployment: live });
    expect(back.changes()).toEqual(['POST /v1/apps/app_1/rollback']);
  });

  test('a release that ended without going live throws with it, for every change', async () => {
    for (const status of ['failed', 'cancelled', 'superseded']) {
      const over = { status, errorMessage: 'build failed', release_cmd_may_have_run: true };
      const edited = appView({ redeploy_queued: true, deployment: queued }), sent = { queued: true, deployment: queued };
      for (const [changed, call] of [
        [edited, (a: Platinum['apps']) => a.update('app_1', { port: 81 }, wait)], [appView({ deployment: queued }), (a) => a.create({ slug: 'web', port: 1, source: image }, wait)],
        [sent, (a) => a.deploy('app_1', undefined, wait)], [sent, (a) => a.rollback('app_1', undefined, wait)],
      ] as Array<[object, (a: Platinum['apps']) => Promise<unknown>]>) {
        const t = api([{ status: 'building' }, over], changed), e = await failure(call(t.apps));
        expect(e).toBeInstanceOf(AppDeploymentNotLiveError);
        expect([e.status, e.code, e.message]).toEqual([502, 'release_not_live', `release 2 (dpl_2) did not go live: ${status}: build failed`]);
        expect([e.deployment.id, e.deployment.status, e.deployment.release_cmd_may_have_run]).toEqual(['dpl_2', status, true]);
        // The whole answer: the app with its release, or the release.
        expect([e.body.id, e.body.error ?? e.body.deployment.error]).toEqual(['slug' in changed ? 'app_1' : 'dpl_2', 'build failed']);
        expect(t.changes().length).toBe(1);
      }
    }
  });

  test('a read or two that fail do not end it, nor does an app that cannot be read after', async () => {
    const down = () => json({ error: 'unavailable' }, 503), cut = () => { throw new TypeError('socket closed'); }, blank = () => new Response('');
    const t = api([down, cut, { status: 'building' }, blank, { status: 'live' }], appView({ redeploy_queued: true, deployment: queued }), { app: json({ error: 'x' }, 500) });
    const r = await t.apps.update('app_1', { port: 81 }, wait);
    expect([r.deployment?.status, r.slug, t.changes().length]).toEqual(['live', 'web', 1]);
  });

  test('a release that cannot be read for two minutes, or whose time is over, throws and is named; the change is not sent again', async () => {
    const sent = { queued: true, deployment: queued };
    for (const [reads, app, minutes, says] of [
      [[{ status: 'building' }, () => json({ error: 'unavailable' }, 503)], appView(), 2, /^release 2 \(dpl_2\) did not go live: building: what became of it could not be read: .*503/],
      [[{ status: 'checking' }], appView(), 20, /^release 2 \(dpl_2\) did not go live: checking: it was still under way after 20 minutes$/],
      // As long as this release may take, whatever its app is set to by now or whether that can be read.
      [[{ status: 'checking', wait_ms: 45 * 60_000 }], appView(), 45, /after 45 minutes$/],
      // The longest there is.
      [[{ status: 'checking', wait_ms: 57 * 60_000 }], appView(), 57, /after 57 minutes$/],
      [[{ status: 'checking', wait_ms: 45 * 60_000 }], json({ error: 'x' }, 500), 45, /after 45 minutes$/],
      [[{ status: 'checking', wait_ms: 20 * 60_000 }], appView({ start_timeout_minutes: 15, release_timeout_minutes: 30 }), 20, /after 20 minutes$/],
      // An API that does not say: the usual, also where it says no time at all.
      [[{ status: 'checking' }], appView({ start_timeout_minutes: 15, release_timeout_minutes: 30 }), 20, /after 20 minutes$/],
      [[{ status: 'checking', wait_ms: null }], appView(), 20, /after 20 minutes$/],
    ] as const) {
      const from = clock, t = api([...reads], sent, { app }), e = await failure(t.apps.deploy('app_1', undefined, wait));
      expect(e).toBeInstanceOf(AppDeploymentNotLiveError);
      expect(e.message).toMatch(says);
      expect(Math.floor((clock - from) / 60_000)).toBe(minutes);
      expect(t.changes().length).toBe(1);
      expect(t.calls).not.toContain(`GET ${APP}`);
    }
  });

  test('a read that is refused ends it at once with its own error', async () => {
    const t = api([() => json({ error: 'deployment not found' }, 404)], { queued: true, deployment: queued });
    expect(await failure(t.apps.deploy('app_1', undefined, wait))).toBeInstanceOf(NotFoundError);
    expect(t.calls.length).toBe(2);
  });

  test('a signal ends the wait, between two reads and during one', async () => {
    for (const during of [false, true]) {
      const stop = new AbortController();
      const t = api([{ status: 'building' }, () => { if (during) { stop.abort(); throw new Error('aborted'); } return json({ ...queued, status: 'building' }); }], { queued: true, deployment: queued });
      if (!during) retryRuntime.sleep = async (ms) => { clock += ms; if (clock > 1_005_000) stop.abort(); return !stop.signal.aborted; };
      const e = await failure(t.apps.deploy('app_1', undefined, { ...wait, signal: stop.signal }));
      expect(e).toBeInstanceOf(PlatinumConnectionError);
      expect(e.message).toContain('release 2 (dpl_2) aborted by caller');
      expect(t.changes().length).toBe(1);
    }
  });

  test('a signal that fires while the app is read after its release ended is no success', async () => {
    for (const status of ['live', 'failed']) {
      const stop = new AbortController();
      const fetch = (async (u: any, init?: any) => {
        if (new URL(String(u)).pathname === APP && (init?.method ?? 'GET') === 'GET') { stop.abort(); throw new Error('aborted'); }
        return json(init?.method === 'PATCH' ? appView({ redeploy_queued: true, deployment: queued }) : { ...queued, status });
      }) as typeof globalThis.fetch;
      const { apps } = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch, retries: 0 });
      const e = await failure(apps.update('app_1', { port: 81 }, { ...wait, signal: stop.signal }));
      expect(e).toBeInstanceOf(PlatinumConnectionError);
      expect(e.message).toContain('release 2 (dpl_2) aborted by caller');
    }
  });

  test('an edit that queued nothing and a create without a source answer at once', async () => {
    for (const none of [appView({ redeploy_queued: false }), appView({ redeploy_queued: false, deployment: null })]) {
      const t = api([], none);
      expect(await t.apps.update('app_1', { name: 'n' }, wait) as unknown).toEqual(none);
      expect(t.calls).toEqual(['PATCH /v1/apps/app_1']);
    }
    const made = api([], appView());
    expect(await made.apps.create({ slug: 'web', port: 1 }, wait) as unknown).toEqual(appView());
    expect(made.calls.length).toBe(1);
  });

  test('an answer that does not say what was queued is an error, and not "nothing"', async () => {
    const edit = (a: Platinum['apps']) => a.update('app_1', { port: 81 }, wait), deploy = (a: Platinum['apps']) => a.deploy('app_1', undefined, wait);
    const bare = (a: Platinum['apps']) => a.create({ slug: 'web', port: 1 }, wait);
    const create = (a: Platinum['apps']) => a.create({ slug: 'web', port: 1, source: image }, wait);
    for (const [changed, call] of [
      ...['', '<html>', null, [], {}, { redeploy_queued: true }, { redeploy_queued: true, deployment: null }, { redeploy_queued: true, deployment: 'dpl_2' },
        { redeploy_queued: true, deployment: { seq: 2, status: 'queued' } }, { redeploy_queued: true, deployment: { id: 'dpl_2', seq: 2 } }, { redeploy_queued: false, deployment: {} },
        // No app in it, so nothing it says of one counts.
        { redeploy_queued: false }, { id: '', slug: 'web', redeploy_queued: false }, { id: 'app_1', redeploy_queued: false }].map((c) => [c, edit] as const),
      ...['', {}, { redeploy_queued: false }].map((c) => [c, deploy] as const),
      // It had a source, so there is a release; or there is one, and no app to ask for it.
      ...['', {}, appView(), { deployment: queued }].map((c) => [c, create] as const),
      ...[{ id: '' }, { id: '', slug: 'web' }, { id: 'app_1' }, { id: 7, slug: 'web' }].map((c) => [c, bare] as const),
    ] as Array<[unknown, (a: Platinum['apps']) => Promise<unknown>]>) {
      const t = api([{ status: 'live' }], changed, { status: 200 }), e = await failure(call(t.apps));
      expect([changed, e instanceof AppDeploymentNotLiveError, e.message.startsWith('release 2') || e.deployment === null, e.message.includes('undefined'), t.calls.length]).toEqual([changed, true, true, false, 1]);
    }
  });

  test('without it nothing is asked for', async () => {
    const t = api([], { queued: true, deployment: queued });
    expect((await t.apps.deploy('app_1')).deployment.status).toBe('queued');
    expect(t.calls).toEqual(['POST /v1/apps/app_1/deploy']);
  });
});
