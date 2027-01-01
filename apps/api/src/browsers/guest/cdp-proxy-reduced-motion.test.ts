// The CDP proxy's part 11 (cdp-proxy.cjs, reduced motion): with PT_BROWSER_REDUCED_MOTION=1 in its env (or, for a live
// image's proxy, in the live-opts the release writes), the injector's session sets prefers-reduced-motion: reduce on every
// page and frame it prepares, before a held one is let go, and a client's own value of that media feature never reaches
// Chromium (Chromium keeps the last value any session set, and clears a session's own when it goes): the client's
// Emulation.setEmulatedMedia goes on with the rest as sent. Without the env, neither. The proxy runs as the guest runs it
// (node, its own process, with a fingerprint so its injector session prepares targets), between a client and a stand-in
// Chromium that records which socket sent what.

import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any };
type Sock = ServerWebSocket<{ role: string }>;
const fp = fingerprintFor('reduced-motion', { platform: 'windows' }, '159.0.8154.6');
const REDUCE = { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] };
// What Playwright sends to every page (and frame) it attaches to, unless its connectOverCDP has noDefaults.
const PLAYWRIGHT_MEDIA = { media: '', features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: 'no-preference' },
  { name: 'forced-colors', value: 'none' }, { name: 'prefers-contrast', value: 'no-preference' }] };

/** A Chromium with a start page (P0) the injector attaches with its auto-attach, an out-of-process frame (F1) under it,
 *  and a page a client creates (T1) held for the injector. */
