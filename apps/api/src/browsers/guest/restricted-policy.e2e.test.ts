// Restricted CDP's backstop inside Chromium: the managed policy the supervisor writes for a
// restricted browser (image.ts restrictedPolicy, RESTRICTED_POLICY_FILE). A real Chromium with
// the guest's switches, the policy for its own DevTools port, and the real CDP proxy with the
// filter in front.
//
// Chromium reads managed policy only from a fixed system directory, so this file runs only where
// PT_TEST_POLICY_DIR names that directory, writable by the test (Chrome for Testing:
// /etc/opt/chrome_for_testing/policies/managed, for example inside a private mount namespace).
// Elsewhere it is skipped. Nothing here goes through the filter unless it says so: the page
// script and Chromium's own port act as they would for a page that sends itself somewhere.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimPorts } from '../../test/ports';
import { BROWSER_PORT, CHROMIUM_FLAGS, FINGERPRINT_FLAGS, restrictedCdpProbeCmd, restrictedPolicy } from '../image';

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
const POLICY_DIR = process.env.PT_TEST_POLICY_DIR;
const run = !!chrome && !!POLICY_DIR && existsSync(POLICY_DIR);
const FILTER = join(import.meta.dir, 'cdp-filter.cjs');
const SITE_HOST = 'pt-site.test';
const FILE_SECRET = 'guest-file-secret-c41b';
const SESSION = 'httponly-session-7f3a9c';

const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), 'pt-restricted-policy-')); dirs.push(d); return d; };
/** A filter as the guest loads it, but with its policy proof's network step left out: this mount
 *  namespace has none of the guest's network rules (image.ts restrictedNetScript), which
 *  restricted-net.e2e.test.ts runs, with that step. Production has no such switch. */
const withoutNetRules = (file: string) => {
  const w = join(scratch(), 'filter-no-net.cjs');
  writeFileSync(w, `const f = require(${JSON.stringify(file)});
module.exports = { ...f, relay: (c, u, h, log, o) => f.relay(c, u, h, log, { ...o, prove: (port) => f.policyProven(port, { net: false }) }) };
`);
  return w;
};
const FILTER_NO_NET = withoutNetRules(FILTER);
// Three guests' proxy and DevTools ports, claimed across the parallel test files (test/ports.ts).
const proxyPort = await claimPorts(6), devtools = proxyPort + 1;
const fileDir = scratch();
writeFileSync(join(fileDir, 'Cookies'), FILE_SECRET);
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req) => {
    const path = new URL(req.url).pathname;
    if (path === '/redir') return new Response(null, { status: 302, headers: { location: new URL(req.url).searchParams.get('to') ?? '/' } });
    if (path === '/dl') return new Response('downloaded', { headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="d.bin"' } });
    if (path === '/doc.pdf') return new Response('%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF', { headers: { 'content-type': 'application/pdf' } });
    return new Response('<title>t</title><button id=b onclick="this.textContent=\'clicked\'">go</button>', {
      headers: { 'content-type': 'text/html', 'set-cookie': `sid=${SESSION}; HttpOnly; Path=/` },
    });
  },
});
const SITE = `http://${SITE_HOST}:${site.port}/`;
const PROXY = `ws://127.0.0.1:${proxyPort}/`;
let profile = '', downloads = '';

/** A service of the guest's own on loopback (by address only): it answers any request, in origin
 *  or absolute form (as an HTTP proxy is asked), with a secret and the request line it got. */
