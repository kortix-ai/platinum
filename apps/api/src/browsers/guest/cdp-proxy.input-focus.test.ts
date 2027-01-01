// The CDP proxy's input focus (cdp-proxy.cjs AGENT_COMPAT, image.ts AGENT_COMPAT_ENV): with it on, the
// first input, screenshot or screencast a client sends on a page's session goes after
// Emulation.setFocusEmulationEnabled on that same session, once per session, and the proxy's own
// answer never reaches the client. Off (the default), nothing of the kind is sent. The proxies run as
// the guest runs them (node, their own processes), between a raw WebSocket client and a scripted
// Chromium that records every message it is sent.

import { afterAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any; error?: any };

const TYPES: Record<string, string> = { T: 'page', F: 'iframe', W: 'worker' };
let seen: Msg[] = [];
const keepers = new WeakSet<object>(), spoke = new WeakSet<object>();

const fake: Server<undefined> = Bun.serve({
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
      // The proxy's page keeper (part 5) opens a discovery session of its own: not a client's.
      if (!spoke.has(ws)) { spoke.add(ws); if (m.method === 'Target.setDiscoverTargets' && !m.sessionId) keepers.add(ws); }
      if (keepers.has(ws)) return void ws.send(JSON.stringify({ id: m.id, result: {} }));
      seen.push(m);
      if (m.method === 'Target.attachToTarget') {
        const t = m.params.targetId as string, sessionId = `S-${t}`;
        ws.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { targetId: t, type: TYPES[t], url: 'https://a.example/' }, waitingForDebugger: false } }));
        return void ws.send(JSON.stringify({ id: m.id, result: { sessionId } }));
      }
      ws.send(JSON.stringify({ id: m.id, result: {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
    },
  },
});

const PORT = 21000 + Math.floor(Math.random() * 8000);
const spawn = (port: number, extra: Record<string, string>) => Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '',
    PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_CONSOLE_EVENTS_FILE: '/nonexistent', ...extra },
  stdout: 'ignore', stderr: 'inherit',
});
// The flag on (the create put PT_BROWSER_AGENT_COMPAT=1 in the env), and a browser without it.
const on = spawn(PORT, { PT_BROWSER_AGENT_COMPAT: '1' });
const off = spawn(PORT + 1, {});
afterAll(() => { on.kill(9); off.kill(9); fake.stop(true); });
beforeEach(() => { seen = []; });

async function client(port: number) {
  let w: WebSocket | null = null;
  for (let i = 0; i < 100 && !w; i++) {
    w = await new Promise<WebSocket | null>((r) => { const x = new WebSocket(`ws://127.0.0.1:${port}/`); x.onopen = () => r(x); x.onerror = () => r(null); });
    if (!w) await Bun.sleep(50);
  }
  const got: Msg[] = [];
  const pend = new Map<number, (m: Msg) => void>();
  let id = 0;
  w!.onmessage = (e) => { const m = JSON.parse(String(e.data)); got.push(m); if (m.id !== undefined) pend.get(m.id)?.(m); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w!.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  /** A command written as Python's json.dumps writes it (a space after each ':' and ','). */
  const spaced = (method: string, params: object, sessionId: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r);
    w!.send(JSON.stringify({ id: i, method, params, sessionId }).replace(/":/g, '": ').replace(/,"/g, ', "'));
  });
  const attach = async (targetId: string) => (await send('Target.attachToTarget', { targetId, flatten: true })).result.sessionId as string;
  return { got, send, spaced, attach, close: () => w!.close() };
}
const focusCalls = () => seen.filter((m) => m.method === 'Emulation.setFocusEmulationEnabled');
const MOVE = { type: 'mouseMoved', x: 10, y: 10 };

test("a page's first input goes after focus emulation on its session, once; the proxy's answer reaches no client", async () => {
  const c = await client(PORT);
  const s = await c.attach('T');
  await c.send('Runtime.evaluate', { expression: '1' }, s);
  expect(focusCalls()).toEqual([]);
  await c.send('Input.dispatchMouseEvent', MOVE, s);
  await c.send('Input.dispatchMouseEvent', { ...MOVE, type: 'mousePressed', button: 'left', clickCount: 1 }, s);
  await c.send('Page.captureScreenshot', {}, s);
  await c.send('Input.insertText', { text: 'x' }, s);
  const calls = focusCalls();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ method: 'Emulation.setFocusEmulationEnabled', params: { enabled: true }, sessionId: s });
  expect(calls[0].id!).toBeGreaterThanOrEqual(2e9);
  // Before the client's first input, on the same session, so Chromium runs it first.
  const order = seen.filter((m) => m.sessionId === s).map((m) => m.method);
  expect(order.indexOf('Emulation.setFocusEmulationEnabled')).toBe(order.indexOf('Input.dispatchMouseEvent') - 1);
  // The client heard answers to its own ids only.
  await Bun.sleep(100);
  expect(c.got.filter((m) => m.id !== undefined).map((m) => m.id)).toEqual([1, 2, 3, 4, 5, 6]);
  c.close();
});

