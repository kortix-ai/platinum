// The CDP proxy's part 4 against a real Chromium: a client that enables Runtime (as Playwright and
// Puppeteer do on every page, frame and worker) costs the page nothing on console calls, and still
// gets the execution contexts it drives the page with: the main world it evaluates in, the worlds
// it names, a worker's, and new ones after each navigation, with its bindings in them.
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  const cache = join(homedir(), '.cache/ms-playwright');
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  return null;
}
const chrome = findChrome();
const PORT = 21000 + Math.floor(Math.random() * 8000);
const procs: { kill: (s?: number) => void }[] = [];
const profile = mkdtempSync(join(tmpdir(), 'pt-hide-test-'));
const profile2 = mkdtempSync(join(tmpdir(), 'pt-console-test-'));
afterAll(() => { for (const p of procs) p.kill(9); for (const d of [profile, profile2]) rmSync(d, { recursive: true, force: true }); });

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any };
async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>(); const events: Msg[] = [];
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); else events.push(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, events, close: () => w.close() };
}
const until = async (f: () => boolean, ms = 5000) => { for (const end = Date.now() + ms; !f() && Date.now() < end;) await Bun.sleep(20); return f(); };

// The console cost a page times: with a client's Runtime on, Chromium serializes every argument.
const PROBE = `(() => {
  const big = Array.from({ length: 200000 }, (_, i) => ({ i, s: 'x' + i }));
  const t0 = performance.now(); for (let i = 0; i < 20; i++) console.debug(big);
  let hit = false; Error.prepareStackTrace = () => { hit = true; return ''; }; console.debug(new Error('x')); Error.prepareStackTrace = undefined;
  return { ms: performance.now() - t0, hit };
})()`;