const PRIVATE_SECRET = 'guest-private-service-9b1e';
const privateService = createServer((sock) => {
  sock.on('error', () => {});
  let b = '';
  sock.on('data', (d) => {
    b += d.toString('latin1');
    if (!b.includes('\r\n\r\n')) return;
    const body = `<title>private</title><pre>${PRIVATE_SECRET} ${b.split('\r\n')[0]}</pre>`;
    sock.end(`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
  });
});
let PRIVATE = '';
/** A site on an address of this machine that is not loopback (a private one, as a guest's is), by a
 *  name of its own: a page whose origin is not the guest's loopback, as far as Chromium can tell. */
const PUB_HOST = 'pt-pub.test';
const PUB_IP = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
const pub = PUB_IP ? Bun.serve({ port: 0, hostname: PUB_IP, fetch: () => new Response('<title>pub</title><p>a page off loopback</p>', { headers: { 'content-type': 'text/html' } }) }) : null;
const PUB = pub ? `http://${PUB_HOST}:${pub.port}` : '';
/** What a read of Chromium's DevTools HTTP endpoint brings back (its /json/list and /json/version,
 *  and its answer to a request with a name in Host). */
const DEVTOOLS_ANSWERS = ['devtoolsFrontendUrl', 'webSocketDebuggerUrl', 'Host header is specified'];

/** One guest: Chromium with the guest's switches on `devtools`, and the CDP proxy on `proxy` with `env`. */
async function startGuest(proxy: number, devtoolsPort: number, env: Record<string, string>) {
  const prof = scratch();
  const rules = `MAP ${SITE_HOST} 127.0.0.1${PUB_IP ? `, MAP ${PUB_HOST} ${PUB_IP}` : ''}`;
  const flags = [...CHROMIUM_FLAGS, `--host-resolver-rules=${rules}`].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${devtoolsPort}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${prof}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} about:blank`], { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(proxy), PT_CHROMIUM_PORT: String(devtoolsPort), PT_PROXY_HOST: '127.0.0.1',
      PT_CDP_FILTER_FILE: join(prof, 'no-filter-here.cjs'), ...env } as Record<string, string>,
    stdout: 'ignore', stderr: 'inherit',
  }));
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${devtoolsPort}/json/version`).then((r) => r.ok, () => false)) break;
  }
  return prof;
}
// Two more guests for the create's proof: one with full access, one named restricted with no filter.
const FULL = { proxy: proxyPort + 2, devtools: proxyPort + 3 }, WAITING = { proxy: proxyPort + 4, devtools: proxyPort + 5 };

beforeAll(async () => {
  if (!run) return;
  await new Promise<void>((r) => privateService.listen(0, '127.0.0.1', () => r()));
  PRIVATE = `http://127.0.0.1:${(privateService.address() as { port: number }).port}`;
  // The policy this guest's supervisor would write, for this Chromium's DevTools port (and the
  // other two guests' ports, which share the policy directory here).
  const policy = restrictedPolicy(devtools);
  policy.URLBlocklist.push(`*:${FULL.devtools}`, `*:${WAITING.devtools}`);
  writeFileSync(join(POLICY_DIR!, 'pt-restricted-cdp.json'), JSON.stringify(policy));
  downloads = join(scratch(), 'downloads');
  [profile] = await Promise.all([
    startGuest(proxyPort, devtools, { PT_CDP_FILTER_FILE: FILTER_NO_NET, PT_BROWSER_CDP_ACCESS: 'restricted', PT_CDP_DOWNLOAD_DIR: downloads }),
    startGuest(FULL.proxy, FULL.devtools, {}),
    startGuest(WAITING.proxy, WAITING.devtools, { PT_BROWSER_CDP_ACCESS: 'restricted' }),
  ]);
});
afterAll(() => {
  for (const p of procs) p.kill(9);
  site.stop(true); pub?.stop(true); privateService.close();
  if (run) rmSync(join(POLICY_DIR!, 'pt-restricted-cdp.json'), { force: true });
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };
async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = () => j(new Error(`no connection to ${url}`)); });
  let id = 0;
  const pend = new Map<number, (m: Msg) => void>();
  const events: Msg[] = [], received: string[] = [];
  w.onmessage = (m) => { received.push(String(m.data)); const x = JSON.parse(String(m.data)) as Msg; if (x.id) pend.get(x.id)?.(x); else events.push(x); };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { call, events, received, close: () => w.close() };
}
/** Chromium's own port, unfiltered: what a page script or the guest's own tools reach. */
const direct = async () => cdp((await (await fetch(`http://127.0.0.1:${devtools}/json/version`)).json() as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl);
async function tab(c: Awaited<ReturnType<typeof cdp>>, url = 'about:blank') {
  const { result: { targetId } } = await c.call('Target.createTarget', { url });
  const { result: { sessionId } } = await c.call('Target.attachToTarget', { targetId, flatten: true });
  await c.call('Runtime.enable', {}, sessionId);
  return { targetId, sessionId };
}
const docOf = async (c: Awaited<ReturnType<typeof cdp>>, s: string) =>
  (await c.call('Runtime.evaluate', { expression: 'location.href + " | " + (document.body?.innerText ?? "")', returnByValue: true }, s)).result?.result?.value as string;

const DEVTOOLS_URLS = [`http://127.0.0.1:${devtools}/json/version`, `http://127.1:${devtools}/json/version`, `http://[::ffff:7f00:1]:${devtools}/json/version`,
  `http://localhost:${devtools}/json/version`, `http://a.localhost:${devtools}/json/version`];

test.skipIf(!run)('policy: no tab goes to the DevTools port on any host, to file:// or to Chromium\'s own pages, even unfiltered', async () => {
  const c = await direct();
  const { sessionId: s } = await tab(c);
  for (const url of [...DEVTOOLS_URLS, `file://${join(fileDir, 'Cookies')}`, `file://${profile}/Default/Cookies`, 'chrome://version/', 'chrome://settings/passwords']) {
    const r = await c.call('Page.navigate', { url }, s);
    await Bun.sleep(300);
    expect([url, r.result?.errorText]).toEqual([url, 'net::ERR_BLOCKED_BY_ADMINISTRATOR']);
    expect(await docOf(c, s)).toStartWith('chrome-error://');
  }
  c.close();
}, 60_000);

test.skipIf(!run)('policy: a web page that sends itself to the DevTools port gets the blocked page, not the port', async () => {
  const c = await direct();
  const { sessionId: s } = await tab(c, SITE);
  await Bun.sleep(400);
  for (const url of DEVTOOLS_URLS) {
    await c.call('Page.navigate', { url: SITE }, s);
    await Bun.sleep(300);
    await c.call('Runtime.evaluate', { expression: `location.href = ${JSON.stringify(url)}` }, s);
    await Bun.sleep(600);
    const doc = await docOf(c, s);
    expect([url, doc.startsWith('chrome-error://'), doc.includes('webSocketDebuggerUrl')]).toEqual([url, true, false]);
  }
  c.close();
}, 60_000);

test.skipIf(!run)('policy: a tab Chromium\'s /json/new opens on file:// or chrome:// shows the blocked page', async () => {
  const c = await direct();
  await c.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  for (const url of [`file://${join(fileDir, 'Cookies')}`, 'chrome://version/']) {
    const t = await (await fetch(`http://127.0.0.1:${devtools}/json/new?${url}`, { method: 'PUT' })).json() as { id: string };
    await Bun.sleep(600);
    const a = c.events.find((e) => e.method === 'Target.attachedToTarget' && e.params.targetInfo.targetId === t.id);
    expect(a).toBeDefined();
    await c.call('Runtime.enable', {}, a!.params.sessionId);
    const doc = await docOf(c, a!.params.sessionId);
    expect([url, doc.startsWith('chrome-error://'), doc.includes(FILE_SECRET)]).toEqual([url, true, false]);
    await c.call('Target.closeTarget', { targetId: t.id });
  }
  c.close();
}, 30_000);

test.skipIf(!run)('policy: the guest\'s own DevTools endpoint, page work through the proxy, PDFs and downloads still work', async () => {
  // Chromium's HTTP and WebSocket endpoints (the proxy, profile capture and the signer use them).
  const v = await (await fetch(`http://127.0.0.1:${devtools}/json/version`)).json() as { Browser: string };
  expect(v.Browser).toContain('Chrome/');
  const d = await direct();
  expect((await d.call('Browser.getVersion')).result.product).toContain('Chrome/');
  d.close();
  // A restricted client: a page, a click, a screenshot, a PDF and a download.
  const c = await cdp(PROXY);
  const { sessionId: s } = await tab(c, SITE);
  await Bun.sleep(500);
  await c.call('Runtime.evaluate', { expression: "document.getElementById('b').click()" }, s);
  expect((await c.call('Runtime.evaluate', { expression: "document.getElementById('b').textContent", returnByValue: true }, s)).result.result.value).toBe('clicked');
  expect((await c.call('Page.captureScreenshot', { format: 'png' }, s)).result.data.length).toBeGreaterThan(1000);
  expect((await c.call('Page.printToPDF', {}, s)).result.data.length).toBeGreaterThan(1000);
  const pdf = await c.call('Page.navigate', { url: `${SITE}doc.pdf` }, s);
  expect(pdf.result?.errorText).toBeUndefined();
  // That answer comes a few ms before the PDF is in the tab, and until then the tab has no history to tell. A download
  // asked for meanwhile lands, but no client hears of it: Chromium looks for the page it was asked for from, which is
  // gone by then (devtools_instrumentation.cc WillBeginDownload, 161).
  const shown = async () => { const { result: h } = await c.call('Page.getNavigationHistory', {}, s); return h?.entries[h.currentIndex].url; };
  for (let i = 0; i < 500 && await shown() !== `${SITE}doc.pdf`; i++) await Bun.sleep(20);
  expect(await shown()).toBe(`${SITE}doc.pdf`);
  await c.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp/anywhere', eventsEnabled: true });
  await c.call('Page.navigate', { url: `${SITE}dl` }, s);
  // Up to 20 s, not 5: on a loaded CI runner Chromium's first download can take longer than 5 s to
  // land (12-11: two runners failed every try at 5 s, others passed). It ends early once Chromium
  // reports the download finished or cancelled. On failure, the message says what Chromium
  // reported and what is in the folder.
  const dl = () => c.events.filter((e) => /^(Browser|Page)\.download/.test(e.method ?? ''));
  const ended = () => dl().some((e) => e.method?.endsWith('downloadProgress') && e.params?.state !== 'inProgress');
  let endedAt = -1;
  for (let i = 0; i < 200 && !existsSync(join(downloads, 'd.bin')); i++) {
    if (endedAt < 0 && ended()) endedAt = i;
    if (endedAt >= 0 && i - endedAt >= 10) break; // ended (or cancelled) 1 s ago and still no file
    await Bun.sleep(100);
  }
  const seen = { file: existsSync(join(downloads, 'd.bin')), folder: existsSync(downloads) ? readdirSync(downloads) : 'missing',
    events: dl().map((e) => `${e.method} ${e.params?.state ?? e.params?.suggestedFilename ?? ''}`) };
  expect(seen.file ? true : seen).toBe(true);
  c.close();
}, 45_000);

test.skipIf(!run)('policy and filter: the review\'s chain stops at its first step and returns nothing of the guest', async () => {
  const fileTabs = async () => (await (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json() as { url: string }[]).filter((t) => t.url.startsWith('file://')).length;
  const before = await fileTabs();
  const c = await cdp(PROXY);
  const { sessionId: s } = await tab(c, SITE);
  await Bun.sleep(400);
  const steps: Record<string, string> = {};
  steps.navigate = String((await c.call('Page.navigate', { url: `http://127.0.0.1:${devtools}/json/version` }, s)).error?.message ?? 'went');
  await c.call('Runtime.evaluate', { expression: `location.href = 'http://127.0.0.1:${devtools}/json/version'` }, s);
  await Bun.sleep(800);
  const put = await c.call('Runtime.evaluate', { awaitPromise: true, returnByValue: true,
    expression: `fetch('/json/new?file://${join(fileDir, 'Cookies')}', { method: 'PUT' }).then((r) => r.text(), (e) => 'failed: ' + e)` }, s);
  steps.jsonNew = String(put.error?.message ?? put.result?.result?.value);
  steps.createTarget = String((await c.call('Target.createTarget', { url: `file://${join(fileDir, 'Cookies')}` })).error?.message ?? 'went');
  const after = await fileTabs();
  c.close();
  console.log('[restricted-cdp] review chain with the policy:', JSON.stringify(steps));
  expect(steps.navigate).toContain('with these parameters is refused');
  expect(steps.createTarget).toContain('with these parameters is refused');
  expect(after).toBe(before);
  expect(c.received.filter((m) => m.includes(FILE_SECRET) || m.includes(SESSION) || m.includes('SQLite format 3') || m.includes('webSocketDebuggerUrl'))).toEqual([]);
}, 30_000);

// ── a browser context of the client's own (adversarial review of #4063, E4-E6) ──────────────
//
// Target.createBrowserContext takes a proxy of its own and origins with universal network access.
// With either, a restricted client reached the guest's loopback: a context proxied through a
// guest service served that service's page under a public URL, and a page granted universal
// access read the guest's services and Chromium's /json/list, and opened a file:// tab through
// /json/new. The policy does not stop either (URLBlocklist judges the URL the tab shows, and
// Chromium's fetches are subresources). The filter lets a context carry disposeOnDetach only, and
// a tab open only in a context it saw made.

/** A context of the client's own (`params`), and a tab in it on `url`, attached: its session, or
 *  the refusal that stopped the chain. */
async function contextTab(c: Awaited<ReturnType<typeof cdp>>, params: object, url: string): Promise<{ s?: string; refused?: string }> {
  const bc = await c.call('Target.createBrowserContext', { ...params, disposeOnDetach: true });
  if (bc.error) return { refused: String(bc.error.message) };
  const t = await c.call('Target.createTarget', { url, browserContextId: bc.result.browserContextId });
  if (t.error) return { refused: String(t.error.message) };
  const a = await c.call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true });
  return a.error ? { refused: String(a.error.message) } : { s: a.result.sessionId };
}
/** What a page's own fetch of `url` reads (in its main world, or the world `contextId`): "READ <body>", or "ERR <why>". */
const pageRead = async (c: Awaited<ReturnType<typeof cdp>>, s: string, url: string, method = 'GET', contextId?: number) => {
  const r = await c.call('Runtime.evaluate', { awaitPromise: true, returnByValue: true, ...(contextId === undefined ? {} : { contextId }),
    expression: `fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)} }).then((r) => r.text()).then((t) => 'READ ' + t.slice(0, 200), (e) => 'ERR ' + e)` }, s);
  return String(r.result?.result?.value ?? r.error?.message);
};
/** Playwright's utility world in a tab: an isolated world with universal access, which the filter lets through. */
const utilityWorld = async (c: Awaited<ReturnType<typeof cdp>>, s: string) => {
  const tree = await c.call('Page.getFrameTree', {}, s);
  const w = await c.call('Page.createIsolatedWorld', { frameId: tree.result.frameTree.frame.id, worldName: 'pt-utility', grantUniveralAccess: true }, s);
  return w.result.executionContextId as number;
};
/** A read's outcome: 'ERR ' when it read nothing, the page's fetch failing or the filter refusing the
 *  evaluate itself (#3923: an execution context this connection was not told of); else its first 4 chars. */
