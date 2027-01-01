// The guest's Chromium switches, fingerprint env and CDP proxy, run for real against a local
// Chromium, with a client that does what Playwright and Puppeteer do (Runtime.enable on its page).
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../image';
import { type Fingerprint, fingerprintEnv, fingerprintFor } from '../fingerprint';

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
// Below Linux's ephemeral range (32768-60999): an outgoing connection from a test running beside
// this one takes its local port from that range, and held a port picked there (EADDRINUSE on CI).
const PORT = 26000 + Math.floor(Math.random() * 2000);
const procs: { kill: (s?: number) => void }[] = [];
const profiles: string[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of profiles) rmSync(d, { recursive: true, force: true }); });
const chromeVersion = () => /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];

async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}

/** Chromium with the guest's switches and the fingerprint's env, the CDP proxy (on `port`, Chromium
 *  on the next) in front of it, and a client of the proxy once it answers. */
async function launch(fp: Fingerprint, port: number) {
  const profile = mkdtempSync(join(tmpdir(), 'pt-guest-test-'));
  profiles.push(profile);
  const env = { ...process.env, ...fingerprintEnv(fp) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'inherit',
  }));
  let c: Awaited<ReturnType<typeof cdp>> | null = null;
  for (let i = 0; i < 100 && !c; i++) { await Bun.sleep(100); c = await cdp(`ws://127.0.0.1:${port}/`).catch(() => null); }
  expect(c).not.toBeNull();
  return c!;
}

const PROBE = `(async () => {
  let hit = 0; const was = Error.prepareStackTrace;
  Error.prepareStackTrace = () => { hit++; return ''; };
  console.log(new Error('a')); console.log({ e: new Error('b') }); const o = {}; Error.captureStackTrace(o); console.log(o);
  Error.prepareStackTrace = was;
  const big = Array.from({ length: 50 }, () => Object.fromEntries(Array.from({ length: 500 }, (_, i) => [i, i])));
  // Best of 5 after one warm call each: a single cold call measured the table's warm-up, not its cost
  // (7.1 ms against a 0.2 ms log on a loaded CI runner, 2026-12-03).
  const best = (f) => { f(); let m = Infinity; for (let i = 0; i < 5; i++) { const t = performance.now(); f(); m = Math.min(m, performance.now() - t); } return m; };
  const tableMs = best(() => console.table(big)); const logMs = best(() => console.log(big));
  const gl = document.createElement('canvas').getContext('webgl'); const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
  const net = (c) => [c.rtt, c.downlink, c.effectiveType];
  // A worker loaded from the site's URL (the server's /w.js), and about:blank frames, one moved to
  // this page's URL by document.open.
  const urlWorker = await new Promise((res) => { const w = new Worker('/w.js'); w.onmessage = (e) => res(e.data); });
  const blank = document.createElement('iframe'); document.body.append(blank);
  const opened = document.createElement('iframe'); document.body.append(opened);
  opened.contentDocument.open(); opened.contentDocument.write('<p>x</p>'); opened.contentDocument.close();
  const worker = await new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob([
    'let h=0;Error.prepareStackTrace=()=>{h++};console.log(new Error("w"));Error.prepareStackTrace=undefined;'
    + 'const c=new OffscreenCanvas(1,1).getContext("webgl");const e=c&&c.getExtension("WEBGL_debug_renderer_info");'
    + 'postMessage({h,ua:navigator.userAgent,hc:navigator.hardwareConcurrency,dm:navigator.deviceMemory,gl:c&&c.getParameter(e.UNMASKED_RENDERER_WEBGL),rtt:navigator.connection.rtt,dl:navigator.connection.downlink,ect:navigator.connection.effectiveType})']))); w.onmessage = (e) => res(e.data); });
  return {
    hit, worker, tableMs, logMs, ua: navigator.userAgent, brands: navigator.userAgentData.brands.map((b) => b.brand),
    hc: navigator.hardwareConcurrency, dm: navigator.deviceMemory, gl: gl && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
    screen: [screen.width, screen.height, screen.availHeight], outer: [outerWidth, outerHeight],
    langs: navigator.languages, locale: Intl.DateTimeFormat().resolvedOptions().locale, tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    voices: speechSynthesis.getVoices().length, notification: typeof Notification, devices: (await navigator.mediaDevices.enumerateDevices()).length,
    rtt: navigator.connection.rtt, dl: navigator.connection.downlink, ect: navigator.connection.effectiveType,
    nets: { page: net(navigator.connection), urlWorker, blank: net(blank.contentWindow.navigator.connection), opened: net(opened.contentWindow.navigator.connection) },
    native: [Navigator.prototype.__lookupGetter__('deviceMemory'), WebGLRenderingContext.prototype.getParameter, console.log, Function.prototype.toString]
      .map((f) => Function.prototype.toString.call(f)),
    // A frame's toString on this realm's functions (each realm has its own registry).
    frame: (() => { const f = document.createElement('iframe'); document.body.append(f); const ts = f.contentWindow.Function.prototype.toString;
      return [ts.call(Navigator.prototype.__lookupGetter__('deviceMemory')), ts.call(Function.prototype.toString)]; })(),
    symbols: Object.getOwnPropertySymbols(window).length,
    cyclic: (() => { const f = Function.prototype.toString; try { Object.setPrototypeOf(f, Object.create(f)); return 'no error'; } catch (e) { return e.constructor.name; } finally { Object.setPrototypeOf(f, Function.prototype); } })(),
  };
})()`;

