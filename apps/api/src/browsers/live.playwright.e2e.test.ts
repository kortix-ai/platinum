// The handoff lock as a Playwright agent meets it: Playwright (playwright-core, connectOverCDP)
// through the control plane's relay (liveRelay.ts, as the preview gateway runs it) to the real CDP
// proxy (guest/cdp-proxy.cjs, full access) and a real Chromium with the guest's switches. While a
// person holds the browser, page.evaluate, a locator's click and fill, page.goto and
// keyboard.type each fail at once with why ("a person has control of this browser (handoff …);
// retry once it ends"), under block "all" and "input", and none of them reaches the page; once the
// handoff ends the same Playwright session evaluates, fills and clicks again, in contexts the
// person navigated to during it too. The person acts straight on Chromium's DevTools port, as the
// handoff's own live link reaches it (a live link is never held).
// Skipped where no Chromium is found (PT_TEST_CHROME, or Playwright's cache), or no playwright-core.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from './image';
import { forwardSandboxProxyMessage } from '../sandboxProxy';
import { prepareGuestWebSocket } from '../../../edge/src/guestWebSocket';
import { _test, cdpMessage, tagCdpSocket } from './liveRelay';
import type { HandoffBlock } from './liveScope';
import type { HandoffRecord } from './live';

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
const playwright = await import('playwright-core').catch(() => null);
const skip = !chrome || !playwright;
const SBX = 'sbx_01KXPW00000000000000000000';
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
let guestPort = 0;
let browser: Browser;
let context: BrowserContext;

// A button that names its click in the title, a field, and a button for the person, at known places.
const PAGE = (title: string) => `<title>${title}</title><style>body{margin:0}button,input{position:absolute;left:0;width:300px;height:80px}</style>
<button id=go style="top:0" onclick="document.title='clicked'">go</button><input id=pw style="top:100px">
<button id=person style="top:200px" onclick="document.title='person'">person</button>`;
/** A page whose main thread is busy from 300 ms after it loads, for 1.5 s: an evaluate sent then
 *  is answered only after it. */
const BUSY = `<script>setTimeout(() => { const t = Date.now(); while (Date.now() - t < 1500); }, 300)</script>`;
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req) => {
    const path = new URL(req.url).pathname;
    return new Response(PAGE(path === '/next' ? 'next' : 'ready') + (path === '/busy' ? BUSY : ''), { headers: { 'content-type': 'text/html' } });
  },
});
const SITE = () => `http://127.0.0.1:${site.port}/`;

// The control plane, as far as an agent's socket goes (live.e2e.test.ts has the same, with links).
const cp = Bun.serve<any>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const data: any = { kind: 'sandbox-proxy', sbxId: SBX, previewPort: 3000, pendingFromClient: [], pendingBytes: 0 };
    _test.markFresh();
    await tagCdpSocket(data);
    data.prepared = await prepareGuestWebSocket({ hostname: '127.0.0.1', port: guestPort, pathAndQs: '/', headers: {} },
      { maxMessageBytes: 64 << 20, pendingBufferBytes: 16 << 20 }, { log: () => {} });
    return srv.upgrade(req, { data }) ? undefined : new Response('no upgrade', { status: 400 });
  },
  websocket: {
    open(ws) { ws.data.prepared.attach(ws.data.wrapClient?.(ws) ?? ws); },
    message(ws, m) { if (!cdpMessage(ws as any, m as string)) forwardSandboxProxyMessage(ws as any, m as string); },
    drain(ws) { ws.data.prepared?.drain(); },
    close(ws) { try { ws.data.prepared?.close(1000, 'client closed'); } catch { /* gone */ } },
  },
});

beforeAll(async () => {
  // The handoffs here are set by the tests, not read from a database.
  _test.setPolling(false);
  if (skip) return;
  // Below the kernel's ephemeral range (32768 and up), above live.e2e.test.ts's (21000-29999).
  const port = 30000 + Math.floor(Math.random() * 1300) * 2;
  const profile = mkdtempSync(join(tmpdir(), 'pt-live-pw-'));
  dirs.push(profile);
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} about:blank`], { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'guest/cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1',
      PT_CDP_FILTER_FILE: join(profile, 'no-filter-here.cjs'), PT_CDP_DOWNLOAD_DIR: join(profile, 'downloads') } as Record<string, string>,
    stdout: 'ignore', stderr: 'ignore',
  }));
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${port + 1}/json/version`).then((r) => r.ok, () => false)) break;
  }
  guestPort = port;
  browser = await playwright!.chromium.connectOverCDP(`ws://127.0.0.1:${cp.port}/`);
  context = browser.contexts()[0]!;
});
afterAll(async () => {
  await browser?.close().catch(() => {});
  for (const p of procs) p.kill(9);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  site.stop(true); cp.stop(true); _test.reset();
});

