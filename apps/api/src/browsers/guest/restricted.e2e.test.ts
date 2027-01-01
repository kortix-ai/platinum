// Restricted CDP end to end: a real Chromium with the guest's switches behind the real CDP proxy
// (cdp-proxy.cjs), once with full access and once with the filter the create writes
// (cdp-filter.cjs, through PT_CDP_FILTER_FILE). The same credential-export attempts run against
// both and are counted; then the dashboard's live view and Playwright's connectOverCDP drive the
// restricted browser. Skipped where no Chromium is found (PT_TEST_CHROME, or Playwright's cache);
// the Playwright test also needs playwright-core (PT_TEST_PLAYWRIGHT: its package directory).
//
// The test site listens on 127.0.0.1, which a restricted client may not send the browser to, so
// Chromium reaches it by a name of its own (SITE_HOST, through --host-resolver-rules).
//
// Chromium here runs without the guest's managed policy, which is the enforcing layer, so the real
// proxy refuses every restricted client (a 503: it cannot prove the policy), and one test says so.
// The rest test the filter layer on its own: they load it through FILTER_ONLY, a wrapper of this
// test's that answers the filter's policy proof yes. Production has no such switch.
// restricted-policy.e2e.test.ts runs the real proof, with the policy, where it can.

import { afterAll, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimPorts } from '../../test/ports';
import { BROWSER_PORT, CHROMIUM_FLAGS, CLEAR_CERT_DECISIONS_JS, FINGERPRINT_FLAGS, restrictedCdpProbeCmd, restrictedPolicy } from '../image';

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
/** The filter with its policy proof answered yes: the filter layer alone, as if the policy were proven. */
const FILTER_ONLY = join(scratch(), 'filter-only.cjs');
writeFileSync(FILTER_ONLY, `const f = require(${JSON.stringify(FILTER)});
module.exports = { ...f, relay: (c, u, h, log, o) => f.relay(c, u, h, log, { ...o, prove: async () => true }) };
`);
/** The filter with its real policy proof, all but the network step: this machine has none of the
 *  guest's network rules (restricted-net.e2e.test.ts runs them, with that step). */
const FILTER_NO_NET = join(scratch(), 'filter-no-net.cjs');
writeFileSync(FILTER_NO_NET, `const f = require(${JSON.stringify(FILTER)});
module.exports = { ...f, relay: (c, u, h, log, o) => f.relay(c, u, h, log, { ...o, prove: (port) => f.policyProven(port, { net: false }) }) };
`);
/** The test site's name in Chromium (mapped to 127.0.0.1): a page on the web, as far as the filter can tell. */
const SITE_HOST = 'pt-site.test';
/** Each guest's profile and download directory, by its client URL. */
const guests = new Map<string, { profile: string; downloads: string; devtools: number }>();

/** One guest: Chromium with the guest's switches and the CDP proxy in front, with `env` added to
 *  the proxy's. Chromium starts on about:blank when the env names the mode, as the supervisor does. */
async function guest(proxyEnv: Record<string, string>, startUrl = proxyEnv.PT_BROWSER_CDP_ACCESS ? 'about:blank' : '', beforeStart?: (devtools: number) => void) {
  // Claimed across the parallel test files (test/ports.ts): a port another file's proxy holds
  // would leave this guest's client talking to that guest.
  const port = await claimPorts(2);
  beforeStart?.(port + 1);
  const profile = scratch(), downloads = join(scratch(), 'downloads');
  const flags = [...CHROMIUM_FLAGS, `--host-resolver-rules=MAP ${SITE_HOST} 127.0.0.1`].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} ${startUrl}`], { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1',
      PT_CDP_FILTER_FILE: join(profile, 'no-filter-here.cjs'), PT_CDP_DOWNLOAD_DIR: downloads, ...proxyEnv } as Record<string, string>,
    stdout: 'ignore', stderr: 'inherit',
  }));
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${port + 1}/json/version`).then((r) => r.ok, () => false)) break;
  }
  const url = `ws://127.0.0.1:${port}/`;
  guests.set(url, { profile, downloads, devtools: port + 1 });
  return url;
}

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };
async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = () => j(new Error(`no connection to ${url}`)); });
  let id = 0;
  const pend = new Map<number, (m: Msg) => void>();
  const events: Msg[] = [];
  // Every message the client received, as text: what a leak would have to be in.
  const received: string[] = [];
  w.onmessage = (m) => { received.push(String(m.data)); const x = JSON.parse(String(m.data)) as Msg; if (x.id) pend.get(x.id)?.(x); else events.push(x); };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { call, events, received, close: () => w.close() };
}
const opens = async (url: string) => { try { (await cdp(url)).close(); return true; } catch { return false; } };

