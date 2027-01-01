// What a page reads of a browser with camouflage wave 3 (browsers.camo_wave3), run for real: a local
// Chromium started as the guest starts it then (image.ts CHROMIUM_FLAGS_CAMO3, the fingerprint's
// switches, a wave-3 draw) behind the guest's CDP proxy with PT_BROWSER_CAMO=3, which injects
// the init script (stealth.cjs) into every page and worker. Beside it, for the checks that compare,
// the same Chromium with the same switches and no proxy: what Chromium itself answers.
//   - CreepJS's lie checks (fixtures/creepjs-lies.cjs) over the interfaces CreepJS probes and every
//     one the script replaces: none lies, as none does in Chromium itself.
//   - WebGL answers the drawn GPU's limits, precisions and extensions (webglProfile.ts), in a page
//     and in a worker; the heap limit is the drawn machine's.
//   - The switches a page could read are gone (image.ts): a popup or unmuted media needs a gesture,
//     history updates are rate-limited, third-party storage is partitioned, a scrollbar is 15 px.
//     What a client does the way Playwright and Puppeteer do it (an evaluate with userGesture: true,
//     a screenshot of the viewport) still works.
// Skipped where no Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAMO_ENV, CHROMIUM_FLAGS_CAMO3, FINGERPRINT_FLAGS } from '../image';
import { type Fingerprint, fingerprintEnv, fingerprintFor } from '../fingerprint';
import { GL } from '../webglProfile';

const { creepjsLies } = require('./fixtures/creepjs-lies.cjs') as { creepjsLies: (t: unknown) => unknown };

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
const kills: (() => void)[] = [];
afterAll(() => { for (const k of kills) k(); });
const version = () => /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];

type Client = { send: (method: string, params?: object, sessionId?: string) => Promise<any>; on: (f: (m: any) => void) => void; close: () => void };
async function cdp(url: string): Promise<Client> {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>(); const subs: ((m: any) => void)[] = [];
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); else for (const s of subs) s(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, on: (f) => subs.push(f), close: () => w.close() };
}

// Below Linux's ephemeral range (32768+): a port the kernel handed another socket can collide.
let port = 24000 + Math.floor(Math.random() * 3000);
/** Chromium as the guest starts it. With a fingerprint, behind the CDP proxy (the client is the
 *  proxy's); without one, the client is Chromium's own. */
async function browser(fp: Fingerprint | null, wave: '3' | '4' = '3') {
  const proxyPort = (port += 2), chromePort = proxyPort + 1;
  const profile = mkdtempSync(join(tmpdir(), 'pt-camo-test-'));
  const env = { ...process.env, ...(fp ? fingerprintEnv(fp) : {}), [CAMO_ENV]: wave } as Record<string, string>;
  const flags = CHROMIUM_FLAGS_CAMO3.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${chromePort}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  const c = Bun.spawn(['sh', '-c', `TZ="\${PT_BROWSER_TZ:-UTC}" exec '${chrome}' ${flags} about:blank ${fp ? FINGERPRINT_FLAGS : ''}`], { env, stdout: 'ignore', stderr: 'ignore' });
  const p = fp && Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
    env: { ...env, PT_PROXY_PORT: String(proxyPort), PT_CHROMIUM_PORT: String(chromePort), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'inherit',
  });
  kills.push(() => { p?.kill(9); c.kill(9); rmSync(profile, { recursive: true, force: true }); });
  const url = async () => fp ? `ws://127.0.0.1:${proxyPort}/`
    : await fetch(`http://127.0.0.1:${chromePort}/json/version`).then((r) => r.json()).then((v: any) => v.webSocketDebuggerUrl as string);
  let client: Client | null = null;
  for (let i = 0; i < 100 && !client; i++) { await Bun.sleep(100); client = await url().then(cdp).catch(() => null); }
  expect(client).not.toBeNull();
  return client!;
}

/** Two sites on one server (127.0.0.1 and localhost are two sites), each path a page. */
function sites(pages: Record<string, string>) {
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (q) => {
    const body = pages[new URL(q.url).pathname] ?? '<p>hi</p>';
    return new Response(body, { headers: { 'content-type': /\.js$/.test(q.url) ? 'text/javascript' : 'text/html' } });
  } });
  kills.push(() => s.stop(true));
  return { a: `http://127.0.0.1:${s.port}`, b: `http://localhost:${s.port}` };
}

