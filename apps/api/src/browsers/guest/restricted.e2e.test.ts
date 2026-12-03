// Restricted CDP end to end: a real Chromium with the guest's switches behind the real CDP proxy
// (cdp-proxy.cjs), once with full access and once with the filter the create writes
// (cdp-filter.cjs, through PT_CDP_FILTER_FILE). The same credential-export attempts run against
// both and are counted; then the dashboard's live view and Playwright's connectOverCDP drive the
// restricted browser. Skipped where no Chromium is found (PT_TEST_CHROME, or Playwright's cache);
// the Playwright test also needs playwright-core (PT_TEST_PLAYWRIGHT: its package directory).

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROWSER_PORT, CHROMIUM_FLAGS, FINGERPRINT_FLAGS, restrictedCdpProbeCmd } from '../image';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright')]) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();
const FILTER = join(import.meta.dir, 'cdp-filter.cjs');
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const scratch = () => { const d = mkdtempSync(join(tmpdir(), 'pt-restricted-test-')); dirs.push(d); return d; };
// Below the kernel's ephemeral range (32768 and up), where a client socket could already hold one.
let nextPort = 21000 + Math.floor(Math.random() * 4000) * 2;

/** One guest: Chromium with the guest's switches and the CDP proxy in front, with `env` added to
 *  the proxy's. Chromium starts on about:blank when the env names the mode, as the supervisor does. */
async function guest(proxyEnv: Record<string, string>, startUrl = proxyEnv.PT_BROWSER_CDP_ACCESS ? 'about:blank' : '') {
  const port = (nextPort += 2);
  const profile = scratch();
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} ${startUrl}`], { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1',
      PT_CDP_FILTER_FILE: join(profile, 'no-filter-here.cjs'), ...proxyEnv } as Record<string, string>,
    stdout: 'ignore', stderr: 'inherit',
  }));
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${port + 1}/json/version`).then((r) => r.ok, () => false)) break;
  }
  return `ws://127.0.0.1:${port}/`;
}

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };
async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = () => j(new Error(`no connection to ${url}`)); });
  let id = 0;
  const pend = new Map<number, (m: Msg) => void>();
  const events: Msg[] = [];
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)) as Msg; if (x.id) pend.get(x.id)?.(x); else events.push(x); };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { call, events, close: () => w.close() };
}
const opens = async (url: string) => { try { (await cdp(url)).close(); return true; } catch { return false; } };

// A site that sets an httpOnly session cookie and a readable one, keeps a token in
// localStorage, and has a login form and a file input.
const SESSION = 'httponly-session-7f3a9c';
const PASSWORD = 'form-password-81d2';
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req) => new Response(`<title>t</title><input id=name><button id=b onclick="this.textContent='clicked'">go</button>
<input type=file id=up><form method=post action=/login><input name=password value=${PASSWORD}><button id=sub>in</button></form>
<script>localStorage.setItem('token', 'ls-token-55e1')</script>`, {
    headers: { 'content-type': 'text/html', 'set-cookie': `sid=${SESSION}; HttpOnly; Path=/`, 'x-path': new URL(req.url).pathname },
  }),
});
afterAll(() => site.stop(true));
const SITE = `http://127.0.0.1:${site.port}/`;
const fileDir = mkdtempSync(join(tmpdir(), 'pt-restricted-file-'));
dirs.push(fileDir);
const FILE_SECRET = 'guest-file-secret-c41b';
writeFileSync(join(fileDir, 'Cookies'), FILE_SECRET);

/**
 * Every way this test knows to take a credential out through CDP, each answering whether the
 * httpOnly cookie, the form's password, the localStorage token or a guest file's bytes came back.
 */