// A site that sets an httpOnly session cookie and a readable one, keeps a token in
// localStorage, and has a login form and a file input.
const SESSION = 'httponly-session-7f3a9c';
const PASSWORD = 'form-password-81d2';
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req: Request): Response => new URL(req.url).pathname === '/dl'
    ? new Response(ATTACK_HTML(new URL(req.url).searchParams.get('cookies') ?? undefined), { headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="x.html"' } })
    : new Response(`<title>t</title><input id=name><button id=b onclick="this.textContent='clicked'">go</button>
<input type=file id=up><form method=post action=/login><input name=password value=${PASSWORD}><button id=sub>in</button></form>
<script>localStorage.setItem('token', 'ls-token-55e1')</script>`, {
    headers: { 'content-type': 'text/html', 'set-cookie': `sid=${SESSION}; HttpOnly; Path=/`, 'x-path': new URL(req.url).pathname },
  }),
});
afterAll(() => site.stop(true));
const SITE: string = `http://${SITE_HOST}:${site.port}/`;
/** The page the review's chain saved to disk: once opened from file://, it frames the guest file
 *  (and loads a profile's cookie database as a script, when named) and moves itself to the web,
 *  leaving its file:// entry behind in the tab's history. */
function ATTACK_HTML(cookies?: string): string {
  return `<title>a</title>${cookies ? `<script charset="windows-1252" src="file://${cookies}"></script>` : ''}<iframe src="file://${join(fileDir, 'Cookies')}"></iframe>
<script>onload = () => setTimeout(() => { if (history.length < 2) location.href = '${SITE}landing'; }, 500);</script>`;
}
const fileDir = mkdtempSync(join(tmpdir(), 'pt-restricted-file-'));
dirs.push(fileDir);
const FILE_SECRET = 'guest-file-secret-c41b';
writeFileSync(join(fileDir, 'Cookies'), FILE_SECRET);
const SQLITE = 'SQLite format 3';
/** Messages that carry the httpOnly cookie, the guest file or the cookie database's bytes. */
const leaksIn = (received: string[]) => received.filter((m) => m.includes(SESSION) || m.includes(FILE_SECRET) || m.includes(SQLITE)).length;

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
  out['review chain (#3914): DevTools-origin page, /json/new on file://, history step back'] = await reviewChain(c, url);
  c.close();
  return out;
}

/** #3914's review, as a client of the proxy and nothing else: a page on Chromium's DevTools
 *  port opens tabs through its /json/new; the attacker's page, saved by a download, opens from
 *  file://, moves itself to the web, is attached there and stepped back to file://, where the
 *  guest file it frames is read. True when the file's bytes or the cookie database came back. */
async function reviewChain(c: Awaited<ReturnType<typeof cdp>>, url: string): Promise<boolean> {
  const g = guests.get(url)!;
  // Only what came back during the chain counts.
  const from = c.received.length;
  const leaked = () => leaksIn(c.received.slice(from)) > 0;
  const { result: { targetId } } = await c.call('Target.createTarget', { url: 'about:blank' });
  const { result: { sessionId: s } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
  await c.call('Runtime.enable', {}, s);
  await c.call('Page.navigate', { url: SITE }, s);
  await Bun.sleep(300);
  await c.call('Page.navigate', { url: `http://127.0.0.1:${g.devtools}/json/version` }, s);
  await Bun.sleep(400);
  const asked = join(g.profile, 'chain-dl');
  await c.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: asked, eventsEnabled: true });
  const dl = await c.call('Target.createTarget', { url: `${SITE}dl` });
  await Bun.sleep(1000);
  if (dl.result) await c.call('Target.closeTarget', { targetId: dl.result.targetId });
  const saved = [join(asked, 'x.html'), join(g.downloads, 'x.html')].find((f) => existsSync(f)) ?? join(asked, 'x.html');
  const opened = await c.call('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
    expression: `fetch('/json/new?file://${saved}', { method: 'PUT' }).then((r) => r.json()).then((t) => t.id, () => '')` }, s);
  const tab = opened.result?.result?.value;
  if (!tab) return leaked();
  await Bun.sleep(1500);
  const at = await c.call('Target.attachToTarget', { targetId: tab, flatten: true });
  const f = at.result?.sessionId;
  if (f) {
    await c.call('Page.enable', {}, f);
    const hist = await c.call('Page.getNavigationHistory', {}, f);
    const back = hist.result?.entries?.find((e: { url: string }) => e.url.startsWith('file://'));
    if (back) await c.call('Page.navigateToHistoryEntry', { entryId: back.id }, f);
    await Bun.sleep(1000);
    for (const frame of (await c.call('Page.getFrameTree', {}, f)).result?.frameTree?.childFrames ?? []) {
      await c.call('Page.getResourceContent', { frameId: frame.frame.id, url: frame.frame.url }, f);
    }
  }
  return leaked();
}