/** A page of `url`, its session, and evaluate in it (no userGesture unless asked). */
async function open(c: Client, url: string) {
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  await c.send('Page.navigate', { url }, sessionId);
  const evaluate = async (expression: string, userGesture = false) => {
    const r = await c.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture }, sessionId);
    if (r.exceptionDetails) throw new Error(`page: ${JSON.stringify(r.exceptionDetails).slice(0, 300)}`);
    return r.result.value;
  };
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    const ok = await evaluate(`document.readyState === 'complete' && location.href === ${JSON.stringify(url)}`).catch(() => false);
    if (ok) break;
  }
  return { targetId, sessionId, evaluate };
}

/** A fingerprint of the platform whose GPU's renderer matches `re` (the draw is by seed). */
function drawn(platform: 'linux' | 'windows' | 'mac', re: RegExp) {
  for (let i = 0; i < 500; i++) {
    const f = fingerprintFor(`camo-${platform}-${i}`, { country: 'US', platform }, version(), true);
    if (re.test(f.webgl.renderer)) return f;
  }
  throw new Error(`no ${platform} draw matches ${re}`);
}

// The interfaces CreepJS walks (src/lies/index.ts getPrototypeLies, those Chromium has), and every
// one the init script replaces something on.
const TARGETS = [
  ['Function', { target: ['toString'] }], ['AnalyserNode', {}], ['AudioBuffer', { target: ['copyFromChannel', 'getChannelData'] }],
  ['CanvasRenderingContext2D', { target: ['getImageData', 'getLineDash', 'isPointInPath', 'measureText', 'fillText', 'font'] }],
  ['Date', { target: ['getTime', 'getTimezoneOffset', 'toString', 'toLocaleString'] }], ['Intl.DateTimeFormat', { target: ['format', 'resolvedOptions'] }],
  ['Document', { target: ['createElement', 'getElementById', 'write'] }], ['Element', { target: ['append', 'getBoundingClientRect', 'getClientRects', 'insertAdjacentHTML'] }],
  ['HTMLCanvasElement', {}], ['HTMLIFrameElement', { target: ['contentDocument', 'contentWindow'] }], ['Math', {}], ['MediaDevices', { target: ['enumerateDevices'] }],
  ['Navigator', {}], ['Node', { target: ['appendChild', 'insertBefore'] }], ['OffscreenCanvasRenderingContext2D', { target: ['getImageData'] }],
  ['Screen', {}], ['SpeechSynthesis', { target: ['getVoices'] }], ['SpeechSynthesisVoice', {}], ['String', { target: ['fromCharCode', 'normalize'] }],
  ['WebGLRenderingContext', {}], ['WebGL2RenderingContext', {}], ['WebGLShaderPrecisionFormat', {}], ['NetworkInformation', {}],
  ['Object.getPrototypeOf(performance.memory)', {}], ['Performance', { target: ['now'] }],
];

test.skipIf(!chrome)('CreepJS finds no lie in any function it probes, the replaced ones included, as in Chromium itself', async () => {
  const fp = drawn('windows', /Intel\(R\) UHD/);
  const page = sites({});
  const expr = `(${creepjsLies.toString()})(${JSON.stringify(TARGETS)})`;
  const [ours, bare] = await Promise.all([browser(fp), browser(null)]);
  const [withScript, without] = await Promise.all([open(ours, `${page.a}/`).then((p) => p.evaluate(expr)), open(bare, `${page.a}/`).then((p) => p.evaluate(expr))]);
  ours.close(); bare.close();
  expect(without.lies).toEqual({});
  expect(withScript.lies).toEqual({});
  expect(withScript.stacks).toEqual(without.stacks);
  expect(withScript.stacks.objectCreate[1]).toBe('at Function.toString (<anonymous>)');
}, 60_000);

