// The CDP proxy's part 9 (cdp-proxy.cjs, browser action speed): with PT_BROWSER_ACTION_SPEED=1 in
// its env (or, for a live image's proxy, which keeps the builder's env, in the live-opts the release
// writes), a client's PNG Page.captureScreenshot that names no optimizeForSpeed reaches Chromium
// with optimizeForSpeed true; one that names it, or another format, reaches Chromium as sent, and
// so does every other command. Without the env, every command reaches Chromium as sent. The proxy
// runs as the guest runs it (node, its own process), between a raw WebSocket client and a
// stand-in Chromium that records what the client's relay sends it and answers every command.

import { afterAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerWebSocket } from 'bun';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any };
let seen: Msg[] = [];
// The proxy keeps a discovery session of its own (part 5, the page keeper): its socket's commands
// are not the client's and are not recorded.
const keepers = new WeakSet<object>(), spoke = new WeakSet<object>();
const fake = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, server): Response | undefined {
    if (new URL(req.url).pathname === '/json/version') {
      return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/browser/fake-id` });
    }
    return server.upgrade(req) ? undefined : new Response('', { status: 404 });
  },
  websocket: {
    message(ws: ServerWebSocket<undefined>, data) {
      const m = JSON.parse(String(data)) as Msg;
      if (!spoke.has(ws)) { spoke.add(ws); if (m.method === 'Target.setDiscoverTargets' && !m.sessionId) keepers.add(ws); }
      if (!keepers.has(ws)) seen.push(m);
      const result = m.method === 'Page.captureScreenshot' ? { data: 'iVBORw0KGgo=' }
        : m.method === 'Target.attachToTarget' ? { sessionId: 'S1' } : {};
      ws.send(JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
    },
  },
});

const base = { PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent' };
const PORT = 21000 + Math.floor(Math.random() * 8000);
const spawn = (port: number, env: Record<string, string>) => Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, ...base, PT_PROXY_PORT: String(port), ...env }, stdout: 'ignore', stderr: 'inherit',
});
const fast = spawn(PORT, { PT_BROWSER_ACTION_SPEED: '1' });
const plain = spawn(PORT + 1, {});
// A live image's proxy (PT_BROWSER_LIVE_CLASS): the builder's env, released, its identity applied
// before, and the create's options in live-opts (image.ts LIVE_SH).
const liveRun = mkdtempSync(join(tmpdir(), 'pt-action-speed-live-'));
mkdirSync(join(liveRun, 'live'));
writeFileSync(join(liveRun, 'live', 'applied'), '');
writeFileSync(join(liveRun, 'released'), '');
writeFileSync(join(liveRun, 'live-opts'), 'PT_BROWSER_ACTION_SPEED=1\n');
const live = spawn(PORT + 2, { PT_BROWSER_LIVE_CLASS: 'builder', PT_RUN_DIR: liveRun });
afterAll(() => { fast.kill(9); plain.kill(9); live.kill(9); fake.stop(true); rmSync(liveRun, { recursive: true, force: true }); });
beforeEach(() => { seen = []; });

async function client(port: number) {
  let w: WebSocket | null = null;
  for (let i = 0; i < 100 && !w; i++) {
    w = await new Promise<WebSocket | null>((r) => { const x = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser/x`); x.onopen = () => r(x); x.onerror = () => r(null); });
    if (!w) await Bun.sleep(50);
  }
  const pend = new Map<number, (m: Msg) => void>();
  let id = 0;
  w!.onmessage = (e) => { const m = JSON.parse(String(e.data)) as Msg; if (m.id !== undefined) pend.get(m.id)?.(m); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w!.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { send, close: () => w!.close() };
}
const shots = () => seen.filter((m) => m.method === 'Page.captureScreenshot').map((m) => m.params);

test('with action speed, a PNG capture that names no optimizeForSpeed gets it, and its answer comes back', async () => {
  const c = await client(PORT);
  const a = await c.send('Page.captureScreenshot', {}, 'S1');
  const b = await c.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 }, captureBeyondViewport: true }, 'S1');
  expect(a.result).toEqual({ data: 'iVBORw0KGgo=' });
  expect(b.result).toEqual({ data: 'iVBORw0KGgo=' });
  expect(shots()).toEqual([
    { optimizeForSpeed: true },
    { format: 'png', clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 }, captureBeyondViewport: true, optimizeForSpeed: true },
  ]);
  c.close();
});

test('with action speed, a capture that names optimizeForSpeed or another format, and every other command, reach Chromium as sent', async () => {
  const c = await client(PORT);
  await c.send('Page.captureScreenshot', { optimizeForSpeed: false }, 'S1');
  await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, 'S1');
  await c.send('Page.captureScreenshot', { format: 'webp' }, 'S1');
  await c.send('Runtime.evaluate', { expression: '"Page.captureScreenshot"' }, 'S1');
  expect(shots()).toEqual([{ optimizeForSpeed: false }, { format: 'jpeg', quality: 80 }, { format: 'webp' }]);
  expect(seen.find((m) => m.method === 'Runtime.evaluate')).toEqual({ id: 4, method: 'Runtime.evaluate', params: { expression: '"Page.captureScreenshot"' }, sessionId: 'S1' });
  c.close();
});

test('without action speed (the default), a capture reaches Chromium as sent', async () => {
  const c = await client(PORT + 1);
  await c.send('Page.captureScreenshot', {}, 'S1');
  await c.send('Page.captureScreenshot', { format: 'png' }, 'S1');
  expect(shots()).toEqual([{}, { format: 'png' }]);
  c.close();
});

test('a live image\'s proxy takes action speed from the release\'s live-opts, not its own env', async () => {
  const c = await client(PORT + 2);
  await c.send('Page.captureScreenshot', {}, 'S1');
  await c.send('Page.captureScreenshot', { optimizeForSpeed: false }, 'S1');
  expect(shots()).toEqual([{ optimizeForSpeed: true }, { optimizeForSpeed: false }]);
  c.close();
});