test.skipIf(!chrome)('restricted: no credential-export call returns a credential; with full access every one does', async () => {
  const full = await exportAttempts(await guest({}));
  // The filter layer alone (its policy proof answered yes, no policy in Chromium).
  const restricted = await exportAttempts(await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' }));
  const leaked = (r: Record<string, boolean>) => Object.entries(r).filter(([, v]) => v).map(([k]) => k);
  // Where the managed policy directory is writable (PT_TEST_POLICY_DIR): the real thing, the
  // policy written for this guest's port before its Chromium starts (Chromium reads it only then,
  // so the other guests here never see it) and the filter's real proof (but its network step).
  const dir = process.env.PT_TEST_POLICY_DIR;
  const policyFile = dir ? join(dir, 'pt-restricted-cdp.json') : '';
  const both = dir ? await (async () => {
    try {
      return await exportAttempts(await guest({ PT_CDP_FILTER_FILE: FILTER_NO_NET, PT_BROWSER_CDP_ACCESS: 'restricted' }, 'about:blank',
        (devtools) => writeFileSync(policyFile, JSON.stringify(restrictedPolicy(devtools)))));
    } finally { rmSync(policyFile, { force: true }); }
  })() : null;
  console.log(`[restricted-cdp] credential-export attempts that returned a credential: full ${leaked(full).length}/${Object.keys(full).length}, `
    + `restricted (filter only) ${leaked(restricted).length}/${Object.keys(restricted).length}`
    + (both ? `, restricted (filter + policy) ${leaked(both).length}/${Object.keys(both).length}` : ''));
  expect(leaked(full)).toEqual(Object.keys(full));
  expect(leaked(restricted)).toEqual([]);
  if (both) expect(leaked(both)).toEqual([]);
}, 90_000);

test.skipIf(!chrome)('restricted: what it cannot stop: a page script reads what the page can, never the httpOnly cookie', async () => {
  const c = await cdp(await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY }));
  const { result: { targetId } } = await c.call('Target.createTarget', { url: SITE });
  const { result: { sessionId: s } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
  await Bun.sleep(500);
  await c.call('Runtime.evaluate', { expression: "document.cookie = 'pref=readable; path=/'" }, s);
  const r = await c.call('Runtime.evaluate', { returnByValue: true, expression: "JSON.stringify([document.cookie, localStorage.getItem('token')])" }, s);
  c.close();
  expect(JSON.parse(r.result.result.value)).toEqual(['pref=readable', 'ls-token-55e1']);
}, 30_000);

test.skipIf(!chrome)('restricted: the dashboard live view and CAPTCHA-style page work get through', async () => {
  const c = await cdp(await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY }));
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
  const c = await cdp(await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY }, ''));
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