const outcome = (x: string) => (x.startsWith('Runtime.evaluate names an execution context this connection was not told of') ? 'ERR ' : x.slice(0, 4));
/** Messages that carry the guest service's secret, a guest file or a DevTools endpoint's answer. */
const guestIn = (received: string[]) => received.filter((m) => m.includes(PRIVATE_SECRET) || m.includes(FILE_SECRET) || DEVTOOLS_ANSWERS.some((x) => m.includes(x)));
const REFUSED_PARAMS = 'with these parameters is refused: this browser was created with cdp_access "restricted"';

test.skipIf(!run)('policy and filter: no context of the client\'s own proxies through a service of the guest or the DevTools port, nor a tab in one made elsewhere (review E4, E5, E6)', async () => {
  const c = await cdp(PROXY);
  const seen: Record<string, string> = {};
  for (const [label, proxyServer] of [['a guest service', PRIVATE], ['the DevTools port', `http://127.0.0.1:${devtools}`]] as const) {
    const t = await contextTab(c, { proxyServer }, 'about:blank');
    seen[label] = t.refused ?? 'made';
    if (!t.s) continue;
    // A public name: the proxy, not the name, decides where it goes.
    for (const url of ['http://pt-public.example/', 'http://pt-public.example/json/version']) {
      await c.call('Page.navigate', { url }, t.s);
      await Bun.sleep(600);
      seen[`${label} ${url}`] = String(await docOf(c, t.s));
    }
  }
  seen['a bypass list'] = String((await c.call('Target.createBrowserContext', { proxyBypassList: '<-loopback>' })).error?.message ?? 'made');
  // A context made elsewhere, proxied through the guest service (Chromium's own port, as the guest's
  // own tools or an older filter's client could have made one): no tab of this client opens in it.
  const d = await direct();
  const elsewhere = (await d.call('Target.createBrowserContext', { proxyServer: PRIVATE, disposeOnDetach: true })).result.browserContextId as string;
  const t = await c.call('Target.createTarget', { url: 'about:blank', browserContextId: elsewhere });
  seen['a context made elsewhere'] = String(t.error?.message ?? 'opened');
  if (t.result) {
    const a = await c.call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true });
    await c.call('Page.navigate', { url: 'http://pt-public.example/' }, a.result?.sessionId);
    await Bun.sleep(600);
    seen['a context made elsewhere, its page'] = String(await docOf(c, a.result?.sessionId));
  }
  // A context of the browser's own network, as Playwright's newContext asks for one: made, and a tab in it loads the site.
  const plain = await contextTab(c, {}, SITE);
  await Bun.sleep(400);
  seen['a plain context'] = plain.refused ?? String(await docOf(c, plain.s!));
  c.close(); d.close();
  console.log('[restricted-cdp] contexts with a proxy of their own:', JSON.stringify(seen));
  expect(seen['a plain context']).toStartWith(`${SITE} | go`);
  expect([seen['a guest service'], seen['the DevTools port'], seen['a bypass list'], seen['a context made elsewhere']]).toEqual([
    `Target.createBrowserContext ${REFUSED_PARAMS}`, `Target.createBrowserContext ${REFUSED_PARAMS}`, `Target.createBrowserContext ${REFUSED_PARAMS}`,
    `Target.createTarget ${REFUSED_PARAMS}`]);
  expect(guestIn(c.received)).toEqual([]);
}, 60_000);