const record = (id: string, block: HandoffBlock): HandoffRecord => ({
  id, browser_id: 'brw_PW', org_id: 'org_pw', sandbox_id: SBX, status: 'active', block, instructions: 'Enter the code',
  link_id: 'lvl_H', started_at: new Date().toISOString(), expires_at: new Date(Date.now() + 120_000).toISOString(), ended_at: null, note: null,
});
/** A handoff on this browser for the duration of `run`, ended (done) however `run` goes. */
async function handoff<T>(id: string, block: HandoffBlock, run: () => Promise<T>): Promise<T> {
  const h = record(id, block);
  _test.started(h);
  try { return await run(); } finally { _test.ended({ ...h, status: 'done', ended_at: new Date().toISOString() }); }
}

/** A page of the agent's on the test site, and its target id (read before any handoff). */
async function agentPage(path = '') {
  const page = await context.newPage();
  await page.goto(`${SITE()}${path}`);
  const s = await context.newCDPSession(page);
  const { targetInfo } = await s.send('Target.getTargetInfo');
  await s.detach();
  return { page, targetId: targetInfo.targetId };
}

/** The person, on the tab itself (Chromium's DevTools port, not through the relay). */
async function person(targetId: string) {
  const w = new WebSocket(`ws://127.0.0.1:${guestPort + 1}/devtools/page/${targetId}`);
  await new Promise((r, j) => { w.onopen = r; w.onerror = () => j(new Error('no connection to the tab')); });
  let n = 0;
  const pend = new Map<number, (m: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); pend.get(x.id)?.(x); };
  const call = (method: string, params: object = {}) => new Promise<any>((r) => { const i = ++n; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params })); });
  return {
    read: async (expression: string) => (await call('Runtime.evaluate', { expression, returnByValue: true })).result?.result?.value,
    navigate: async (url: string) => { await call('Page.navigate', { url }); await Bun.sleep(700); },
    click: async (x: number, y: number) => {
      await call('Page.bringToFront');
      for (const type of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      await Bun.sleep(200);
    },
    close: () => w.close(),
  };
}

type Outcome = { ms: number; error?: string; value?: unknown };
/** What one Playwright call ends with, and how long it took. */
async function outcome(run: () => Promise<unknown>): Promise<Outcome> {
  const t0 = performance.now();
  try {
    const value = await run();
    return { ms: Math.round(performance.now() - t0), value };
  } catch (e) {
    return { ms: Math.round(performance.now() - t0), error: (e as Error).message.split('\n')[0] };
  }
}
const ACTION_TIMEOUT = 10_000;
const actions = (page: Page) => ({
  evaluate: () => page.evaluate('document.title = "agent", document.title'),
  click: () => page.locator('#go').click({ timeout: ACTION_TIMEOUT }),
  fill: () => page.locator('#pw').fill('agent-typed', { timeout: ACTION_TIMEOUT }),
  goto: () => page.goto(`${SITE()}next?agent`, { timeout: ACTION_TIMEOUT }),
  type: () => page.keyboard.type('agent-typed'),
});
const told = (r: Record<string, Outcome>) => Object.entries(r).map(([k, v]) => `${k} ${v.ms} ms "${v.error ?? `ok ${JSON.stringify(v.value)}`}"`).join('; ');
function expectHeld(r: Outcome, handoffId: string) {
  expect(r.error).toContain(`a person has control of this browser (handoff ${handoffId})`);
  expect(r.error).toContain('retry once it ends');
  // At once: not a locator retrying until its timeout.
  expect(r.ms).toBeLessThan(ACTION_TIMEOUT / 2);
}