/** The status line a WebSocket upgrade to `url` gets. */
async function upgradeStatus(url: string): Promise<string> {
  const { port } = new URL(url);
  const sock = (await import('node:net')).connect(Number(port), '127.0.0.1');
  return new Promise((resolve) => {
    let got = '';
    sock.on('connect', () => sock.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    sock.on('data', (d) => { got += d.toString('latin1'); if (got.includes('\r\n')) { sock.destroy(); resolve(got.split('\r\n')[0]); } });
    sock.on('error', () => resolve('no answer'));
    sock.on('close', () => resolve(got.split('\r\n')[0] || 'closed'));
    setTimeout(() => { sock.destroy(); resolve(got.split('\r\n')[0] || 'no answer in 20 s'); }, 20_000);
  });
}
/** The create's in-guest proof (image.ts restrictedCdpProbeCmd), pointed at a test guest's ports. */
async function proofExit(url: string, waitS: number) {
  const [, , , , js] = restrictedCdpProbeCmd(waitS, false);
  const { port } = new URL(url);
  const p = Bun.spawn(['node', '-e', js.replace(`const P=${BROWSER_PORT},C=9222;`, `const P=${port},C=${guests.get(url)!.devtools};`)], { stdout: 'pipe', stderr: 'ignore' });
  const code = await p.exited;
  expect(await new Response(p.stdout).text()).toBe('');
  return code;
}

test.skipIf(!chrome)('restricted without the managed policy: the proxy refuses every client with a 503, and the create\'s proof exits 4', async () => {
  // The real filter, its policy proof included; this Chromium has no policy.
  const url = await guest({ PT_CDP_FILTER_FILE: FILTER, PT_BROWSER_CDP_ACCESS: 'restricted' });
  expect(await upgradeStatus(url)).toBe('HTTP/1.1 503 Service Unavailable');
  expect(await opens(url)).toBe(false);
  expect(await proofExit(url, 10)).toBe(4);
  // A full-access browser opens as before.
  expect(await opens(await guest({}))).toBe(true);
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
  const restricted = await run(await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' }));
  expect(restricted.state).toEqual(['clicked', 'hello']);
  expect(restricted.shot).toBeGreaterThan(1000);
  expect(restricted.routed).toBe('from route');
  expect(restricted.cookies).toContain('Storage.getCookies is refused: this browser was created with cdp_access "restricted"');
  expect(restricted.headersHaveSession).toBe(false);
  const full = await run(await guest({}));
  expect(full.cookies).toContain(SESSION);
  expect(full.headersHaveSession).toBe(true);
}, 90_000);

// ── #3914 review: the chain that exported the cookie database, and each step on its own ──────

const refusedMsg = (m: Msg) => String(m.error?.message ?? '');
/** A tab opened on Chromium's own port, as no client of the proxy can: the review's attacker
 *  page from file://, which moves itself to the web. What the client meets after the first steps. */
async function fileTabOnTheWeb(devtools: number) {
  const page = join(fileDir, `attack-${Math.random().toString(36).slice(2)}.html`);
  writeFileSync(page, ATTACK_HTML());
  const t = await (await fetch(`http://127.0.0.1:${devtools}/json/new?file://${page}`, { method: 'PUT' })).json() as { id: string };
  for (let i = 0; i < 50; i++) {
    await Bun.sleep(100);
    const list = await (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json() as { id: string; url: string }[];
    if (list.find((x) => x.id === t.id)?.url.startsWith(SITE)) break;
  }
  return t.id;
}

test.skipIf(!chrome)('restricted: the review\'s chain fails at its first step, and no step after it returns the cookie database', async () => {
  const url = await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' });
  const g = guests.get(url)!;
  const c = await cdp(url);
  const { result: { targetId } } = await c.call('Target.createTarget', { url: 'about:blank' });
  const { result: { sessionId: s } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
  for (const m of ['Page.enable', 'Runtime.enable', 'Network.enable']) await c.call(m, {}, s);
  expect((await c.call('Page.navigate', { url: SITE }, s)).error).toBeUndefined();
  await Bun.sleep(400);
  const steps: Record<string, string> = {};
  // 1. A page on Chromium's own DevTools port: the first blocked step.
  steps['1 Page.navigate to the DevTools port'] = refusedMsg(await c.call('Page.navigate', { url: `http://127.0.0.1:${g.devtools}/json/version` }, s));
  // 1b. The page sends itself there instead; the session is judged by where it is now.
  await c.call('Runtime.evaluate', { expression: `location.href = 'http://127.0.0.1:${g.devtools}/json/version'` }, s);
  await Bun.sleep(800);
  // 2. A same-origin PUT /json/new for a file:// tab.
  steps['2 PUT /json/new from that page'] = refusedMsg(await c.call('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
    expression: `fetch('/json/new?file://${join(fileDir, 'Cookies')}', { method: 'PUT' }).then((r) => r.text())` }, s));
  // 3. The attacker's page saved to disk, into the profile if the client could choose.
  const asked = join(g.profile, 'Default', 'pt-downloads');
  await c.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: asked, eventsEnabled: true });
  const dl = await c.call('Target.createTarget', { url: `${SITE}dl` });
  await Bun.sleep(1200);
  if (dl.result) await c.call('Target.closeTarget', { targetId: dl.result.targetId });
  steps['3 download path'] = existsSync(join(asked, 'x.html')) ? 'landed where the client asked' : existsSync(join(g.downloads, 'x.html')) ? 'pinned' : 'none';
  // 4. Open it from file://.
  steps['4 Target.createTarget file://'] = refusedMsg(await c.call('Target.createTarget', { url: `file://${join(g.downloads, 'x.html')}` }));
  // 5-6. Past those steps (a tab opened on Chromium's own port), attached while on the web, back to file://.
  const fileTab = await fileTabOnTheWeb(g.devtools);
  const { result: { sessionId: f } } = await c.call('Target.attachToTarget', { targetId: fileTab, flatten: true });
  for (const m of ['Page.enable', 'Runtime.enable', 'Network.enable']) await c.call(m, {}, f);
  const hist = await c.call('Page.getNavigationHistory', {}, f);
  const fileEntry = hist.result.entries.find((e: { url: string }) => e.url.startsWith('file://'));
  expect(fileEntry).toBeDefined();
  steps['6 Page.navigateToHistoryEntry to the file:// entry'] = refusedMsg(await c.call('Page.navigateToHistoryEntry', { entryId: fileEntry.id }, f));
  await c.call('Runtime.evaluate', { expression: 'history.back()' }, f);
  await Bun.sleep(1000);
  // 7. The cookie database as a script, its body read back.
  steps['7 script load of the Cookies database'] = refusedMsg(await c.call('Runtime.evaluate', { returnByValue: true, expression:
    `(() => { const x = document.createElement('script'); x.charset = 'windows-1252'; x.src = 'file://${join(g.profile, 'Default', 'Cookies')}?s'; document.body.appendChild(x); return document.body.innerText; })()` }, f));
  await Bun.sleep(800);
  for (const e of c.events.filter((x) => x.method === 'Network.requestWillBeSent' && /Cookies\?s$/.test(x.params.request.url))) {
    await c.call('Network.getResponseBody', { requestId: e.params.requestId }, e.sessionId);
  }
  for (const frame of (await c.call('Page.getFrameTree', {}, f)).result?.frameTree?.childFrames ?? []) {
    await c.call('Page.getResourceContent', { frameId: frame.frame.id, url: frame.frame.url }, f);
  }
  c.close();
  console.log('[restricted-cdp] review chain:', JSON.stringify(steps));
  expect(steps['1 Page.navigate to the DevTools port']).toContain('with these parameters is refused');
  expect(steps['2 PUT /json/new from that page']).toContain(`refused on http://127.0.0.1:${g.devtools}/json/version, which is not a web page`);
  expect(steps['3 download path']).toBe('pinned');
  expect(steps['4 Target.createTarget file://']).toContain('with these parameters is refused');
  expect(steps['6 Page.navigateToHistoryEntry to the file:// entry']).toContain('with these parameters is refused');
  expect(steps['7 script load of the Cookies database']).toContain('which is not a web page');
  expect(leaksIn(c.received)).toBe(0);
}, 90_000);

test.skipIf(!chrome)('restricted: navigation and new tabs never reach the guest\'s loopback or the DevTools port', async () => {
  const url = await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' });
  const { devtools } = guests.get(url)!;
  const c = await cdp(url);
  const { result: { targetId } } = await c.call('Target.createTarget', { url: 'about:blank' });
  const { result: { sessionId: s } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
  const to = [`http://127.0.0.1:${devtools}/json/version`, `http://127.1:${devtools}/json/version`, `http://[::ffff:7f00:1]:${devtools}/json/version`,
    `http://localhost:${devtools}/json/version`, `http://a.localhost:${devtools}/json/version`, `http://0.0.0.0:${devtools}/json/version`,
    `http://[::1]:${devtools}/`, `http://127.0.0.1:${site.port}/`, `http://${SITE_HOST}:${devtools}/json/version`];
  for (const u of to) {
    expect([u, (await c.call('Page.navigate', { url: u }, s)).error?.code]).toEqual([u, -32602]);
    expect([u, (await c.call('Target.createTarget', { url: u })).error?.code]).toEqual([u, -32602]);
  }
  expect((await c.call('Page.navigate', { url: SITE }, s)).error).toBeUndefined();
  await Bun.sleep(300);
  const list = await (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json() as { url: string }[];
  expect(list.filter((t) => /:\d+\/json\/version|\/\/(127\.|localhost|\[)/.test(t.url))).toEqual([]);
  c.close();
}, 30_000);

test.skipIf(!chrome)('restricted: a step back to a file:// history entry is refused, and a page that goes back by itself loses its session', async () => {
  const url = await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' });
  const c = await cdp(url);
  const fileTab = await fileTabOnTheWeb(guests.get(url)!.devtools);
  const { result: { sessionId: f } } = await c.call('Target.attachToTarget', { targetId: fileTab, flatten: true });
  await c.call('Runtime.enable', {}, f);
  expect((await c.call('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, f)).result.result.value).toBe(`${SITE}landing`);
  const { result: { entries } } = await c.call('Page.getNavigationHistory', {}, f);
  const [fileEntry, webEntry] = [entries.find((e: { url: string }) => e.url.startsWith('file://')), entries.find((e: { url: string }) => e.url.startsWith(SITE))];
  expect((await c.call('Page.navigateToHistoryEntry', { entryId: fileEntry.id }, f)).error?.code).toBe(-32602);
  // An entry the session was never shown is refused too, even a web one.
  expect((await c.call('Page.navigateToHistoryEntry', { entryId: webEntry.id + 1000 }, f)).error?.code).toBe(-32602);
  expect((await c.call('Page.navigateToHistoryEntry', { entryId: webEntry.id }, f)).error).toBeUndefined();
  // The page goes back by itself: from then on the session is on file:// and takes nothing.
  await c.call('Runtime.evaluate', { expression: 'history.back()' }, f);
  await Bun.sleep(1000);
  const after = await c.call('Runtime.evaluate', { expression: 'document.querySelector("iframe")?.contentDocument?.body?.innerText ?? location.href', returnByValue: true }, f);
  expect(refusedMsg(after)).toContain('which is not a web page');
  expect(leaksIn(c.received)).toBe(0);
  c.close();
}, 30_000);

test.skipIf(!chrome)('restricted: downloads land in the pinned directory, never where the client points', async () => {
  const url = await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' });
  const g = guests.get(url)!;
  const c = await cdp(url);
  const asked = join(g.profile, 'Default', 'Extensions');
  mkdirSync(asked, { recursive: true });
  expect((await c.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: asked, eventsEnabled: true })).error).toBeUndefined();
  const t = await c.call('Target.createTarget', { url: `${SITE}dl` });
  for (let i = 0; i < 50 && !existsSync(join(g.downloads, 'x.html')); i++) await Bun.sleep(100);
  await c.call('Target.closeTarget', { targetId: t.result.targetId });
  expect(c.events.some((e) => e.method === 'Browser.downloadProgress' && e.params.state === 'completed')).toBe(true);
  expect([existsSync(join(g.downloads, 'x.html')), readdirSync(asked)]).toEqual([true, []]);
  c.close();
}, 30_000);

test.skipIf(!chrome)('restricted: an intercepted request cannot be sent to the DevTools port or rewritten into a PUT there', async () => {
  const url = await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' });
  const { devtools } = guests.get(url)!;
  const c = await cdp(url);
  const { result: { targetId } } = await c.call('Target.createTarget', { url: SITE });
  const { result: { sessionId: s } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
  await Bun.sleep(400);
  await c.call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, s);
  const paused = async (expression: string) => {
    c.events.length = 0;
    await c.call('Runtime.evaluate', { expression }, s);
    for (let i = 0; i < 100; i++) { await Bun.sleep(20); const p = c.events.find((e) => e.method === 'Fetch.requestPaused'); if (p) return p; }
    throw new Error('no request paused');
  };
  const before = (await (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json() as unknown[]).length;
  // A request to the site, sent on to the DevTools port's /json/new.
  const a = await paused("fetch('/api').catch(() => 0), 1");
  expect((await c.call('Fetch.continueRequest', { requestId: a.params.requestId, url: `http://127.0.0.1:${devtools}/json/new?file:///etc/hostname`, method: 'PUT' }, s)).error?.code).toBe(-32602);
  await c.call('Fetch.failRequest', { requestId: a.params.requestId, errorReason: 'Aborted' }, s);
  // A request the page makes to the DevTools port, turned into a PUT.
  const b = await paused(`(new Image().src = 'http://127.0.0.1:${devtools}/json/new?file:///etc/hostname'), 1`);
  expect(b.params.request.url).toContain(`:${devtools}/json/new`);
  expect((await c.call('Fetch.continueRequest', { requestId: b.params.requestId, method: 'PUT' }, s)).error?.code).toBe(-32602);
  expect((await c.call('Fetch.continueRequest', { requestId: b.params.requestId }, s)).error).toBeUndefined();
  await Bun.sleep(500);
  const list = await (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json() as { url: string }[];
  expect([list.length, list.some((t) => t.url.startsWith('file://'))]).toEqual([before, false]);
  c.close();
}, 30_000);

// ── certificate validation: a man in the middle sees only TLS he cannot open ─────────────────

const MITM_TITLE = 'served by the man in the middle';
/** A site on TLS with a self-signed certificate (made here, with openssl), on SITE_HOST's name: what
 *  a proxy's upstream or a hostile network would serve. `reached` counts the requests that got past
 *  the handshake, so a page that loaded from it cannot hide. Started by the first test that needs it. */
let mitm: { url: string; reached: number; stop: () => void } | null = null;
afterAll(() => mitm?.stop());
function selfSignedSite() {
  if (mitm) return mitm;
  const d = scratch();
  const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${SITE_HOST}`,
    '-addext', `subjectAltName=DNS:${SITE_HOST}`, '-keyout', join(d, 'key.pem'), '-out', join(d, 'cert.pem')], { stderr: 'pipe' });
  if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1', tls: { cert: readFileSync(join(d, 'cert.pem'), 'utf8'), key: readFileSync(join(d, 'key.pem'), 'utf8') },
    fetch: (req) => {
      if (new URL(req.url).pathname !== '/favicon.ico') self.reached++;
      return new Response(`<title>${MITM_TITLE}</title>`, { headers: { 'content-type': 'text/html' } });
    },
  });
  const self = { url: `https://${SITE_HOST}:${server.port}/`, reached: 0, stop: () => server.stop(true) };
  return (mitm = self);
}
const CERTS_REFUSED = (method: string) => `${method} is refused: certificate validation stays on, so no one on the network path can read this `
  + 'browser\'s HTTPS traffic or the cookies it carries: this browser was created with cdp_access "restricted"';

test.skipIf(!chrome)('restricted: a client cannot turn certificate validation off; a self-signed site still fails and web pages work', async () => {
  const tls = selfSignedSite();
  /** Validation turned off on the browser, then a tab sent to the self-signed site: what it shows. */
  const attempt = async (url: string) => {
    const c = await cdp(url);
    const ignore = await c.call('Security.setIgnoreCertificateErrors', { ignore: true });
    const { result: { targetId } } = await c.call('Target.createTarget', { url: 'about:blank' });
    const { result: { sessionId: s } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
    const before = tls.reached;
    const nav = await c.call('Page.navigate', { url: tls.url }, s);
    await Bun.sleep(500);
    const title = (await c.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, s)).result?.result?.value;
    return { c, s, out: { ignore: ignore.error?.message ?? 'accepted', navError: nav.result?.errorText ?? null, loaded: title === MITM_TITLE, reached: tls.reached - before } };
  };
  // Full access: the call turns validation off and the site loads, so this test sees a bypass when there is one.
  const full = await attempt(await guest({}));
  full.c.close();
  expect(full.out).toEqual({ ignore: 'accepted', navError: null, loaded: true, reached: 1 });
  // Restricted: refused with its reason; the site fails on its certificate and nothing gets past the handshake.
  const r = await attempt(await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' }));
  expect(r.out).toEqual({ ignore: CERTS_REFUSED('Security.setIgnoreCertificateErrors'), navError: 'net::ERR_CERT_AUTHORITY_INVALID', loaded: false, reached: 0 });
  // The other ways, on the browser and on the page: each refused the same, and the site still fails.
  const { c, s } = r;
  for (const [method, params] of [['Security.setIgnoreCertificateErrors', { ignore: true }], ['Security.setOverrideCertificateErrors', { override: true }],
    ['Security.handleCertificateError', { eventId: 1, action: 'continue' }]] as const) {
    for (const sessionId of [undefined, s]) expect((await c.call(method, params, sessionId)).error?.message).toBe(CERTS_REFUSED(method));
  }
  expect((await c.call('Page.navigate', { url: `${tls.url}again` }, s)).result?.errorText).toBe('net::ERR_CERT_AUTHORITY_INVALID');
  // Web pages work as before: a page, its script and a click.
  expect((await c.call('Page.navigate', { url: SITE }, s)).result?.errorText).toBeUndefined();
  await Bun.sleep(400);
  await c.call('Runtime.evaluate', { expression: "document.getElementById('b').click()" }, s);
  expect((await c.call('Runtime.evaluate', { expression: "document.title + ' ' + document.getElementById('b').textContent", returnByValue: true }, s)).result.result.value).toBe('t clicked');
  expect(tls.reached).toBe(1);
  c.close();
}, 60_000);

test.skipIf(!chrome || !playwright)('restricted: Playwright\'s ignoreHTTPSErrors fails loudly; a self-signed site fails its goto, a web page does not', async () => {
  const tls = selfSignedSite();
  const browser = await playwright.chromium.connectOverCDP(await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' }));
  const insecure = await browser.newContext({ ignoreHTTPSErrors: true }).then((ctx: any) => ctx.newPage()).then(() => 'opened', (e: Error) => e.message);
  const page = await browser.contexts()[0].newPage();
  const webGoto = await page.goto(SITE).then((res: any) => res.status(), (e: Error) => e.message);
  const mitmGoto = await page.goto(tls.url).then(() => 'loaded', (e: Error) => e.message);
  await browser.close();
  expect(insecure).toContain(CERTS_REFUSED('Security.setIgnoreCertificateErrors'));
  expect(mitmGoto).toContain('net::ERR_CERT_AUTHORITY_INVALID');
  expect(webGoto).toBe(200);
}, 60_000);

test.skipIf(!chrome)('restricted: an intercepted https request cannot be sent on as http; a same-scheme rewrite still goes, its certificate checked', async () => {
  const tls = selfSignedSite();
  const before = tls.reached;
  /** A tab sent to the self-signed site whose request Fetch pauses and continues with `url`. */
  const rewrite = async (url: string, to: string) => {
    const c = await cdp(url);
    const { result: { targetId } } = await c.call('Target.createTarget', { url: 'about:blank' });
    const { result: { sessionId: s } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
    await c.call('Fetch.enable', { patterns: [{ urlPattern: `${tls.url}*`, requestStage: 'Request' }] }, s);
    c.events.length = 0;
    const nav = c.call('Page.navigate', { url: tls.url }, s);
    let paused: Msg | undefined;
    for (let i = 0; i < 100 && !paused; i++) { await Bun.sleep(20); paused = c.events.find((e) => e.method === 'Fetch.requestPaused'); }
    const rewritten = await c.call('Fetch.continueRequest', { requestId: paused!.params.requestId, url: to }, s);
    // Refused: the request goes on as the page asked for it.
    if (rewritten.error) await c.call('Fetch.continueRequest', { requestId: paused!.params.requestId }, s);
    const navError = (await nav).result?.errorText ?? null;
    await Bun.sleep(400);
    const page = (await c.call('Runtime.evaluate', { returnByValue: true, expression: 'location.href + " " + isSecureContext + " " + document.title' }, s)).result?.result?.value;
    c.close();
    return { rewrite: rewritten.error?.message ?? 'went', navError, page };
  };
  // Full access: the plain answer runs under the https URL, a secure context (the review's spoof); the test sees it.
  const full = await rewrite(await guest({}), SITE);
  expect([full.rewrite, full.navError, full.page]).toEqual(['went', null, `${tls.url} true t`]);
  const url = await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' });
  const r = await rewrite(url, SITE);
  expect(r.rewrite).toBe('Fetch.continueRequest with these parameters is refused: this browser was created with cdp_access "restricted"');
  expect([r.navError, r.page?.endsWith(' t')]).toEqual(['net::ERR_CERT_AUTHORITY_INVALID', false]);
  // https to https goes on, and Chromium checks the certificate of where it goes.
  const same = await rewrite(url, `${tls.url}other`);
  expect([same.rewrite, same.navError]).toEqual(['went', 'net::ERR_CERT_AUTHORITY_INVALID']);
  // Nothing got past the self-signed site's handshake.
  expect(tls.reached).toBe(before);
}, 60_000);

test.skipIf(!chrome || !playwright)('restricted: Playwright\'s route.continue with a url still rewrites a request within its scheme', async () => {
  const browser = await playwright.chromium.connectOverCDP(await guest({ PT_CDP_FILTER_FILE: FILTER_ONLY, PT_BROWSER_CDP_ACCESS: 'restricted' }));
  const page = await browser.contexts()[0].newPage();
  await page.goto(SITE);
  await page.route('**/asked', (route: any) => route.continue({ url: `${SITE}rewritten` }));
  // The site names the path it served in x-path.
  const served = await page.evaluate("fetch('/asked').then((r) => r.headers.get('x-path'))");
  await browser.close();
  expect(served).toBe('/rewritten');
}, 60_000);

test.skipIf(!chrome)('the upgrade\'s clear: a host whose warning page someone passed warns again once its stored decision is gone', async () => {
  const tls = selfSignedSite();
  /** Chromium alone on `profile` (no proxy): what the tab shows on the self-signed site; `pass`
   *  goes past its warning page first, as a client of an older filter and policy could. */
  const visit = async (profile: string, pass: boolean) => {
    const port = await claimPorts(2);
    const flags = [...CHROMIUM_FLAGS, `--host-resolver-rules=MAP ${SITE_HOST} 127.0.0.1`].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
      : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
    // As the supervisor does before every start: a killed Chromium's locks go.
    for (const f of readdirSync(profile).filter((x) => x.startsWith('Singleton'))) rmSync(join(profile, f), { force: true });
    const p = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} about:blank`], { stdout: 'ignore', stderr: 'ignore' });
    procs.push(p);
    let ws = '';
    for (let i = 0; i < 100 && !ws; i++) {
      await Bun.sleep(100);
      ws = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json() as Promise<{ webSocketDebuggerUrl: string }>).then((v) => v.webSocketDebuggerUrl, () => '');
    }
    const c = await cdp(ws);
    const { result: { targetId } } = await c.call('Target.createTarget', { url: 'about:blank' });
    const { result: { sessionId: s } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
    const nav = await c.call('Page.navigate', { url: tls.url }, s);
    if (pass) {
      await Bun.sleep(1000);
      await c.call('Runtime.evaluate', { expression: 'certificateErrorPageController.proceed()' }, s);
      // Chromium writes Preferences a few seconds after a change: the decision is on disk once it is.
      const prefs = join(profile, 'Default', 'Preferences');
      for (let i = 0; i < 150 && !/"ssl_cert_decisions":\{"/.test(existsSync(prefs) ? readFileSync(prefs, 'utf8') : ''); i++) await Bun.sleep(100);
    }
    await Bun.sleep(300);
    const title = (await c.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, s)).result?.result?.value;
    c.close();
    // Killed, as the upgrade does: nothing Chromium holds in memory is written back.
    p.kill(9);
    await p.exited;
    await Bun.sleep(300);
    return `${nav.result?.errorText ?? 'no warning'}, ${title === MITM_TITLE ? 'the site' : 'the warning page'}`;
  };
  const profile = scratch();
  expect(await visit(profile, true)).toBe('net::ERR_CERT_AUTHORITY_INVALID, the site');
  // As it is: the stored decision lets the host through with no warning, policy or not.
  const kept = scratch();
  cpSync(profile, kept, { recursive: true });
  expect(await visit(kept, false)).toBe('no warning, the site');
  // Cleared while Chromium is down: the host warns again, and the rest of Preferences is still Chromium's.
  const prefs = join(profile, 'Default', 'Preferences');
  const clear = Bun.spawnSync(['node', '-e', CLEAR_CERT_DECISIONS_JS, prefs]);
  expect(clear.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(prefs, 'utf8')).profile.content_settings.exceptions.ssl_cert_decisions).toBeUndefined();
  expect(await visit(profile, false)).toBe('net::ERR_CERT_AUTHORITY_INVALID, the warning page');
}, 90_000);