test.skipIf(!chrome)('in a dedicated and a service worker too (the proxy reaches a service worker twice), CreepJS finds no lie', async () => {
  const fp = drawn('linux', /Mesa Intel/);
  const W = `self.window=self;const r=(${creepjsLies.toString()})(${JSON.stringify([['Function', { target: ['toString'] }], ['WorkerNavigator', {}], ['Math', {}]])});`;
  const PAGE = `<script>window.__pt = Promise.all([
    new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(W)} + 'postMessage(r)']))); w.onmessage = (e) => res(e.data); }),
    navigator.serviceWorker.register('/sw.js').then((reg) => new Promise((res) => { navigator.serviceWorker.onmessage = (e) => res(e.data);
      const go = () => { const w = reg.active || reg.waiting || reg.installing; w.state === 'activated' ? w.postMessage(1) : setTimeout(go, 100); }; go(); })),
  ]);</script>`;
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (q) => new URL(q.url).pathname === '/sw.js'
    ? new Response(`${W}onmessage=(e)=>e.source.postMessage(r)`, { headers: { 'content-type': 'text/javascript' } })
    : new Response(PAGE, { headers: { 'content-type': 'text/html' } }) });
  kills.push(() => srv.stop(true));
  const [ours, bare] = await Promise.all([browser(fp), browser(null)]);
  const url = `http://127.0.0.1:${srv.port}/`;
  const [[dw, sw], [bdw, bsw]] = await Promise.all([open(ours, url).then((p) => p.evaluate('window.__pt')), open(bare, url).then((p) => p.evaluate('window.__pt'))]);
  ours.close(); bare.close();
  expect([bdw.lies, bsw.lies]).toEqual([{}, {}]);
  expect([dw.lies, sw.lies]).toEqual([{}, {}]);
  // Each blob worker has a URL of its own: the stacks compare with it taken out.
  const blob = (x: unknown) => JSON.parse(JSON.stringify(x).replace(/blob:http:\/\/[^/]+\/[0-9a-f-]+/g, 'blob'));
  expect(blob([dw.stacks, sw.stacks])).toEqual(blob([bdw.stacks, bsw.stacks]));
  expect(sw.stacks.objectCreate[1]).toBe('at Function.toString (<anonymous>)');
}, 60_000);

/** What WebGL answers in a page and in a worker's OffscreenCanvas. */
const WEBGL = `(async () => {
  const read = (gl) => {
    const P = (k) => { const v = gl.getParameter(k); return v && typeof v === 'object' ? [v.constructor.name, ...v] : v; };
    const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); const ownStencil = gl.getParameter(gl.STENCIL_BITS); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const prec = [gl.VERTEX_SHADER, gl.FRAGMENT_SHADER].flatMap((s) => [gl.LOW_FLOAT, gl.MEDIUM_FLOAT, gl.HIGH_FLOAT, gl.LOW_INT, gl.MEDIUM_INT, gl.HIGH_INT]
      .map((t) => { const f = gl.getShaderPrecisionFormat(s, t); return [f.rangeMin, f.rangeMax, f.precision]; }));
    let noArg; try { gl.getParameter(); noArg = 'no error'; } catch (e) { noArg = e.constructor.name; }
    return { params: Object.fromEntries(KEYS.map((k) => [k, P(gl[k])])), ownStencil, prec, exts: gl.getSupportedExtensions(), noArg,
      astc: !!gl.getExtension('WEBGL_compressed_texture_astc'), astcLower: !!gl.getExtension('webgl_compressed_texture_astc'), s3tc: !!gl.getExtension('WEBGL_compressed_texture_s3tc'),
      formats: gl.getParameter(gl.COMPRESSED_TEXTURE_FORMATS).length, samples: gl instanceof WebGL2RenderingContext ? gl.getParameter(gl.MAX_SAMPLES) : null };
  };
  const KEYS = ${JSON.stringify(Object.keys(GL))};
  const c = document.createElement('canvas');
  const worker = await new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob(['const KEYS=' + JSON.stringify(KEYS) + ';const read=' + read.toString()
    + ';const g=new OffscreenCanvas(1,1).getContext("webgl2");postMessage(read(g))']))); w.onmessage = (e) => res(e.data); });
  return { webgl1: read(c.getContext('webgl')), webgl2: read(document.createElement('canvas').getContext('webgl2')), worker,
    heap: performance.memory.jsHeapSizeLimit, consoleHeap: console.memory.jsHeapSizeLimit, cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory };
})()`;