test.skipIf(skip)('block "all": evaluate, click, fill, goto and type fail at once with the handoff, and none of them reaches the page', async () => {
  const { page, targetId } = await agentPage();
  expect(await page.evaluate<string>('document.title')).toBe('ready');
  const p = await person(targetId);
  const tried: Record<string, Outcome> = {};
  await handoff('hnd_PW_ALL', 'all', async () => {
    for (const [name, run] of Object.entries(actions(page))) tried[name] = await outcome(run);
    // What the person sees: nothing the agent tried happened.
    expect({ title: await p.read('document.title'), typed: await p.read('pw.value'), url: await p.read('location.href') })
      .toEqual({ title: 'ready', typed: '', url: SITE() });
  });
  console.log(`[live pw] block all, during: ${told(tried)}`);
  for (const r of Object.values(tried)) expectHeld(r, 'hnd_PW_ALL');
  // evaluate and the locator actions surface the refusal itself, not Playwright's navigation guess
  // (its message is prefixed with the call's name: "evaluate:", or "page.evaluate:" in some bindings).
  expect(tried.evaluate!.error).toMatch(/^(page\.)?evaluate: Error: Runtime\.callFunctionOn is refused/);
  expect(tried.click!.error).toMatch(/^(locator\.)?click: Error: Runtime\.evaluate is refused/);
  expect(JSON.stringify(tried)).not.toContain('Execution context was destroyed');
  // After it, the same session: the locator's context was set up during the handoff and refused.
  const after = { evaluate: await outcome(() => page.evaluate('document.title')), click: await outcome(() => page.locator('#go').click({ timeout: ACTION_TIMEOUT })) };
  console.log(`[live pw] block all, after: ${told(after)}`);
  expect(after.evaluate.value).toBe('ready');
  expect(after.click.error).toBeUndefined();
  expect(await p.read('document.title')).toBe('clicked');
  p.close();
  await page.close();
}, 60_000);

test.skipIf(skip)('block "input": the agent reads; click, fill, goto and type fail at once with the handoff; the person\'s own click lands', async () => {
  const { page, targetId } = await agentPage();
  const p = await person(targetId);
  const tried: Record<string, Outcome> = {};
  await handoff('hnd_PW_INPUT', 'input', async () => {
    tried.read = await outcome(() => page.evaluate('document.title'));
    const { evaluate: _, ...acting } = actions(page);
    for (const [name, run] of Object.entries(acting)) tried[name] = await outcome(run);
    // A refused locator click leaves nothing between the person and the page.
    await p.click(150, 240);
    tried.after = await outcome(() => page.evaluate('document.title'));
  });
  console.log(`[live pw] block input, during: ${told(tried)}`);
  expect(tried.read!.value).toBe('ready');
  for (const name of ['click', 'fill', 'goto', 'type']) expectHeld(tried[name]!, 'hnd_PW_INPUT');
  expect(tried.click!.error).toMatch(/^(locator\.)?click: Error: Input\.dispatchMouseEvent is refused/);
  expect(tried.after!.value).toBe('person');
  expect(await p.read('pw.value')).toBe('');
  expect(await p.read('location.href')).toBe(SITE());
  // After it: the same session acts.
  await page.locator('#pw').fill('after', { timeout: ACTION_TIMEOUT });
  await page.locator('#go').click({ timeout: ACTION_TIMEOUT });
  expect([await page.evaluate('document.title'), await p.read('pw.value')]).toEqual(['clicked', 'after']);
  p.close();
  await page.close();
}, 60_000);

test.skipIf(skip)('after a handoff the person navigated in, the same Playwright session evaluates, fills and clicks: no reconnect', async () => {
  // a: the agent has evaluated in it; b: a context made before the handoff that the agent never used.
  const a = await agentPage();
  expect(await a.page.evaluate<string>('document.title')).toBe('ready');
  const b = await agentPage('?b');
  const pa = await person(a.targetId);
  const during: Record<string, Outcome> = {};
  await handoff('hnd_PW_NAV', 'all', async () => {
    // The person logs in, say: the tab moves to a new document, with new contexts.
    await pa.navigate(`${SITE()}next`);
    during.aEvaluate = await outcome(() => a.page.evaluate('document.title'));
    during.aFill = await outcome(() => a.page.locator('#pw').fill('x', { timeout: ACTION_TIMEOUT }));
    during.bEvaluate = await outcome(() => b.page.evaluate('document.title'));
    during.bClick = await outcome(() => b.page.locator('#go').click({ timeout: ACTION_TIMEOUT }));
  });
  for (const r of Object.values(during)) expectHeld(r, 'hnd_PW_NAV');
  // Every one of those set its context up during the handoff and was refused: Playwright keeps that
  // outcome for the context's life unless the context is announced again.
  const after = {
    aEvaluate: await outcome(() => a.page.evaluate('document.title')),
    aFill: await outcome(() => a.page.locator('#pw').fill('after', { timeout: ACTION_TIMEOUT })),
    aClick: await outcome(() => a.page.locator('#go').click({ timeout: ACTION_TIMEOUT })),
    bEvaluate: await outcome(() => b.page.evaluate('document.title')),
    bClick: await outcome(() => b.page.locator('#go').click({ timeout: ACTION_TIMEOUT })),
  };
  console.log(`[live pw] person navigated during block all: during ${told(during)}; after ${told(after)}; a.url ${a.page.url()}`);
  expect(after.aEvaluate.value).toBe('next');
  for (const r of Object.values(after)) expect(r.error).toBeUndefined();
  expect([await pa.read('document.title'), await pa.read('pw.value')]).toEqual(['clicked', 'after']);
  expect(a.page.url()).toBe(`${SITE()}next`);
  expect(await b.page.evaluate<string>('document.title')).toBe('clicked');
  pa.close();
  await a.page.close();
  await b.page.close();
}, 60_000);

