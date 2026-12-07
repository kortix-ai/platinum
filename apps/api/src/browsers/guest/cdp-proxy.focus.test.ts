// The CDP proxy's injector of a browser created with PT_BROWSER_HUMAN gives the page Chromium starts
// with the keyboard focus, once per Chromium (guest/cdp-proxy.cjs part 2). Chromium leaves a start page on about:blank with its address
// bar focused, and a client's Page.navigate does not move the focus, so every page a client loaded
// there read document.hasFocus() false (Dev, 2026-12-05: 29 of 29 creates, headless and headful). The
// proxy runs as the guest runs it, against a scripted Chromium that records what it is sent.

import { afterAll, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { fingerprintFor } from '../fingerprint';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string };
/** The Chromium that answers now (a new one has a new browser target path) and its pages. */
let gen = 1;
let pages = ['P1'];
const seen: (Msg & { gen: number })[] = [];
const injectors: ServerWebSocket<{ gen: number }>[] = [];
const attached = (ws: ServerWebSocket<{ gen: number }>, targetId: string, waitingForDebugger: boolean) => ws.send(JSON.stringify({
  method: 'Target.attachedToTarget', params: { sessionId: `S-${targetId}`, targetInfo: { targetId, type: 'page', url: 'about:blank' }, waitingForDebugger } }));

const fake: Server<{ gen: number }> = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, server): Response | undefined {
    if (new URL(req.url).pathname === '/json/version') {
      return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/browser/chromium-${gen}` });
    }
    return server.upgrade(req, { data: { gen } }) ? undefined : new Response('', { status: 404 });
  },
  websocket: {
    message(ws, data) {
      const m: Msg = JSON.parse(String(data));
      seen.push({ ...m, gen: ws.data.gen });
      // The injector: Chromium tells it of the pages that are there, before it answers.
      if (m.method === 'Target.setAutoAttach' && !m.sessionId) { injectors.push(ws); for (const p of pages) attached(ws, p, false); }
      // The keeper: told of the pages, so it opens none of its own.
      if (m.method === 'Target.setDiscoverTargets') for (const p of pages) ws.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: p, type: 'page', url: 'about:blank' } } }));
      ws.send(JSON.stringify({ id: m.id, result: {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
    },
  },
});

const fp = Buffer.from(JSON.stringify(fingerprintFor('focus-test'))).toString('base64');
const procs: ReturnType<typeof Bun.spawn>[] = [];
/** The proxy as the guest runs it, with the browser's fingerprint, and PT_BROWSER_HUMAN or not. */
const spawnProxy = (human: boolean) => {
  const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(22000 + Math.floor(Math.random() * 8000)), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1',
      PT_BROWSER_FP: fp, PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', ...(human ? { PT_BROWSER_HUMAN: '1' } : {}) },
    stdout: 'ignore', stderr: 'inherit',
  });
  procs.push(p);
  return p;
};
afterAll(() => { for (const p of procs) p.kill(9); fake.stop(true); });

const until = async (f: () => boolean, ms = 8000) => { for (const end = Date.now() + ms; !f() && Date.now() < end;) await Bun.sleep(20); return f(); };
const fronts = () => seen.filter((m) => m.method === 'Page.bringToFront').map((m) => `${m.gen} ${m.sessionId}`);

test('without PT_BROWSER_HUMAN the start page is prepared as before and given no focus', async () => {
  const p = spawnProxy(false);
  expect(await until(() => seen.some((m) => m.sessionId === 'S-P1' && m.method === 'Page.addScriptToEvaluateOnNewDocument'))).toBe(true);
  await Bun.sleep(500);
  expect(fronts()).toEqual([]);
  p.kill(9);
  await p.exited;
  seen.length = 0;
  injectors.length = 0;
}, 30_000);

test("PT_BROWSER_HUMAN: Chromium's start page gets the focus once per Chromium: not a page opened later, not again on the same Chromium", async () => {
  spawnProxy(true);
  // The start page, once the injector is on Chromium: with the fingerprint's overrides, the focus last.
  expect(await until(() => fronts().length > 0)).toBe(true);
  expect(fronts()).toEqual(['1 S-P1']);
  const onP1 = seen.filter((m) => m.sessionId === 'S-P1').map((m) => m.method);
  expect(onP1.indexOf('Page.bringToFront')).toBeGreaterThan(onP1.indexOf('Emulation.setUserAgentOverride'));
  expect(onP1.indexOf('Page.bringToFront')).toBeGreaterThan(onP1.indexOf('Page.addScriptToEvaluateOnNewDocument'));
  // A page opened later (held for the injector): its overrides and its release, no focus.
  attached(injectors[0], 'P2', true);
  expect(await until(() => seen.some((m) => m.sessionId === 'S-P2' && m.method === 'Runtime.runIfWaitingForDebugger'))).toBe(true);
  pages = ['P1', 'P2'];
  // The injector's session opened again on the same Chromium: the pages it finds are left as they are.
  injectors[0].close();
  expect(await until(() => injectors.length === 2 && seen.filter((m) => m.sessionId === 'S-P2' && m.method === 'Emulation.setUserAgentOverride').length === 2)).toBe(true);
  await Bun.sleep(300);
  expect(fronts()).toEqual(['1 S-P1']);
  // A new Chromium (a crash, a launch restart): its start page gets the focus.
  gen = 2; pages = ['Q1'];
  injectors[1].close();
  expect(await until(() => fronts().length === 2)).toBe(true);
  expect(fronts()).toEqual(['1 S-P1', '2 S-Q1']);
}, 30_000);
