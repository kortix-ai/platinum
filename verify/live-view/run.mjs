// One live-view measurement against a running headful browser (docs/internal/browser-live-view-display.md).
//
//   PT_TOKEN=... [PT_API_URL=https://api-dev.platinum.dev] \
//     node run.mjs <label> <cdp|rfb|h264|kasm|none> <browser_id> [viewer_url_file] [json-opts]
//
// The agent side is the browser's own CDP URL (minted here): it opens the probe pages and scrolls.
// The viewer side is www/ in a local headless Chromium (Playwright), on the stream under test:
//   cdp   the CDP URL in viewer_url_file (a CDP URL or a live link's cdp_url), screencast frames
//   rfb   an RFB WebSocket (websockify or the product's path) in viewer_url_file, drawn by noVNC 1.6
//   h264  guest/h264ws.js's WebSocket in viewer_url_file, decoded by WebCodecs
//   kasm  KasmVNC's websocket in viewer_url_file, drawn by KasmVNC's own client
//   none  no viewer: the page's own pace and the guest's CPU only
// json-opts: {viewer:{...}, kasm:{...}, latN, scrollS, heavy, only:"quality"}.
// The guest needs guest/cpu.sh at /opt/lv/cpu.sh (and ffmpeg, xdotool: both in the headful image).
// Writes out/<label>.json (and PNGs); prints one JSON line. Run ./fetch-clients.sh once first.
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { spawnSync } from 'node:child_process';

const DIR = new URL('.', import.meta.url).pathname;
const OUT = join(DIR, 'out');
const API = (process.env.PT_API_URL ?? 'https://api-dev.platinum.dev').replace(/\/+$/, '');
const TOKEN = process.env.PT_TOKEN;
const [label, kind, browserId, urlFile, optsJson] = process.argv.slice(2);
if (!TOKEN || !label || !kind || !browserId) { console.error('usage: PT_TOKEN=... node run.mjs <label> <kind> <browser_id> [viewer_url_file] [json-opts]'); process.exit(2); }
const opts = optsJson ? JSON.parse(optsJson) : {};
const viewerUrl = urlFile ? readFileSync(urlFile, 'utf8').trim() : '';
const HEAVY = opts.heavy ?? 'https://www.bbc.com/news';
const SCROLL_S = opts.scrollS ?? 10;
const LAT_N = opts.latN ?? 30;
const NONE = kind === 'none', GENERIC = kind === 'kasm';
mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const stage = (m) => console.error(`[${((Date.now() - T0) / 1000).toFixed(1)}s] ${m}`);