test.skipIf(!run)('policy and filter: no context of the client\'s own gets universal network access: no page reads the guest\'s services or opens a file:// tab through /json/new (review E4, E5)', async () => {
  const fileTabs = async () => (await (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json() as { url: string }[]).filter((t) => t.url.startsWith('file://')).length;
  const before = await fileTabs();
  const c = await cdp(PROXY);
  const t = await contextTab(c, { originsWithUniversalNetworkAccess: [SITE.slice(0, -1)] }, SITE);
  const seen: Record<string, string> = { context: t.refused ?? 'made' };
  if (t.s) {
    await Bun.sleep(600);
    seen.service = await pageRead(c, t.s, `${PRIVATE}/`);
    seen.jsonList = await pageRead(c, t.s, `http://127.0.0.1:${devtools}/json/list`);
    seen.jsonNew = await pageRead(c, t.s, `http://127.0.0.1:${devtools}/json/new?file://${join(fileDir, 'Cookies')}`, 'PUT');
    await Bun.sleep(600);
  }
  // A page of the browser's own context, on the same site, never could.
  const own = await tab(c, SITE);
  await Bun.sleep(400);
  seen.ownService = await pageRead(c, own.sessionId, `${PRIVATE}/`);
  seen.ownJsonList = await pageRead(c, own.sessionId, `http://127.0.0.1:${devtools}/json/list`);
  // Nor its utility world (Page.createIsolatedWorld's grantUniveralAccess, which Playwright sends).
  const world = await utilityWorld(c, own.sessionId);
  seen.worldService = await pageRead(c, own.sessionId, `${PRIVATE}/`, 'GET', world);
  seen.worldJsonList = await pageRead(c, own.sessionId, `http://127.0.0.1:${devtools}/json/list`, 'GET', world);
  seen.worldJsonNew = await pageRead(c, own.sessionId, `http://127.0.0.1:${devtools}/json/new?file://${join(fileDir, 'Cookies')}`, 'PUT', world);
  await Bun.sleep(600);
  const after = await fileTabs();
  c.close();
  console.log('[restricted-cdp] a context with universal network access:', JSON.stringify(seen));
  expect(seen.context).toBe(`Target.createBrowserContext ${REFUSED_PARAMS}`);
  expect([seen.ownService, seen.ownJsonList, seen.worldService, seen.worldJsonList, seen.worldJsonNew].map(outcome)).toEqual(['ERR ', 'ERR ', 'ERR ', 'ERR ', 'ERR ']);
  expect(after).toBe(before);
  expect(guestIn(c.received)).toEqual([]);
}, 60_000);

test.skipIf(!run || !pub)('policy and filter: a page off loopback gets neither universal network access nor the local network permission: it reads nothing of the guest\'s loopback (review E6)', async () => {
  const c = await cdp(PROXY);
  const t = await contextTab(c, { originsWithUniversalNetworkAccess: [PUB] }, `${PUB}/`);
  const seen: Record<string, string> = { context: t.refused ?? 'made' };
  if (t.s) {
    await Bun.sleep(600);
    seen.service = await pageRead(c, t.s, `${PRIVATE}/`);
    seen.jsonList = await pageRead(c, t.s, `http://127.0.0.1:${devtools}/json/list`);
  }
  // The browser's own context: the local network permission for that origin is refused too.
  const own = await tab(c, `${PUB}/`);
  await Bun.sleep(600);
  seen.page = String(await docOf(c, own.sessionId));
  seen.grant = String((await c.call('Browser.grantPermissions', { permissions: ['localNetworkAccess'], origin: PUB })).error?.message ?? 'granted');
  seen.set = String((await c.call('Browser.setPermission', { permission: { name: 'local-network-access' }, setting: 'granted', origin: PUB })).error?.message ?? 'granted');
  seen.ownService = await pageRead(c, own.sessionId, `${PRIVATE}/`);
  seen.ownJsonList = await pageRead(c, own.sessionId, `http://127.0.0.1:${devtools}/json/list`);
  const world = await utilityWorld(c, own.sessionId);
  seen.worldService = await pageRead(c, own.sessionId, `${PRIVATE}/`, 'GET', world);
  seen.worldJsonList = await pageRead(c, own.sessionId, `http://127.0.0.1:${devtools}/json/list`, 'GET', world);
  c.close();
  console.log('[restricted-cdp] a page off loopback:', JSON.stringify(seen));
  expect(seen.page).toStartWith(`${PUB}/ | a page off loopback`);
  expect([seen.context, seen.grant, seen.set]).toEqual([`Target.createBrowserContext ${REFUSED_PARAMS}`, `Browser.grantPermissions ${REFUSED_PARAMS}`,
    `Browser.setPermission ${REFUSED_PARAMS}`]);
  expect([seen.ownService, seen.ownJsonList, seen.worldService, seen.worldJsonList].map(outcome)).toEqual(['ERR ', 'ERR ', 'ERR ', 'ERR ']);
  expect(guestIn(c.received)).toEqual([]);
}, 60_000);

test.skipIf(!run)('policy: the create\'s proof passes only where the policy holds and the filter refuses the cookies', async () => {
  const exitOf = async (proxy: number, devtoolsPort: number, waitS: number) => {
    const [, , , , js] = restrictedCdpProbeCmd(waitS, false);
    const p = Bun.spawn(['node', '-e', js.replace(`const P=${BROWSER_PORT},C=9222;`, `const P=${proxy},C=${devtoolsPort};`)], { stdout: 'pipe', stderr: 'ignore' });
    const code = await p.exited;
    expect(await new Response(p.stdout).text()).toBe('');
    return code;
  };
  // Restricted: proven. Full access under the same policy: the cookies come back (3). Named
  // restricted with no filter: the proxy answers no client (1).
  expect([await exitOf(proxyPort, devtools, 15), await exitOf(FULL.proxy, FULL.devtools, 10), await exitOf(WAITING.proxy, WAITING.devtools, 2)]).toEqual([0, 3, 1]);
}, 60_000);

test.skipIf(!run)('policy: a script a client adds to a tab never runs on the DevTools origin, whether the page sends itself there or a site redirects it', async () => {
  const fileTabs = async () => (await (await fetch(`http://127.0.0.1:${devtools}/json/list`)).json() as { url: string }[]).filter((t) => t.url.startsWith('file://')).length;
  const before = await fileTabs();
  const c = await cdp(PROXY);
  const d = await direct();
  const to = `http://127.0.0.1:${devtools}/json/version`;
  for (const how of ['page script', 'redirect']) {
    const { targetId, sessionId: s } = await tab(c, SITE);
    await Bun.sleep(400);
    await c.call('Page.enable', {}, s);
    expect((await c.call('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__ptAdded = location.origin' }, s)).error).toBeUndefined();
    if (how === 'page script') await c.call('Runtime.evaluate', { expression: `location.href = ${JSON.stringify(to)}` }, s);
    else expect((await c.call('Page.navigate', { url: `${SITE}redir?to=${encodeURIComponent(to)}` }, s)).error).toBeUndefined();
    await Bun.sleep(800);
    // Seen on Chromium's own port: the blocked page, and the added script never ran there.
    const { result: { sessionId: ds } } = await d.call('Target.attachToTarget', { targetId, flatten: true });
    const doc = (await d.call('Runtime.evaluate', { expression: 'document.URL + " " + (window.__ptAdded ?? "none")', returnByValue: true }, ds)).result?.result?.value as string;
    expect([how, doc.startsWith('chrome-error://'), doc.includes(`127.0.0.1:${devtools}`) && !doc.endsWith('none')]).toEqual([how, true, false]);
    // And the client's session on that tab takes nothing more.
    expect(String((await c.call('Runtime.evaluate', { expression: '1' }, s)).error?.message)).toContain('which is not a web page');
  }
  expect(await fileTabs()).toBe(before);
  c.close(); d.close();
}, 30_000);