test.skipIf(!chrome)('a client with Runtime on sees the fingerprint, in the page and its worker, and no CDP', async () => {
  const fp = fingerprintFor('e2e', { country: 'DE' }, chromeVersion());
  const c = await launch(fp, PORT);
  // A page of its own origin, as any site (a data: URL is opaque and may not start a blob Worker).
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (q) => new URL(q.url).pathname === '/w.js'
    ? new Response('const c=navigator.connection;postMessage([c.rtt,c.downlink,c.effectiveType])', { headers: { 'content-type': 'text/javascript' } })
    : new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  const { targetId } = await c.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  // The target opens on about:blank and then commits the site: probe the site's own document,
  // not the blank one its commit destroys ("Execution context was destroyed").
  for (let i = 0, host = null; i < 100 && host !== `127.0.0.1:${site.port}`; i++) {
    await Bun.sleep(100);
    host = (await c.send('Runtime.evaluate', { expression: 'document.readyState === "complete" && location.host', returnByValue: true }, sessionId)).result?.value;
  }
  const res = await c.send('Runtime.evaluate', { expression: PROBE, awaitPromise: true, returnByValue: true }, sessionId);
  expect(res.exceptionDetails).toBeUndefined();
  const r = res.result.value;
  c.close();

  expect(r.hit).toBe(0);
  expect(r.worker.h).toBe(0);
  expect(r.ua).toBe(fp.userAgent);
  expect(r.worker.ua).toBe(fp.userAgent);
  expect(r.brands).toContain('Google Chrome');
  expect([r.hc, r.worker.hc]).toEqual([fp.hardwareConcurrency, fp.hardwareConcurrency]);
  expect([r.dm, r.worker.dm]).toEqual([fp.deviceMemory, fp.deviceMemory]);
  expect([r.gl, r.worker.gl]).toEqual([fp.webgl.renderer, fp.webgl.renderer]);
  // navigator.connection as Chromium shows it: on the page's host, the drawn figures times a
  // multiplier of 0.90 to 1.10, then rounded; in the blob worker (no host), only rounded.
  const { rtt, downlink, effectiveType } = fp.network;
  const steps = Array.from({ length: 21 }, (_, i) => 0.9 + i / 100);
  expect(steps.map((m) => Math.round(rtt * m / 50) * 50)).toContain(r.rtt);
  expect(steps.map((m) => Math.round(Math.min(downlink * m, 10) * 20) / 20)).toContain(r.dl);
  expect([r.worker.rtt, r.worker.dl]).toEqual([Math.round(rtt / 50) * 50, downlink]);
  expect([r.ect, r.worker.ect]).toEqual([effectiveType, effectiveType]);
  // As in Chromium: a worker from the site's URL reads the page's figures, an about:blank frame the
  // host-less ones until document.open gives it the page's URL. (This fingerprint's figures differ
  // between the page's host and none: 9.8 against 10 Mbit/s.)
  const hostless = [Math.round(rtt / 50) * 50, downlink, effectiveType];
  expect(r.nets.page).not.toEqual(hostless);
  expect(r.nets).toEqual({ page: r.nets.page, urlWorker: r.nets.page, blank: hostless, opened: r.nets.page });
  expect(effectiveType).toBe('4g');
  expect(r.screen).toEqual([fp.screen.width, fp.screen.height, fp.screen.height - fp.workArea.top - fp.workArea.bottom]);
  expect(r.outer).toEqual([fp.window.width, fp.window.height]);
  expect(r.langs).toEqual(fp.languages);
  expect(r.locale).toBe(fp.languages[0]);
  expect(r.tz).toBe(fp.timezone);
  expect(r.voices).toBe(fp.voices.length);
  expect(r.notification).toBe('function');
  expect(r.devices).toBe(3);
  expect(r.native).toEqual(['function get deviceMemory() { [native code] }', 'function getParameter() { [native code] }',
    'function log() { [native code] }', 'function toString() { [native code] }']);
  expect(r.cyclic).toBe('TypeError');
  expect(r.frame).toEqual(['function get deviceMemory() { [native code] }', 'function toString() { [native code] }']);
  expect(r.symbols).toBe(0);
  // A table of a large object costs what it costs with no client: the client's Runtime.enable
  // never reaches Chromium (cdp-proxy.cjs part 4). With it on, Chromium previews every row of it
  // for the client: 52-56 ms here, against 0-0.2 ms.
  expect(r.tableMs).toBeLessThan(10);
}, 30_000);

