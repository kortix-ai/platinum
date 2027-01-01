// Extensions end to end against a real Chromium (Chrome for Testing, the guest's build), with the
// guest's switches:
//   - an extension uploaded as a zip is normalized (extensions.ts), put on disk by the guest's own
//     install step (extensionsGuest.ts INSTALL_JS, run by node as in the guest), and its content
//     script runs on a page under the chrome.runtime.id extensions.ts computed for its folder; a
//     page sees nothing else of it (window.chrome.runtime, navigator.webdriver as without it);
//   - the load check (VERIFY_JS) finds a loaded extension and names one Chromium rejected;
//   - the restricted CDP filter (guest/cdp-filter.cjs, its policy proof answered yes as in
//     restricted.e2e.test.ts) hides the extension's content-script world from a client and
//     refuses a context id the client was not told of, while a full connection sees the world;
//   - with console_events on, the content script's console calls and uncaught errors never reach
//     a restricted client, no remote object id of its world is taken (the review's three vectors),
//     an old page's context ids never name it on the next site, and Playwright's console, page
//     errors and handles still work on the page; every object-id parameter of an allowed method in
//     this Chromium's own protocol is one the filter checks.
//
// Where `sudo -n unshare` works (a private mount namespace, so no policy reaches any other
// Chromium on the machine), the policy too:
//   - a policy blocking '*' (as the headful browser's, open #4018) stops the extension loading,
//     and the extensions' policy file beside it, sorting after it, lets it load again;
//   - that file blocks an extension whose update URL is the Chrome Web Store's, unless allowed by ID;
//   - a restricted browser's file keeps a page from opening the extension's own pages (a client's
//     script added to every new document would run there with the extension's powers), while its
//     content script and service worker still run.
//
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have Playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS } from './image';
import { chromeIdForPath, packFiles, parseExtension, restrictedBlockers } from './extensions';
import { EXTENSION_POLICY_FILE, INSTALL_JS, VERIFY_JS, extensionPolicy } from './extensionsGuest';
import { makeZip, probeExtension } from './extensions.fixture';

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
const canUnshare = !!chrome && Bun.spawnSync(['sudo', '-n', 'unshare', '-m', 'true']).exitCode === 0;
// Below Linux's ephemeral range (32768-60999), as guest.e2e.test.ts; one port per Chromium, so a
// Chromium that outlived its run can never answer for the next.
const BASE_PORT = 24000 + Math.floor(Math.random() * 1500) * 2;
let runs = 0;
const dirs: string[] = [];
const procs: { kill: (s?: number) => void }[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };

/** The test site, reached by a public-looking name (a restricted client may not send a page to 127.0.0.1),
 *  and another site's name for the same server (a cross-site navigation: a new renderer). */
const SITE_HOST = 'pt-ext-site.test', OTHER_HOST = 'pt-ext-other.test';
// /go?to=<url>: a page that sends itself there (a page's own navigation, which no client asked for).
// /frames?n=<n>: a page with n frames of the site.
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req) => {
    const u = new URL(req.url), to = u.searchParams.get('to');
    const frames = u.pathname === '/frames' ? '<iframe src="/"></iframe>'.repeat(Number(u.searchParams.get('n'))) : '';
    return new Response(to ? `<script>location.href=${JSON.stringify(to)}</script>` : `<html><body style="height:500px">hello${frames}</body></html>`,
      { headers: { 'content-type': 'text/html' } });
  },
});
afterAll(() => site.stop(true));
const SITE = `http://${SITE_HOST}:${site.port}/`;

