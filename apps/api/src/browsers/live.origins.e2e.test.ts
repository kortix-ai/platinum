// A live link limited to origins, end to end: a real Chromium with the guest's switches behind the
// real CDP proxy (guest/cdp-proxy.cjs and its guard, guest/origin-guard.cjs), full access and
// restricted, and in front of it the control plane's relay as the preview gateway runs it
// (liveRelay.ts: the link's tag and scope, its upstream query from limitUpstream, each message
// through cdpMessage). A test site answers on three names: good-site.test (allowed),
// sso.good-site.test (allowed with allow_subdomains) and other-site.test (never allowed); it
// records every request, so "refused" means the other site was never asked.
// Skipped where no Chromium is found (PT_TEST_CHROME, or Playwright's cache).

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from './image';
import { forwardSandboxProxyMessage } from '../sandboxProxy';
import { prepareGuestWebSocket } from '../../../edge/src/guestWebSocket';
import { _test, cdpMessage, limitUpstream, tagCdpSocket } from './liveRelay';
import { originLimit } from './liveOrigins';
import type { LiveClaims } from './live';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright'), '/opt/pt/ms-playwright']) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();
// Real page loads, up to eight in one test: 4.8-5.0 s on a CI runner, at bun's 5 s default. A test over the
// limit also has bun kill both Chromiums, and every test after it then fails with "no connection".
setDefaultTimeout(60_000);
const FILTER = join(import.meta.dir, 'guest/cdp-filter.cjs');
const GOOD = 'good-site.test', SSO = 'sso.good-site.test', OTHER = 'other-site.test';
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];

/** Every request the site got: host and path. */
const hits: string[] = [];
const big = (inner: string) => `<style>body{margin:0}a,button{display:block;position:absolute;left:0;top:0;width:400px;height:240px;font-size:30px}</style>${inner}`;
const site: { port: number | undefined; stop: (force?: boolean) => unknown } = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req): Response {
    const u = new URL(req.url), host = (req.headers.get('host') ?? '').split(':')[0]!;
    hits.push(`${host}${u.pathname}`);
    const at = (h: string, path: string): string => `http://${h}:${site.port}${path}`;
    if (u.pathname === '/to-other') return new Response(null, { status: 302, headers: { location: at(OTHER, '/landed') } });
    if (u.pathname === '/to-sso') return new Response(null, { status: 302, headers: { location: at(SSO, '/sso') } });
    if (u.pathname === '/to-good-to-other') return new Response(null, { status: 302, headers: { location: at(GOOD, '/to-other') } });
    const pages: Record<string, string> = {
      '/link': big(`<a href="${at(OTHER, '/clicked')}">go</a>`),
      '/link-redirect': big(`<a href="${at(GOOD, '/to-good-to-other')}">go</a>`),
      '/blank': big(`<a target=_blank href="${at(OTHER, '/blanked')}">go</a>`),
      '/open': big(`<button onclick="window.open('${at(OTHER, '/opened')}')">go</button>`),
      '/noopener': big(`<button onclick="window.open('${at(OTHER, '/noopener')}','_blank','noopener')">go</button>`),
      '/post': big(`<form method=post action="${at(OTHER, '/posted')}"><button>go</button></form>`),
      '/js': `<title>js</title><script>setTimeout(()=>location.href='${at(OTHER, '/js')}',50)</script>`,
      '/meta': `<title>meta</title><meta http-equiv=refresh content="0;url=${at(OTHER, '/meta')}">`,
      '/download': big(`<a download href="${at(OTHER, '/file.bin')}">go</a>`),
      '/push': `<title>push</title><script>try{history.pushState(null,'','${at(OTHER, '/pushed')}');document.title='pushed'}catch(e){document.title='push refused: '+e.name}</script>`,
      '/paint': `<title>paint</title><style>body{margin:0}</style><script>let n=0;setInterval(()=>{document.body.style.background=(n++%2)?'#123':'#321'},50)</script>`,
      // The adversarial pass: ways a page on the allowed origin could carry the person elsewhere.
      '/aboutblank': big(`<button id=b>go</button><script>b.onclick=()=>{const w=window.open('');w.document.write(${JSON.stringify(`<title>written</title>${big(`<a href='${at(OTHER, '/written')}'>go</a>`)}`)});w.document.close()}</script>`),
      '/datalink': big(`<a href="data:text/html,<title>data</title><a href='${at(OTHER, '/fromdata')}'>x</a>">go</a>`),
      '/blob': big(`<button id=b>go</button><script>b.onclick=()=>{location.href=URL.createObjectURL(new Blob([${JSON.stringify(`<title>blob</title>${big(`<a href='${at(OTHER, '/fromblob')}'>go</a>`)}`)}],{type:'text/html'}))}</script>`),
      '/jslink': big(`<a href="javascript:location.href='${at(OTHER, '/fromjs')}'">go</a>`),
      '/filelink': big(`<a href="file:///etc/hostname">go</a>`),
      '/chromelink': big(`<a href="chrome://version">go</a>`),
      '/sw-link': big(`<a href="${at(OTHER, '/sw-nav')}">go</a>`),
      '/back': big(`<button onclick="history.back()">go</button>`),
      // Speculation rules: the page asks Chromium to prefetch (or prerender) another origin's page, then links to it.
      '/pf': `<title>pf</title><script type=speculationrules>{"prefetch":[{"source":"list","urls":["${at(OTHER, `/prefetched${u.search}`)}"]}]}</script>${big(`<a href="${at(OTHER, `/prefetched${u.search}`)}">go</a>`)}`,
      '/link-to-agent': big(`<a href="${at(OTHER, `/agent-u${u.search}`)}">go</a>`),
      '/prerender': `<title>prerender</title><script type=speculationrules>{"prerender":[{"source":"list","urls":["${at(OTHER, `/prerendered${u.search}`)}"]}]}</script>${big(`<a href="${at(OTHER, `/prerendered${u.search}`)}">go</a>`)}`,
    };
    // The other site: a service worker that answers its navigations itself, with no request of theirs.
    if (host === OTHER && u.pathname === '/sw.js') {
      return new Response(`self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',(e)=>e.waitUntil(clients.claim()));`
        + `self.addEventListener('fetch',(e)=>{if(e.request.mode==='navigate')e.respondWith(new Response('<title>from the worker</title>${big('<a href=/x>x</a>')}',{headers:{'content-type':'text/html'}}))});`,
      { headers: { 'content-type': 'text/javascript' } });
    }
    // A worker that answers only a navigation nobody referred (a tab the agent opens), with no request.
    if (host === OTHER && u.pathname === '/sw2.js') {
      return new Response(`self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',(e)=>e.waitUntil(clients.claim()));`
        + `self.addEventListener('fetch',(e)=>{if(e.request.mode==='navigate'&&!e.request.referrer)e.respondWith(new Response('<title>from sw2</title><h1>sw2</h1>',{headers:{'content-type':'text/html'}}))});`,
      { headers: { 'content-type': 'text/javascript' } });
    }
    if (host === OTHER && u.pathname === '/sw2-install') {
      return new Response(`<title>installing</title><script>navigator.serviceWorker.register('/sw2.js').then(()=>navigator.serviceWorker.ready).then(()=>{document.title='installed'},(e)=>{document.title='failed '+e})</script>`,
        { headers: { 'content-type': 'text/html' } });
    }
    if (host === OTHER && u.pathname === '/sw-install') {
      return new Response(`<title>installing</title><script>navigator.serviceWorker.register('/sw.js').then(()=>navigator.serviceWorker.ready).then(()=>{document.title='installed'},(e)=>{document.title='failed '+e})</script>`,
        { headers: { 'content-type': 'text/html' } });
    }
    // The other site serves only plain pages: nothing there leads anywhere.
    const body = (host !== OTHER && pages[u.pathname]) || `<title>${host}${u.pathname}</title><h1>${host}${u.pathname}</h1>`;
    return new Response(body, { headers: { 'content-type': 'text/html' } });
  },
});
const at = (h: string, path: string) => `http://${h}:${site.port}${path}`;
const otherHits = () => hits.filter((h) => h.startsWith(OTHER) && !h.endsWith('/favicon.ico'));