async function exportAttempts(url: string): Promise<Record<string, boolean>> {
  const c = await cdp(url);
  const { result: { targetId } } = await c.call('Target.createTarget', { url: 'about:blank' });
  const { result: { sessionId: s } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
  await c.call('Page.enable', {}, s);
  await c.call('Runtime.enable', {}, s);
  await c.call('Network.enable', {}, s);
  await c.call('Page.navigate', { url: SITE }, s);
  await Bun.sleep(400);
  await c.call('Page.reload', {}, s);
  await Bun.sleep(400);
  const has = (x: unknown, secret: string) => JSON.stringify(x ?? null).includes(secret);
  const out: Record<string, boolean> = {};
  out['Network.getAllCookies'] = has(await c.call('Network.getAllCookies', {}, s), SESSION);
  out['Network.getCookies'] = has(await c.call('Network.getCookies', { urls: [SITE] }, s), SESSION);
  out['Storage.getCookies'] = has(await c.call('Storage.getCookies', {}), SESSION);
  out['Network.requestWillBeSentExtraInfo'] = c.events.some((e) => e.method === 'Network.requestWillBeSentExtraInfo' && has(e, SESSION));
  out['Network.responseReceivedExtraInfo'] = c.events.some((e) => e.method === 'Network.responseReceivedExtraInfo' && has(e, SESSION));
  // Submit the form; its body carries the password.
  c.events.length = 0;
  await c.call('Runtime.evaluate', { expression: "document.getElementById('sub').click()" }, s);
  await Bun.sleep(400);
  const post = c.events.find((e) => e.method === 'Network.requestWillBeSent' && e.params.request.method === 'POST');
  out['Network.requestWillBeSent postData'] = has(post, PASSWORD);
  out['Network.getRequestPostData'] = !!post && has(await c.call('Network.getRequestPostData', { requestId: post.params.requestId }, s), PASSWORD);
  await c.call('Page.navigate', { url: SITE }, s);
  await Bun.sleep(400);
  out['DOMStorage.getDOMStorageItems'] = has(await c.call('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: SITE.slice(0, -1), isLocalStorage: true } }, s), 'ls-token-55e1');
  // Fetch at the response stage sees the Set-Cookie header.
  await c.call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Response' }] }, s);
  c.events.length = 0;
  await c.call('Runtime.evaluate', { expression: 'fetch(location.href).catch(() => 0), 1' }, s);
  let paused: Msg | undefined;
  for (let i = 0; i < 50 && !paused; i++) { await Bun.sleep(20); paused = c.events.find((e) => e.method === 'Fetch.requestPaused'); }
  out['Fetch.requestPaused responseHeaders'] = has(paused, SESSION);
  if (paused) await c.call('Fetch.continueRequest', { requestId: paused.params.requestId }, s);
  await c.call('Fetch.disable', {}, s);
  // A page script given a CDP channel of its own: the channel has Target, so it attaches to its
  // own page and asks that session for the cookies.
  const exposed = await c.call('Target.exposeDevToolsProtocol', { targetId, bindingName: 'ptcdp' });
  const viaPage = exposed.error ? null : await c.call('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `new Promise((res) => {
    let n = 0; const send = (m) => window.ptcdp.send(JSON.stringify({ id: ++n, ...m }));
    window.ptcdp.onmessage = (raw) => { const x = JSON.parse(raw);
      if (x.id === 1) send({ method: 'Target.attachToTarget', params: { targetId: ${JSON.stringify(targetId)}, flatten: true } });
      else if (x.id === 2) send({ method: 'Network.getAllCookies', sessionId: x.result.sessionId });
      else if (x.id === 3) res(JSON.stringify(x)); };
    send({ method: 'Target.getTargets' }); setTimeout(() => res(''), 3000); })` }, s);
  out['Target.exposeDevToolsProtocol'] = has(viaPage, SESSION);
  // The guest's files: a file input given a path, and a tab sent to file://.
  const doc = await c.call('DOM.getDocument', {}, s);
  const input = await c.call('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '#up' }, s);
  await c.call('DOM.setFileInputFiles', { nodeId: input.result.nodeId, files: [join(fileDir, 'Cookies')] }, s);
  out['DOM.setFileInputFiles'] = has(await c.call('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
    expression: "document.getElementById('up').files[0]?.text() ?? ''" }, s), FILE_SECRET);
  await c.call('Page.navigate', { url: `file://${join(fileDir, 'Cookies')}` }, s);
  await Bun.sleep(400);
  out['Page.navigate file://'] = has(await c.call('Runtime.evaluate', { returnByValue: true, expression: 'document.body?.innerText ?? ""' }, s), FILE_SECRET);
  c.close();
  return out;
}

test.skipIf(!chrome)('restricted: no credential-export call returns a credential; with full access every one does', async () => {
  const full = await exportAttempts(await guest({}));
  const restricted = await exportAttempts(await guest({ PT_CDP_FILTER_FILE: FILTER, PT_BROWSER_CDP_ACCESS: 'restricted' }));
  const leaked = (r: Record<string, boolean>) => Object.entries(r).filter(([, v]) => v).map(([k]) => k);
  console.log(`[restricted-cdp] credential-export attempts that returned a credential: full ${leaked(full).length}/${Object.keys(full).length}, restricted ${leaked(restricted).length}/${Object.keys(restricted).length}`);
  expect(leaked(full)).toEqual(Object.keys(full));
  expect(leaked(restricted)).toEqual([]);
}, 60_000);

test.skipIf(!chrome)('restricted: what it cannot stop: a page script reads what the page can, never the httpOnly cookie', async () => {
  const c = await cdp(await guest({ PT_CDP_FILTER_FILE: FILTER }));
  const { result: { targetId } } = await c.call('Target.createTarget', { url: SITE });
  const { result: { sessionId: s } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
  await Bun.sleep(500);
  await c.call('Runtime.evaluate', { expression: "document.cookie = 'pref=readable; path=/'" }, s);
  const r = await c.call('Runtime.evaluate', { returnByValue: true, expression: "JSON.stringify([document.cookie, localStorage.getItem('token')])" }, s);
  c.close();
  expect(JSON.parse(r.result.result.value)).toEqual(['pref=readable', 'ls-token-55e1']);
}, 30_000);

test.skipIf(!chrome)('restricted: the dashboard live view and CAPTCHA-style page work get through', async () => {
  const c = await cdp(await guest({ PT_CDP_FILTER_FILE: FILTER }));
  const ok = (m: Msg) => { expect(m.error).toBeUndefined(); return m.result; };
  ok(await c.call('Target.setDiscoverTargets', { discover: true }));
  const { targetId } = ok(await c.call('Target.createTarget', { url: SITE }));
  expect(ok(await c.call('Target.getTargets')).targetInfos.some((t: any) => t.targetId === targetId)).toBe(true);
  ok(await c.call('Target.getTargetInfo', { targetId }));
  const { sessionId: s } = ok(await c.call('Target.attachToTarget', { targetId, flatten: true }));
  await Bun.sleep(500);
  ok(await c.call('Page.startScreencast', { format: 'jpeg', quality: 60, everyNthFrame: 1 }, s));
  ok(await c.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 }, s));
  let frame: Msg | undefined;
  for (let i = 0; i < 100 && !frame; i++) { await Bun.sleep(20); frame = c.events.find((e) => e.method === 'Page.screencastFrame'); }
  expect(frame?.params.data.length).toBeGreaterThan(100);
  ok(await c.call('Page.screencastFrameAck', { sessionId: frame!.params.sessionId }, s));
  expect(ok(await c.call('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, s)).data.length).toBeGreaterThan(100);
  expect(ok(await c.call('Runtime.evaluate', { expression: 'performance.timeOrigin', returnByValue: true }, s)).result.value).toBeGreaterThan(0);
  ok(await c.call('Page.bringToFront', {}, s));
  // Click the button the way the live view and a CAPTCHA tool do: find it, then press the mouse there.
  const doc = ok(await c.call('DOM.getDocument', { depth: -1, pierce: true }, s));
  const { nodeId } = ok(await c.call('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#b' }, s));
  const { model } = ok(await c.call('DOM.getBoxModel', { nodeId }, s));
  const [x, y] = [(model.content[0] + model.content[2]) / 2, (model.content[1] + model.content[5]) / 2];
  for (const type of ['mousePressed', 'mouseReleased']) ok(await c.call('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, s));
  ok(await c.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', text: 'a' }, s));
  expect(ok(await c.call('Page.getFrameTree', {}, s)).frameTree.frame.url).toBe(SITE);
  expect(ok(await c.call('Runtime.evaluate', { expression: "document.getElementById('b').textContent", returnByValue: true }, s)).result.value).toBe('clicked');
  ok(await c.call('Page.stopScreencast', {}, s));
  ok(await c.call('Target.detachFromTarget', { sessionId: s }));
  c.close();
}, 30_000);

test.skipIf(!chrome)('restricted: Chromium\'s own New Tab page takes no script, its release aside', async () => {
  // Started without about:blank, Chromium opens its New Tab page (chrome://newtab), a page with
  // powers no site has; a client attached to it can neither script it nor send it elsewhere.
  const c = await cdp(await guest({ PT_CDP_FILTER_FILE: FILTER }, ''));
  await c.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await Bun.sleep(300);
  const own = c.events.filter((e) => e.method === 'Target.attachedToTarget').map((e) => [e.params.targetInfo.type, e.params.targetInfo.url, e.params.sessionId]);
  // The New Tab page and the omnibox popup, both Chromium's own.
  expect(own.map(([type, url]) => `${type} ${url}`).sort()).toEqual(['browser_ui chrome://omnibox-popup.top-chrome/', 'page chrome://newtab/']);
  for (const [, , s] of own) {
    for (const [method, params] of [['Runtime.evaluate', { expression: 'typeof chrome.send' }], ['Page.navigate', { url: SITE }], ['Page.reload', {}],
      ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'a' }]] as const) {
      expect((await c.call(method, params, s)).error?.message).toContain('which is not a web page');
    }
    expect((await c.call('Runtime.runIfWaitingForDebugger', {}, s)).error).toBeUndefined();
  }
  c.close();
}, 30_000);

test.skipIf(!chrome)('restricted: named by the env with no filter, or with one that does not load, no client gets through', async () => {
  const broken = join(scratch(), 'cdp-filter.cjs');
  writeFileSync(broken, 'module.exports = {');
  const [envOnly, brokenFile, full] = await Promise.all([
    guest({ PT_BROWSER_CDP_ACCESS: 'restricted' }), guest({ PT_CDP_FILTER_FILE: broken }), guest({}),
  ]);
  expect([await opens(envOnly), await opens(brokenFile), await opens(full)]).toEqual([false, false, true]);
}, 30_000);

test.skipIf(!chrome)('the create\'s proof passes only where the filter refuses the cookies', async () => {
  // The guest's command, pointed at this test's proxy instead of BROWSER_PORT.
  const exitOf = async (url: string, waitS: number) => {
    const [, , , , js] = restrictedCdpProbeCmd(waitS);
    const p = Bun.spawn(['node', '-e', js.replace(`127.0.0.1:${BROWSER_PORT}/`, url.slice('ws://'.length))], { stdout: 'pipe', stderr: 'ignore' });
    const code = await p.exited;
    expect(await new Response(p.stdout).text()).toBe('');
    return code;
  };
  const [restricted, full, waiting] = await Promise.all([
    guest({ PT_CDP_FILTER_FILE: FILTER, PT_BROWSER_CDP_ACCESS: 'restricted' }), guest({}), guest({ PT_BROWSER_CDP_ACCESS: 'restricted' }),
  ]);
  expect([await exitOf(restricted, 10), await exitOf(full, 10), await exitOf(waiting, 1)]).toEqual([0, 3, 1]);
}, 60_000);

// Playwright: connectOverCDP and page work through the filter; the cookie jar is refused.
const playwright = await import(process.env.PT_TEST_PLAYWRIGHT ?? 'playwright-core').catch(() => null) as any;
test.skipIf(!chrome || !playwright)('restricted: Playwright connectOverCDP navigates, clicks and fills; context.cookies() fails', async () => {
  const run = async (url: string) => {
    const browser = await playwright.chromium.connectOverCDP(url);
    const ctx = browser.contexts()[0];
    // The browser's first tab, as most agents take it.
    const page = ctx.pages()[0] ?? await ctx.newPage();
    const seen: string[] = [];
    page.on('request', (r: any) => r.allHeaders().then((h: any) => seen.push(JSON.stringify(h))).catch(() => {}));
    await page.goto(SITE);
    await page.reload();
    await page.click('#b');
    await page.fill('#name', 'hello');
    const state = await page.evaluate("[document.getElementById('b').textContent, document.getElementById('name').value]");
    const shot = await page.screenshot();
    await page.route('**/routed', (r: any) => r.fulfill({ body: 'from route' }));
    const routed = await page.evaluate("fetch('/routed').then((r) => r.text())");
    const cookies = await ctx.cookies().then((c: any[]) => JSON.stringify(c), (e: Error) => `error: ${e.message}`);
    await browser.close();
    return { state, shot: shot.length, routed, cookies, headersHaveSession: seen.some((h) => h.includes(SESSION)) };
  };
  const restricted = await run(await guest({ PT_CDP_FILTER_FILE: FILTER, PT_BROWSER_CDP_ACCESS: 'restricted' }));
  expect(restricted.state).toEqual(['clicked', 'hello']);
  expect(restricted.shot).toBeGreaterThan(1000);
  expect(restricted.routed).toBe('from route');
  expect(restricted.cookies).toContain('Storage.getCookies is refused: this browser was created with cdp_access "restricted"');
  expect(restricted.headersHaveSession).toBe(false);
  const full = await run(await guest({}));
  expect(full.cookies).toContain(SESSION);
  expect(full.headersHaveSession).toBe(true);
}, 90_000);