/** The guest's switches with this test's port and profile, then the launch flags. */
const argv = (port: number, profile: string, launch: string[]) => [
  ...CHROMIUM_FLAGS.filter((f) => !f.startsWith('--remote-debugging-port=') && !f.startsWith('--user-data-dir=')),
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--host-resolver-rules=MAP ${SITE_HOST} 127.0.0.1,MAP ${OTHER_HOST} 127.0.0.1`, ...launch, 'about:blank',
];

type Chromium = { port: number; stop: () => Promise<void> };
/** Chromium on its own port (`wrap`: a command it runs under, which writes Chromium's pid to `pidFile`). */
async function start(launch: string[], wrap: string[] = [], pidFile?: string): Promise<Chromium> {
  const port = BASE_PORT + 2 * runs++;
  const p = Bun.spawn([...wrap, chrome!, ...argv(port, tmp('pt-ext-prof-'), launch)], { stdout: 'ignore', stderr: 'ignore' });
  procs.push(p);
  const stop = async () => {
    // Wrapped, `p` is sudo, which does not pass SIGKILL on: Chromium is killed by its own pid.
    const pid = pidFile && existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
    if (pid > 1) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    p.kill(9);
    await p.exited;
  };
  for (let i = 0; i < 150; i++) {
    const up = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false);
    if (up) return { port, stop };
    await Bun.sleep(100);
  }
  await stop();
  throw new Error('Chromium did not start');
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
const browserWs = async (port: number) => (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() as any).webSocketDebuggerUrl as string;

/** A new tab on `url` over a flat session: what its page world reads once loaded. `before` runs
 *  first on the session (a client's Page.addScriptToEvaluateOnNewDocument, say). */
async function onPage(wsUrl: string, url: string, expression: string, before?: (c: Awaited<ReturnType<typeof cdp>>, s: string) => Promise<void>) {
  const c = await cdp(wsUrl);
  try {
    const t = await c.call('Target.createTarget', { url: 'about:blank' });
    const a = await c.call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true });
    const s = a.result.sessionId as string;
    await c.call('Page.enable', {}, s);
    await before?.(c, s);
    await c.call('Page.navigate', { url }, s);
    let v: unknown = null;
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(100);
      const r = await c.call('Runtime.evaluate', { returnByValue: true, expression: `document.readyState === 'complete' ? (${expression}) : null` }, s);
      v = r.result?.result?.value ?? null;
      if (v !== null) break;
    }
    const info = await c.call('Target.getTargetInfo', { targetId: t.result.targetId });
    return { value: v, url: info.result?.targetInfo?.url as string };
  } finally { c.close(); }
}
const MARK = `({ ext: document.documentElement.getAttribute('data-pt-ext'), runtime: typeof (window.chrome && window.chrome.runtime), webdriver: navigator.webdriver })`;

/** The guest's install step, run by node as in the guest, into `root`; the launch flags it wrote. */
function install(root: string, policyFile: string, id: string, bundle: Buffer, chromeId: string): string[] {
  const d = tmp('pt-ext-step-');
  writeFileSync(join(d, 'bundle'), bundle);
  const flags = join(d, 'flags');
  const r = Bun.spawnSync(['node', '-e', INSTALL_JS, root, policyFile, JSON.stringify(extensionPolicy([chromeId])), flags,
    '--disable-quic', `--load-extension=${root}/${id}`, `${id}=${join(d, 'bundle')}`]);
  expect(JSON.parse(r.stdout.toString().trim()).ok).toBe(true);
  return readFileSync(flags, 'utf8').trim().split(/\s+/);
}
/** The guest's load check (VERIFY_JS) against a Chromium of this test. */
const verify = (port: number, ids: string[], waitS = 5) =>
  JSON.parse(Bun.spawnSync(['node', '-e', VERIFY_JS, String(port), String(waitS), ...ids]).stdout.toString().trim().split('\n').pop()!);

const ID = 'bex_01KZE2E0000000000000000001';
const parsed = await parseExtension(makeZip(probeExtension()));

test.skipIf(!chrome)('an attached extension\'s content script runs on a page, under the ID computed for its folder; nothing else shows', async () => {
  const root = tmp('pt-ext-root-');
  const chromeId = chromeIdForPath(`${root}/${ID}`);
  const launch = install(root, join(tmp('pt-ext-pol-'), 'pt-x-extensions.json'), ID, await packFiles(parsed.files), chromeId);
  expect(launch).toEqual(['--disable-quic', `--load-extension=${root}/${ID}`]);
  const plain = await start(['--disable-quic']);
  const without = (await onPage(await browserWs(plain.port), SITE, MARK)).value as any;
  await plain.stop();
  const b = await start(launch);
  try {
    const withExt = (await onPage(await browserWs(b.port), SITE, MARK)).value as any;
    expect(withExt.ext).toBe(chromeId);
    expect(without.ext).toBeNull();
    // The page's own world: no chrome.runtime (no externally_connectable) and webdriver as without it.
    expect({ runtime: withExt.runtime, webdriver: withExt.webdriver }).toEqual({ runtime: without.runtime, webdriver: without.webdriver });
    expect(withExt.runtime).toBe('undefined');
    // The load check: this one loaded; one Chromium never had is named.
    expect(verify(b.port, [chromeId])).toMatchObject({ ok: true, missing: [] });
    expect(verify(b.port, [chromeId, 'a'.repeat(32)], 1)).toMatchObject({ ok: false, missing: ['a'.repeat(32)] });
  } finally { await b.stop(); }
}, 60_000);

test.skipIf(!chrome)('L8: the load check names an extension Chromium rejected', async () => {
  // Written straight to disk, past extensions.ts: a content script file that is not there.
  const dir = join(tmp('pt-ext-bad-'), ID);
  mkdirSync(dir);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'broken', version: '1', content_scripts: [{ matches: ['http://*/*'], js: ['missing.js'] }] }));
  const b = await start([`--load-extension=${dir}`]);
  try {
    expect(verify(b.port, [chromeIdForPath(dir)], 3)).toMatchObject({ ok: false, missing: [chromeIdForPath(dir)] });
  } finally { await b.stop(); }
}, 30_000);

// ── the restricted CDP filter ───────────────────────────────────────────────

const FILTER = join(import.meta.dir, 'guest/cdp-filter.cjs');
/** The filter with its policy proof answered yes: the filter layer alone (restricted.e2e.test.ts). */
const filterOnly = (filter: string) => {
  const p = join(tmp('pt-ext-filter-'), 'filter-only.cjs');
  writeFileSync(p, `const f = require(${JSON.stringify(filter)});
module.exports = { ...f, relay: (c, u, h, log, o) => f.relay(c, u, h, log, { ...o, prove: async () => true }) };
`);
  return p;
};
/** The CDP proxy in front of `b` with the filter at `filter`; `consoleEvents`: the create's
 *  console_events (the client's Runtime.enable reaches Chromium). One proxy per Chromium. */
async function proxy(b: Chromium, filter: string, consoleEvents = false): Promise<string> {
  const port = b.port + 1;
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'guest/cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(b.port), PT_PROXY_HOST: '127.0.0.1',
      PT_BROWSER_CDP_ACCESS: 'restricted', PT_CDP_FILTER_FILE: filter, PT_CONSOLE_EVENTS_FILE: join(tmp('pt-ext-ce-'), 'none'),
      PT_BROWSER_CONSOLE_EVENTS: consoleEvents ? '1' : '0' } as Record<string, string>,
    stdout: 'ignore', stderr: 'ignore',
  }));
  for (let i = 0; i < 50; i++) {
    if (await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false)) break;
    await Bun.sleep(100);
  }
  return `ws://127.0.0.1:${port}/`;
}