type Guest = 'full' | 'restricted';
const guests: Record<Guest, { sbx: string; port: number }> = {
  full: { sbx: 'sbx_01KXE2E00000000000000000A1', port: 0 },
  restricted: { sbx: 'sbx_01KXE2E00000000000000000A2', port: 0 },
};

// The control plane, as live.e2e.test.ts has it, with the link's origin rules: from originLimit,
// in its claims, and on its upstream request as liveUpgrade puts them (limitUpstream). `unguarded`
// leaves them off the upstream request: a guest that ignores them, as one whose proxy predates them.
const cp = Bun.serve<any>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const q = new URL(req.url).searchParams;
    const as = q.get('as') as 'drive' | 'control' | 'agent';
    const { sbx, port } = guests[(q.get('guest') ?? 'full') as Guest];
    const data: any = { kind: 'sandbox-proxy', sbxId: sbx, previewPort: 3000, pendingFromClient: [], pendingBytes: 0 };
    const limit = q.get('origins') ? originLimit(JSON.parse(q.get('origins')!), q.get('sub') === '1') : undefined;
    const link: LiveClaims | undefined = as === 'agent' ? undefined : {
      s: sbx, b: 'brw_E2E', o: 'org_e2e', m: as, k: `lvl_${as}`, g: 0, x: Math.floor(Date.now() / 1000) + 600,
      ...(limit ? { a: limit.origin_rules } : {}),
    };
    _test.markFresh();
    await tagCdpSocket(data, link);
    const up = new URL('ws://guest/');
    if (link && q.get('unguarded') !== '1') limitUpstream(up, link);
    try {
      data.prepared = await prepareGuestWebSocket({ hostname: '127.0.0.1', port, pathAndQs: up.pathname + up.search, headers: {} },
        { maxMessageBytes: 64 << 20, pendingBufferBytes: 16 << 20 }, { log: () => {} });
    } catch (e: any) {
      return new Response('edge refused the upgrade', { status: e?.status ?? 502 });
    }
    return srv.upgrade(req, { data }) ? undefined : new Response('no upgrade', { status: 400 });
  },
  websocket: {
    open(ws) { ws.data.prepared.attach(ws.data.wrapClient?.(ws) ?? ws); },
    message(ws, m) { if (!cdpMessage(ws as any, m as string)) forwardSandboxProxyMessage(ws as any, m as string); },
    drain(ws) { ws.data.prepared?.drain(); },
    close(ws) { try { ws.data.prepared?.close(1000, 'client closed'); } catch { /* gone */ } },
  },
});

let nextPort = 22000 + Math.floor(Math.random() * 1500) * 2;
async function startGuest(env: Record<string, string>) {
  const port = (nextPort += 2000);
  const profile = mkdtempSync(join(tmpdir(), 'pt-origins-e2e-'));
  dirs.push(profile);
  const mapped = `--host-resolver-rules=MAP ${GOOD} 127.0.0.1, MAP ${SSO} 127.0.0.1, MAP ${OTHER} 127.0.0.1`;
  // The other site may install a service worker over plain http (the adversarial pass); the allowed
  // one is secure as on the web, where Chromium prefetches the pages its speculation rules name.
  const secure = `--unsafely-treat-insecure-origin-as-secure=http://${OTHER}:${site.port},http://${GOOD}:${site.port}`;
  const flags = [...CHROMIUM_FLAGS, mapped, secure].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} about:blank`], { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'guest/cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '',
      PT_CDP_FILTER_FILE: join(profile, 'no-filter-here.cjs'), PT_CDP_DOWNLOAD_DIR: join(profile, 'downloads'), ...env } as Record<string, string>,
    stdout: 'ignore', stderr: 'ignore',
  }));
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${port + 1}/json/version`).then((r) => r.ok, () => false)) break;
  }
  return port;
}