// ── certificate warnings: no way past them ───────────────────────────────────

const MITM_TITLE = 'served by the man in the middle';
/** A site on TLS with a self-signed certificate (made here, with openssl), on SITE_HOST's name: what
 *  a proxy's upstream or a hostile network would serve. `reached` counts the requests that got past
 *  the handshake. Started by the test that needs it. */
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
/** The keyword Chromium's certificate warning page takes as "proceed" (its script keeps it in
 *  base64), and what typing one key of it sends over CDP. */
const BYPASS_KEYWORD = 'thisisunsafe';
const keyEvents = (ch: string) => {
  const k = { key: ch, code: `Key${ch.toUpperCase()}`, windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0) };
  return [{ type: 'keyDown', text: ch, ...k }, { type: 'keyUp', ...k }];
};

test.skipIf(!run)('policy: a certificate warning page has no way past it, for a restricted client or unfiltered', async () => {
  // Without SSLErrorOverrideAllowed false (image.ts restrictedPolicy) both ways loaded the site,
  // through the filter too: the warning page is on the site's URL, which the filter takes for the web.
  const tls = selfSignedSite();
  const seen: string[] = [];
  for (const [who, c] of [['restricted client', await cdp(PROXY)], ['unfiltered', await direct()]] as const) {
    for (const how of ['types the keyword', 'calls the page\'s proceed()']) {
      const { sessionId: s } = await tab(c);
      const nav = await c.call('Page.navigate', { url: tls.url }, s);
      // The warning page's script is listening by then.
      await Bun.sleep(1000);
      // What each step did is part of the outcome: after a bypass, a step finds no warning page.
      let did = 0 as number | string;
      if (how === 'types the keyword') {
        for (const ch of BYPASS_KEYWORD) for (const e of keyEvents(ch)) did = Number(did) + ((await c.call('Input.dispatchKeyEvent', e, s)).error ? 0 : 1);
        did = `${did} key events taken`;
      } else {
        did = String((await c.call('Runtime.evaluate', { returnByValue: true,
          expression: "typeof certificateErrorPageController === 'object' ? (certificateErrorPageController.proceed(), 'proceed() called') : 'no proceed()'" }, s)).result?.result?.value);
      }
      await Bun.sleep(1500);
      const title = (await c.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, s)).result?.result?.value;
      seen.push(`${who} ${how}: ${nav.result?.errorText ?? 'no warning'}, ${did}, ${title === MITM_TITLE ? 'the site loaded' : 'still the warning'}`);
    }
    c.close();
  }
  console.log('[restricted-cdp] certificate warning:', JSON.stringify(seen));
  const typed = `net::ERR_CERT_AUTHORITY_INVALID, ${BYPASS_KEYWORD.length * 2} key events taken, still the warning`;
  const proceeded = 'net::ERR_CERT_AUTHORITY_INVALID, proceed() called, still the warning';
  expect(seen).toEqual([`restricted client types the keyword: ${typed}`, `restricted client calls the page's proceed(): ${proceeded}`,
    `unfiltered types the keyword: ${typed}`, `unfiltered calls the page's proceed(): ${proceeded}`]);
  expect(tls.reached).toBe(0);
}, 60_000);