test.skipIf(!chrome)("a client's Runtime.enable costs the page nothing, and its contexts follow the page", async () => {
  procs.push(Bun.spawn([chrome!, '--headless=new', '--no-sandbox', `--remote-debugging-port=${PORT + 1}`, `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'],
    { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(PORT), PT_CHROMIUM_PORT: String(PORT + 1), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent' },
    stdout: 'ignore', stderr: 'inherit',
  }));
  // The page calls the client's binding while it is still being parsed (an inline script).
  // It also keeps the function it found then, as Playwright before 1.53 does, and calls it later.
  const page = (n: number) => `<title>p${n}</title><iframe src="/frame"></iframe><script>window.mark = ${n}; new Worker('/w.js'); report('parse ${n}'); window.held = report;</script>`;
  let n = 0;
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => {
    const path = new URL(req.url).pathname;
    if (path === '/w.js') return new Response('self.mark = "worker"', { headers: { 'content-type': 'text/javascript' } });
    if (path !== '/' && path !== '/frame') return new Response('', { status: 404 });
    return new Response(path === '/frame' ? '<script>window.mark = "frame"</script>' : page(++n), { headers: { 'content-type': 'text/html' } });
  } });
  procs.push({ kill: () => site.stop(true) });
  let c: Awaited<ReturnType<typeof cdp>> | null = null;
  for (let i = 0; i < 100 && !c; i++) { await Bun.sleep(100); c = await cdp(`ws://127.0.0.1:${PORT}/`).catch(() => null); }
  expect(c).not.toBeNull();
  const ev = c!.events;

  const { targetId } = await c!.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: s } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
  // What Playwright sends on a page: Page, a utility world for new documents, a binding, Runtime.
  await c!.send('Page.enable', {}, s);
  await c!.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, s);
  await c!.send('Page.addScriptToEvaluateOnNewDocument', { source: '', worldName: 'util' }, s);
  await c!.send('Runtime.addBinding', { name: 'report' }, s);
  expect(await c!.send('Runtime.enable', {}, s)).toEqual({});
  const contexts = () => ev.filter((m) => m.sessionId === s && m.method === 'Runtime.executionContextCreated').map((m) => m.params.context);
  const mainOf = (frameId: string) => contexts().filter((x) => x.auxData?.frameId === frameId && x.auxData.isDefault).at(-1)?.id;

  for (const round of [1, 2]) {
    const seen = contexts().length;
    await c!.send('Page.navigate', { url: `http://127.0.0.1:${site.port}/` }, s);
    expect(await until(() => contexts().slice(seen).some((x) => x.auxData?.frameId === targetId && x.auxData.isDefault)
      && contexts().slice(seen).some((x) => x.auxData?.frameId !== targetId && x.auxData?.isDefault))).toBe(true);
    if (round === 2) expect(ev.some((m) => m.sessionId === s && m.method === 'Runtime.executionContextsCleared')).toBe(true);
    // The id told for the main world is the page's main world: it sees the page's own globals.
    const main = mainOf(targetId);
    const r = await c!.send('Runtime.evaluate', { contextId: main, expression: 'window.mark', returnByValue: true }, s);
    expect(r.result.value).toBe(n);
    const frame = contexts().slice(seen).find((x) => x.auxData?.frameId !== targetId && x.auxData?.isDefault);
    expect((await c!.send('Runtime.evaluate', { contextId: frame.id, expression: 'window.mark', returnByValue: true }, s)).result.value).toBe('frame');
    // The named world is told too, and is not the main world.
    const util = contexts().slice(seen).find((x) => x.name === 'util' && x.auxData.frameId === targetId);
    expect(util.auxData).toEqual({ isDefault: false, type: 'isolated', frameId: targetId });
    expect((await c!.send('Runtime.evaluate', { contextId: util.id, expression: 'typeof window.mark', returnByValue: true }, s)).result.value).toBe('undefined');
    // The call the page made while it was parsed arrives, from its main world.
    expect(await until(() => ev.some((m) => m.method === 'Runtime.bindingCalled' && m.params.payload === `parse ${n}` && m.params.executionContextId === main))).toBe(true);
    // A call through the function the page kept at its start reaches the client too.
    await c!.send('Runtime.evaluate', { contextId: main, expression: `held("held ${round}")` }, s);
    expect(await until(() => ev.some((m) => m.method === 'Runtime.bindingCalled' && m.params.payload === `held ${round}`))).toBe(true);
    // The client's binding is in the new document, and calls from it name the main world.
    await c!.send('Runtime.evaluate', { contextId: main, expression: `report("round ${round}")` }, s);
    expect(await until(() => ev.some((m) => m.method === 'Runtime.bindingCalled' && m.params.payload === `round ${round}` && m.params.executionContextId === main))).toBe(true);
    // Console calls cost what they cost with no client at all, and run none of the page's code.
    const probe = (await c!.send('Runtime.evaluate', { contextId: main, expression: PROBE, returnByValue: true }, s)).result.value;
    expect(probe.hit).toBe(false);
    expect(probe.ms).toBeLessThan(50);
  }
  expect(ev.filter((m) => m.method === 'Runtime.consoleAPICalled')).toEqual([]);

  // The page's worker: Runtime enabled on its session, its context told, evaluated in.
  const attached = ev.filter((m) => m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker').at(-1)!;
  const ws = attached.params.sessionId;
  await c!.send('Runtime.enable', {}, ws);
  const wctx = ev.find((m) => m.sessionId === ws && m.method === 'Runtime.executionContextCreated')!.params.context;
  expect(wctx.auxData).toBeUndefined();
  expect((await c!.send('Runtime.evaluate', { contextId: wctx.id, expression: 'self.mark', returnByValue: true }, ws)).result.value).toBe('worker');
  c!.close();
}, 30_000);

// A browser created with console_events: the client's Runtime domain reaches Chromium, so it hears
// the page's console messages and errors (Chromium's own contexts too), and with the fingerprint on
// the init script's console guard keeps the page's Error.prepareStackTrace from running.
test.skipIf(!chrome)('with console_events the client gets console messages and page errors, and the console guard holds', async () => {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const fp = fingerprintFor('e2e-console', { country: 'DE' }, version);
  procs.push(Bun.spawn([chrome!, '--headless=new', '--no-sandbox', `--remote-debugging-port=${PORT + 3}`, `--user-data-dir=${profile2}`, '--no-first-run', 'about:blank'],
    { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...process.env, ...fingerprintEnv(fp), PT_PROXY_PORT: String(PORT + 2), PT_CHROMIUM_PORT: String(PORT + 3), PT_PROXY_HOST: '127.0.0.1',
      PT_BROWSER_FP_FILE: '/nonexistent', PT_BROWSER_CONSOLE_EVENTS: '1' } as Record<string, string>,
    stdout: 'ignore', stderr: 'inherit',
  }));
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(
    '<title>c</title><script>console.log("hello from the page"); setTimeout(() => { throw new Error("boom") }, 10)</script>',
    { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  let c: Awaited<ReturnType<typeof cdp>> | null = null;
  for (let i = 0; i < 100 && !c; i++) { await Bun.sleep(100); c = await cdp(`ws://127.0.0.1:${PORT + 2}/`).catch(() => null); }
  expect(c).not.toBeNull();
  const ev = c!.events;
  const { targetId } = await c!.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: s } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
  await c!.send('Page.enable', {}, s);
  await c!.send('Runtime.enable', {}, s);
  await c!.send('Page.navigate', { url: `http://127.0.0.1:${site.port}/` }, s);
  expect(await until(() => ev.some((m) => m.method === 'Runtime.exceptionThrown'))).toBe(true);
  const logged = ev.filter((m) => m.sessionId === s && m.method === 'Runtime.consoleAPICalled');
  expect(logged.map((m) => [m.params.type, m.params.args[0]?.value])).toContainEqual(['log', 'hello from the page']);
  expect(ev.find((m) => m.method === 'Runtime.exceptionThrown')!.params.exceptionDetails.exception.description).toStartWith('Error: boom');
  // Chromium's own contexts (a proxy-made one has no uniqueId).
  const main = ev.filter((m) => m.sessionId === s && m.method === 'Runtime.executionContextCreated' && m.params.context.auxData?.isDefault).at(-1)!.params.context;
  expect(typeof main.uniqueId).toBe('string');
  // The guard: the page's own formatter does not run, and console.table reaches the client as a log.
  const r = await c!.send('Runtime.evaluate', { contextId: main.id, returnByValue: true, expression: `(() => {
    let hit = false; Error.prepareStackTrace = () => { hit = true; return ''; }; console.log(new Error('x')); Error.prepareStackTrace = undefined;
    console.table([{ a: 1 }]); return hit; })()` }, s);
  expect(r.result.value).toBe(false);
  expect(await until(() => ev.some((m) => m.method === 'Runtime.consoleAPICalled' && m.params.args[0]?.preview?.subtype === 'array'))).toBe(true);
  expect(ev.filter((m) => m.method === 'Runtime.consoleAPICalled').map((m) => m.params.type)).not.toContain('table');
  c!.close();
}, 30_000);

// Playwright itself, through the first test's proxy and Chromium, where it is installed
// (PT_TEST_PLAYWRIGHT: its package directory, as for restricted.e2e.test.ts): setContent waits
// for a console message it logs from its utility world, and an exposed function may be called by
// the page while it is parsed.
const playwright = await import(process.env.PT_TEST_PLAYWRIGHT ?? 'playwright-core').catch(() => null) as any;
test.skipIf(!chrome || !playwright)('Playwright: setContent, a frame\'s setContent and an exposed function called while parsing work, and console calls cost nothing', async () => {
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => {
    const path = new URL(req.url).pathname;
    const body = path === '/early' ? '<script>window.got = []; Promise.resolve(window.ptEarly("parse")).then((v) => window.got.push(v), (e) => window.got.push("ERR " + e.message));</script>'
      : path === '/frames' ? '<iframe src="/plain"></iframe>' : '<p>plain</p><script>console.log("plain loaded")</script>';
    return new Response(body, { headers: { 'content-type': 'text/html' } });
  } });
  procs.push({ kill: () => site.stop(true) });
  const browser = await playwright.chromium.connectOverCDP(`ws://127.0.0.1:${PORT}/`);
  const page = await browser.contexts()[0].newPage();
  const logged: string[] = [];
  page.on('console', (m: any) => logged.push(m.text()));
  for (let i = 0; i < 3; i++) {
    await page.setContent(`<h1 id=h>set ${i}</h1>`, { timeout: 5000 });
    expect(await page.textContent('#h')).toBe(`set ${i}`);
  }
  await page.goto(`http://127.0.0.1:${site.port}/frames`);
  const frame = page.frames()[1];
  await frame.setContent('<b id=x>in frame</b>', { timeout: 5000 });
  expect(await frame.textContent('#x')).toBe('in frame');
  await page.exposeFunction('ptEarly', (x: string) => `ack:${x}`);
  await page.goto(`http://127.0.0.1:${site.port}/early`);
  await page.waitForFunction(() => (globalThis as any).got.length, null, { timeout: 5000 });
  expect(await page.evaluate(() => (globalThis as any).got)).toEqual(['ack:parse']);
  await page.goto(`http://127.0.0.1:${site.port}/plain`);
  expect(logged).not.toContain('plain loaded');
  const probe = await page.evaluate(PROBE);
  expect(probe.hit).toBe(false);
  expect(probe.ms).toBeLessThan(50);
  await browser.close();
}, 60_000);