// What a global reports: navigator.platform and its getter's source text (a worker's own
// WorkerNavigator's), its cores and memory. What follows it sends the result back.
const PLATFORM_OF = 'const ptPlatform=()=>({p:navigator.platform,t:Function.prototype.toString.call('
  + 'Object.getOwnPropertyDescriptor(self.WorkerNavigator?WorkerNavigator.prototype:Navigator.prototype,"platform").get),'
  + 'hc:navigator.hardwareConcurrency,dm:navigator.deviceMemory});';
// A dedicated worker that starts one of its own and passes on what that one reports.
const NESTED = `const n=new Worker(URL.createObjectURL(new Blob([${JSON.stringify(`${PLATFORM_OF}postMessage(ptPlatform())`)}])));`
  + 'n.onmessage=(e)=>postMessage(e.data);';
const PLATFORM_PROBE = `(async () => {
  ${PLATFORM_OF}
  const src = (reply) => URL.createObjectURL(new Blob([${JSON.stringify(PLATFORM_OF)} + reply], { type: 'text/javascript' }));
  // Each answer within 8 s, else the step that did not answer is what the test reads.
  const within = (step, f) => new Promise((res) => { setTimeout(() => res('no answer: ' + step), 8000); f(res); });
  const dedicated = await within('dedicated', (res) => { const w = new Worker(src('postMessage(ptPlatform())')); w.onmessage = (e) => res(e.data); });
  const nested = await within('nested', (res) => { const w = new Worker(src(${JSON.stringify(NESTED)})); w.onmessage = (e) => res(e.data); });
  const shared = await within('shared', (res) => { const w = new SharedWorker(src('onconnect=(e)=>e.ports[0].postMessage(ptPlatform())')); w.port.onmessage = (e) => res(e.data); });
  const service = await within('service', (res) => navigator.serviceWorker.register('/sw.js').then((reg) => {
    navigator.serviceWorker.onmessage = (e) => res(e.data); (reg.installing || reg.waiting || reg.active).postMessage(0); }, (e) => res('register: ' + e)));
  // A sandboxed srcdoc frame whose inline script reads at once.
  const framed = await within('framed', (res) => {
    const f = document.createElement('iframe');
    f.sandbox = 'allow-scripts';
    f.srcdoc = '<script>' + ${JSON.stringify(PLATFORM_OF)} + 'parent.postMessage(ptPlatform(), "*")</' + 'script>';
    addEventListener('message', (e) => { if (e.source === f.contentWindow) res(e.data); });
    document.body.append(f);
  });
  // A page that replaces what a script calls through, then reads: none of it is handed anything.
  const RA = Reflect.apply, FTS = Function.prototype.toString, OD = Object.getOwnPropertyDescriptor;
  const spied = [[Function.prototype, 'call'], [Function.prototype, 'apply'], [Reflect, 'apply'], [WeakMap.prototype, 'get'],
    [WeakMap.prototype, 'has'], [Object, 'getPrototypeOf'], [Object, 'getOwnPropertyDescriptor'], [String.prototype, 'endsWith']];
  let hits = 0;
  const saved = spied.map(([o, k]) => o[k]);
  spied.forEach(([o, k], i) => { o[k] = function (...a) { hits++; return RA(saved[i], this, a); }; });
  const read = { p: navigator.platform, dm: navigator.deviceMemory, t: RA(FTS, OD(Navigator.prototype, 'platform').get, []), own: RA(FTS, () => 1, []) };
  spied.forEach(([o, k], i) => { o[k] = saved[i]; });
  // A wrong receiver: the error's stack is the call into the getter, as for one of Chromium's own.
  const stackOf = (f) => { try { RA(f, {}, []); return 'no error'; } catch (e) { return e.stack.split('\\n').slice(1).join('\\n'); } };
  const stacks = [OD(Navigator.prototype, 'platform').get, FTS, OD(Navigator.prototype, 'userAgent').get].map(stackOf);
  // What a page puts on Object.prototype or Array is never read: a console.log while the page has
  // a stack formatter, the voices' default flags, the copy of the voice list.
  let species = 0;
  Object.defineProperty(Array, Symbol.species, { configurable: true, get() { species++; return Array; } });
  Object.defineProperty(Object.prototype, 'default', { configurable: true, writable: true, value: true });
  Object.defineProperty(Object.prototype, 'get', { configurable: true, writable: true, value: function () {} });
  const was = Error.prepareStackTrace;
  Error.prepareStackTrace = () => '';
  let threw = null; try { console.log({}); } catch (e) { threw = String(e); }
  const vs = speechSynthesis.getVoices();
  const fired = species;
  let defaults = 0; for (let i = 0; i < vs.length; i++) if (vs[i].default) defaults++;
  Error.prepareStackTrace = was; delete Object.prototype.get; delete Object.prototype.default;
  return { host: location.hostname, page: ptPlatform(), dedicated, nested, shared, service, framed, intercepted: { ...read, hits },
    sameStacks: stacks[0] === stacks[2] && stacks[1] === stacks[2], stacks, proto: { threw, fired, defaults } };
})()`;