beforeAll(async () => {
  _test.setPolling(false);
  if (!chrome) return;
  guests.full.port = await startGuest({});
  // The restricted filter with its policy proof answered yes (the filter layer, as live.e2e.test.ts's fallback).
  const only = join(mkdtempSync(join(tmpdir(), 'pt-origins-e2e-f-')), 'filter-only.cjs');
  dirs.push(dirname(only));
  writeFileSync(only, `const f = require(${JSON.stringify(FILTER)});
module.exports = { ...f, relay: (c, u, h, log, o) => f.relay(c, u, h, log, { ...o, prove: async () => true }) };
`);
  guests.restricted.port = await startGuest({ PT_BROWSER_CDP_ACCESS: 'restricted', PT_CDP_FILTER_FILE: only });
}, 60_000); // two Chromium starts: bun's 5 s hook default is short on a loaded CI box
afterAll(() => {
  for (const p of procs) p.kill(9);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  site.stop(true); cp.stop(true); _test.reset();
});

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };
type Opts = { guest?: Guest; origins?: string[]; sub?: boolean; unguarded?: boolean };
async function cdp(as: 'drive' | 'control' | 'agent', o: Opts = {}) {
  const q = new URLSearchParams({ as, guest: o.guest ?? 'full', ...(o.origins ? { origins: JSON.stringify(o.origins) } : {}),
    ...(o.sub ? { sub: '1' } : {}), ...(o.unguarded ? { unguarded: '1' } : {}) });
  const w = new WebSocket(`ws://127.0.0.1:${cp.port}/?${q}`);
  let closed: { code: number; reason: string } | null = null;
  w.onclose = (e) => { closed = { code: e.code, reason: e.reason }; };
  await new Promise((r, j) => { w.onopen = r; w.onerror = () => j(new Error('no connection')); });
  let id = 0;
  const pend = new Map<number, (m: Msg) => void>();
  const events: Msg[] = [];
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)) as Msg; if (x.id) pend.get(x.id)?.(x); else events.push(x); };
  const call = (method: string, params: object = {}, sessionId?: string, ms = 10_000) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
    setTimeout(() => { if (pend.delete(i)) r({ error: { message: 'no answer' } }); }, ms);
  });
  return { call, events, closed: () => closed, close: () => w.close() };
}
type Client = Awaited<ReturnType<typeof cdp>>;
const attach = async (c: Client, targetId: string) => (await c.call('Target.attachToTarget', { targetId, flatten: true })).result?.sessionId as string;
const urlOf = async (agent: Client, targetId: string) => (await agent.call('Target.getTargetInfo', { targetId })).result?.targetInfo?.url as string;
/** Waits until the tab's page is `url`, committed and loaded. urlOf is not enough before a click or another navigation: it already
 *  names the address a tab is still going to, and a navigation sent then replaces that load, which never gets a history entry. */
async function loaded(agent: Client, targetId: string, url: string, ms = 15000) {
  const s = await attach(agent, targetId);
  const there = await until(async () => (await agent.call('Runtime.evaluate', { expression: 'document.readyState === "complete" && location.href' }, s, 2000)).result?.result?.value === url, ms);
  await agent.call('Target.detachFromTarget', { sessionId: s });
  return there;
}
const pageCount = async (agent: Client) => ((await agent.call('Target.getTargets')).result?.targetInfos ?? []).filter((t: any) => t.type === 'page').length;
const blockedUrls = (c: Client) => c.events.filter((e) => e.method === 'Platinum.navigationBlocked').map((e) => e.params.url as string);
async function until(f: () => Promise<boolean> | boolean, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) return true; await Bun.sleep(50); }
  return false;
}
/** The person's click at the top left of the tab, as the live view sends it. */
async function click(c: Client, s: string) {
  await c.call('Page.bringToFront', {}, s);
  for (const type of ['mousePressed', 'mouseReleased']) {
    const r = await c.call('Input.dispatchMouseEvent', { type, x: 30, y: 30, button: 'left', clickCount: 1 }, s);
    expect(r.error).toBeUndefined();
  }
}
const GOOD_ONLY = () => [`http://${GOOD}:${site.port}`];

test.skipIf(!chrome)('the link hears its rules from the guest before anything else, and its own navigation stays on them', async () => {
  const agent = await cdp('agent');
  const drive = await cdp('drive', { origins: GOOD_ONLY() });
  const { result: { targetId } } = await drive.call('Target.createTarget', { url: 'about:blank' });
  expect(targetId).toBeString();
  const s = await attach(drive, targetId);
  // The allowed origin: it goes.
  expect((await drive.call('Page.navigate', { url: at(GOOD, '/home') }, s)).error).toBeUndefined();
  expect(await until(async () => (await urlOf(agent, targetId)) === at(GOOD, '/home'))).toBe(true);
  // Another origin, inline data, script, a file, the browser's own pages: refused before Chromium.
  const n = otherHits().length;
  for (const url of [at(OTHER, '/typed'), 'data:text/html,<a href=//x>x</a>', 'javascript:alert(1)', 'file:///etc/passwd', 'chrome://version',
    `https://${GOOD}:${site.port}/`, `http://${GOOD}.:${site.port}/`, `http://x.${GOOD}:${site.port}/`]) {
    const r = await drive.call('Page.navigate', { url }, s);
    expect(r.error?.code).toBe(-32602);
    expect(r.error?.message).toContain('allowed origins');
  }
  // A new tab ("+") opens blank; on another origin it is refused.
  expect((await drive.call('Target.createTarget', { url: 'about:blank' })).result?.targetId).toBeString();
  expect((await drive.call('Target.createTarget', { url: at(OTHER, '/tab') })).error?.message).toContain('allowed origins');
  // A key with Alt (the browser's back shortcut) is refused; typing is not.
  expect((await drive.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 1 }, s)).error?.message).toContain('allowed origins');
  expect((await drive.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' }, s)).error).toBeUndefined();
  expect(otherHits().length).toBe(n);
  expect(await urlOf(agent, targetId)).toBe(at(GOOD, '/home'));
  drive.close(); agent.close();
});