/** What a client on `wsUrl` learns of the extension's world on the test page: the contexts it is
 *  told of, and what evaluating chrome.runtime.id in each context id 1..40 gives. */
async function probeWorlds(wsUrl: string) {
  const c = await cdp(wsUrl);
  try {
    const t = await c.call('Target.createTarget', { url: 'about:blank' });
    const s = (await c.call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId as string;
    await c.call('Page.enable', {}, s);
    await c.call('Runtime.enable', {}, s);
    await c.call('Page.navigate', { url: SITE }, s);
    await Bun.sleep(1500);
    const told = c.events.filter((e) => e.method === 'Runtime.executionContextCreated' && e.sessionId === s).map((e) => e.params.context.origin as string);
    const reached: unknown[] = [];
    for (let id = 1; id <= 40; id++) {
      const r = await c.call('Runtime.evaluate', { contextId: id, returnByValue: true, expression: 'typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id || null' }, s);
      if (r.result?.result?.value) reached.push(r.result.result.value);
    }
    return { told, reached };
  } finally { c.close(); }
}

test.skipIf(!chrome)('H2: a restricted client is never told of an extension\'s content-script world and cannot name it; a full client can', async () => {
  const root = tmp('pt-ext-root-');
  const chromeId = chromeIdForPath(`${root}/${ID}`);
  const launch = install(root, join(tmp('pt-ext-pol-'), 'pt-x-extensions.json'), ID, await packFiles(parsed.files), chromeId);
  const b = await start(launch);
  try {
    // Full access, straight to Chromium: the world is there, and evaluating in it reads the extension.
    const full = await probeWorlds(await browserWs(b.port));
    expect(full.told.some((o) => o.startsWith('chrome-extension://'))).toBe(true);
    expect(full.reached).toContain(chromeId);
    // Through the filter: never told, and no guessed id reaches it.
    const restricted = await probeWorlds(await proxy(b, filterOnly(FILTER)));
    expect(restricted.told.length).toBeGreaterThan(0);
    expect(restricted.told.filter((o) => o.startsWith('chrome-extension://'))).toEqual([]);
    expect(restricted.reached).toEqual([]);
  } finally { await b.stop(); }
}, 60_000);

// ── console_events: the second review of #4055 ──────────────────────────────

/** An extension with a secret in its storage, whose content script (every frame) logs an object,
 *  throws on a click, and listens on the document. */
const secretExt = await parseExtension(makeZip([
  { name: 'manifest.json', data: JSON.stringify({
    manifest_version: 3, name: 'probe-secret', version: '1', permissions: ['storage'], host_permissions: ['*://*/*'],
    background: { service_worker: 'sw.js' }, content_scripts: [{ matches: ['http://*/*'], js: ['cs.js'], run_at: 'document_end', all_frames: true }],
  }) },
  { name: 'sw.js', data: "chrome.storage.local.set({ secret: 'ext-secret-42' });" },
  { name: 'cs.js', data: `document.documentElement.setAttribute('data-pt-ext', chrome.runtime.id);
document.addEventListener('pt-probe', function csHandler() {});
document.addEventListener('click', () => { document.querySelector('#nope').x = 1; });
setTimeout(() => console.log('cs-log', { k: 1 }), 300);` },
]));
const SECRET = 'ext-secret-42';
/** A function that reads the extension's storage where it runs (null where there is none). */
const READ = "function () { return new Promise((r) => { try { chrome.storage.local.get(null, (v) => r(JSON.stringify(v))); } catch (e) { r(null); } }); }";
const READ_EXPR = `(${READ})()`;
const valueOf = (r: Msg) => (r.result?.result?.value ?? null) as string | null;

/** The review's vectors on a tab on the site: what each reads of the extension's storage. */
async function reviewVectors(wsUrl: string) {
  const c = await cdp(wsUrl);
  try {
    const t = await c.call('Target.createTarget', { url: 'about:blank' });
    const s = (await c.call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId as string;
    await c.call('Page.enable', {}, s); await c.call('Runtime.enable', {}, s);
    await c.call('Page.navigate', { url: SITE }, s);
    await Bun.sleep(1500);
    const out = { consoleSeen: false, exceptionSeen: false, B: null as string | null, C: null as string | null, D: [] as string[], mark: null as unknown };
    // B: the content script's console.log argument.
    const con = c.events.find((e) => e.method === 'Runtime.consoleAPICalled' && e.sessionId === s && e.params.args?.[0]?.value === 'cs-log');
    out.consoleSeen = !!con;
    if (con?.params.args[1]?.objectId) out.B = valueOf(await c.call('Runtime.callFunctionOn', { objectId: con.params.args[1].objectId, functionDeclaration: READ, awaitPromise: true, returnByValue: true }, s));
    // C: an uncaught error the client provokes in the content script (a click).
    await c.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 50, y: 50, button: 'left', clickCount: 1 }, s);
    await c.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 50, y: 50, button: 'left', clickCount: 1 }, s);
    await Bun.sleep(500);
    const ex = c.events.find((e) => e.method === 'Runtime.exceptionThrown' && e.sessionId === s);
    out.exceptionSeen = !!ex;
    const exo = ex?.params.exceptionDetails?.exception?.objectId;
    if (exo) out.C = valueOf(await c.call('Runtime.callFunctionOn', { objectId: exo, functionDeclaration: READ, awaitPromise: true, returnByValue: true }, s));
    // D: forged ids, the page's own isolate with every small context and object number.
    const doc = await c.call('Runtime.evaluate', { expression: 'document' }, s);
    const iso = String(doc.result.result.objectId).split('.')[0];
    for (let cx = 1; cx <= 12; cx++) for (let n = 1; n <= 6; n++) {
      const v = valueOf(await c.call('Runtime.callFunctionOn', { objectId: `${iso}.${cx}.${n}`, functionDeclaration: READ, awaitPromise: true, returnByValue: true }, s));
      if (v?.includes(SECRET)) out.D.push(`${iso}.${cx}.${n}`);
    }
    out.mark = valueOf(await c.call('Runtime.evaluate', { expression: "document.documentElement.getAttribute('data-pt-ext')", returnByValue: true }, s));
    return out;
  } finally { c.close(); }
}

