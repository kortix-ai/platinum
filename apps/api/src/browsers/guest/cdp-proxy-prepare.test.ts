// The CDP proxy's injector (cdp-proxy.cjs part 2): no page's first document may start before the
// injector's init script is in, on a loaded browser too, and a new tab's first request carries the
// fingerprint's client hints. A scripted Chromium answers the injector's
// Page.addScriptToEvaluateOnNewDocument late, as a loaded one did (CI 2026-12-04: a Windows
// fingerprint's page without navigator.share), makes a page a client creates with a URL as
// Chromium does (its document request first, the page after), sends a first request with its own
// build's client hints (Linux, no "Google Chrome"), and records when each command came.

import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any; error?: { code: number; message: string } };
type Sock = ServerWebSocket<{ role: string; n: number }>;

const fp = fingerprintFor('prepare', { platform: 'windows' }, '159.0.8154.6');
// What Chromium's own build sends on a new tab's first request (the profile asked for a high-entropy one).
const CHROMIUM_HINTS = { 'sec-ch-ua': '"Chromium";v="159", "Not/A)Brand";v="8"', 'sec-ch-ua-mobile': '?0', 'sec-ch-ua-platform': '"Linux"', 'sec-ch-ua-platform-version': '""' };
const REQUEST_HEADERS = { Accept: 'text/html', 'Upgrade-Insecure-Requests': '1', 'User-Agent': fp.userAgent, ...CHROMIUM_HINTS };
const s = (v: string) => `"${v}"`;
const FP_HINTS = {
  'sec-ch-ua': fp.uaMetadata.brands.map((b) => `${s(b.brand)};v=${s(b.version)}`).join(', '), 'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': s(fp.uaMetadata.platform), 'sec-ch-ua-platform-version': s(fp.uaMetadata.platformVersion),
};
// The order Chrome sends those in (on the wire, HTTP/1.1 and HTTP/2).
const CHROME_ORDER = ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-ch-ua-platform-version', 'Upgrade-Insecure-Requests', 'User-Agent', 'Accept'];
const headersOf = (m: Msg | undefined) => Object.fromEntries((m?.params.headers ?? []).map((h: { name: string; value: string }) => [h.name, h.value]));

type Opts = { scriptMs?: (sessionId: string) => number | null; startPage?: boolean; refuse?: number; fetchEnable?: boolean; apartAsks?: boolean; apartHeaders?: Record<string, string> };

/** A Chromium whose injector session's init script for a session is answered scriptMs(session) late
 *  (never, when null). With `startPage`, it has a page (P0) the injector attaches with its
 *  auto-attach; it refuses the first `refuse` handshakes; with `fetchEnable` false it never answers
 *  Fetch.enable. Each injector session it sees has a number (`n`). */
