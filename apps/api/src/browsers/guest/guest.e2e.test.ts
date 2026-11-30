// The guest's Chromium switches, fingerprint env and CDP proxy, run for real against a local
// Chromium, with a client that does what Playwright and Puppeteer do (Runtime.enable on its page).
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS } from '../image';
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
const PORT = 41000 + Math.floor(Math.random() * 2000);
const procs: { kill: (s?: number) => void }[] = [];
const profile = mkdtempSync(join(tmpdir(), 'pt-guest-test-'));
afterAll(() => { for (const p of procs) p.kill(9); rmSync(profile, { recursive: true, force: true }); });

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

const PROBE = `(async () => {
  let hit = 0; const was = Error.prepareStackTrace;
  Error.prepareStackTrace = () => { hit++; return ''; };
  console.log(new Error('a')); console.log({ e: new Error('b') }); const o = {}; Error.captureStackTrace(o); console.log(o);
  Error.prepareStackTrace = was;
  const big = Array.from({ length: 50 }, () => Object.fromEntries(Array.from({ length: 500 }, (_, i) => [i, i])));
  let t0 = performance.now(); console.table(big); const tableMs = performance.now() - t0;
  t0 = performance.now(); console.log(big); const logMs = performance.now() - t0;
  const gl = document.createElement('canvas').getContext('webgl'); const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
  const worker = await new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob([
    'let h=0;Error.prepareStackTrace=()=>{h++};console.log(new Error("w"));Error.prepareStackTrace=undefined;'
    + 'const c=new OffscreenCanvas(1,1).getContext("webgl");const e=c&&c.getExtension("WEBGL_debug_renderer_info");'
    + 'postMessage({h,ua:navigator.userAgent,hc:navigator.hardwareConcurrency,dm:navigator.deviceMemory,gl:c&&c.getParameter(e.UNMASKED_RENDERER_WEBGL),rtt:navigator.connection.rtt})']))); w.onmessage = (e) => res(e.data); });
  return {
    hit, worker, tableMs, logMs, ua: navigator.userAgent, brands: navigator.userAgentData.brands.map((b) => b.brand),
    hc: navigator.hardwareConcurrency, dm: navigator.deviceMemory, gl: gl && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),
    screen: [screen.width, screen.height, screen.availHeight], outer: [outerWidth, outerHeight],
    langs: navigator.languages, locale: Intl.DateTimeFormat().resolvedOptions().locale, tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    voices: speechSynthesis.getVoices().length, notification: typeof Notification, devices: (await navigator.mediaDevices.enumerateDevices()).length,
    rtt: navigator.connection.rtt,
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
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const fp = fingerprintFor('e2e', { country: 'DE' }, version);
  const env = { ...process.env, ...fingerprintEnv(fp) } as Record<string, string>;
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${PORT + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(PORT), PT_CHROMIUM_PORT: String(PORT + 1), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'inherit',
  }));
  let c: Awaited<ReturnType<typeof cdp>> | null = null;
  for (let i = 0; i < 100 && !c; i++) { await Bun.sleep(100); c = await cdp(`ws://127.0.0.1:${PORT}/`).catch(() => null); }
  expect(c).not.toBeNull();
  // A page of its own origin, as any site (a data: URL is opaque and may not start a blob Worker).
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  const { targetId } = await c!.send('Target.createTarget', { url: `http://127.0.0.1:${site.port}/` });
  const { sessionId } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
  await c!.send('Runtime.enable', {}, sessionId);
  const res = await c!.send('Runtime.evaluate', { expression: PROBE, awaitPromise: true, returnByValue: true }, sessionId);
  expect(res.exceptionDetails).toBeUndefined();
  const r = res.result.value;
  c!.close();

  expect(r.hit).toBe(0);
  expect(r.worker.h).toBe(0);
  expect(r.ua).toBe(fp.userAgent);
  expect(r.worker.ua).toBe(fp.userAgent);
  expect(r.brands).toContain('Google Chrome');
  expect([r.hc, r.worker.hc]).toEqual([fp.hardwareConcurrency, fp.hardwareConcurrency]);
  expect([r.dm, r.worker.dm]).toEqual([fp.deviceMemory, fp.deviceMemory]);
  expect([r.gl, r.worker.gl]).toEqual([fp.webgl.renderer, fp.webgl.renderer]);
  expect([r.rtt, r.worker.rtt]).toEqual([fp.network.rtt, fp.network.rtt]);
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
  // console.table goes out as a log: a table of a large object costs no more than its log.
  expect(r.tableMs).toBeLessThan(10 * Math.max(r.logMs, 0.1));
}, 30_000);

// Playwright sends every page an Emulation.setUserAgentOverride of its own (an empty one when it
// was given no user agent). navigator.platform is the page's one setting, not each session's, so
// that override put it back to the machine's own while the UA, client hints and the rest stayed
// the fingerprint's: a Windows UA on a page that reads "Linux x86_64" (rig, 2026-11-30).
test.skipIf(!chrome)('a client that sends its own user agent override leaves navigator.platform the fingerprint\'s', async () => {
  const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
  const fp = fingerprintFor('e2e-platform', { platform: 'windows' }, version);
  const env = { ...process.env, ...fingerprintEnv(fp) } as Record<string, string>;
  const port = PORT + 2;
  const dir = mkdtempSync(join(tmpdir(), 'pt-guest-test-'));
  procs.push({ kill: () => rmSync(dir, { recursive: true, force: true }) });
  const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${dir}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'inherit',
  }));
  let c: Awaited<ReturnType<typeof cdp>> | null = null;
  for (let i = 0; i < 100 && !c; i++) { await Bun.sleep(100); c = await cdp(`ws://127.0.0.1:${port}/`).catch(() => null); }
  expect(c).not.toBeNull();
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('<p>hi</p>', { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  const { targetId } = await c!.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
  // What Playwright's page setup sends with no userAgent option.
  await c!.send('Emulation.setUserAgentOverride', { userAgent: '' }, sessionId);
  await c!.send('Page.navigate', { url: `http://127.0.0.1:${site.port}/` }, sessionId);
  await Bun.sleep(500);
  const res = await c!.send('Runtime.evaluate', {
    expression: `new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage(navigator.platform)'])));
      w.onmessage = (e) => res({ page: navigator.platform, worker: e.data, ua: navigator.userAgent,
        getter: Function.prototype.toString.call(Navigator.prototype.__lookupGetter__('platform')) }); })`,
    awaitPromise: true, returnByValue: true,
  }, sessionId);
  c!.close();
  const r = res.result.value;
  expect(r.ua).toBe(fp.userAgent);
  expect([r.page, r.worker]).toEqual([fp.navigatorPlatform, fp.navigatorPlatform]);
  expect(r.getter).toBe('function get platform() { [native code] }');
}, 30_000);