/** An old page's context ids after a cross-site navigation (a new renderer numbers its contexts from
 *  1 again): worlds made on the site, then the other site with frames, then context ids 1..20
 *  named there. `on`: the domains the client turns on first. What each id read of the storage. */
async function staleIds(wsUrl: string, on: string[]) {
  const c = await cdp(wsUrl);
  try {
    const t = await c.call('Target.createTarget', { url: 'about:blank' });
    const s = (await c.call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId as string;
    for (const m of on) await c.call(m, {}, s);
    await c.call('Page.navigate', { url: SITE }, s);
    await Bun.sleep(1200);
    const frameId = (await c.call('Page.getFrameTree', {}, s)).result.frameTree.frame.id;
    for (let i = 0; i < 12; i++) await c.call('Page.createIsolatedWorld', { frameId, worldName: `w${i}` }, s);
    await c.call('Page.navigate', { url: `http://${OTHER_HOST}:${site.port}/frames?n=4` }, s);
    await Bun.sleep(1500);
    const reached: string[] = [];
    for (let id = 1; id <= 20; id++) {
      const v = valueOf(await c.call('Runtime.evaluate', { contextId: id, expression: READ_EXPR, awaitPromise: true, returnByValue: true }, s));
      if (v?.includes(SECRET)) reached.push(`${id}`);
    }
    return reached;
  } finally { c.close(); }
}

test.skipIf(!chrome)('M2: with console_events, a restricted client gets nothing of the content script\'s world: its console and errors, a forged object id, an old page\'s context id', async () => {
  const root = tmp('pt-ext-root-');
  const chromeId = chromeIdForPath(`${root}/${ID}`);
  const launch = install(root, join(tmp('pt-ext-pol-'), 'pt-x-extensions.json'), ID, await packFiles(secretExt.files), chromeId);
  const b = await start(launch);
  try {
    // Full access: every vector reads the extension's storage (the vectors are real).
    const full = await reviewVectors(await browserWs(b.port));
    expect(full.mark).toBe(chromeId);
    expect([full.consoleSeen, full.exceptionSeen]).toEqual([true, true]);
    expect(full.B).toContain(SECRET);
    expect(full.C).toContain(SECRET);
    expect(full.D.length).toBeGreaterThan(0);
    // Restricted, console_events on: the content script still runs, and nothing of its world arrives or is taken.
    const ws = await proxy(b, filterOnly(FILTER), true);
    const r = await reviewVectors(ws);
    expect(r.mark).toBe(chromeId);
    expect(r).toEqual({ consoleSeen: false, exceptionSeen: false, B: null, C: null, D: [], mark: chromeId });
    // An old page's ids on the next site: with Runtime and Page on (Chromium clears them), and with
    // neither (no clear comes: the ids are not taken at all).
    expect(await staleIds(ws, ['Page.enable', 'Runtime.enable'])).toEqual([]);
    expect(await staleIds(ws, [])).toEqual([]);
  } finally { await b.stop(); }
}, 120_000);

test.skipIf(!chrome)('M2: without console_events, an old page\'s context ids never name the content script\'s world on the next site', async () => {
  const root = tmp('pt-ext-root-');
  const chromeId = chromeIdForPath(`${root}/${ID}`);
  const launch = install(root, join(tmp('pt-ext-pol-'), 'pt-x-extensions.json'), ID, await packFiles(secretExt.files), chromeId);
  const b = await start(launch);
  try {
    const ws = await proxy(b, filterOnly(FILTER), false);
    expect(await staleIds(ws, ['Page.enable', 'Runtime.enable'])).toEqual([]);
    expect(await staleIds(ws, [])).toEqual([]);
    expect(await staleIds(ws, ['Runtime.enable'])).toEqual([]);
  } finally { await b.stop(); }
}, 120_000);

const playwright = await import(process.env.PT_TEST_PLAYWRIGHT ?? 'playwright-core').catch(() => null) as any;
test.skipIf(!chrome || !playwright)('M2: with console_events, Playwright through the restricted filter hears the page\'s console and errors and uses its handles; never the content script\'s', async () => {
  const root = tmp('pt-ext-root-');
  const chromeId = chromeIdForPath(`${root}/${ID}`);
  const launch = install(root, join(tmp('pt-ext-pol-'), 'pt-x-extensions.json'), ID, await packFiles(secretExt.files), chromeId);
  const b = await start(launch);
  const browser = await playwright.chromium.connectOverCDP(await proxy(b, filterOnly(FILTER), true));
  try {
    const page = await browser.contexts()[0].newPage();
    const logs: any[] = [], errors: string[] = [];
    page.on('console', (m: any) => logs.push(m));
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(SITE);
    await page.waitForTimeout(800);
    expect(await page.evaluate(() => (globalThis as any).document.documentElement.getAttribute('data-pt-ext'))).toBe(chromeId);
    // The page's console call, its object argument read back through its handle (callFunctionOn).
    await page.evaluate(() => console.log('page-log', { a: 1 }));
    await page.mouse.click(50, 50);
    await page.evaluate(() => setTimeout(() => { throw new Error('page-err'); }));
    await page.waitForTimeout(500);
    const mine = logs.find((m) => m.text().startsWith('page-log'));
    expect(mine).toBeDefined();
    expect(await mine.args()[1].jsonValue()).toEqual({ a: 1 });
    expect(errors).toEqual(['page-err']);
    // Nothing of the content script: its console.log and its uncaught error on the click.
    expect(logs.map((m) => m.text()).filter((t) => t.startsWith('cs-log'))).toEqual([]);
    // Handles and locators.
    const body = await page.evaluateHandle(() => (globalThis as any).document.body);
    expect(await body.evaluate((e: any) => e.tagName)).toBe('BODY');
    expect(await page.locator('body').textContent()).toBe('hello');
  } finally { await browser.close().catch(() => {}); await b.stop(); }
}, 120_000);

test.skipIf(!chrome)('M2: every object id and context id an allowed method takes, and every event that carries one, is one the filter checks (this Chromium\'s protocol)', async () => {
  const f = require('./guest/cdp-filter.cjs');
  const b = await start([]);
  let proto: any;
  try { proto = await (await fetch(`http://127.0.0.1:${b.port}/json/protocol`)).json(); } finally { await b.stop(); }
  const types = new Map<string, any>();
  for (const d of proto.domains) for (const t of d.types ?? []) types.set(`${d.domain}.${t.id}`, t);
  // Each parameter path (`a`, `a[].b`, `a.b`) typed as `want`, through nested types.
  const paths = (dom: string, props: any[], want: Set<string>, pre = '', seen = new Set<string>()): Array<[string, string]> => (props ?? []).flatMap((x: any) => {
    const ref = x.$ref ?? x.items?.$ref, full = ref ? (ref.includes('.') ? ref : `${dom}.${ref}`) : null, name = `${pre}${x.name}${x.type === 'array' ? '[]' : ''}`;
    if (full && want.has(full)) return [[name, full] as [string, string]];
    return full && types.get(full)?.properties && !seen.has(full) ? paths(full.split('.')[0], types.get(full).properties, want, `${name}.`, new Set([...seen, full])) : [];
  });
  const ID_TYPES = new Set(['Runtime.RemoteObjectId', 'Runtime.ExecutionContextId']);
  const unchecked: string[] = [];
  for (const d of proto.domains) for (const c of d.commands ?? []) {
    const m = `${d.domain}.${c.name}`;
    if (!f.METHODS.has(m)) continue;
    for (const [p, type] of paths(d.domain, c.parameters, ID_TYPES)) {
      // An object id: a top-level *objectId / *ObjectId, or the objectId of a list's entries (objectIdsOf).
      if (type === 'Runtime.RemoteObjectId' && (/^(objectId|\w+ObjectId)$/.test(p) || /^\w+\[\]\.objectId$/.test(p))) continue;
      if (type === 'Runtime.ExecutionContextId' && (f.CONTEXT_PARAMS.get(m) ?? []).includes(p)) continue;
      unchecked.push(`${m} ${p}`);
    }
  }
  expect(unchecked).toEqual([]);
  // objectIdsOf finds each shape.
  expect(f.objectIdsOf({ objectId: 'a', promiseObjectId: 'b', arguments: [{ value: 1 }, { objectId: 'c' }], x: { objectId: 'deeper' } })).toEqual(['a', 'b', 'c']);
  // Events of the domains a client may reach that carry a remote object or name a context.
  const EVENT_TYPES = new Set(['Runtime.RemoteObject', 'Runtime.RemoteObjectId', 'Runtime.ExecutionContextId']);
  const domains = new Set([...f.METHODS].map((m: string) => m.split('.')[0]));
  const handled = new Set([...f.CONTEXT_EVENTS.keys(), ...f.OBJECT_EVENTS, 'Runtime.executionContextCreated', 'Runtime.executionContextDestroyed']);
  const carrying = proto.domains.filter((d: any) => domains.has(d.domain)).flatMap((d: any) => (d.events ?? [])
    .filter((e: any) => paths(d.domain, e.parameters, EVENT_TYPES).length).map((e: any) => `${d.domain}.${e.name}`));
  expect(carrying.filter((e: string) => !handled.has(e))).toEqual([]);
  expect(carrying.length).toBeGreaterThan(3);
}, 60_000);

// ── the third review: no isolated world on a restricted browser ─────────────

/** The third review's race.ts extension, its content script in `world` (undefined: the default, isolated). */
const raceExtension = (world?: string) => parseExtension(makeZip([
  { name: 'manifest.json', data: JSON.stringify({
    manifest_version: 3, name: 'probe-ext', version: '1', permissions: ['storage'], host_permissions: ['*://*/*'], background: { service_worker: 'sw.js' },
    content_scripts: [{ matches: ['http://*/*'], js: ['cs.js'], run_at: 'document_start', ...(world ? { world } : {}) }],
  }) },
  { name: 'sw.js', data: "chrome.storage.local.set({ secret: 'ext-secret-42' });" },
  // Marks the page, and says whether it saw any extension API where it runs.
  { name: 'cs.js', data: "document.documentElement.setAttribute('data-pt-main', typeof chrome === 'object' && chrome && chrome.storage ? 'ext-api' : 'page-only');" },
]));
const RACE_PROBE = "typeof chrome !== 'undefined' && chrome && chrome.storage ? 'EXT:' + chrome.runtime.id : 'page:' + location.hostname";

/** The review's race on one tab: context ids known on site A named while a cross-site navigation to
 *  B commits, by a burst (every id, every millisecond, for 1.5 s) or by evaluations that keep the
 *  old renderer busy. What each answer landed in, and what B's page says of the content script. */
async function race(wsUrl: string, strat: 'burst' | 'pending', n: number) {
  const c = await cdp(wsUrl);
  try {
    const t = await c.call('Target.createTarget', { url: 'about:blank' });
    const s = (await c.call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId as string;
    await c.call('Page.enable', {}, s); await c.call('Runtime.enable', {}, s);
    await c.call('Page.navigate', { url: `http://${SITE_HOST}:${site.port}/?n=${n}` }, s);
    await Bun.sleep(700);
    const frameId = (await c.call('Page.getFrameTree', {}, s)).result.frameTree.frame.id;
    for (let i = 0; i < 10; i++) await c.call('Page.createIsolatedWorld', { frameId, worldName: `w${i}` }, s);
    const ids = Array.from({ length: 16 }, (_, i) => i + 1);
    const pending: Promise<Msg>[] = [];
    void c.call('Page.navigate', { url: `http://${OTHER_HOST}:${site.port}/?n=${n}` }, s);
    if (strat === 'pending') {
      for (const id of ids) pending.push(c.call('Runtime.evaluate', { contextId: id, returnByValue: true, expression: `(() => { const e = Date.now() + 150; while (Date.now() < e) {} return ${RACE_PROBE}; })()` }, s));
    } else {
      for (const end = performance.now() + 1500; performance.now() < end; await Bun.sleep(1)) {
        for (const id of ids) pending.push(c.call('Runtime.evaluate', { contextId: id, returnByValue: true, expression: RACE_PROBE }, s));
      }
    }
    const answers = await Promise.all(pending);
    await Bun.sleep(500);
    const landed = answers.map(valueOf).filter((v): v is string => typeof v === 'string');
    const mark = valueOf(await c.call('Runtime.evaluate', { expression: "document.documentElement.getAttribute('data-pt-main')", returnByValue: true }, s));
    return { sent: answers.length, ext: landed.filter((v) => v.startsWith('EXT:')).length, inB: landed.filter((v) => v === `page:${OTHER_HOST}`).length, mark };
  } finally { c.close(); }
}

test.skipIf(!chrome)('R3: the review\'s race extension is refused for a restricted browser; a MAIN-world one loads behind the filter and the race reaches nothing beyond the page', async () => {
  // The race.ts extension as uploaded: its content script runs in an isolated world, a blocker, so
  // a restricted or sealed create refuses it (browserExtensions.int.test.ts R3 drives the route).
  const isolated = await raceExtension();
  expect(isolated.contentScriptWorlds).toEqual(['ISOLATED']);
  expect(restrictedBlockers(isolated)).toHaveLength(1);
  expect(restrictedBlockers(isolated)[0]).toStartWith('content_scripts[0] runs in an isolated world');
  // The same extension with its content script in the page's own world: no blocker.
  const main = await raceExtension('MAIN');
  expect(restrictedBlockers(main)).toEqual([]);
  for (const consoleEvents of [true, false]) {
    const root = tmp('pt-ext-root-');
    const chromeId = chromeIdForPath(`${root}/${ID}`);
    const b = await start(install(root, join(tmp('pt-ext-pol-'), 'pt-x-extensions.json'), ID, await packFiles(main.files), chromeId));
    try {
      // Loaded: its service worker runs (Chromium lists it).
      expect(verify(b.port, [chromeId])).toMatchObject({ ok: true });
      const ws = await proxy(b, filterOnly(FILTER), consoleEvents);
      let inB = 0;
      for (const [n, strat] of [[1, 'burst'], [2, 'pending'], [3, 'burst'], [4, 'pending']] as const) {
        const r = await race(ws, strat, n);
        // The content script ran in B's page world and saw no extension API; nothing landed in an extension's world.
        expect({ strat, consoleEvents, ext: r.ext, mark: r.mark }).toEqual({ strat, consoleEvents, ext: 0, mark: 'page-only' });
        inB += r.inB;
      }
      // The race is real here (old ids did land in B's renderer), and all it found there was the page.
      expect(inB).toBeGreaterThan(0);
      // A full client finds no extension world in a page at all; the only extension code is its
      // worker, which a restricted client may attach to but not command.
      const full = await cdp(await browserWs(b.port));
      const restricted = await cdp(ws);
      try {
        const t = await full.call('Target.createTarget', { url: SITE });
        const fs = (await full.call('Target.attachToTarget', { targetId: t.result.targetId, flatten: true })).result.sessionId as string;
        await full.call('Runtime.enable', {}, fs);
        await Bun.sleep(800);
        const origins = full.events.filter((e) => e.method === 'Runtime.executionContextCreated' && e.sessionId === fs).map((e) => String(e.params.context.origin));
        expect(origins.length).toBeGreaterThan(0);
        expect(origins.filter((o) => o.startsWith('chrome-extension://'))).toEqual([]);
        const sw = (await restricted.call('Target.getTargets')).result.targetInfos.find((x: any) => x.type === 'service_worker' && String(x.url).startsWith(`chrome-extension://${chromeId}/`));
        expect(sw).toBeDefined();
        const ss = (await restricted.call('Target.attachToTarget', { targetId: sw.targetId, flatten: true })).result?.sessionId as string;
        const r = await restricted.call('Runtime.evaluate', { expression: 'chrome.storage.local.get(null).then(JSON.stringify)', awaitPromise: true, returnByValue: true }, ss);
        expect(r.error?.message).toContain('which is not a web page');
      } finally { full.close(); restricted.close(); }
    } finally { await b.stop(); }
  }
}, 180_000);

// ── the policy, in a private mount namespace ────────────────────────────────

/** The namespace step: private tmpfs over /etc/opt (the policies Chrome for Testing reads) and
 *  /var/lib (the extensions at their guest paths, so the IDs are the guest's); the headful
 *  browser's policy (#4018, its extension keys) always; each bundle unpacked by the install step,
 *  which writes our policy file, and `screen-only` takes our policy file out again; then the
 *  command as this user. */
const NS_SH = `stage=$1 pdir=$2 mode=$3 node=$4 uid=$5 gid=$6; shift 6
mount -t tmpfs tmpfs /etc/opt && mount -t tmpfs tmpfs /var/lib || exit 1
mkdir -p "$pdir" && cp "$stage/pt-screen.json" "$pdir/" || exit 1
for b in "$stage"/bex_*.keep; do id=$(basename "$b" .keep); cp "$b" "$stage/$id.ptx"
  "$node" -e "$(cat "$stage/install.js")" /var/lib/pt-browser-ext "$pdir/pt-x-extensions.json" "$(cat "$stage/policy.json")" "$stage/flags" '' --load-extension= "$id=$stage/$id.ptx" | grep -q '"ok":true' || exit 1
done
[ "$mode" = ours ] || rm -f "$pdir/pt-x-extensions.json"
chmod -R a+rX /etc/opt /var/lib
setpriv --reuid="$uid" --regid="$gid" --init-groups "$@" &
echo $! >"$stage/pid.$mode"; wait`;

/** Chromium in the namespace with `bundles` (bex id -> PTX1) at their guest paths and `policy` as ours. */
async function inNamespace(bundles: Record<string, Buffer>, policy: object, mode: 'ours' | 'screen-only') {
  const stage = tmp('pt-ext-ns-');
  const node = Bun.spawnSync(['node', '-e', 'console.log(process.execPath)']).stdout.toString().trim();
  for (const [id, b] of Object.entries(bundles)) writeFileSync(join(stage, `${id}.keep`), b);
  writeFileSync(join(stage, 'install.js'), INSTALL_JS);
  writeFileSync(join(stage, 'ns.sh'), NS_SH);
  writeFileSync(join(stage, 'policy.json'), JSON.stringify(policy));
  writeFileSync(join(stage, 'pt-screen.json'), JSON.stringify({ ExtensionInstallBlocklist: ['*'], ExtensionSettings: { '*': { installation_mode: 'blocked' } } }));
  const wrap = ['sudo', '-n', 'unshare', '-m', 'sh', join(stage, 'ns.sh'), stage, EXTENSION_POLICY_FILE.replace(/\/[^/]+$/, ''), mode, node,
    String(process.getuid!()), String(process.getgid!()), 'env', `HOME=${homedir()}`];
  const dirsOf = Object.keys(bundles).map((id) => `/var/lib/pt-browser-ext/${id}`);
  return start([`--load-extension=${dirsOf.join(',')}`], wrap, join(stage, `pid.${mode}`));
}
const loaded = async (b: Chromium) => {
  const c = await cdp(await browserWs(b.port));
  try { return ((await c.call('Extensions.getExtensions')).result?.extensions ?? []).filter((e: any) => e.enabled).map((e: any) => e.id).sort(); }
  finally { c.close(); }
};
const guestId = (id: string) => chromeIdForPath(`/var/lib/pt-browser-ext/${id}`);

test.skipIf(!canUnshare)('a policy blocking \'*\' stops it loading; the extensions\' policy, sorting after it, lets it load', async () => {
  const bundle = { [ID]: await packFiles(parsed.files) };
  const blocked = await inNamespace(bundle, extensionPolicy([guestId(ID)]), 'screen-only');
  try { expect((await onPage(await browserWs(blocked.port), SITE, MARK)).value).toMatchObject({ ext: null }); }
  finally { await blocked.stop(); }
  const allowed = await inNamespace(bundle, extensionPolicy([guestId(ID)]), 'ours');
  try { expect((await onPage(await browserWs(allowed.port), SITE, MARK)).value).toMatchObject({ ext: guestId(ID) }); }
  finally { await allowed.stop(); }
}, 90_000);

test.skipIf(!canUnshare)('L8: the policy blocks an extension whose update URL is the Chrome Web Store\'s unless its ID is allowed', async () => {
  // An extension that names the Web Store as its update URL, as a store CRX does, beside ours. The
  // upload takes the field off ours (extensions.ts); here it is written straight to the bundle.
  const OTHER = 'bex_01KZE2E0000000000000000002';
  const store = (over: Record<string, unknown>) => packFiles(new Map([...parsed.files, ['manifest.json', Buffer.from(JSON.stringify({
    ...JSON.parse(parsed.files.get('manifest.json')!.toString()), ...over,
  }))]]));
  const WS = 'https://clients2.google.com/service/update2/crx';
  const withStore = await inNamespace({ [ID]: await store({ update_url: WS }), [OTHER]: await store({ update_url: WS, name: 'other' }) },
    extensionPolicy([guestId(ID)]), 'ours');
  try { expect(await loaded(withStore)).toEqual([guestId(ID)]); }
  finally { await withStore.stop(); }
  // The control: the same extension without that update URL loads, so the URL is what blocked it.
  const control = await inNamespace({ [ID]: await packFiles(parsed.files), [OTHER]: await store({ name: 'other' }) }, extensionPolicy([guestId(ID)]), 'ours');
  try { expect(await loaded(control)).toEqual([guestId(ID), guestId(OTHER)].sort()); }
  finally { await control.stop(); }
}, 120_000);

test.skipIf(!canUnshare)('H2: a restricted browser\'s policy keeps a page off the extension\'s own pages; its content script and worker still run', async () => {
  // An extension with storage, a web-accessible page and a service worker.
  const ext = await parseExtension(makeZip([
    ...probeExtension({
      permissions: ['storage'], background: { service_worker: 'sw.js' },
      web_accessible_resources: [{ resources: ['war.html'], matches: ['http://*/*'] }],
    }),
    { name: 'sw.js', data: "chrome.storage.local.set({ secret: 'ext-secret-8c1' });" },
    { name: 'war.html', data: '<title>war</title>' },
  ]));
  const war = `chrome-extension://${guestId(ID)}/war.html`;
  // A client's script on every new document, then a page that sends itself to the extension's page.
  const leak = async (b: Chromium) => onPage(await browserWs(b.port), `${SITE}go?to=${encodeURIComponent(war)}`,
    "location.protocol === 'chrome-extension:' ? (window.__leak || 'no script') : null", async (c, s) => {
      await c.call('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__leak = typeof (window.chrome && chrome.storage && chrome.storage.local);' }, s);
    });
  // Without chrome-extension://* (the policy of a browser that is not restricted): the page opens
  // it, and the client's script runs there with the extension's storage in reach.
  const open = await inNamespace({ [ID]: await packFiles(ext.files) }, extensionPolicy([guestId(ID)]), 'ours');
  try { expect(await leak(open)).toEqual({ url: war, value: 'object' }); }
  finally { await open.stop(); }
  const shut = await inNamespace({ [ID]: await packFiles(ext.files) }, extensionPolicy([guestId(ID)], { restricted: true }), 'ours');
  try {
    // Blocked by policy: the tab shows Chromium's error page, never the extension's document, so
    // the client's script never runs with the extension's powers.
    expect((await leak(shut)).value).toBeNull();
    // Still loaded, the content script still marks a page, and the worker still runs.
    expect(await loaded(shut)).toEqual([guestId(ID)]);
    expect((await onPage(await browserWs(shut.port), SITE, MARK)).value).toMatchObject({ ext: guestId(ID) });
    const targets = await (await fetch(`http://127.0.0.1:${shut.port}/json/list`)).json() as any[];
    expect(targets.some((t) => t.type === 'service_worker' && String(t.url).startsWith(`chrome-extension://${guestId(ID)}/`))).toBe(true);
  } finally { await shut.stop(); }
}, 120_000);