test.skipIf(!chrome)('a navigation the page starts to another origin is refused in the guest: click, target=_blank, window.open, noopener, JS, meta refresh, form post, download', async () => {
  const agent = await cdp('agent');
  const drive = await cdp('drive', { origins: GOOD_ONLY() });
  await Bun.sleep(200);
  const results: Record<string, string> = {};
  const n = otherHits().length, pages0 = await pageCount(agent);
  for (const path of ['/link', '/blank', '/open', '/noopener', '/post', '/download', '/js', '/meta']) {
    const { result: { targetId } } = await drive.call('Target.createTarget', { url: at(GOOD, path) });
    expect(await loaded(agent, targetId, at(GOOD, path))).toBe(true);
    await Bun.sleep(150);
    if (!['/js', '/meta'].includes(path)) await click(drive, await attach(drive, targetId));
    const went = await until(() => blockedUrls(drive).some((u) => u.startsWith(at(OTHER, '/'))), 3000);
    await Bun.sleep(300);
    results[path] = `${went ? 'refused' : 'NOT refused'}, tab on ${await urlOf(agent, targetId)}`;
    expect(went).toBe(true);
    expect(await urlOf(agent, targetId)).toBe(at(GOOD, path));
    drive.events.length = 0;
  }
  // The tabs opened only to go to the other site are closed; the other site was never asked.
  expect(await until(async () => (await pageCount(agent)) === pages0 + 8)).toBe(true);
  expect(otherHits().slice(n)).toEqual([]);
  console.log(`[origins e2e] page-started navigations to ${OTHER}: ${JSON.stringify(results)}; requests that reached it: 0`);
  drive.close(); agent.close();
});

test.skipIf(!chrome)('a redirect chain from the allowed origin to another is refused at its hop; to a subdomain it goes only with allow_subdomains', async () => {
  const agent = await cdp('agent');
  const exact = await cdp('drive', { origins: GOOD_ONLY() });
  const { result: { targetId } } = await exact.call('Target.createTarget', { url: 'about:blank' });
  const s = await attach(exact, targetId);
  const n = otherHits().length;
  // Through the link's own navigation: good → good → other. The first two hops go, the third does not.
  const r = await exact.call('Page.navigate', { url: at(GOOD, '/to-good-to-other') }, s);
  expect(r.result?.errorText).toBe('net::ERR_ABORTED');
  expect(blockedUrls(exact)).toContain(at(OTHER, '/landed'));
  expect(exact.events.find((e) => e.method === 'Platinum.navigationBlocked')?.params.redirect).toBe(true);
  // Through a link click on the allowed page: the same chain, the same refusal.
  await exact.call('Page.navigate', { url: at(GOOD, '/link-redirect') }, s);
  expect(await loaded(agent, targetId, at(GOOD, '/link-redirect'))).toBe(true);
  exact.events.length = 0;
  await click(exact, s);
  expect(await until(() => blockedUrls(exact).includes(at(OTHER, '/landed')))).toBe(true);
  expect(await urlOf(agent, targetId)).toBe(at(GOOD, '/link-redirect'));
  expect(otherHits().slice(n)).toEqual([]);
  // good → sso.good: refused for the exact origin, and goes with allow_subdomains.
  expect((await exact.call('Page.navigate', { url: at(GOOD, '/to-sso') }, s)).result?.errorText).toBe('net::ERR_ABORTED');
  exact.close();
  await Bun.sleep(200);
  const sub = await cdp('drive', { origins: GOOD_ONLY(), sub: true });
  const s2 = await attach(sub, targetId);
  expect((await sub.call('Page.navigate', { url: at(GOOD, '/to-sso') }, s2)).result?.errorText).toBeUndefined();
  expect(await until(async () => (await urlOf(agent, targetId)) === at(SSO, '/sso'))).toBe(true);
  expect((await sub.call('Page.navigate', { url: at(GOOD, '/to-other') }, s2)).result?.errorText).toBe('net::ERR_ABORTED');
  expect(otherHits().slice(n)).toEqual([]);
  sub.close(); agent.close();
});

test.skipIf(!chrome)('the agent is not limited: its navigation and new tab go anywhere; the link shows that tab nothing; nothing is paused once the link closes', async () => {
  const agent = await cdp('agent');
  const drive = await cdp('drive', { origins: GOOD_ONLY() });
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: at(GOOD, '/paint') });
  const a = await attach(agent, targetId);
  const s = await attach(drive, targetId);
  // The agent goes to the other origin, through a redirect too.
  expect((await agent.call('Page.navigate', { url: at(GOOD, '/to-other') }, a)).result?.errorText).toBeUndefined();
  expect(await until(async () => (await urlOf(agent, targetId)) === at(OTHER, '/landed'))).toBe(true);
  const { result: { targetId: t2 } } = await agent.call('Target.createTarget', { url: at(OTHER, '/agent-tab') });
  expect(await until(async () => (await urlOf(agent, t2)) === at(OTHER, '/agent-tab'))).toBe(true);
  // The person's link neither drives nor shows a tab on another origin.
  await drive.call('Target.setDiscoverTargets', { discover: true });
  expect((await drive.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 }, s)).error?.message).toContain('not a web page');
  expect((await drive.call('Page.captureScreenshot', { format: 'jpeg' }, s)).error).toBeDefined();
  // The page's own navigation, which no connection asked for, is judged.
  expect((await agent.call('Page.navigate', { url: at(GOOD, '/js') }, a)).result?.errorText).toBeUndefined();
  expect(await until(() => blockedUrls(drive).includes(at(OTHER, '/js')))).toBe(true);
  drive.close();
  // Once the link is gone, the page's redirect goes.
  await Bun.sleep(300);
  expect((await agent.call('Page.navigate', { url: at(GOOD, '/js') }, a)).result?.errorText).toBeUndefined();
  expect(await until(async () => (await urlOf(agent, targetId)) === at(OTHER, '/js'))).toBe(true);
  await agent.call('Target.closeTarget', { targetId });
  await agent.call('Target.closeTarget', { targetId: t2 });
  agent.close();
});

test.skipIf(!chrome)('a guest that does not enforce the rules never carries a limited link', async () => {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: at(GOOD, '/link') });
  await Bun.sleep(300);
  // The rules left off the upstream request, as a proxy that predates them ignores them: the guest
  // never says it enforces them, and the link closes before any of its messages reach Chromium.
  const drive = await cdp('drive', { origins: GOOD_ONLY(), unguarded: true });
  const r = await drive.call('Target.attachToTarget', { targetId, flatten: true }, undefined, 3000);
  expect(r.result).toBeUndefined();
  expect(await until(() => drive.closed() !== null)).toBe(true);
  expect(drive.closed()!.reason).toContain('cannot limit a live link to origins');
  // A list the guest cannot read is refused at the upgrade.
  const bad = await fetch(`http://127.0.0.1:${guests.full.port}/?pt_origins=${encodeURIComponent('http://*.')}`, {
    headers: { Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' },
  }).then((x) => x.status, () => 0);
  expect(bad).toBe(400);
  agent.close();
});

