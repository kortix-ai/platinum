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
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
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

/** One guest: Chromium with the guest's switches on `devtools`, and the CDP proxy on `proxy` with `env`. */
async function startGuest(proxy: number, devtoolsPort: number, env: Record<string, string>) {
  const prof = scratch();
  const flags = [...CHROMIUM_FLAGS, `--host-resolver-rules=MAP ${SITE_HOST} 127.0.0.1`].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${devtoolsPort}`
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
  // The policy this guest's supervisor would write, for this Chromium's DevTools port (and the
  // other two guests' ports, which share the policy directory here).
  const policy = restrictedPolicy(devtools);
  policy.URLBlocklist.push(`*:${FULL.devtools}`, `*:${WAITING.devtools}`);
  writeFileSync(join(POLICY_DIR!, 'pt-restricted-cdp.json'), JSON.stringify(policy));
  downloads = join(scratch(), 'downloads');
  [profile] = await Promise.all([
    startGuest(proxyPort, devtools, { PT_CDP_FILTER_FILE: FILTER, PT_BROWSER_CDP_ACCESS: 'restricted', PT_CDP_DOWNLOAD_DIR: downloads }),
    startGuest(FULL.proxy, FULL.devtools, {}),
    startGuest(WAITING.proxy, WAITING.devtools, { PT_BROWSER_CDP_ACCESS: 'restricted' }),
  ]);
});
afterAll(() => {
  for (const p of procs) p.kill(9);
  site.stop(true);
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
  await c.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp/anywhere', eventsEnabled: true });
  await c.call('Page.navigate', { url: `${SITE}dl` }, s);
  for (let i = 0; i < 50 && !existsSync(join(downloads, 'd.bin')); i++) await Bun.sleep(100);
  expect(existsSync(join(downloads, 'd.bin'))).toBe(true);
  c.close();
}, 30_000);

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

test.skipIf(!run)('policy: the create\'s proof passes only where the policy holds and the filter refuses the cookies', async () => {
  const exitOf = async (proxy: number, devtoolsPort: number, waitS: number) => {
    const [, , , , js] = restrictedCdpProbeCmd(waitS);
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