test.skipIf(skip)('block "all": an evaluate in flight when the handoff starts fails with the handoff; the next one runs after it', async () => {
  const { page } = await agentPage();
  const pending = outcome(() => page.evaluate('new Promise((r) => setTimeout(() => r(document.title), 1500))'));
  await Bun.sleep(300);
  const r = await handoff('hnd_PW_LATE', 'all', () => pending);
  console.log(`[live pw] block all, evaluate in flight: ${told({ evaluate: r })}`);
  expect(r.error).toContain('the answer is withheld: a person has control of this browser (handoff hnd_PW_LATE); retry once it ends');
  expect(r.value).toBeUndefined();
  expect(await page.evaluate<string>('document.title')).toBe('ready');
  await page.close();
}, 30_000);

test.skipIf(skip)('block "all": a context set up by an evaluate in flight when the handoff starts works once it ends', async () => {
  // The review's probe: the first evaluate in a fresh context sends Playwright's set-up of the
  // context first; the page is busy, so the handoff starts while it is in flight and its answer is
  // withheld. Playwright keeps that outcome for the context unless the context is announced again.
  const { page } = await agentPage('busy');
  await Bun.sleep(450);
  const first = outcome(() => page.evaluate('document.title'));
  await Bun.sleep(100);
  const during = await handoff('hnd_PW_SETUP', 'all', () => first);
  await Bun.sleep(200);
  const after = {
    evaluate: await outcome(() => page.evaluate('document.title')),
    again: await outcome(() => page.evaluate('document.title')),
    click: await outcome(() => page.locator('#go').click({ timeout: ACTION_TIMEOUT })),
  };
  console.log(`[live pw] block all, set-up in flight: during ${told({ evaluate: during })}; after ${told(after)}`);
  expect(during.error).toContain('the answer is withheld: a person has control of this browser (handoff hnd_PW_SETUP); retry once it ends');
  expect([after.evaluate.value, after.again.value]).toEqual(['ready', 'ready']);
  expect(after.click.error).toBeUndefined();
  expect(await page.evaluate<string>('document.title')).toBe('clicked');
  await page.close();
}, 30_000);

test.skipIf(skip)('block "all": handles the agent took before the handoff still work after it, past a withheld answer in their tab', async () => {
  // The review's probe: an ElementHandle and a JSHandle taken before the handoff, and a
  // page.evaluate in flight when it starts (withheld). Only a context whose set-up was refused or
  // withheld is announced again; these were set up before, so their handles stay.
  const { page } = await agentPage();
  const el = (await page.$('#go'))!;
  const body = await page.evaluateHandle('document.body');
  const late = outcome(() => page.evaluate('new Promise((r) => setTimeout(() => r(1), 800))'));
  await Bun.sleep(200);
  const during = await handoff('hnd_PW_HANDLES', 'all', () => late);
  await Bun.sleep(200);
  const after = {
    elEvaluate: await outcome(() => el.evaluate((e: any) => e.id)),
    elClick: await outcome(() => el.click({ timeout: ACTION_TIMEOUT })),
    bodyEvaluate: await outcome(() => body.evaluate((b: any) => b.tagName)),
    evaluate: await outcome(() => page.evaluate('document.title')),
  };
  console.log(`[live pw] block all, handles: during ${told({ evaluate: during })}; after ${told(after)}`);
  expect(during.error).toContain('the answer is withheld: a person has control of this browser (handoff hnd_PW_HANDLES); retry once it ends');
  expect([after.elEvaluate.value, after.bodyEvaluate.value, after.evaluate.value]).toEqual(['go', 'BODY', 'clicked']);
  expect(after.elClick.error).toBeUndefined();
  await page.close();
}, 30_000);