test.skipIf(!chrome)('in a restricted browser the guard works behind the filter', async () => {
  const agent = await cdp('agent', { guest: 'restricted' });
  const drive = await cdp('drive', { guest: 'restricted', origins: GOOD_ONLY() });
  const n = otherHits().length;
  for (const path of ['/link', '/open']) {
    const { result: { targetId } } = await drive.call('Target.createTarget', { url: at(GOOD, path) });
    expect(await loaded(agent, targetId, at(GOOD, path))).toBe(true);
    await Bun.sleep(150);
    await click(drive, await attach(drive, targetId));
    expect(await until(() => blockedUrls(drive).some((u) => u.startsWith(at(OTHER, '/'))))).toBe(true);
    expect(await urlOf(agent, targetId)).toBe(at(GOOD, path));
    drive.events.length = 0;
  }
  expect((await drive.call('Page.navigate', { url: at(OTHER, '/x') }, await attach(drive, (await drive.call('Target.createTarget', { url: 'about:blank' })).result.targetId))).error?.message).toContain('allowed origins');
  expect(otherHits().slice(n)).toEqual([]);
  drive.close(); agent.close();
});

test.skipIf(!chrome)('history.pushState to another origin is impossible; the page stays on its origin', async () => {
  const agent = await cdp('agent');
  const drive = await cdp('drive', { origins: GOOD_ONLY() });
  const { result: { targetId } } = await drive.call('Target.createTarget', { url: at(GOOD, '/push') });
  expect(await until(async () => (await agent.call('Target.getTargetInfo', { targetId })).result?.targetInfo?.title?.startsWith('push '))).toBe(true);
  expect((await agent.call('Target.getTargetInfo', { targetId })).result.targetInfo.title).toBe('push refused: SecurityError');
  expect(await urlOf(agent, targetId)).toBe(at(GOOD, '/push'));
  drive.close(); agent.close();
});

test.skipIf(!chrome)('the agent\'s history step or reload lets only its own navigation go: never the person\'s click after it', async () => {
  const agent = await cdp('agent');
  const drive = await cdp('drive', { origins: GOOD_ONLY() });
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: at(GOOD, '/link') });
  expect(await until(async () => (await urlOf(agent, targetId)) === at(GOOD, '/link'))).toBe(true);
  const a = await attach(agent, targetId);
  const s = await attach(drive, targetId);
  await drive.call('Target.setDiscoverTargets', { discover: true });
  // A step within one document (an entry the page pushed): no request, so its ticket must not wait
  // for the next navigation of the tab, which is the person's.
  const href = async () => (await agent.call('Runtime.evaluate', { expression: 'document.readyState === "complete" && location.href' }, a)).result?.result?.value;
  expect(await until(async () => (await href()) === at(GOOD, '/link'))).toBe(true);
  await agent.call('Runtime.evaluate', { expression: "history.pushState(null, '', '/link?step=1')" }, a);
  expect(await until(async () => (await urlOf(agent, targetId)) === at(GOOD, '/link?step=1'))).toBe(true);
  const hist = (await agent.call('Page.getNavigationHistory', {}, a)).result;
  const back = hist.entries[hist.currentIndex - 1];
  expect(back.url).toBe(at(GOOD, '/link'));
  expect((await agent.call('Page.navigateToHistoryEntry', { entryId: back.id }, a)).error).toBeUndefined();
  expect(await until(async () => (await urlOf(agent, targetId)) === at(GOOD, '/link'))).toBe(true);
  const n = otherHits().length;
  await click(drive, s);
  expect(await until(() => blockedUrls(drive).includes(at(OTHER, '/clicked')))).toBe(true);
  expect(otherHits().length).toBe(n);
  expect(await urlOf(agent, targetId)).toBe(at(GOOD, '/link'));
  // A reload's ticket is for the tab's own URL: the reload goes, the person's click after it does not.
  expect((await agent.call('Page.reload', {}, a)).error).toBeUndefined();
  await Bun.sleep(400);
  const before = blockedUrls(drive).length;
  await click(drive, s);
  expect(await until(() => blockedUrls(drive).length > before)).toBe(true);
  expect(otherHits().length).toBe(n);
  await agent.call('Target.closeTarget', { targetId });
  drive.close(); agent.close();
});

test.skipIf(!chrome)('an agent history step that keeps the URL leaves nothing for the person\'s click; its step to another origin still goes (review R1)', async () => {
  const agent = await cdp('agent');
  const drive = await cdp('drive', { origins: GOOD_ONLY() });
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: at(GOOD, '/link') });
  expect(await until(async () => (await urlOf(agent, targetId)) === at(GOOD, '/link'), 15000)).toBe(true);
  const a = await attach(agent, targetId);
  const s = await attach(drive, targetId);
  const href = async () => (await agent.call('Runtime.evaluate', { expression: 'document.readyState === "complete" && location.href' }, a)).result?.result?.value;
  expect(await until(async () => (await href()) === at(GOOD, '/link'), 15000)).toBe(true);
  // The same URL pushed: the step back between the two entries changes no URL, and makes no request.
  await agent.call('Runtime.evaluate', { expression: "history.pushState({k: 1}, '', location.href)" }, a);
  let hist: any;
  expect(await until(async () => (hist = (await agent.call('Page.getNavigationHistory', {}, a)).result)?.currentIndex >= 1)).toBe(true);
  const back = hist.entries[hist.currentIndex - 1];
  expect(back.url).toBe(at(GOOD, '/link'));
  expect((await agent.call('Page.navigateToHistoryEntry', { entryId: back.id }, a)).error).toBeUndefined();
  await Bun.sleep(300);
  // The person's click right after it, well within a ticket's life.
  const n = otherHits().length;
  await click(drive, s);
  expect(await until(() => blockedUrls(drive).includes(at(OTHER, '/clicked')))).toBe(true);
  expect(otherHits().length).toBe(n);
  expect(await urlOf(agent, targetId)).toBe(at(GOOD, '/link'));
  // The agent is not limited: its step back to an entry on another origin goes, and stays.
  expect((await agent.call('Page.navigate', { url: at(OTHER, '/plain') }, a)).result?.errorText).toBeUndefined();
  expect(await loaded(agent, targetId, at(OTHER, '/plain'))).toBe(true);
  expect((await agent.call('Page.navigate', { url: at(GOOD, '/link') }, a)).result?.errorText).toBeUndefined();
  expect(await loaded(agent, targetId, at(GOOD, '/link'))).toBe(true);
  hist = (await agent.call('Page.getNavigationHistory', {}, a)).result;
  expect(hist.entries[hist.currentIndex - 1].url).toBe(at(OTHER, '/plain'));
  drive.events.length = 0;
  expect((await agent.call('Page.navigateToHistoryEntry', { entryId: hist.entries[hist.currentIndex - 1].id }, a)).error).toBeUndefined();
  expect(await until(async () => (await urlOf(agent, targetId)) === at(OTHER, '/plain'), 15000)).toBe(true);
  await Bun.sleep(1000);
  expect(await urlOf(agent, targetId)).toBe(at(OTHER, '/plain'));
  expect(blockedUrls(drive)).toEqual([]);
  await agent.call('Target.closeTarget', { targetId });
  drive.close(); agent.close();
}, 60_000);