test.skipIf(!chrome)('navigator.platform is the fingerprint\'s after a cross-site navigation, in the page, every kind of worker and a sandboxed frame, and no replaced builtin sees it', async () => {
  const fp = fingerprintFor('e2e-windows', { country: 'US', platform: 'windows' }, chromeVersion());
  expect(fp.navigatorPlatform).toBe('Win32');
  const c = await launch(fp, PORT + 2);
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (q) => new URL(q.url).pathname === '/sw.js'
    ? new Response(PLATFORM_OF + 'onmessage=(e)=>e.source.postMessage(ptPlatform())', { headers: { 'content-type': 'text/javascript' } })
    : new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  // Every CDP answer within 15 s, else the test fails naming the step that got none.
  const step = <T>(name: string, p: Promise<T>) => Promise.race([p, Bun.sleep(15_000).then(() => { throw new Error(`no CDP answer: ${name}`); })]);
  const { targetId } = await step('createTarget', c.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` }));
  const { sessionId } = await step('attachToTarget', c.send('Target.attachToTarget', { targetId, flatten: true }));
  await step('Runtime.enable', c.send('Runtime.enable', {}, sessionId));
  const evaluate = async (name: string, expression: string) => {
    const res = await step(name, c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId));
    expect(res.exceptionDetails).toBeUndefined();
    return res.result.value;
  };
  // The site's own document first (the target opens on about:blank).
  for (let i = 0, host = null; i < 100 && host !== `127.0.0.1:${site.port}`; i++) {
    await Bun.sleep(100);
    host = (await step('first load', c.send('Runtime.evaluate', { expression: 'document.readyState === "complete" && location.host', returnByValue: true }, sessionId))).result?.value;
  }
  const first = await evaluate('first page', 'navigator.platform');
  // 127.0.0.1 and localhost are two sites: the page goes on in a renderer of its own, which
  // Emulation.setUserAgentOverride's platform does not reach.
  await step('navigate', c.send('Page.navigate', { url: `http://localhost:${site.port}/` }, sessionId));
  let host = null;
  for (let i = 0; i < 100 && host !== 'localhost'; i++) {
    await Bun.sleep(100);
    host = (await step('load', c.send('Runtime.evaluate', { expression: 'document.readyState === "complete" && location.hostname', returnByValue: true }, sessionId))).result?.value;
  }
  const r = await evaluate('probe', PLATFORM_PROBE);
  c.close();

  expect(first).toBe('Win32');
  const native = { p: 'Win32', t: 'function get platform() { [native code] }', hc: fp.hardwareConcurrency, dm: fp.deviceMemory };
  expect(r.stacks[2]).not.toBe('no error');
  expect(r).toEqual({
    host: 'localhost', page: native, dedicated: native, nested: native, shared: native, service: native, framed: native,
    intercepted: { p: 'Win32', dm: fp.deviceMemory, t: native.t, own: '() => 1', hits: 0 }, sameStacks: true, stacks: r.stacks,
    proto: { threw: null, fired: 0, defaults: 1 },
  });
}, 60_000);

// Playwright sends every page an Emulation.setUserAgentOverride of its own (an empty one when it
// was given no user agent). navigator.platform is the page's one setting, not each session's, so
// that override would put it back to the machine's own while the UA, client hints and the rest
// stayed the fingerprint's: a Windows UA on a page that reads "Linux x86_64".
test.skipIf(!chrome)('a client that sends its own user agent override leaves navigator.platform the fingerprint\'s', async () => {
  const fp = fingerprintFor('e2e-platform', { platform: 'windows' }, chromeVersion());
  const c = await launch(fp, PORT + 4);
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  // What Playwright's page setup sends with no userAgent option.
  await c.send('Emulation.setUserAgentOverride', { userAgent: '' }, sessionId);
  await c.send('Page.navigate', { url: `http://127.0.0.1:${site.port}/` }, sessionId);
  for (let i = 0, host = null; i < 100 && host !== `127.0.0.1:${site.port}`; i++) {
    await Bun.sleep(100);
    host = (await c.send('Runtime.evaluate', { expression: 'document.readyState === "complete" && location.host', returnByValue: true }, sessionId)).result?.value;
  }
  const res = await c.send('Runtime.evaluate', {
    expression: `new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage(navigator.platform)'])));
      w.onmessage = (e) => res({ page: navigator.platform, worker: e.data, ua: navigator.userAgent,
        getter: Function.prototype.toString.call(Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform').get) }); })`,
    awaitPromise: true, returnByValue: true,
  }, sessionId);
  c.close();
  const r = res.result.value;
  expect(r.ua).toBe(fp.userAgent);
  expect([r.page, r.worker]).toEqual([fp.navigatorPlatform, fp.navigatorPlatform]);
  expect(r.getter).toBe('function get platform() { [native code] }');
}, 30_000);