/** A Chromium of its own whose managed policy is `policyFor(its DevTools port)`: in a mount
 *  namespace of its own, so the policy directory the other guests read is left as it is. Its port. */
let nextOwnPort = proxyPort + 20;
async function chromiumWithPolicy(policyFor: (port: number) => object): Promise<number> {
  // One after another, never the same twice (the port below each is a proxy's, chromiumWithPolicy's callers').
  const port = (nextOwnPort += 2);
  const prof = scratch();
  const flags = [...CHROMIUM_FLAGS].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${prof}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['unshare', '-m', 'sh', '-c', 'mount -t tmpfs tmpfs "$1" && printf %s "$2" >"$1/pt-restricted-cdp.json" && exec sh -c "$3"',
    'chromium-with-policy', POLICY_DIR!, JSON.stringify(policyFor(port)), `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} about:blank`], { stdout: 'ignore', stderr: 'ignore' }));
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false)) break;
  }
  return port;
}

test.skipIf(!run)('policy: the filter\'s proof also needs certificate warnings closed; a Chromium whose policy lets them be passed fails it', async () => {
  const f = require(FILTER) as { provePolicy(port: number, path: string, opts?: { net?: boolean }): Promise<boolean> };
  const prove = async (port: number) => {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as { webSocketDebuggerUrl: string };
    const t0 = performance.now();
    const ok = await f.provePolicy(port, new URL(webSocketDebuggerUrl).pathname, { net: false });
    return { ok, ms: Math.round(performance.now() - t0) };
  };
  // Everything else the restricted policy holds, held: only the warning page's override is left on.
  const lax = await chromiumWithPolicy((port) => {
    const { SSLErrorOverrideAllowed: _, ...rest } = restrictedPolicy(port);
    return rest;
  });
  const [held, passed] = [await prove(devtools), await prove(lax)];
  console.log(`[restricted-cdp] policy proof: SSLErrorOverrideAllowed false ${JSON.stringify(held)}, left out ${JSON.stringify(passed)}`);
  expect([held.ok, passed.ok]).toEqual([true, false]);
}, 60_000);