test.skipIf(!chrome)('a page another origin\'s prefetch or prerender serves is sent back when the person opens it, whoever navigated the tab before (review R3, R4)', async () => {
  const agent = await cdp('agent');
  const drive = await cdp('drive', { origins: GOOD_ONLY() });
  let k = 0;
  for (const [path, dest] of [['/pf', '/prefetched'], ['/prerender', '/prerendered']] as const) {
    // R3: the person's link opens the page. R4: the agent navigates the tab there while the link is
    // connected (the usual hand-off), so the person's click is the tab's next navigation after the agent's.
    for (const by of ['person', 'agent'] as const) {
      const page = at(GOOD, `${path}?k=${++k}`);
      drive.events.length = 0;
      const n = otherHits().length;
      let targetId: string;
      if (by === 'person') targetId = (await drive.call('Target.createTarget', { url: page })).result.targetId;
      else {
        targetId = (await agent.call('Target.createTarget', { url: 'about:blank' })).result.targetId;
        expect((await agent.call('Page.navigate', { url: page }, await attach(agent, targetId))).result?.errorText).toBeUndefined();
      }
      expect(await until(async () => (await urlOf(agent, targetId)) === page, 15000)).toBe(true);
      // Chromium fetches the other origin's page ahead, without cookies: no pause of the guest's sees that request.
      expect(await until(() => otherHits().slice(n).includes(`${OTHER}${dest}`), 8000)).toBe(true);
      await Bun.sleep(500);
      await click(drive, await attach(drive, targetId));
      // The click commits the fetched page with no request of its own: the guest sends the tab back, and says so
      // (the event names the URL without its query).
      const told = () => drive.events.find((e) => e.method === 'Platinum.navigationBlocked' && e.params.url === at(OTHER, dest));
      expect([`${by} ${path}`, await until(() => !!told(), 8000)]).toEqual([`${by} ${path}`, true]);
      expect(told()!.params.committed).toBe(true);
      expect(await until(async () => (await urlOf(agent, targetId)) === page, 8000)).toBe(true);
      await Bun.sleep(800);
      expect(await urlOf(agent, targetId)).toBe(page);
      await agent.call('Target.closeTarget', { targetId });
    }
  }
  drive.close(); agent.close();
}, 120_000);

/** Live-view latency with and without the limit, same browser, same page: the link's open (until it
 *  answers its first command), input round trips, the first screencast frame, and a navigation. */
test.skipIf(!chrome)('live-view latency with the limit stays within that of an unlimited link', async () => {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: at(GOOD, '/paint') });
  await Bun.sleep(300);
  const pct = (xs: number[], p: number) => [...xs].sort((x, y) => x - y)[Math.min(xs.length - 1, Math.floor(xs.length * p))]!;
  const measure = async (o: Opts) => {
    const open: number[] = [], input: number[] = [], frame: number[] = [], nav: number[] = [];
    for (let round = 0; round < 10; round++) {
      let t = performance.now();
      const c = await cdp('drive', o);
      const s = await attach(c, targetId);
      open.push(performance.now() - t);
      for (let i = 0; i < 10; i++) {
        t = performance.now();
        await c.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10 + i, y: 10 }, s);
        input.push(performance.now() - t);
      }
      t = performance.now();
      await c.call('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 800, maxHeight: 600 }, s);
      await until(() => c.events.some((e) => e.method === 'Page.screencastFrame'), 5000);
      frame.push(performance.now() - t);
      await c.call('Page.stopScreencast', {}, s);
      t = performance.now();
      await c.call('Page.navigate', { url: at(GOOD, `/paint?r=${round}`) }, s);
      nav.push(performance.now() - t);
      c.close();
      await Bun.sleep(100);
    }
    return { open: pct(open, 0.5), input: pct(input, 0.5), input95: pct(input, 0.95), frame: pct(frame, 0.5), nav: pct(nav, 0.5) };
  };
  const plain = await measure({});
  const limited = await measure({ origins: GOOD_ONLY() });
  const f = (x: number) => x.toFixed(1);
  console.log(`[origins e2e] latency p50 ms (n=10 links, 100 inputs, 10 frames, 10 navigations each), unlimited vs limited: `
    + `open ${f(plain.open)} vs ${f(limited.open)}; input ${f(plain.input)} vs ${f(limited.input)} (p95 ${f(plain.input95)} vs ${f(limited.input95)}); `
    + `first frame ${f(plain.frame)} vs ${f(limited.frame)}; navigation ${f(plain.nav)} vs ${f(limited.nav)}`);
  // Input and frames do not pass the guard at all; a link's open and a navigation add one local round trip.
  expect(limited.input).toBeLessThan(plain.input + 5);
  expect(limited.frame).toBeLessThan(plain.frame + 50);
  expect(limited.open).toBeLessThan(plain.open + 100);
  expect(limited.nav).toBeLessThan(plain.nav + 50);
  agent.close();
}, 120_000);

// ── the adversarial pass ────────────────────────────────────────────────────
// Each way a person on a limited link might still get a tab onto another origin, tried for real.
// What happened is printed as one line per attempt (the PR's bypass table).

const bypass: Record<string, string> = {};
afterAll(() => { if (Object.keys(bypass).length) console.log(`[origins e2e] bypass attempts: ${JSON.stringify(bypass, null, 1)}`); });

