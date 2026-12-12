// A warm-pool fill's name probe (image.ts poolNameProbeCmd): the fill marks its browser claimable only
// once Chromium's own resolver answers a name. Lane 2026-12-07: a plain claim 1.2 s after its fill's
// restore navigated to example.com and got net::ERR_NAME_NOT_RESOLVED.
//
// The probe runs as the guest runs it (node, its own process) against a scripted Chromium: its DevTools
// version endpoint and browser socket, whose navigations answer a name error until the resolver is
// "ready", then whatever the test says.

import { afterAll, afterEach, expect, test } from 'bun:test';
import type { Server, ServerWebSocket } from 'bun';
import { POOL_NAME_PROBE_URL, poolNameProbeCmd } from './image';

/** What each Page.navigate answers, in turn (the last one repeats). */
let navs: Array<{ errorText?: string }> = [];
const calls: string[] = [];
const contexts = { made: 0, disposed: 0 };
const fake: Server<undefined> = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, server): Response | undefined {
    if (new URL(req.url).pathname === '/json/version') {
      return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/browser/fake` });
    }
    return server.upgrade(req) ? undefined : new Response('', { status: 400 });
  },
  websocket: {
    message(ws: ServerWebSocket<undefined>, data) {
      const m = JSON.parse(String(data));
      calls.push(m.method);
      let result: Record<string, unknown> = {};
      if (m.method === 'Target.createBrowserContext') { contexts.made++; result = { browserContextId: 'ctx-probe' }; }
      if (m.method === 'Target.disposeBrowserContext') contexts.disposed++;
      if (m.method === 'Target.createTarget') {
        expect(m.params.browserContextId).toBe('ctx-probe');
        result = { targetId: `t-${calls.length}` };
      }
      if (m.method === 'Target.attachToTarget') result = { sessionId: `s-${calls.length}` };
      if (m.method === 'Page.navigate') {
        expect(m.params.url).toBe(POOL_NAME_PROBE_URL);
        result = { frameId: 'f', loaderId: 'l', ...(navs.length > 1 ? navs.shift()! : navs[0]) };
      }
      ws.send(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
    },
  },
});
afterEach(() => { navs = []; calls.length = 0; contexts.made = 0; contexts.disposed = 0; });
afterAll(() => { fake.stop(true); });

async function probe(waitMs: number) {
  const cmd = poolNameProbeCmd(POOL_NAME_PROBE_URL, waitMs, fake.port);
  const t0 = performance.now();
  const p = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
  const code = await p.exited;
  return { code, out: (await new Response(p.stdout).text()).trim(), ms: performance.now() - t0 };
}
const NOT_YET = { errorText: 'net::ERR_NAME_NOT_RESOLVED' };

test('the resolver not ready at the first tries: tried again until a name resolves, then claimable (exit 0)', async () => {
  navs = [NOT_YET, NOT_YET, NOT_YET, {}];
  const r = await probe(5000);
  expect([r.code, r.out]).toEqual([0, 'resolved after 4 tries']);
  expect(calls.filter((c) => c === 'Page.navigate').length).toBe(4);
  // Each try in a tab of its own, closed; the probe's own browser context disposed: nothing stays in the browser.
  expect(calls.filter((c) => c === 'Target.closeTarget').length).toBe(4);
  expect([contexts.made, contexts.disposed]).toEqual([1, 1]);
}, 15_000);

test('a resolver that never answers: the fill fails (exit 7) once the wait runs out, never before', async () => {
  navs = [NOT_YET];
  const r = await probe(1200);
  expect(r.code).toBe(7);
  expect(r.out).toMatch(/^no name resolved in 1200 ms: net::ERR_NAME_NOT_RESOLVED \(\d+ tries\)$/);
  expect(r.ms).toBeGreaterThanOrEqual(1200);
  expect(contexts.disposed).toBe(1);
}, 15_000);

test('a name resolved, whatever the page then answered: an error past the lookup is not the question', async () => {
  navs = [{ errorText: 'net::ERR_CONNECTION_REFUSED' }];
  const r = await probe(3000);
  expect([r.code, r.out]).toEqual([0, 'resolved after 1 tries (then net::ERR_CONNECTION_REFUSED)']);
  navs = [{ errorText: 'net::ERR_NAME_RESOLUTION_FAILED' }, {}];
  expect((await probe(3000)).out).toBe('resolved after 2 tries');
}, 15_000);

test('no DevTools at all: exit 2 within the wait', async () => {
  const p = Bun.spawn(poolNameProbeCmd(POOL_NAME_PROBE_URL, 800, 1), { stdout: 'pipe', stderr: 'pipe' });
  expect(await p.exited).toBe(2);
}, 15_000);