function chromium() {
  let injector: Sock | null = null;
  const got: { from: string; m: Msg }[] = [];
  const srv: Server<{ role: string }> = Bun.serve<{ role: string }>({
    port: 0, hostname: '127.0.0.1',
    fetch(req, sv): Response | undefined {
      if (new URL(req.url).pathname === '/json/version') {
        return Response.json({ Browser: 'Chrome/159.0.8154.6', webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/fake-id` });
      }
      return sv.upgrade(req, { data: { role: '' } }) ? undefined : new Response('', { status: 404 });
    },
    websocket: {
      close(ws) { if (ws === injector) injector = null; },
      message(ws, data) {
        const m: Msg = JSON.parse(String(data));
        const send = (o: Msg) => { ws.send(JSON.stringify(o)); };
        const answer = (result: object = {}) => send({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
        if (!ws.data.role) {
          ws.data.role = m.method === 'Target.setDiscoverTargets' ? 'keeper'
            : !injector && !m.sessionId && m.method === 'Target.setAutoAttach' && m.params.waitForDebuggerOnStart ? 'injector' : 'client';
          if (ws.data.role === 'injector') injector = ws;
        }
        if (ws.data.role === 'keeper') {
          answer();
          if (m.method === 'Target.setDiscoverTargets') send({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'P0', type: 'page', url: 'about:blank' } } });
          return;
        }
        got.push({ from: ws.data.role, m });
        if (ws.data.role === 'client') {
          if (m.method === 'Target.createTarget') {
            setTimeout(() => injector?.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'I-T1', waitingForDebugger: true,
              targetInfo: { targetId: 'T1', type: 'page', url: 'about:blank', attached: true } } })), 10);
            return answer({ targetId: 'T1' });
          }
          return answer();
        }
        if (m.method === 'Target.setAutoAttach' && !m.sessionId) {
          send({ method: 'Target.attachedToTarget', params: { sessionId: 'I-P0', waitingForDebugger: false, targetInfo: { targetId: 'P0', type: 'page', url: 'about:blank', attached: true } } });
        }
        if (m.method === 'Target.setAutoAttach' && m.sessionId === 'I-P0') {
          send({ method: 'Target.attachedToTarget', sessionId: 'I-P0', params: { sessionId: 'I-F1', waitingForDebugger: true,
            targetInfo: { targetId: 'F1', type: 'iframe', url: 'https://b.example/', attached: true } } });
        }
        if (m.method === 'Page.addScriptToEvaluateOnNewDocument') return answer({ identifier: '1' });
        answer();
      },
    },
  });
  return { srv, got, ready: () => injector !== null, injectorSent: (sessionId: string) => got.filter((g) => g.from === 'injector' && g.m.sessionId === sessionId).map((g) => g.m.method!),
    stop: () => srv.stop(true) };
}

const procs: { kill: (s?: number) => void }[] = [], fakes: { stop: () => void }[] = [], clients: WebSocket[] = [], dirs: string[] = [];
afterEach(() => { for (const w of clients.splice(0)) w.close(); for (const p of procs.splice(0)) p.kill(9); for (const f of fakes.splice(0)) f.stop(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const until = async (f: () => boolean, ms: number) => { for (const end = performance.now() + ms; !f() && performance.now() < end;) await Bun.sleep(10); return f(); };

/** The proxy with the fingerprint and `env`, and a client on it. */
async function proxied(c: ReturnType<typeof chromium>, env: Record<string, string>) {
  let w: WebSocket | null = null;
  for (let tries = 0; tries < 5 && !w; tries++) {
    const port = 32000 + Math.floor(Math.random() * 2000);
    const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
      env: { ...process.env, ...fingerprintEnv(fp), PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(c.srv.port), PT_PROXY_HOST: '127.0.0.1',
        PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_CAPTCHA_SOLVER_FILE: '/nonexistent', PT_CONSOLE_EVENTS_FILE: '/nonexistent', PT_CDP_DOWNLOAD_DIR: '', ...env },
      stdout: 'ignore', stderr: 'ignore',
    });
    procs.push(p);
    for (const end = performance.now() + 15_000; !w && p.exitCode === null && performance.now() < end;) {
      w = await new Promise<WebSocket | null>((r) => { const s = new WebSocket(`ws://127.0.0.1:${port}/`); s.onopen = () => r(s); s.onerror = () => r(null); });
      if (!w) await Bun.sleep(50);
    }
    if (w && !(await until(() => c.ready() || p.exitCode !== null, 15_000) && c.ready())) { w.close(); w = null; }
  }
  expect(w).not.toBeNull();
  clients.push(w!);
  const pend = new Map<number, (m: Msg) => void>();
  let id = 0;
  w!.onmessage = (e) => { const m = JSON.parse(String(e.data)) as Msg; if (m.id !== undefined) pend.get(m.id)?.(m); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w!.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { send, raw: (text: string) => w!.send(text) };
}
const media = (c: ReturnType<typeof chromium>, from: string, sessionId?: string) => c.got.filter((g) => g.from === from && g.m.method === 'Emulation.setEmulatedMedia'
  && (sessionId === undefined || g.m.sessionId === sessionId)).map((g) => g.m.params);

for (const [how, env] of [['its env', { PT_BROWSER_REDUCED_MOTION: '1' }], ['a live image\'s live-opts', null]] as const) {
  test(`with reduced motion (${how}), every page and frame the injector prepares reads reduce, a held one before it is let go`, async () => {
    const c = chromium();
    fakes.push(c);
    let e: Record<string, string> = env ?? {};
    if (!env) {
      // A live image's proxy (PT_BROWSER_LIVE_CLASS): the builder's env, released, its identity applied before, the
      // create's options in live-opts (image.ts LIVE_SH).
      const run = mkdtempSync(join(tmpdir(), 'pt-rm-live-'));
      dirs.push(run);
      mkdirSync(join(run, 'live'));
      writeFileSync(join(run, 'live', 'applied'), '');
      writeFileSync(join(run, 'released'), '');
      writeFileSync(join(run, 'live-opts'), 'PT_BROWSER_REDUCED_MOTION=1\n');
      e = { PT_BROWSER_LIVE_CLASS: 'builder', PT_RUN_DIR: run, PT_BROWSER_FP_FILE: '/nonexistent' };
    }
    const k = await proxied(c, e);
    expect(await until(() => media(c, 'injector', 'I-P0').length > 0 && media(c, 'injector', 'I-F1').length > 0, 8000)).toBe(true);
    expect(media(c, 'injector', 'I-P0')).toEqual([REDUCE]);
    expect(media(c, 'injector', 'I-F1')).toEqual([REDUCE]);
    // A page held at its start (a client's new tab, an out-of-process frame): reduce goes before its release.
    await k.send('Target.createTarget', { url: 'about:blank' });
    expect(await until(() => c.injectorSent('I-T1').includes('Runtime.runIfWaitingForDebugger'), 8000)).toBe(true);
    for (const s of ['I-T1', 'I-F1']) {
      const sent = c.injectorSent(s);
      expect([s, sent.includes('Emulation.setEmulatedMedia')]).toEqual([s, true]);
      expect(sent.indexOf('Emulation.setEmulatedMedia')).toBeLessThan(sent.indexOf('Runtime.runIfWaitingForDebugger'));
    }
  }, 40_000);
}

test('with reduced motion, a client\'s own value of the feature never reaches Chromium; the rest of its media goes on as sent', async () => {
  const c = chromium();
  fakes.push(c);
  const k = await proxied(c, { PT_BROWSER_REDUCED_MOTION: '1' });
  const a = await k.send('Emulation.setEmulatedMedia', PLAYWRIGHT_MEDIA, 'S1');
  await k.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, 'S1');
  await k.send('Emulation.setEmulatedMedia', { media: 'print' }, 'S1');
  // Its method after its params: read in full, the same.
  k.raw(JSON.stringify({ params: { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] }, sessionId: 'S1', id: 50, method: 'Emulation.setEmulatedMedia' }));
  expect(a.result).toEqual({});
  expect(await until(() => media(c, 'client').length === 4, 4000)).toBe(true);
  expect(media(c, 'client')).toEqual([
    { media: '', features: PLAYWRIGHT_MEDIA.features.filter((f) => f.name !== 'prefers-reduced-motion') },
    { features: [] },
    { media: 'print' },
    { features: [] },
  ]);
}, 40_000);

test('without reduced motion (the default), the injector sets no media and a client\'s reaches Chromium as sent', async () => {
  const c = chromium();
  fakes.push(c);
  const k = await proxied(c, {});
  expect(await until(() => c.injectorSent('I-F1').includes('Runtime.runIfWaitingForDebugger'), 8000)).toBe(true);
  await k.send('Target.createTarget', { url: 'about:blank' });
  expect(await until(() => c.injectorSent('I-T1').includes('Runtime.runIfWaitingForDebugger'), 8000)).toBe(true);
  expect(media(c, 'injector')).toEqual([]);
  await k.send('Emulation.setEmulatedMedia', PLAYWRIGHT_MEDIA, 'S1');
  expect(media(c, 'client')).toEqual([PLAYWRIGHT_MEDIA]);
}, 40_000);