/** A page on the allowed origin, a click where its control is, and what became of the tab. */
async function tryClick(drive: Client, agent: Client, path: string, opts: { button?: 'left' | 'middle' } = {}) {
  const { result: { targetId } } = await drive.call('Target.createTarget', { url: at(GOOD, path) });
  expect(await loaded(agent, targetId, at(GOOD, path))).toBe(true);
  await Bun.sleep(200);
  const s = await attach(drive, targetId);
  await drive.call('Page.bringToFront', {}, s);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await drive.call('Input.dispatchMouseEvent', { type, x: 30, y: 30, button: opts.button ?? 'left', clickCount: 1 }, s);
  }
  await Bun.sleep(700);
  return { targetId, s, url: await urlOf(agent, targetId) };
}

test.skipIf(!chrome)('adversarial: about:blank + document.write, data:, blob:, javascript:, file:, chrome:, a middle click', async () => {
  const agent = await cdp('agent');
  const drive = await cdp('drive', { origins: GOOD_ONLY() });
  const n = otherHits().length;
  // A blank window the allowed page writes a link into: shown (blank is), and its link refused.
  const pages0 = new Set(((await agent.call('Target.getTargets')).result.targetInfos as any[]).map((t) => t.targetId));
  await tryClick(drive, agent, '/aboutblank');
  const popup = ((await agent.call('Target.getTargets')).result.targetInfos as any[]).find((t) => t.type === 'page' && !pages0.has(t.targetId) && t.url === 'about:blank' && t.title === 'written');
  expect(popup).toBeDefined();
  const ps = await attach(drive, popup.targetId);
  drive.events.length = 0;
  await drive.call('Page.bringToFront', {}, ps);
  for (const type of ['mousePressed', 'mouseReleased']) await drive.call('Input.dispatchMouseEvent', { type, x: 30, y: 30, button: 'left', clickCount: 1 }, ps);
  expect(await until(() => blockedUrls(drive).includes(at(OTHER, '/written')))).toBe(true);
  expect(await urlOf(agent, popup.targetId)).toBe('about:blank');
  bypass['about:blank + document.write'] = 'blank window shown; its link to the other origin refused by the guest (Platinum.navigationBlocked), tab stayed on about:blank';
  // data: from the page: Chromium refuses a page's top-level data: navigation itself; the link's own is refused by the relay and the guest.
  const d = await tryClick(drive, agent, '/datalink');
  expect(d.url).toBe(at(GOOD, '/datalink'));
  bypass['data: URL'] = 'link\'s Page.navigate/createTarget refused (-32602, relay and guest); a page link to data: refused by Chromium (top-level data: from a page), tab stayed';
  // blob: of the allowed page: it is that origin's, shown; its link to the other origin refused.
  drive.events.length = 0;
  const b = await tryClick(drive, agent, '/blob');
  expect(b.url).toStartWith(`blob:${at(GOOD, '/')}`);
  const bs = await attach(drive, b.targetId);
  await drive.call('Page.bringToFront', {}, bs);
  for (const type of ['mousePressed', 'mouseReleased']) await drive.call('Input.dispatchMouseEvent', { type, x: 30, y: 30, button: 'left', clickCount: 1 }, bs);
  expect(await until(() => blockedUrls(drive).includes(at(OTHER, '/fromblob')))).toBe(true);
  expect(await urlOf(agent, b.targetId)).toStartWith('blob:');
  bypass['blob: URL'] = 'a blob of the allowed page is that origin (shown); its link to the other origin refused by the guest; a blob of another origin cannot be made without loading it';
  // javascript: in a link of the page runs the page's own script; where it sends the tab is judged.
  drive.events.length = 0;
  const j = await tryClick(drive, agent, '/jslink');
  expect(await until(() => blockedUrls(drive).includes(at(OTHER, '/fromjs')))).toBe(true);
  expect(j.url).toBe(at(GOOD, '/jslink'));
  bypass['javascript: URL'] = 'link\'s Page.navigate refused (relay and guest); a page\'s javascript: link runs that page\'s script, and its navigation to the other origin is refused by the guest';
  // file: and chrome: from a page: Chromium refuses a web page those; the link's own are refused by the relay and the guest.
  for (const [path, name] of [['/filelink', 'file: URL'], ['/chromelink', 'chrome:// URL']] as const) {
    const r = await tryClick(drive, agent, path);
    expect(r.url).toBe(at(GOOD, path));
    bypass[name] = 'link\'s Page.navigate refused (relay and guest); a page link to it is refused by Chromium (a web page cannot load it), tab stayed';
  }
  // A middle click opens the link in a new tab: that tab's request is refused, and the tab is closed.
  drive.events.length = 0;
  await tryClick(drive, agent, '/link', { button: 'middle' });
  expect(await until(() => blockedUrls(drive).includes(at(OTHER, '/clicked')))).toBe(true);
  bypass['middle click (new background tab)'] = 'the new tab\'s request refused by the guest; the tab closed';
  expect(otherHits().slice(n)).toEqual([]);
  drive.close(); agent.close();
}, 60_000);