function chromium({ scriptMs = () => 400, startPage = false, refuse = 0, fetchEnable = true, apartAsks = true, apartHeaders = REQUEST_HEADERS }: Opts = {}) {
  let injector: Sock | null = null, sessions = 0, upgrades = 0, made = 0;
  const got: { t: number; from: string; n: number; m: Msg }[] = [];
  const at: Record<string, number> = {};
  const toInjector = (o: Msg) => injector?.send(JSON.stringify(o));
  const srv: Server<{ role: string; n: number }> = Bun.serve<{ role: string; n: number }>({
    port: 0, hostname: '127.0.0.1',
    fetch(req, sv): Response | undefined {
      if (new URL(req.url).pathname === '/json/version') {
        return Response.json({ Browser: 'Chrome/159.0.8154.6', webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/fake-id` });
      }
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('', { status: 404 });
      if (upgrades++ < refuse) return new Response('No such target id', { status: 404 });
      return sv.upgrade(req, { data: { role: '', n: 0 } }) ? undefined : new Response('', { status: 400 });
    },
    websocket: {
      // A proxy that could not listen, or a session dropped, may have been the injector.
      close(ws) { if (ws === injector) injector = null; },
      message(ws, data) {
        const m: Msg = JSON.parse(String(data));
        const send = (o: Msg) => { ws.send(JSON.stringify(o)); };
        const answer = (result: object = {}) => send({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
        if (!ws.data.role) {
          ws.data.role = m.method === 'Target.setDiscoverTargets' ? 'keeper'
            : !injector && !m.sessionId && m.method === 'Target.setAutoAttach' && m.params.waitForDebuggerOnStart ? 'injector' : 'client';
          if (ws.data.role === 'injector') { injector = ws; ws.data.n = ++sessions; }
        }
        if (ws.data.role === 'keeper') {
          answer();
          // A page, so the keeper opens none.
          if (m.method === 'Target.setDiscoverTargets') send({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'P0', type: 'page', url: 'about:blank' } } });
          return;
        }
        got.push({ t: performance.now(), from: ws.data.role, n: ws.data.n, m });
        if (ws.data.role === 'client') {
          if (m.method !== 'Target.createTarget') return answer();
          // As Chromium makes a page with a URL: its document request is under way before the page
          // is attached anywhere (with Fetch on, paused), and a page's own frame asks too.
          const k = ++made;
          at[`created${k}`] = performance.now();
          if (m.params.url !== 'about:blank') {
            toInjector({ method: 'Fetch.requestPaused', params: { requestId: `R${k}`, frameId: `T${k}`, resourceType: 'Document', request: { url: m.params.url, method: 'GET', headers: REQUEST_HEADERS } } });
            toInjector({ method: 'Fetch.requestPaused', params: { requestId: `S${k}`, frameId: `F${k}`, resourceType: 'Document', request: { url: `${m.params.url}frame`, method: 'GET', headers: REQUEST_HEADERS } } });
            // The page already there navigates meanwhile, with hints of its client's own.
            if (startPage) toInjector({ method: 'Fetch.requestPaused', params: { requestId: `P${k}`, frameId: 'P0', resourceType: 'Document', request: { url: 'https://example.org/', method: 'GET', headers: { ...REQUEST_HEADERS, 'sec-ch-ua-platform': '"Android"' } } } });
          }
          setTimeout(() => toInjector({ method: 'Target.attachedToTarget', params: { sessionId: `I-T${k}`, waitingForDebugger: true,
            targetInfo: { targetId: `T${k}`, type: 'page', url: m.params.url, attached: true } } }), 20);
          return answer({ targetId: `T${k}` });
        }
        if (m.method === 'Target.setAutoAttach' && !m.sessionId && startPage) {
          // As Chromium: the pages there already are attached (not held) before the answer.
          send({ method: 'Target.attachedToTarget', params: { sessionId: 'I-P0', waitingForDebugger: false,
            targetInfo: { targetId: 'P0', type: 'page', url: 'about:blank', attached: true } } });
        }
        if (m.method === 'Fetch.enable' && !fetchEnable) return;
        if (m.method === 'Target.getTargetInfo') {
          if (/^T\d+$/.test(m.params.targetId)) return answer({ targetInfo: { targetId: m.params.targetId, type: 'page', url: '' } });
          return send({ id: m.id, error: { code: -32602, message: 'No target with given id found' } });
        }
        if (m.method === 'Page.addScriptToEvaluateOnNewDocument') {
          const ms = scriptMs(m.sessionId!);
          if (ms !== null) setTimeout(() => { at[m.sessionId!] = performance.now(); answer({ identifier: '1' }); }, ms);
          return;
        }
        answer();
        // A tab apart from its opener navigates once it is let go: its first request, then.
        if (m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'I-A1') {
          at.navigated = performance.now();
          if (apartAsks) send({ method: 'Fetch.requestPaused', params: { requestId: 'RA', frameId: 'A1', resourceType: 'Document', request: { url: 'https://example.com/a', method: 'GET', headers: apartHeaders } } });
          // A first document with no request of its own (data:, a service worker's): it commits.
          else send({ method: 'Page.frameNavigated', sessionId: 'I-A1', params: { frame: { id: 'A1', loaderId: 'L1', url: 'data:text/html,a', securityOrigin: '://', mimeType: 'text/html' }, type: 'Navigation' } });
        }
      },
    },
  });
  /** A tab opened apart from its opener (window.open with noopener, a target=_blank link). */
  const apartTab = () => {
    at.apart = performance.now();
    toInjector({ method: 'Target.attachedToTarget', params: { sessionId: 'I-A1', waitingForDebugger: true,
      targetInfo: { targetId: 'A1', type: 'page', url: '', attached: true, openerId: 'P0', canAccessOpener: false } } });
  };
  const when = (f: (m: Msg) => boolean, from = 'injector') => got.find((g) => g.from === from && f(g.m))?.t;
  const find = (f: (m: Msg) => boolean) => got.find((g) => g.from === 'injector' && f(g.m));
  return { srv, at, got, when, find, apartTab, sessions: () => sessions, dropInjector: () => injector?.close(), ready: () => injector !== null, stop: () => srv.stop(true) };
}

const procs: { kill: (s?: number) => void }[] = [];
const fakes: { stop: () => void }[] = [];
const clients: WebSocket[] = [];
afterEach(() => { for (const w of clients.splice(0)) w.close(); for (const p of procs.splice(0)) p.kill(9); for (const f of fakes.splice(0)) f.stop(); });

const until = async (f: () => boolean, ms: number) => { for (const end = performance.now() + ms; !f() && performance.now() < end;) await Bun.sleep(10); return f(); };

/** The proxy as the guest runs it, with the Windows fingerprint (so its injector session runs). */
function spawnProxy(c: ReturnType<typeof chromium>, port: number, out: string[]) {
  const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, ...fingerprintEnv(fp), PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(c.srv.port), PT_PROXY_HOST: '127.0.0.1',
      PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_CAPTCHA_SOLVER_FILE: '/nonexistent', PT_CONSOLE_EVENTS_FILE: '/nonexistent', PT_CDP_DOWNLOAD_DIR: '' },
    stdout: 'pipe', stderr: 'ignore',
  });
  procs.push(p);
  (async () => { for await (const ch of p.stdout) out.push(new TextDecoder().decode(ch)); })();
  return p;
}

/** The proxy, and a client connected through it. */
async function proxied(c: ReturnType<typeof chromium>) {
  const out: string[] = [];
  let w: WebSocket | null = null;
  // A port something else on the machine listens on ends the proxy at once (EADDRINUSE): another.
  for (let tries = 0; tries < 5 && !w; tries++) {
    // Below Linux's ephemeral range (#3934), and above every other test's.
    const port = 30000 + Math.floor(Math.random() * 2000);
    const p = spawnProxy(c, port, out);
    for (const end = performance.now() + 15_000; !w && p.exitCode === null && performance.now() < end;) {
      w = await new Promise<WebSocket | null>((r) => { const s = new WebSocket(`ws://127.0.0.1:${port}/`); s.onopen = () => r(s); s.onerror = () => r(null); });
      if (!w) await Bun.sleep(50);
    }
    // Let in by ours (its session is on this Chromium), not by another process on that port.
    if (w && !(await until(() => c.ready() || p.exitCode !== null, 15_000) && c.ready())) { w.close(); w = null; }
  }
  expect(c.ready()).toBe(true);
  expect(w).not.toBeNull();
  clients.push(w!);
  return { w: w!, opened: performance.now(), log: () => out.join('') };
}

test('a page a client creates with a URL: its document waits for the init script and carries the fingerprint\'s hints in Chrome\'s order; its own frame and another page\'s navigation go as they came', async () => {
  const c = chromium({ startPage: true });
  fakes.push(c);
  const { w } = await proxied(c);
  w.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'https://example.com/' } }));
  const go = (id: string) => c.when((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === id);
  expect(await until(() => c.when((m) => m.method === 'Fetch.disable') !== undefined, 8000)).toBe(true);
  // Document requests were paused before Chromium had the client's command.
  const enabled = c.got.find((g) => g.m.method === 'Fetch.enable')!;
  expect(enabled.m.params).toEqual({ patterns: [{ resourceType: 'Document', requestStage: 'Request' }] });
  expect(c.at.created1).toBeGreaterThan(enabled.t);
  // The page's request goes on, it is let go, and the pause ends: all once the script is in.
  const script = c.at['I-T1'], release = c.when((m) => m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'I-T1')!;
  for (const t of [go('R1')!, release, c.when((m) => m.method === 'Fetch.disable')!]) expect(t).toBeGreaterThanOrEqual(script);
  // Then, not when the wait runs out (PREPARE_WAIT_MS, 2 s).
  expect(go('R1')! - c.at.created1).toBeLessThan(1600);
  // With the fingerprint's client hints, the rest of the request as it came, in Chrome's order
  // (Fetch hands the headers over sorted by name, and sends them in the order it is given).
  const r1 = c.find((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === 'R1')?.m;
  expect(headersOf(r1)).toEqual({ ...REQUEST_HEADERS, ...FP_HINTS });
  expect(r1!.params.headers.map((h: { name: string }) => h.name)).toEqual(CHROME_ORDER);
  // Another page's navigation meanwhile is its client's: it goes as it came.
  expect(c.find((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === 'P1')?.m.params).toEqual({ requestId: 'P1' });
  // The page's own frame (no target of its own) goes at once, as it came.
  expect(go('S1')!).toBeLessThan(script);
  expect(c.find((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === 'S1')?.m.params).toEqual({ requestId: 'S1' });
  // The pause ends after the page's request is let go: Fetch.disable would let it go unprepared.
  const order = (f: (m: Msg) => boolean) => c.got.findIndex((g) => f(g.m));
  expect(order((m) => m.method === 'Fetch.disable')).toBeGreaterThan(order((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === 'R1'));
}, 40_000);

test('a tab apart from its opener (noopener, a target=_blank link) is let go at once, and its first request goes at once with the fingerprint\'s hints', async () => {
  const c = chromium();
  fakes.push(c);
  await proxied(c);
  c.apartTab();
  expect(await until(() => c.when((m) => m.method === 'Fetch.disable') !== undefined, 8000)).toBe(true);
  // Its document requests paused before it is let go; let go with the rest, not 2 s after.
  const enabled = c.when((m) => m.method === 'Fetch.enable')!, release = c.when((m) => m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'I-A1')!;
  expect(release).toBeGreaterThan(enabled);
  expect(release - c.at.apart).toBeLessThan(300);
  // Its first request goes at once (it has no renderer to prepare until that runs), hinted.
  const go = c.find((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === 'RA')!;
  expect(go.t - c.at.navigated).toBeLessThan(300);
  expect(await until(() => c.at['I-A1'] !== undefined, 3000)).toBe(true);
  expect(go.t).toBeLessThan(c.at['I-A1']);
  expect(headersOf(go.m)).toEqual({ ...REQUEST_HEADERS, ...FP_HINTS });
  expect(go.m.params.headers.map((h: { name: string }) => h.name)).toEqual(CHROME_ORDER);
  expect(c.when((m) => m.method === 'Fetch.disable')!).toBeGreaterThanOrEqual(go.t);
}, 40_000);

test('a first request with a header Chrome\'s order does not rank goes in the order it came, only its hints\' values replaced', async () => {
  const headers = { Accept: 'text/html', 'Purpose': 'prefetch', 'Upgrade-Insecure-Requests': '1', 'User-Agent': fp.userAgent, ...CHROMIUM_HINTS };
  const c = chromium({ apartHeaders: headers });
  fakes.push(c);
  await proxied(c);
  c.apartTab();
  expect(await until(() => c.find((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === 'RA') !== undefined, 8000)).toBe(true);
  const go = c.find((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === 'RA')!;
  expect(go.m.params.headers).toEqual(Object.entries({ ...headers, ...FP_HINTS }).map(([name, value]) => ({ name, value })));
}, 40_000);

test('a tab apart whose first document has no request (data:, a service worker\'s) ends the pause when it commits, not 4 s later', async () => {
  const c = chromium({ apartAsks: false });
  fakes.push(c);
  await proxied(c);
  c.apartTab();
  expect(await until(() => c.when((m) => m.method === 'Fetch.disable') !== undefined, 8000)).toBe(true);
  expect(c.when((m) => m.method === 'Fetch.disable')! - c.at.navigated).toBeLessThan(500);
}, 40_000);

test('a page created on about:blank pauses no document; it is let go once the init script is in', async () => {
  const c = chromium();
  fakes.push(c);
  const { w } = await proxied(c);
  w.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'about:blank' } }));
  const release = () => c.when((m) => m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'I-T1');
  expect(await until(() => release() !== undefined, 8000)).toBe(true);
  expect(release()!).toBeGreaterThanOrEqual(c.at['I-T1']);
  expect(c.got.filter((g) => g.m.method?.startsWith('Fetch.'))).toEqual([]);
}, 40_000);

test('an init script that never lands holds a page and its document no longer than PREPARE_WAIT_MS, and says so', async () => {
  const c = chromium({ scriptMs: () => null });
  fakes.push(c);
  const { w, log } = await proxied(c);
  w.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'https://example.com/' } }));
  const release = () => c.when((m) => m.method === 'Runtime.runIfWaitingForDebugger' && m.sessionId === 'I-T1');
  const go = () => c.when((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === 'R1');
  const off = () => c.when((m) => m.method === 'Fetch.disable');
  expect(await until(() => release() !== undefined && go() !== undefined && off() !== undefined, 10_000)).toBe(true);
  for (const t of [release()!, go()!, off()!]) {
    expect(t - c.at.created1).toBeGreaterThanOrEqual(1900);
    expect(t - c.at.created1).toBeLessThan(4500);
  }
  expect(await until(() => /warn: .*T1.* not prepared/.test(log()), 2000)).toBe(true);
}, 40_000);

test('a session that never pauses documents holds a client\'s createTarget no longer than PREPARE_WAIT_MS', async () => {
  const c = chromium({ fetchEnable: false });
  fakes.push(c);
  const { w } = await proxied(c);
  const sent = performance.now();
  w.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'https://example.com/' } }));
  expect(await until(() => c.at.created1 !== undefined, 8000)).toBe(true);
  expect(c.at.created1 - sent).toBeGreaterThanOrEqual(1900);
  expect(c.at.created1 - sent).toBeLessThan(4500);
}, 40_000);