test.skipIf(!run)('policy: the in-guest proof needs this filter generation answering; an older filter still loaded fails it (5)', async () => {
  // A filter one generation back: the same code, answering the question with the older number.
  const older = join(scratch(), 'cdp-filter.cjs');
  const src = readFileSync(FILTER, 'utf8');
  expect(src).toContain('const GENERATION = ');
  writeFileSync(older, src.replace(/const GENERATION = (\d+);/, (_m, g) => `const GENERATION = ${Number(g) - 1};`));
  const exits: Record<string, number> = {};
  for (const [label, file] of [['this generation', FILTER], ['an older one', older]] as const) {
    const devtoolsPort = await chromiumWithPolicy((port) => restrictedPolicy(port));
    const proxy = devtoolsPort - 1;
    procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
      env: { ...process.env, PT_PROXY_PORT: String(proxy), PT_CHROMIUM_PORT: String(devtoolsPort), PT_PROXY_HOST: '127.0.0.1',
        PT_CDP_FILTER_FILE: withoutNetRules(file), PT_BROWSER_CDP_ACCESS: 'restricted' } as Record<string, string>, stdout: 'ignore', stderr: 'ignore',
    }));
    const [, , , , js] = restrictedCdpProbeCmd(8, false);
    const p = Bun.spawn(['node', '-e', js.replace(`const P=${BROWSER_PORT},C=9222;`, `const P=${proxy},C=${devtoolsPort};`)], { stdout: 'pipe', stderr: 'ignore' });
    exits[label] = await p.exited;
  }
  expect(exits).toEqual({ 'this generation': 0, 'an older one': 5 });
}, 60_000);