test('a screenshot or a screencast is the first command that needs the page in front, too', async () => {
  const a = await client(PORT);
  const s1 = await a.attach('T');
  await a.send('Page.captureScreenshot', { format: 'png' }, s1);
  expect(focusCalls().map((m) => m.sessionId)).toEqual([s1]);
  a.close();
  seen = [];
  const b = await client(PORT);
  const s2 = await b.attach('T');
  await b.send('Page.startScreencast', { format: 'jpeg' }, s2);
  expect(focusCalls().map((m) => m.sessionId)).toEqual([s2]);
  b.close();
});

test('each client connection puts its own session in front; frames, workers and the browser session are left alone', async () => {
  const a = await client(PORT), b = await client(PORT);
  const sa = await a.attach('T'), sb = await b.attach('T'), sf = await a.attach('F'), sw = await a.attach('W');
  await a.send('Input.dispatchMouseEvent', MOVE, sf);
  await a.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a' }, sw);
  await a.send('Input.dispatchMouseEvent', MOVE);
  expect(focusCalls()).toEqual([]);
  await a.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a' }, sa);
  await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 1, y: 1 }] }, sb);
  expect(focusCalls().map((m) => m.sessionId).sort()).toEqual([sa, sb].sort());
  a.close(); b.close();
});

test("a client's own focus emulation stands: the proxy never turns it on again on that session", async () => {
  const c = await client(PORT);
  const s = await c.attach('T');
  await c.send('Input.dispatchMouseEvent', MOVE, s);
  await c.send('Emulation.setFocusEmulationEnabled', { enabled: false }, s);
  await c.send('Input.dispatchMouseEvent', MOVE, s);
  expect(focusCalls().map((m) => m.params.enabled)).toEqual([true, false]);
  c.close();
});

test("a command spaced as Python's json.dumps writes it is read the same; a method named inside a string is not one", async () => {
  const c = await client(PORT);
  const s = await c.attach('T');
  await c.send('Runtime.evaluate', { expression: '({"method":"Input.dispatchMouseEvent"})' }, s);
  expect(focusCalls()).toEqual([]);
  await c.spaced('Input.dispatchMouseEvent', MOVE, s);
  expect(focusCalls().map((m) => m.sessionId)).toEqual([s]);
  c.close();
});

test('without the flag the proxy sends no focus emulation of its own', async () => {
  const c = await client(PORT + 1);
  const s = await c.attach('T');
  await c.send('Input.dispatchMouseEvent', MOVE, s);
  await c.send('Page.captureScreenshot', {}, s);
  expect(focusCalls()).toEqual([]);
  expect(seen.filter((m) => m.sessionId === s).map((m) => m.method)).toEqual(['Input.dispatchMouseEvent', 'Page.captureScreenshot']);
  c.close();
});