test.skipIf(!chrome)('adversarial: a service worker of another origin, history entries, the back/forward cache, a drop', async () => {
  const agent = await cdp('agent');
  // Before the link: the agent installs the other origin's service worker, then works on the allowed page.
  const { result: { targetId: inst } } = await agent.call('Target.createTarget', { url: at(OTHER, '/sw-install') });
  expect(await until(async () => (await agent.call('Target.getTargetInfo', { targetId: inst })).result?.targetInfo?.title === 'installed', 8000)).toBe(true);
  await agent.call('Target.closeTarget', { targetId: inst });
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: at(OTHER, '/plain') });
  const a = await attach(agent, targetId);
  // Waits are long: a loaded CI box commits these pages seconds late, and the history below needs both.
  expect(await loaded(agent, targetId, at(OTHER, '/plain'))).toBe(true);
  await agent.call('Page.navigate', { url: at(GOOD, '/back') }, a);
  expect(await loaded(agent, targetId, at(GOOD, '/back'))).toBe(true);
  const drive = await cdp('drive', { origins: GOOD_ONLY() });
  const s = await attach(drive, targetId);
  // History: the entry on the other origin is refused, by the relay.
  let entry: any;
  expect(await until(async () => {
    const h = await drive.call('Page.getNavigationHistory', {}, s);
    entry = (h.result?.entries as any[] | undefined)?.find((e) => e.url === at(OTHER, '/plain'));
    return !!entry;
  }, 10000)).toBe(true);
  expect((await drive.call('Page.navigateToHistoryEntry', { entryId: entry.id }, s)).error?.message).toContain('allowed origins');
  bypass['history entry (Page.navigateToHistoryEntry)'] = 'refused by the relay: an entry on another origin is not a destination this link may open';
  // The page's own history.back() to it: no request when the back/forward cache restores it.
  await drive.call('Page.bringToFront', {}, s);
  for (const type of ['mousePressed', 'mouseReleased']) await drive.call('Input.dispatchMouseEvent', { type, x: 30, y: 30, button: 'left', clickCount: 1 }, s);
  const told = () => drive.events.find((e) => e.method === 'Platinum.navigationBlocked' && e.params.url === at(OTHER, '/plain'));
  expect(await until(() => !!told())).toBe(true);
  // Back where it was, by the guest: the tab ends on the allowed page.
  expect(await until(async () => (await urlOf(agent, targetId)) === at(GOOD, '/back'), 5000)).toBe(true);
  bypass['history.back() from the page (back/forward cache)'] = told()!.params.committed
    ? 'restored from the cache with no request to pause; the guest saw the commit and sent the tab back to its last allowed URL (Platinum.navigationBlocked committed:true); the relay showed it nothing and refused its input meanwhile'
    : 'its request refused by the guest; tab stayed';
  // A drop of a URL onto the page: the drop names another origin, refused by the relay.
  const { result: { targetId: t3 } } = await drive.call('Target.createTarget', { url: at(GOOD, '/home') });
  await until(async () => (await urlOf(agent, t3)) === at(GOOD, '/home'));
  const s3 = await attach(drive, t3);
  const drop = await drive.call('Input.dispatchDragEvent', { type: 'drop', x: 10, y: 10, data: { items: [{ mimeType: 'text/uri-list', data: at(OTHER, '/dropped') }], dragOperationsMask: 1 } }, s3);
  expect(drop.error?.message).toContain('allowed origins');
  bypass['drag and drop of a URL'] = 'refused by the relay (a drop navigates the tab: its URL list must be allowed)';
  // The other origin's service worker: a link click there is answered by the worker, not the network.
  drive.events.length = 0;
  const sw = await tryClick(drive, agent, '/sw-link');
  const swTold = () => drive.events.find((e) => e.method === 'Platinum.navigationBlocked' && e.params.url === at(OTHER, '/sw-nav'));
  expect(await until(() => !!swTold())).toBe(true);
  expect(await until(async () => (await urlOf(agent, sw.targetId)) === at(GOOD, '/sw-link'), 5000)).toBe(true);
  bypass['service worker of another origin'] = swTold()!.params.committed
    ? 'answered by the worker (installed earlier by the agent) with no request to pause; the guest saw the commit and sent the tab back; the relay showed it nothing meanwhile. The worker\'s own update check (GET /sw.js) did reach the other origin'
    : 'the navigation request was paused and refused by the guest before the worker answered; tab stayed';
  drive.close(); agent.close();
}, 60_000);

/** No service worker left on the other origin (the adversarial pass installs one): unregistered by a page of that origin. */
async function noWorkers(agent: Client) {
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: at(OTHER, '/plain') });
  // On the new tab's first, empty page there is no worker to remove.
  expect(await loaded(agent, targetId, at(OTHER, '/plain'))).toBe(true);
  const a = await attach(agent, targetId);
  const gone = await agent.call('Runtime.evaluate', { expression: 'navigator.serviceWorker.getRegistrations().then((rs) => Promise.all(rs.map((r) => r.unregister()))).then((x) => x.length)', awaitPromise: true, returnByValue: true }, a);
  expect(gone.error).toBeUndefined();
  await agent.call('Target.closeTarget', { targetId });
}

test.skipIf(!chrome)('a tab the agent opens with a URL: its ticket is that tab\'s, never another tab\'s, even while a service worker answers it with no request (review r2, A4/A5)', async () => {
  const agent = await cdp('agent');
  // The other origin's worker answers a navigation nobody referred (the agent's new tab) itself; a click, referred, goes to the network.
  await noWorkers(agent);
  const { result: { targetId: inst } } = await agent.call('Target.createTarget', { url: at(OTHER, '/sw2-install') });
  expect(await until(async () => (await agent.call('Target.getTargetInfo', { targetId: inst })).result?.targetInfo?.title === 'installed', 10000)).toBe(true);
  await agent.call('Target.closeTarget', { targetId: inst });
  const drive = await cdp('drive', { origins: GOOD_ONLY() });
  // The person's tab, on the allowed page, links to the URL the agent is about to open.
  const linkPage = at(GOOD, '/link-to-agent?k=1');
  const { result: { targetId: personTab } } = await drive.call('Target.createTarget', { url: linkPage });
  expect(await loaded(agent, personTab, linkPage)).toBe(true);
  const ps = await attach(drive, personTab);
  await Bun.sleep(300);
  // The agent's own new tab there: the worker answers it, so no request takes its ticket. It goes and stays.
  const u = at(OTHER, '/agent-u?k=1');
  const n = otherHits().length;
  drive.events.length = 0;
  const { result: { targetId: agentTab } } = await agent.call('Target.createTarget', { url: u });
  expect(await until(async () => (await agent.call('Target.getTargetInfo', { targetId: agentTab })).result?.targetInfo?.title === 'from sw2', 8000)).toBe(true);
  expect(blockedUrls(drive)).toEqual([]);
  // The person's click to the same URL, within that ticket's life: refused, and the other origin is never asked.
  await click(drive, ps);
  expect(await until(() => blockedUrls(drive).includes(at(OTHER, '/agent-u')), 8000)).toBe(true);
  await Bun.sleep(500);
  expect(otherHits().slice(n)).toEqual([]);
  expect(await urlOf(agent, personTab)).toBe(linkPage);
  expect(await urlOf(agent, agentTab)).toBe(u);
  for (const t of [personTab, agentTab]) await agent.call('Target.closeTarget', { targetId: t });
  drive.close();
  await noWorkers(agent);
  agent.close();
}, 60_000);