async function api(method, path, body) {
  const r = await fetch(API + path, {
    method, headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  return j;
}
const browser = await api('GET', `/v1/browsers/${browserId}`);
const SBX = browser.sandbox_id;
const execGuest = async (script, timeoutMs = 60000) =>
  (await api('POST', `/v1/sandboxes/${SBX}/exec`, { cmd: ['bash', '-c', script], timeout_ms: timeoutMs })).result ?? {};

// ── www/ on a loopback port ──────────────────────────────────────────────────
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm' };
const srv = createServer((q, s) => {
  const p = normalize(decodeURIComponent(new URL(q.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  const f = join(DIR, 'www', p === '/' ? 'harness.html' : p);
  if (!f.startsWith(join(DIR, 'www')) || !existsSync(f)) { s.writeHead(404).end(); return; }
  s.writeHead(200, { 'content-type': TYPES[f.slice(f.lastIndexOf('.'))] ?? 'application/octet-stream' }).end(readFileSync(f));
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const WWW = `http://127.0.0.1:${srv.address().port}`;

// ── the agent's CDP connection ───────────────────────────────────────────────
const agentUrl = (await api('POST', `/v1/browsers/${browserId}/cdp-url`, { ttl_seconds: 3600 })).cdp_url;
const aws = new WebSocket(agentUrl);
await new Promise((r, j) => { aws.onopen = r; aws.onerror = () => j(new Error('agent CDP connection failed')); });
let aid = 0; const apend = new Map();
aws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && apend.has(m.id)) { apend.get(m.id)(m); apend.delete(m.id); } };
const acall = (method, params = {}, sessionId) => new Promise((res) => {
  const i = ++aid; apend.set(i, res); aws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const pageT = (await acall('Target.getTargets')).result.targetInfos.find((t) => t.type === 'page');
const sid = (await acall('Target.attachToTarget', { targetId: pageT.targetId, flatten: true })).result.sessionId;
await acall('Page.enable', {}, sid);
await acall('Page.bringToFront', {}, sid);
const evaluate = async (expression) => (await acall('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sid)).result?.result?.value;
async function navigate(url, waitMs) {
  await acall('Page.navigate', { url }, sid);
  for (const t0 = Date.now(); Date.now() - t0 < waitMs;) { await sleep(250); if (await evaluate('document.readyState') === 'complete') break; }
}

// A 200x200 box that flips black and white on every keydown.
const PROBE = 'data:text/html,' + encodeURIComponent(`<!doctype html><title>probe</title>
<body style="margin:0;background:#808080;height:100vh">
<div id=b style="position:fixed;left:calc(50% - 100px);top:calc(50% - 100px);width:200px;height:200px;background:#000"></div>
<script>let on=0;addEventListener('keydown',()=>{on^=1;b.style.background=on?'#fff':'#000'});</script>`);
// A page that never changes: body text at 16 and 12 px, colored text on color, thin lines, a gradient.
const lorem = 'The quick brown fox jumps over the lazy dog. Sphinx of black quartz, judge my vow. 0123456789 ';
const QPAGE = 'data:text/html,' + encodeURIComponent(`<!doctype html><body style="margin:24px;font-family:sans-serif;background:#fff">
<h1 style="font-family:serif">Picture quality probe</h1>
<p style="font-size:16px;max-width:900px">${lorem.repeat(8)}</p>
<p style="font-size:12px;max-width:900px;color:#444">${lorem.repeat(10)}</p>
<p style="font-size:14px;color:#c00;background:#003">${lorem.repeat(4)}</p>
<p style="font-size:14px;color:#060;background:#fee">${lorem.repeat(4)}</p>
<div style="height:160px;background:linear-gradient(90deg,#f00,#ff0,#0f0,#0ff,#00f,#f0f)"></div>
<div style="height:200px;background:repeating-linear-gradient(45deg,#000 0 1px,#fff 1px 4px)"></div>
<table border=1 style="border-collapse:collapse;font-size:13px">${('<tr>' + '<td>cell 1234</td>'.repeat(12) + '</tr>').repeat(8)}</table></body>`);

// ── the viewer ───────────────────────────────────────────────────────────────
const pw = await chromium.launch({ headless: true });
const page = await pw.newPage({ viewport: { width: 1920, height: 1080 } });
page.on('console', (m) => { if (m.type() === 'error') console.error('[viewer]', m.text()); });
if (GENERIC) await page.addInitScript({ path: join(DIR, 'www', 'generic-init.js') });
else { await page.goto(`${WWW}/harness.html`); await page.waitForFunction(() => !!window.H); }

const result = { label, kind, opts, at: new Date().toISOString(), browser_id: browserId };
stage('probe page');
await navigate(PROBE, 5000);
await sleep(500);
const geo = await evaluate('[innerWidth, innerHeight, outerWidth, outerHeight]');
result.geo = geo;
// The display streams show the whole 1920x1080 screen: the page is its bottom innerHeight rows.
const sample = kind === 'cdp' ? { fx: 0.5, fy: 0.5 } : { fx: 0.5, fy: (geo[3] - geo[1] + geo[1] / 2) / 1080 };
const t0 = Date.now();
if (GENERIC) {
  const u = new URL(viewerUrl);
  const q = new URLSearchParams({ autoconnect: '1', host: u.hostname, port: '443', encrypt: '1', path: 'websockify' + u.search, resize: 'off', ...(opts.kasm ?? {}) });
  await page.goto(`${WWW}/kasmweb/vnc.html?${q}`);
  await page.waitForFunction(() => window.S && window.S.frames > 0, null, { timeout: 30000 }).catch(() => {});
  await page.evaluate((sp) => window.H.setSample(sp), sample);
  result.connect = await page.evaluate(() => ({ frames: window.S.frames, err: window.S.err }));
} else {
  result.connect = NONE ? { frames: 0 } : await page.evaluate(([k, u, o]) => window.H.connect(k, u, o), [kind, viewerUrl, { ...opts.viewer, sample }]);
}
result.connect_ms = Date.now() - t0;
if (!NONE && !result.connect.frames) console.error('no frames', result.connect);

if (opts.only === 'quality') {
  // At rest: the viewer's picture against a lossless capture of its own source.
  await navigate(QPAGE, 20000);
  await sleep(opts.restMs ?? 3000);
  const shot = await page.evaluate(() => window.H.snapshot());
  writeFileSync(join(OUT, `${label}.view.png`), Buffer.from(shot.split(',')[1], 'base64'));
  const truth = (await acall('Page.captureScreenshot', { format: 'png' }, sid)).result.data;
  writeFileSync(join(OUT, `${label}.truth.png`), Buffer.from(truth, 'base64'));
  const psnr = (a, b, pre = '') => {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-i', a, '-i', b, '-lavfi', `[0:v]${pre}format=rgb24[a];[1:v]format=rgb24[b];[a][b]psnr`, '-f', 'null', '-'], { encoding: 'utf8' });
    const m = /average:([\d.]+|inf)/.exec(r.stderr);
    return m ? m[1] : null;
  };
  result.psnr_vs_cdp_db = psnr(join(OUT, `${label}.view.png`), join(OUT, `${label}.truth.png`),
    kind === 'cdp' ? `scale=${geo[0]}:${geo[1]}:flags=bicubic,` : `crop=${geo[0]}:${geo[1]}:0:${1080 - geo[1]},`);
  if (kind !== 'cdp') {
    const g = await execGuest('DISPLAY=:1 ffmpeg -loglevel error -y -f x11grab -video_size 1920x1080 -i :1 -frames:v 1 -c:v png /tmp/q.png && base64 -w0 /tmp/q.png');
    writeFileSync(join(OUT, `${label}.xgrab.png`), Buffer.from(g.stdout ?? '', 'base64'));
    result.psnr_vs_display_db = psnr(join(OUT, `${label}.view.png`), join(OUT, `${label}.xgrab.png`));
  }
  writeFileSync(join(OUT, `${label}.json`), JSON.stringify(result, null, 1));
  console.log(JSON.stringify({ label, psnr_vs_cdp_db: result.psnr_vs_cdp_db, psnr_vs_display_db: result.psnr_vs_display_db ?? null }));
  process.exit(0);
}

// Focus the page. A display stream's keys go to the X window with focus, so it gets a real X click
// (a CDP click does not move Chromium's own focus out of the omnibox).
await acall('Input.dispatchMouseEvent', { type: 'mousePressed', x: 50, y: 50, button: 'left', clickCount: 1 }, sid);
await acall('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 50, y: 50, button: 'left', clickCount: 1 }, sid);
if (kind !== 'cdp' && !NONE) await execGuest(`DISPLAY=:1 xdotool mousemove 960 ${Math.round(sample.fy * 1080) - 150} click 1`);
await sleep(1000);

stage('idle');
await page.evaluate(() => window.H.reset());
await sleep(5000);
const idle = await page.evaluate(() => window.H.stats());
result.idle = { fps: +(idle.frames / 5).toFixed(1), kbps: +((idle.bytes * 8) / 5 / 1000).toFixed(1) };

// Key to pixel: LAT_N presses through the stream's own input path.
stage('latency');
let lat = [];
if (GENERIC) {
  await page.mouse.click(960, Math.round(sample.fy * 1080) - 150);
  await sleep(500);
  for (let i = 0; i < LAT_N; i++) {
    await sleep(300 + Math.random() * 300);
    await page.evaluate(() => window.H.arm());
    await page.keyboard.press('a');
    const v = await Promise.race([page.evaluate(() => window.H.wait()), sleep(6000).then(() => null)]);
    lat.push(v);
  }
} else if (!NONE) lat = await page.evaluate((n) => window.H.latency(n), LAT_N);
const ok = lat.filter((x) => x !== null).sort((a, b) => a - b);
const pct = (p) => ok.length ? ok[Math.min(ok.length - 1, Math.floor(p * ok.length))] : null;
result.latency_ms = { n: lat.length, timeouts: lat.length - ok.length, p50: pct(0.5), p90: pct(0.9), min: ok[0] ?? null, max: ok.at(-1) ?? null, all: lat };

// A heavy page, scrolled by the agent 14 px per animation frame for SCROLL_S seconds.
stage('heavy page');
await navigate(HEAVY, 20000);
await sleep(3000);
await page.evaluate(() => window.H.setSample({ fx: 0.5, fy: 0.5 }));
await page.evaluate(() => window.H.reset());
stage('scroll');
const cpuP = execGuest(`bash /opt/lv/cpu.sh ${SCROLL_S}`, (SCROLL_S + 20) * 1000);
await evaluate(`(()=>{let d=14;const end=performance.now()+${SCROLL_S * 1000};window.__raf=0;const f=()=>{window.__raf++;if(performance.now()>end)return;
  if(scrollY+innerHeight>=document.documentElement.scrollHeight-2)d=-14;else if(scrollY<=0)d=14;scrollBy(0,d);requestAnimationFrame(f)};requestAnimationFrame(f);return 1})()`);
await sleep(SCROLL_S * 1000);
const sc = await page.evaluate(() => window.H.stats());
const rafN = await evaluate('window.__raf');
const cpu = await cpuP;
const iv = []; for (let i = 1; i < sc.presents.length; i++) iv.push(sc.presents[i] - sc.presents[i - 1]);
iv.sort((a, b) => a - b);
const ipct = (p) => iv.length ? +iv[Math.min(iv.length - 1, Math.floor(p * iv.length))].toFixed(1) : null;
result.scroll = {
  page_fps: +(rafN / SCROLL_S).toFixed(1), fps: +(sc.frames / SCROLL_S).toFixed(1), kbps: +((sc.bytes * 8) / SCROLL_S / 1000).toFixed(0),
  frame_gap_ms: { p50: ipct(0.5), p95: ipct(0.95), max: ipct(1) }, err: sc.err,
};
try { result.guest_cpu = JSON.parse(cpu.stdout); } catch { result.guest_cpu = cpu; }
writeFileSync(join(OUT, `${label}.json`), JSON.stringify(result, null, 1));
console.log(JSON.stringify({ label, latency: { p50: result.latency_ms.p50, p90: result.latency_ms.p90, timeouts: result.latency_ms.timeouts }, idle: result.idle, scroll: result.scroll, cpu: result.guest_cpu }));
await pw.close();
aws.close();
process.exit(0);