for (const [platform, re] of [['windows', /Intel\(R\) UHD Graphics 620/], ['windows', /NVIDIA/], ['linux', /Mesa Intel/], ['linux', /radeonsi/], ['mac', /Apple M/]] as const) {
  test.skipIf(!chrome)(`WebGL reports what Chrome reports on ${platform}'s ${re.source}: limits, precisions, extensions, in a page and a worker; the heap is the machine's`, async () => {
    const fp = drawn(platform, re);
    const page = sites({});
    const c = await browser(fp);
    const r = await (await open(c, `${page.a}/`)).evaluate(WEBGL);
    c.close();
    const want = fp.webgl.params!;
    for (const ctx of ['webgl1', 'webgl2', 'worker'] as const) {
      const got = r[ctx];
      for (const [name, value] of Object.entries(GL)) {
        const w = want[value];
        if (w === undefined || got.params[name] === null) continue;
        // A typed array where Chromium gives one: Int32Array for the viewport, Float32Array for ranges.
        const typed = Array.isArray(w) ? [name === 'MAX_VIEWPORT_DIMS' ? 'Int32Array' : 'Float32Array', ...w] : w;
        expect([ctx, name, got.params[name]]).toEqual([ctx, name, name === 'STENCIL_BITS' && ctx === 'worker' ? got.params[name] : typed]);
      }
      // Every precision IEEE single; a framebuffer of the page's own keeps its own stencil (none).
      expect(got.prec).toEqual(Array.from({ length: 2 }, () => [[127, 127, 23], [127, 127, 23], [127, 127, 23], [31, 30, 0], [31, 30, 0], [31, 30, 0]]).flat());
      expect(got.ownStencil).toBe(0);
      expect(got.noArg).toBe('TypeError');
      for (const hidden of fp.webgl.hide!) expect(got.exts).not.toContain(hidden);
      // A hidden one does not turn on, whatever the case of its name; one the GPU has does.
      const astc = !fp.webgl.hide!.includes('WEBGL_compressed_texture_astc');
      expect([got.astc, got.astcLower]).toEqual([astc, astc]);
      expect(got.s3tc).toBe(true);
    }
    // What SwiftShader can do, it says: 4x multisampling, which a page that asks for more would find.
    expect([r.webgl2.samples, r.worker.samples]).toEqual([4, 4]);
    // Turning on a hidden extension would list its formats: none is turned on.
    if (fp.webgl.hide!.length) expect(r.webgl1.formats).toBe(r.webgl1.exts.includes('WEBGL_compressed_texture_s3tc') ? r.webgl1.formats : 0);
    expect([r.heap, r.consoleHeap, r.cores, r.memory]).toEqual([fp.jsHeapSizeLimit, fp.jsHeapSizeLimit, fp.hardwareConcurrency, fp.deviceMemory]);
  }, 60_000);
}

// A page's own script, no gesture: what each switch changed is what a detector reads. OTHER is the
// other site's origin (127.0.0.1 and localhost are two sites).
const NO_GESTURE = `<!doctype html><body><script>
window.__pt = (async () => {
  const r = {};
  const d = document.createElement('div'); d.style.cssText = 'width:100px;height:100px;overflow:scroll'; document.body.append(d);
  r.scrollbar = d.offsetWidth - d.clientWidth; d.remove();
  r.popup = window.open('about:blank', '', 'width=10,height=10') ? 'opened' : 'blocked';
  r.audio = await new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=').play().then(() => 'played', (e) => e.name);
  for (let i = 0; i < 300; i++) history.replaceState({ i }, '', location.pathname);
  r.history = history.state.i;
  localStorage.setItem('pt', 'first-party');
  r.thirdParty = await new Promise((res) => { addEventListener('message', (e) => res(e.data)); const f = document.createElement('iframe'); f.src = 'OTHER/outer'; document.body.append(f); });
  r.activation = navigator.userActivation.hasBeenActive;
  return r;
})();
</script>`;