test('a client is let in once the page already there has its init script, not before', async () => {
  const c = chromium({ startPage: true });
  fakes.push(c);
  const { opened } = await proxied(c);
  expect(c.at['I-P0']).toBeDefined();
  expect(opened).toBeGreaterThanOrEqual(c.at['I-P0']);
}, 40_000);

test('an injector session that ends mid-pause leaves nothing behind: the next one pauses and resumes documents on its own', async () => {
  // The first session's page never gets its script; the second session's does.
  const c = chromium({ scriptMs: (sessionId) => (sessionId === 'I-T1' ? null : 100) });
  fakes.push(c);
  const { w } = await proxied(c);
  w.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url: 'https://example.com/one' } }));
  expect(await until(() => c.find((m) => m.method === 'Target.getTargetInfo') !== undefined, 5000)).toBe(true);
  c.dropInjector();
  expect(await until(() => c.sessions() === 2, 8000)).toBe(true);
  w.send(JSON.stringify({ id: 2, method: 'Target.createTarget', params: { url: 'https://example.com/two' } }));
  const second = (f: (m: Msg) => boolean) => c.got.find((g) => g.from === 'injector' && g.n === 2 && f(g.m));
  expect(await until(() => second((m) => m.method === 'Fetch.disable') !== undefined, 8000)).toBe(true);
  expect(second((m) => m.method === 'Fetch.enable')).toBeDefined();
  expect(second((m) => m.method === 'Fetch.continueRequest' && m.params.requestId === 'R2')!.t).toBeGreaterThanOrEqual(c.at['I-T2']);
}, 40_000);

test('refused handshakes (Node 22 fires only `error`, no `close`): the injector session comes back', async () => {
  const c = chromium({ refuse: 3 });
  fakes.push(c);
  spawnProxy(c, 30000 + Math.floor(Math.random() * 2000), []);
  expect(await until(c.ready, 8000)).toBe(true);
}, 40_000);