test.skipIf(!chrome)('a page sees none of the automation switches, and a client\'s gestures still open popups and play media', async () => {
  const fp = drawn('linux', /Mesa Intel/);
  // The other site's frame holds a frame of the first site: it reads the first site's localStorage
  // only when third-party storage is not partitioned.
  let sitePort = 0;
  const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (q): Response => {
    const path = new URL(q.url).pathname;
    const body: string = path === '/outer' ? `<iframe src="http://127.0.0.1:${sitePort}/inner"></iframe>`
      : path === '/inner' ? '<script>parent.parent.postMessage(localStorage.getItem("pt") || "partitioned", "*")</script>'
        : NO_GESTURE.replace('OTHER', `http://localhost:${sitePort}`);
    return new Response(body, { headers: { 'content-type': 'text/html' } });
  } });
  sitePort = s.port!;
  kills.push(() => s.stop(true));
  const c = await browser(fp);
  const targets: any[] = [];
  c.on((m) => { if (m.method === 'Target.targetCreated' && m.params.targetInfo.type === 'page') targets.push(m.params.targetInfo); });
  await c.send('Target.setDiscoverTargets', { discover: true });
  const p = await open(c, `http://127.0.0.1:${sitePort}/`);
  const r = await p.evaluate('window.__pt');
  // Chrome lets 200 history updates through in 10 s: the 300th sets nothing.
  expect(r).toEqual({ scrollbar: 15, popup: 'blocked', audio: 'NotAllowedError', history: 199, thirdParty: 'partitioned', activation: false });

  // A client evaluates the way Playwright and Puppeteer do (userGesture: true): a popup opens and
  // media plays with sound, as after a click.
  const before = targets.length;
  expect(await p.evaluate(`window.open('about:blank', 'pt-popup', 'width=400,height=300') ? 'opened' : 'blocked'`, true)).toBe('opened');
  expect(await p.evaluate(`new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=').play().then(() => 'played', (e) => e.name)`, true)).toBe('played');
  for (let i = 0; i < 50 && targets.length === before; i++) await Bun.sleep(100);
  expect(targets.slice(before).some((t) => t.openerId === p.targetId)).toBe(true);

  // A viewport screenshot (Playwright's page.screenshot) is the viewport's size, scrollbar or not.
  const tall = await p.evaluate(`(document.body.style.height = '5000px', [innerWidth, innerHeight, document.documentElement.clientWidth])`);
  const shot = await c.send('Page.captureScreenshot', { format: 'png' }, p.sessionId);
  const png = Buffer.from(shot.data, 'base64');
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([tall[0], tall[1]]);
  expect(tall[2]).toBe(tall[0] - 15);
  c.close();
}, 60_000);

// Camouflage wave 4 (PT_BROWSER_CAMO=4): wave 3's switches and draw, and two more of what a page reads.
//   - A Windows fingerprint's gzip CompressionStream writes Windows' zlib OS byte (10), in a page and in
//     a worker; Chromium itself (no proxy) writes the guest's Unix 3.
//   - Code a client sends to run, as Playwright's (a class named UtilityScript) and Puppeteer's (a pptr:
//     script URL) look, runs as sent, and a stack the page reads inside it names neither.
const GZIP = `(async () => {
  const run = (src) => new Response(new Blob(['x']).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer().then((b) => new Uint8Array(b)[9]);
  const page = await run();
  const w = new Worker(URL.createObjectURL(new Blob(["new Response(new Blob(['x']).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer().then((b) => postMessage(new Uint8Array(b)[9]))"], { type: 'text/javascript' })));
  const worker = await new Promise((r) => { w.onmessage = (e) => r(e.data); setTimeout(() => r('timeout'), 5000); });
  w.terminate();
  return { page, worker };
})()`;
test.skipIf(!chrome)('wave 4: a Windows fingerprint\'s gzip header says Windows; a client\'s Playwright and Puppeteer names never reach a page\'s stack', async () => {
  const fp = drawn('windows', /Intel\(R\) UHD/);
  const page = sites({ '/s': '<script>window.__stack = () => new Error("probe").stack;</script>' });
  const [w4, w3, bare] = await Promise.all([browser(fp, '4'), browser(fp, '3'), browser(null)]);
  const [p4, p3, pb] = await Promise.all([open(w4, `${page.a}/s`), open(w3, `${page.a}/s`), open(bare, `${page.a}/s`)]);
  expect(await pb.evaluate(GZIP)).toEqual({ page: 3, worker: 3 });
  expect(await p3.evaluate(GZIP)).toEqual({ page: 3, worker: 3 });
  expect(await p4.evaluate(GZIP)).toEqual({ page: 10, worker: 10 });
  const pw = '(() => { var UtilityScript = class { run() { return window.__stack(); } }; return new UtilityScript().run(); })()';
  const pp = 'window.__stack()\n//# sourceURL=pptr:evaluate;file%3A%2F%2F%2Fagent.js%3A3%3A9';
  for (const [p, wave4] of [[p4, true], [p3, false]] as const) {
    const [a, b] = [await p.evaluate(pw), await p.evaluate(pp)];
    expect([a, b].every((x) => String(x).startsWith('Error: probe'))).toBe(true);
    expect([String(a).includes('UtilityScript.run'), String(b).includes('pptr:evaluate')]).toEqual([!wave4, !wave4]);
  }
  w4.close(); w3.close(); bare.close();
}, 60_000);
