#!/usr/bin/env node
// The dashboard's browser control UI, end to end, in a real browser.
//
// Serves a checkout's web app (apps/web, `next dev`) against a real control plane, signs in, and
// drives the Browsers tab the way a person does: create a browser from the New browser panel
// (headless and headful, the managed proxy in the US), open its live view, and use every control
// the view has: the address bar, New tab, Back / Forward / Reload, Take control (mouse and keys
// must reach the page), Release, Follow agent while an agent (Playwright over the browser's own
// CDP URL) navigates, and the full-size view, also from its own URL when the branch has one. Since
// #4016 the full-size view opens in a browser tab of its own (Launch & open, and the panel's "open in
// a new tab"): the run follows it there, and every step after view.open runs in that tab.
// A headful browser's view shows its display stream (#4018: RFB on /.pt/screen, drawn by noVNC)
// when flags.browser_display_stream (or the org's browserDisplayStream override) is on: step
// screen.live judges it (stream frames arrive, the display is drawn, the CDP screencast stops, a
// change on the page reaches the display), and the steps after it judge the canvas that is shown,
// the display's while it is live. With the stream off for the org (a view link's screen_url is
// null), or on a control plane without it, screen.live is skipped and the view must open no stream.
// Each step is judged from outside the UI too: through the browser's CDP URL (what the tabs
// really are and what the page holds) and the API. Every step leaves a screenshot and a clip of
// the run's video in the run dir, and results.json + summary.txt say what passed, what failed and
// the error text the UI got (CDP errors on the live socket, the notes it showed, API refusals).
//
// Run it with verify/web-e2e/run.sh (installs Playwright once, outside the repo). Environment:
//   DASH_E2E_API        control plane origin (default https://api-dev.platinum.dev; Production is refused)
//   DASH_E2E_KEY_FILE   API key file (default ~/.config/pt-climb/dev.key), or DASH_E2E_KEY; never printed
//   DASH_E2E_WEB_DIR    the apps/web to serve (default: this checkout's). Point it at a worktree to test a branch
//   DASH_E2E_WEB_URL    test a web app already running there instead of starting one
//   DASH_E2E_PORT       port for the web app this starts (default: a free one)
//   DASH_E2E_OUT        run dir (default $TMPDIR/dash-e2e/<time>)
//   DASH_E2E_VARIANTS   headless,headful (default both)
//   DASH_E2E_PROXY      managed proxy exit country (default US), or "none" for no proxy
//   DASH_E2E_OMNIBOX    what to type in the address bar (default google.com)
//   DASH_E2E_HEADED=1   watch the test browser on a display
//
// Sign-in: the dashboard authenticates with the cookie a password sign-in sets (`pt.session_token`,
// Domain=.platinum.dev), which a browser on localhost never stores. Every route /v1/auth/me
// accepts also takes an API key, so the harness adds `Authorization: Bearer <key>` to the
// dashboard's own same-origin API calls (/v1, /api, /internal on the web app, which Next rewrites
// to the control plane), inside the test browser only, and sends them straight to the control plane
// (Next's dev proxy hangs up after 30 s, and a create can take longer). Only those requests carry
// the key; it never reaches the page's JavaScript, a third-party origin, the console or the run dir.
//
// Every browser it creates carries metadata bench=dash-e2e and run=<this run>, and is deleted at
// the end, by id and by tag; the run fails when one is left. Tagged browsers older than two hours
// (a run killed before its cleanup) are deleted at the start.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const env = process.env;

// ── config ──────────────────────────────────────────────────────────────────

const API = (env.DASH_E2E_API || 'https://api-dev.platinum.dev').replace(/\/+$/, '');
if (/^https?:\/\/api\.platinum\.dev$/i.test(API)) die('refusing Production (api.platinum.dev): this run creates and deletes browsers');
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const RUN = `${STAMP}-${Math.random().toString(36).slice(2, 6)}`;
const OUT = resolve(env.DASH_E2E_OUT || join(tmpdir(), 'dash-e2e', STAMP));
const WEB_DIR = resolve(env.DASH_E2E_WEB_DIR || join(REPO, 'apps/web'));
const VARIANTS = (env.DASH_E2E_VARIANTS || 'headless,headful').split(',').map((s) => s.trim()).filter(Boolean);
for (const v of VARIANTS) if (v !== 'headless' && v !== 'headful') die(`DASH_E2E_VARIANTS: unknown variant ${v}`);
const PROXY = (env.DASH_E2E_PROXY ?? 'US').trim().toUpperCase();
const OMNIBOX = env.DASH_E2E_OMNIBOX || 'google.com';
const HEADED = env.DASH_E2E_HEADED === '1';
const UA = 'platinum-dash-e2e/1';
const TAG = { bench: 'dash-e2e', run: RUN };
const VIEWPORT = { width: 1440, height: 900 };
const KEY = readKey();

const { chromium } = loadPlaywright();

function die(msg) { console.error(`dash-e2e: ${msg}`); process.exit(2); }

function readKey() {
  if (env.DASH_E2E_KEY) return env.DASH_E2E_KEY.trim();
  const f = env.DASH_E2E_KEY_FILE || join(homedir(), '.config/pt-climb/dev.key');
  if (!existsSync(f)) die(`no API key: set DASH_E2E_KEY_FILE (default ${f} is missing)`);
  const k = readFileSync(f, 'utf8').replace(/\s+/g, '');
  if (!k) die(`API key file ${f} is empty`);
  return k;
}

function loadPlaywright() {
  const tries = [env.DASH_E2E_DEPS && join(env.DASH_E2E_DEPS, 'package.json'), join(homedir(), '.cache/pt-dash-e2e/package.json'), join(WEB_DIR, 'package.json'), import.meta.url];
  for (const from of tries.filter(Boolean)) {
    try { return createRequire(from)('playwright'); } catch { /* next */ }
  }
  die('Playwright is not installed: run verify/web-e2e/run.sh, which installs it outside the repo');
}

// ── small helpers ───────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class Fail extends Error {}
class NotPresent extends Error {}
const fail = (msg) => { throw new Fail(msg); };

/** Polls `fn` until it returns a truthy value or `ms` pass; returns the last value. */
async function until(fn, ms, every = 400) {
  const end = Date.now() + ms;
  let last;
  for (;;) {
    try { last = await fn(); } catch (e) { last = undefined; }
    if (last || Date.now() > end) return last;
    await sleep(every);
  }
}

const short = (s, n = 300) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
/** results.json never holds a credential: no CDP or live URL, token or password, whatever field it arrives in. */
const scrub = (k, val) => (/cdp_url|live_url|token|password|secret/i.test(k) ? undefined
  : typeof val === 'string' && /[?&]t=|lv1\.|wss?:\/\//.test(val) ? '<redacted>' : val);
/** A CDP or live URL is a credential: keep its host only. */
const hostOnly = (u) => { try { return new URL(u).host; } catch { return '?'; } };

// ── the control plane ──────────────────────────────────────────────────────

async function api(method, path, body) {
  const r = await fetch(API + path, {
    method,
    headers: { authorization: `Bearer ${KEY}`, 'user-agent': UA, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180_000),
  });
  const text = await r.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!r.ok) {
    const e = new Error(`${method} ${path} -> ${r.status}: ${short(typeof json === 'string' ? json : json?.error || text, 200)}`);
    e.status = r.status;
    throw e;
  }
  return json;
}

const listTagged = async (tags) => {
  const q = Object.entries(tags).map(([k, v]) => `metadata[${encodeURIComponent(k)}]=${encodeURIComponent(v)}`).join('&');
  const r = await api('GET', `/v1/browsers?limit=100&${q}`);
  // Checked here too: a filter the API ignored must never turn a cleanup into "delete every browser".
  return (r?.rows || []).filter((b) => b?.id && Object.entries(tags).every(([k, v]) => b.metadata?.[k] === v));
};

async function deleteBrowser(id) {
  try { await api('DELETE', `/v1/browsers/${id}`); return 'deleted'; } catch (e) { return e.status === 404 ? 'gone' : `error: ${e.message}`; }
}

// ── a CDP client over the browser's own CDP URL: the agent, and the judge ───

class Cdp {
  static open(url) {
    return new Promise((resolveOpen, reject) => {
      const ws = new WebSocket(url);
      const t = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP connect timed out')); }, 20_000);
      ws.onopen = () => { clearTimeout(t); resolveOpen(new Cdp(ws)); };
      ws.onerror = () => { clearTimeout(t); reject(new Error('CDP connect failed')); };
    });
  }
  constructor(ws) {
    this.ws = ws; this.seq = 0; this.wait = new Map();
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      const w = m.id && this.wait.get(m.id);
      if (!w) return;
      this.wait.delete(m.id);
      if (m.error) w.reject(new Error(`${w.method}: ${m.error.message}`)); else w.resolve(m.result || {});
    };
    ws.onclose = () => { for (const w of this.wait.values()) w.reject(new Error('CDP socket closed')); this.wait.clear(); };
  }
  send(method, params = {}, sessionId) {
    return new Promise((res, reject) => {
      if (this.ws.readyState !== 1) return reject(new Error('CDP socket not open'));
      const id = ++this.seq;
      const t = setTimeout(() => { this.wait.delete(id); reject(new Error(`${method}: no answer in 20 s`)); }, 20_000);
      this.wait.set(id, { method, resolve: (v) => { clearTimeout(t); res(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async pages() {
    const r = await this.send('Target.getTargets');
    return (r.targetInfos || []).filter((t) => t.type === 'page').map((t) => ({ id: t.targetId, url: t.url, title: t.title }));
  }
  async session(targetId, fn) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    try { return await fn(sessionId); } finally { await this.send('Target.detachFromTarget', { sessionId }).catch(() => {}); }
  }
  evaluate(targetId, expression) {
    return this.session(targetId, async (sid) => {
      const r = await this.send('Runtime.evaluate', { expression, returnByValue: true }, sid);
      if (r.exceptionDetails) throw new Error(`page threw: ${r.exceptionDetails.text}`);
      return r.result?.value;
    });
  }
  async open(url) { return (await this.send('Target.createTarget', { url })).targetId; }
  async navigate(targetId, url, match = url) {
    await this.session(targetId, async (sid) => {
      const r = await this.send('Page.navigate', { url }, sid);
      if (r.errorText) throw new Error(`Page.navigate ${url}: ${r.errorText}`);
    });
    return until(async () => (await this.pages()).find((p) => p.id === targetId && p.url.includes(match)), 20_000);
  }
  close() { try { this.ws.close(); } catch {} }
}

// ── the web app ─────────────────────────────────────────────────────────────

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
    s.on('error', rej);
  });
}

function gitInfo(dir) {
  const run = (...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).stdout?.trim() || '';
  return { branch: run('rev-parse', '--abbrev-ref', 'HEAD'), sha: run('rev-parse', 'HEAD'), dirty: run('status', '--porcelain', '--', '.').split('\n').filter(Boolean).length };
}

/** Starts `next dev` for WEB_DIR against API; resolves with its origin and a stop(). */
async function startWeb() {
  if (env.DASH_E2E_WEB_URL) return { origin: new URL(env.DASH_E2E_WEB_URL).origin, stop: async () => {}, started: false };
  if (!existsSync(join(WEB_DIR, 'package.json'))) die(`DASH_E2E_WEB_DIR ${WEB_DIR} is not the web app`);
  if (!existsSync(join(WEB_DIR, 'node_modules'))) die(`${WEB_DIR}/node_modules is missing: run bun install there (run.sh does)`);
  const port = Number(env.DASH_E2E_PORT) || await freePort();
  const log = openSync(join(OUT, 'web.log'), 'a');
  const child = spawn('bun', ['run', 'dev:lite', '-p', String(port), '-H', '127.0.0.1'], {
    cwd: WEB_DIR, detached: true, stdio: ['ignore', log, log],
    env: { ...env, NEXT_PUBLIC_API_ORIGIN: API, NEXT_TELEMETRY_DISABLED: '1', PORT: String(port) },
  });
  const origin = `http://127.0.0.1:${port}`;
  // The process group is ours alone: stop it by its id, never by a name pattern.
  const stop = async () => {
    try { process.kill(-child.pid, 'SIGTERM'); } catch {}
    await sleep(1500);
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  };
  const ok = await until(async () => {
    if (child.exitCode != null) return 'exited';
    const r = await fetch(`${origin}/dashboard`, { signal: AbortSignal.timeout(120_000) });
    return r.status === 200 ? 'up' : undefined;
  }, 240_000, 1000);
  if (ok !== 'up') {
    await stop();
    // Next runs one dev server per app directory: name the one already running.
    const other = /Another next dev server is already running[\s\S]*?Local:\s*(\S+)[\s\S]*?PID:\s*(\d+)/.exec(readFileSync(join(OUT, 'web.log'), 'utf8'));
    die(other ? `${WEB_DIR} already has a next dev server (${other[1]}, pid ${other[2]}): stop it, or set DASH_E2E_WEB_URL=${other[1]}`
      : `the web app did not come up on ${origin} (${ok || 'timeout'}); see ${join(OUT, 'web.log')}`);
  }
  return { origin, stop, started: true, port };
}

// ── what the page shows (selectors cover main's drawer + window and the full-size view of #4005) ──

const VIEW_ROOT = '.brw-win, div.bv[role="dialog"]';
/** The display stream's path on the browser's live host (apps/api/src/browsers/image.ts SCREEN_PATH, #4018). */
const SCREEN_PATH = '/.pt/screen';
/** The box noVNC draws the display in (apps/web/app/dashboard/screen-view.tsx ScreenView). */
const SCREEN_BOX = '[aria-label="the browser\'s screen"]';
const IS_API = (p) => /^\/(v1|api|internal)(\/|$)/.test(p);

async function canvasStats(canvas) {
  return canvas.evaluate((cv) => {
    const W = cv.width, H = cv.height;
    if (!W || !H) return { w: W, h: H, mean: 0, std: 0, lit: 0 };
    const d = cv.getContext('2d').getImageData(0, 0, W, H).data;
    const step = Math.max(1, Math.floor(Math.sqrt((W * H) / 40000)));
    let n = 0, sum = 0, sum2 = 0, lit = 0;
    for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step) {
      const i = (y * W + x) * 4, a = d[i + 3] / 255;
      const l = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) * a;
      n++; sum += l; sum2 += l * l; if (l > 16) lit++;
    }
    const mean = sum / n;
    return { w: W, h: H, mean: Math.round(mean), std: Math.round(Math.sqrt(Math.max(0, sum2 / n - mean * mean))), lit: Math.round((lit / n) * 100) / 100 };
  }).catch((e) => ({ w: 0, h: 0, mean: 0, std: 0, lit: 0, err: e.message }));
}
/** A frame was painted (the canvas left its 300x150 default) and it is not black. */
const rendered = (s) => s && !(s.w === 300 && s.h === 150) && s.w > 1 && s.lit >= 0.2;
const fmtCanvas = (s) => s ? `canvas ${s.w}x${s.h} mean ${s.mean} std ${s.std} lit ${s.lit}` : 'no canvas';

async function visibleTexts(page, sel) {
  const out = [];
  for (const el of await page.locator(sel).all()) {
    if (!await el.isVisible().catch(() => false)) continue;
    const t = (await el.innerText().catch(() => '')).trim().replace(/\s+/g, ' ');
    if (!t) continue;
    // Where it is: in the full-size view, or on the page behind it (the panel), which the view covers.
    const where = await el.evaluate((e, root) => (e.closest(root) ? 'view' : document.querySelector(root) ? 'behind the view' : 'page'), VIEW_ROOT).catch(() => 'page');
    out.push(`[${where}] ${short(t, 200)}`);
  }
  return [...new Set(out)];
}
const NOTE_SEL = '.brw-msg, .bv-note, .bv-omni-err, .bv-card, [role="alert"], .brw-toast, [data-sonner-toast], .toast';

/** The full-size view's parts; every getter tolerates a missing part. */
function view(page) {
  const root = page.locator(VIEW_ROOT).first();
  return {
    root,
    // The screen's canvas: the screencast's, or, while a headful browser's display stream is live,
    // noVNC's (BrowserView then sets visibility: hidden on the screencast canvas under it). Not a
    // visibility filter: the screencast canvas keeps its last frame while the New Tab surface hides its frame.
    canvas: root.locator('canvas:not([style*="visibility: hidden"])').first(),
    cast: root.locator('canvas.bv-canvas').first(),
    screen: root.locator(`${SCREEN_BOX} canvas`).first(),
    address: root.getByRole('textbox', { name: /^Address/ }).first(),
    newTab: root.getByRole('button', { name: 'New tab', exact: true }).first(),
    back: root.getByRole('button', { name: 'Back', exact: true }).first(),
    forward: root.getByRole('button', { name: 'Forward', exact: true }).first(),
    reload: root.getByRole('button', { name: 'Reload', exact: true }).first(),
    take: root.getByRole('button', { name: /Take control/ }).first(),
    release: root.getByRole('button', { name: 'Release', exact: true }).first(),
    follow: root.getByRole('button', { name: /Follow agent/ }).first(),
    tabs: root.locator('.brw-win-tab, .bv-tabs [role="tab"]'),
    async open() { return root.isVisible().catch(() => false); },
    async dot() {
      const cls = await root.locator('.brw-win-foot .brw-dot, .bv-status .bv-dot').first().getAttribute('class', { timeout: 2000 }).catch(() => '');
      return (cls || '').split(/\s+/).find((c) => ['on', 'wait', 'off', 'err'].includes(c)) || 'none';
    },
    /** The URL of the tab the view shows: the status line, else the address bar when nobody is typing in it. */
    async shown() {
      const st = root.locator('.bv-status-url').first();
      if (await st.isVisible().catch(() => false)) return (await st.innerText()).trim();
      return (await this.address.inputValue({ timeout: 2000 }).catch(() => '')).trim();
    },
    async driving() {
      return (await root.locator('.brw-driving').isVisible().catch(() => false))
        || (await this.release.isVisible().catch(() => false));
    },
    async following() {
      const b = this.follow;
      const pressed = await b.getAttribute('aria-pressed', { timeout: 2000 }).catch(() => null);
      if (pressed != null) return pressed === 'true';
      return /\bon\b/.test((await b.getAttribute('class', { timeout: 2000 }).catch(() => '')) || '');
    },
    tabByText(text) { return root.locator(`.brw-win-tab[title*="${text}"], .bv-tabs [role="tab"][title*="${text}"]`).first(); },
  };
}

// ── one variant: one browser, one browser context, one video ─────────────

async function runVariant(browser, web, variant) {
  const dir = join(OUT, variant);
  mkdirSync(dir, { recursive: true });
  const v = {
    variant, browserId: null, created: null, createBody: null, steps: [], cdpErrors: [], apiErrors: [], consoleErrors: [],
    sockets: [], sent: {}, liveLinks: [], video: null, cleanup: null,
  };
  const ctx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, recordVideo: { dir, size: VIEWPORT } });
  const t0 = Date.now();
  const rel = () => (Date.now() - t0) / 1000;
  const ids = new Set();
  let agent = null, pwAgent = null, inputTarget = null;

  // Sign-in: the key rides only on the dashboard's own API calls (see the header).
  await ctx.route((u) => u.origin === web && IS_API(u.pathname), async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const headers = { ...req.headers(), authorization: `Bearer ${KEY}` };
    delete headers.host;
    let postData = req.postDataBuffer() ?? undefined;
    if (req.method() === 'POST' && u.pathname === '/v1/browsers') {
      let body = {};
      try { body = JSON.parse(req.postData() || '{}'); } catch {}
      v.createBody = { ...body, ...(body.proxy?.password ? { proxy: { ...body.proxy, password: '<set>' } } : {}) };
      body.metadata = { ...(body.metadata || {}), ...TAG };
      postData = JSON.stringify(body);
    }
    // Straight to the API, as the web app's rewrite would send it: Next's dev proxy hangs up after
    // 30 s, and a create can take longer.
    let r;
    try {
      r = await route.fetch({ url: API + u.pathname + u.search, method: req.method(), headers, postData, timeout: 200_000, maxRedirects: 0 });
    } catch (e) {
      return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: `dash-e2e could not reach the API: ${e.message.split('\n')[0]}` }) });
    }
    const out = { ...r.headers() };
    for (const h of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) delete out[h];
    const resBody = await r.body();
    // The live links the dashboard mints: their mode and whether they came with a display stream, never their URLs.
    if (req.method() === 'POST' && /^\/v1\/browsers\/[^/]+\/live-url$/.test(u.pathname)) {
      let mode = '?', screen = 'absent';
      try { mode = JSON.parse(req.postData() || '{}').mode || '?'; } catch {}
      try { const j = JSON.parse(resBody.toString('utf8')); if (j && 'screen_url' in j) screen = j.screen_url ? 'set' : 'null'; } catch {}
      v.liveLinks.push({ at: rel(), mode, status: r.status(), screen });
    }
    return route.fulfill({ status: r.status(), headers: out, body: resBody });
  });

  ctx.setDefaultTimeout(10_000);
  const page = await ctx.newPage();
  const pageNo = new Map();
  const watchPage = (p) => {
    pageNo.set(p, pageNo.size + 1);
    p.on('console', (m) => { if (m.type() === 'error') v.consoleErrors.push({ at: rel(), text: short(m.text(), 300) }); });
    p.on('pageerror', (e) => v.consoleErrors.push({ at: rel(), text: short('pageerror: ' + e.message, 300) }));
    p.on('response', async (r) => {
      let u; try { u = new URL(r.url()); } catch { return; }
      if (u.origin !== web || !IS_API(u.pathname) || r.status() < 400) return;
      const body = await r.text().catch(() => '');
      v.apiErrors.push({ at: rel(), method: r.request().method(), path: u.pathname, status: r.status(), body: short(body, 300) });
    });
    // The live view's socket: CDP errors it is answered (per method it sent) and the frames it gets.
    // Its URL is a credential: only its host (and, for the display stream, its fixed path) is kept.
    const pn = pageNo.get(p);
    p.on('websocket', (ws) => {
      let path = ''; try { path = new URL(ws.url()).pathname; } catch {}
      const sock = { n: v.sockets.length + 1, page: pn, kind: path === SCREEN_PATH ? 'screen' : 'cdp', host: hostOnly(ws.url()), opened: rel(), firstFrame: null, frames: 0, rfbFrames: 0, rfbBytes: 0, closed: null };
      if (sock.host === new URL(web).host) return;   // the dev server's hot reload
      v.sockets.push(sock);
      if (sock.kind === 'screen') {
        // The display stream (#4018): binary RFB, counted and sized, never kept.
        ws.on('framereceived', (f) => { if (typeof f.payload !== 'string') { sock.rfbFrames++; sock.rfbBytes += f.payload.length; sock.firstFrame ??= rel(); } });
        ws.on('close', () => { sock.closed = rel(); });
        return;
      }
      const sent = new Map();
      ws.on('framesent', (f) => {
        const p = typeof f.payload === 'string' ? f.payload : '';
        if (p.length > 4096) return;
        try { const m = JSON.parse(p); if (m.id) sent.set(m.id, m.method); if (m.method) v.sent[m.method] = (v.sent[m.method] || 0) + 1; } catch {}
      });
      ws.on('framereceived', (f) => {
        const p = typeof f.payload === 'string' ? f.payload : '';
        if (p.slice(0, 120).includes('Page.screencastFrame')) { sock.frames++; sock.firstFrame ??= rel(); return; }
        if (p.length > 8192 || !p.includes('"error"')) return;
        try { const m = JSON.parse(p); if (m.error) v.cdpErrors.push({ at: rel(), socket: sock.n, method: sent.get(m.id) || '?', message: short(m.error.message, 300) }); } catch {}
      });
      ws.on('close', () => { sock.closed = rel(); });
    });
  };
  watchPage(page);
  ctx.on('page', (p) => { if (p !== page) watchPage(p); });
  // The page the full-size view is in: the dashboard's own until view.open, then the browser tab the view
  // opens in (#4016: "Open in a new tab" and Launch & open open it with window.open).
  let vp = page;
  let V = view(page);
  const frames = () => v.sockets.reduce((n, s) => n + s.frames, 0);
  /** Screencast frames the view's own page got (the dashboard behind it keeps its panel's screencast). */
  const viewFrames = () => v.sockets.filter((s) => s.page === pageNo.get(vp) && s.kind === 'cdp').reduce((n, s) => n + s.frames, 0);
  const screenSockets = () => v.sockets.filter((s) => s.kind === 'screen');

  // A step: its own screenshot, its slice of the video, and whatever the UI was told while it ran.
  const step = async (id, title, fn) => {
    const s = { id, title, status: 'pass', detail: '', from: rel(), to: null, ms: 0, cdpErrors: [], apiErrors: [], notes: [], shot: null, clip: null };
    const marks = [v.cdpErrors.length, v.apiErrors.length, frames()];
    const sentBefore = { ...v.sent };
    const started = Date.now();
    process.stdout.write(`  [${variant}] ${id} … `);
    try {
      const r = await fn(s);
      if (r === 'skip') s.status = 'skip';
    } catch (e) {
      s.status = e instanceof NotPresent ? 'n/a' : 'fail';
      const msg = e instanceof Fail || e instanceof NotPresent ? e.message : `error: ${e.message}`;
      s.detail = !s.detail || msg.includes(s.detail) ? msg : `${s.detail} | ${msg}`;
    }
    s.ms = Date.now() - started;
    s.cdpErrors = v.cdpErrors.slice(marks[0]);
    s.apiErrors = v.apiErrors.slice(marks[1]);
    s.framesDuring = frames() - marks[2];
    s.sentDuring = Object.fromEntries(Object.entries(v.sent).map(([k, n]) => [k, n - (sentBefore[k] || 0)]).filter(([k, n]) => n > 0 && !/screencastFrameAck|getTargetInfo/.test(k)));
    s.notes = await visibleTexts(vp, NOTE_SEL).catch(() => []);
    const shot = join(dir, `${String(v.steps.length + 1).padStart(2, '0')}-${id.replace(/[^a-z0-9.-]/gi, '_')}.png`);
    await vp.screenshot({ path: shot }).then(() => { s.shot = shot; }).catch(() => {});
    s.to = rel();
    v.steps.push(s);
    console.log(`${s.status.toUpperCase()} (${(s.ms / 1000).toFixed(1)} s)${s.status !== 'pass' && s.detail ? ' ' + short(s.detail, 240) : ''}`);
    return s;
  };
  const skipRest = (why) => async (s) => { s.detail = why; return 'skip'; };

  try {
    // 1 ── the dashboard, signed in, on Browsers
    await step('dashboard', 'The dashboard loads signed in, on the Browsers tab', async (s) => {
      await page.goto(`${web}/dashboard#browsers`, { waitUntil: 'domcontentloaded', timeout: 180_000 });
      const seen = await until(async () => {
        if (await page.locator('input[type="password"]').first().isVisible().catch(() => false)) return 'login';
        if (await page.getByRole('button', { name: /New browser/ }).first().isVisible().catch(() => false)) return 'browsers';
        return null;
      }, 120_000, 500);
      if (seen === 'login') fail('the sign-in gate is showing: the API key was not accepted');
      if (seen !== 'browsers') fail('the Browsers tab never showed a "New browser" button');
      s.detail = 'signed in through the API key; Browsers tab shown';
    });

    // 2 ── create from the New browser panel
    const wantHeadful = variant === 'headful';
    const wantProxy = PROXY !== 'NONE' ? { type: 'managed', country: PROXY } : null;
    await step('create', `Create a ${variant} browser${wantProxy ? ` with the managed proxy (${PROXY})` : ''} from the New browser panel`, async (s) => {
      const name = `dash-e2e-${variant}-${RUN}`.slice(0, 64);
      let how = 'ui', uiErr = '', v4016 = false, launchTab = null;
      try {
        await page.getByRole('button', { name: /New browser/ }).filter({ visible: true }).first().click();
        const launch = page.getByRole('button', { name: /^(Launch & open|Create)$/ }).filter({ visible: true }).first();
        await launch.waitFor({ timeout: 15_000 });
        v4016 = (await launch.innerText()).includes('Launch');
        if (!v4016) {
          // main: a side panel with segmented controls (BrowsersTab.tsx NewBrowserPanel)
          await page.locator('#nb-name').fill(name).catch(() => {});
          if (wantHeadful) await page.getByRole('radiogroup', { name: 'Display' }).getByRole('radio', { name: 'Headful' }).click();
          if (wantProxy) {
            await page.getByRole('radiogroup', { name: 'Network' }).getByRole('radio', { name: 'Residential' }).click();
            await page.locator('#nb-managedCountry').selectOption(PROXY);
          }
        } else {
          // #4016: a launch screen with a Location picker and switches (NewBrowserPanel.tsx)
          if (wantHeadful) {
            const sw = page.getByRole('switch', { name: /^Headful/ }).first();
            if ((await sw.getAttribute('aria-checked')) !== 'true') await sw.click();
          }
          if (wantProxy) {
            const country = new Intl.DisplayNames(['en'], { type: 'region' }).of(PROXY);
            await page.locator('.nb-loc [aria-haspopup="listbox"]').first().click();
            await page.getByPlaceholder('Search countries').fill(country);
            await page.getByRole('option', { name: new RegExp(country) }).first().click();
          }
        }
        const resp = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/v1/browsers', { timeout: 200_000 });
        // #4016: Launch & open opens a browser tab of its own inside the click, then sends it to the view.
        const popup = v4016 ? ctx.waitForEvent('page', { timeout: 15_000 }).catch(() => null) : null;
        await launch.click();
        const r = await resp;
        launchTab = await popup;
        const text = await r.text().catch(() => '');
        if (!r.ok()) fail(`POST /v1/browsers -> ${r.status()}: ${short(text, 300)}`);
        v.created = JSON.parse(text);
      } catch (e) {
        if (e instanceof Fail) throw e;
        uiErr = e.message.split('\n')[0];
        how = 'api';
        // The panel could not be driven: make the same browser through the API so the live view is still tested.
        await page.keyboard.press('Escape').catch(() => {});
        v.created = await api('POST', '/v1/browsers', { name, ...(wantHeadful ? { headful: true } : {}), ...(wantProxy ? { proxy: wantProxy } : {}), metadata: TAG });
      }
      v.browserId = v.created?.id;
      if (!v.browserId) fail('the create answered without an id');
      ids.add(v.browserId);
      const b = await api('GET', `/v1/browsers/${v.browserId}`);
      v.created = b;
      const sent = v.createBody || {};
      const facts = [`id ${b.id}`, `status ${b.status}`, `headful ${b.headful ?? sent.headful ?? false}`, `proxy ${JSON.stringify(b.proxy ?? sent.proxy ?? null)}`, `started_in_ms ${b.started_in_ms}`];
      s.detail = facts.join(', ');
      if (how === 'api') fail(`the New browser panel could not be driven (${short(uiErr, 200)}); made the browser through the API instead: ${s.detail}`);
      if (v4016) {
        // Launch & open: its own tab goes to this browser's full-size view (viewHref: /dashboard?browser=<id>#browsers).
        if (!launchTab) fail(`Launch & open opened no browser tab of its own: ${s.detail}`);
        const at = await until(() => launchTab.url().includes(`browser=${v.browserId}`), 30_000, 300);
        let where = launchTab.url();
        try { const u = new URL(where); where = u.pathname + u.search + u.hash; } catch {}
        const opened = at && await until(() => view(launchTab).open(), 60_000, 500);
        s.detail += `; Launch & open's tab ${at ? `went to ${where}` : `stayed on ${where}`}${at ? (opened ? ', full-size view open there' : ', no full-size view there') : ''}`;
        await launchTab.screenshot({ path: join(dir, 'launch-tab.png') }).catch(() => {});
        const vid = launchTab.video();
        await launchTab.close().catch(() => {});
        const raw = await vid?.path().catch(() => null);
        if (raw && existsSync(raw)) renameSync(raw, join(dir, 'launch-tab.webm'));
        if (!at || !opened) fail(s.detail);
      }
      if (wantHeadful && sent.headful !== true) fail(`the panel sent no headful: true (${JSON.stringify(sent)})`);
      if (wantProxy && !(sent.proxy?.type === 'managed' && String(sent.proxy?.country || '').toUpperCase() === PROXY)) fail(`the panel sent proxy ${JSON.stringify(sent.proxy)}, wanted managed ${PROXY}`);
      if (b.status !== 'running') {
        // The create answers once CDP takes connections; a browser that restarts Chromium right after is "unresponsive" a while.
        const t = Date.now();
        const now = await until(async () => { const x = await api('GET', `/v1/browsers/${v.browserId}`); return x.status === 'running' ? x : null; }, 60_000, 2000);
        s.detail += `; ${b.status} when the create answered, ${now ? `running ${((Date.now() - t) / 1000).toFixed(0)} s later` : 'still not running 60 s later'}`;
        if (!now) fail(s.detail);
      }
    });

    if (!v.browserId) {
      for (const id of ['panel.live', 'view.open', 'view.live', 'omnibox', 'screen.live', 'newtab', 'history.back', 'history.forward', 'reload', 'control.take', 'control.input', 'control.release', 'follow', 'view.url']) {
        await step(id, id, skipRest('no browser was created'));
      }
      return v;
    }

    // The agent and judge: the browser's own CDP URL (full access), outside the UI.
    try {
      const { cdp_url } = await api('POST', `/v1/browsers/${v.browserId}/cdp-url`, { ttl_seconds: 3600 });
      v.cdpUrl = cdp_url;
      agent = await Cdp.open(cdp_url);
    } catch (e) { v.agentError = e.message; }
    const pagesNow = async () => (agent ? agent.pages() : []);

    // 3 ── the browser's panel: the small live screen goes live
    await step('panel.live', 'The browser panel\'s live screen goes live and shows frames', async (s) => {
      if (await V.open()) throw new NotPresent('the create opened the full-size view directly, no panel in between');
      const screen = page.locator('.brw-view').first();
      if (!await screen.isVisible().catch(() => false)) {
        await page.locator('tr', { hasText: v.created?.name || v.browserId }).first().click({ timeout: 10_000 }).catch(() => {});
      }
      await screen.waitFor({ timeout: 20_000 }).catch(() => fail('the browser panel never showed a live screen'));
      const t = Date.now();
      const live = await until(() => screen.locator('.brw-live').isVisible(), 60_000, 250);
      const took = ((Date.now() - t) / 1000).toFixed(1);
      const st = await canvasStats(screen.locator('canvas').first());
      const msg = (await visibleTexts(page, '.brw-view .brw-msg')).map((t) => t.replace(/^\[[^\]]*\] /, '')).join(' ');
      s.detail = `${live ? `live after ${took} s` : 'never live in 60 s'}; ${fmtCanvas(st)}; screencast frames ${frames()}${msg ? `; screen says "${msg}"` : ''}; tabs (CDP) ${JSON.stringify((await pagesNow()).map((p) => p.url))}`;
      if (!live) fail(s.detail);
      if (!rendered(st)) fail(`live, but the canvas is black or empty: ${s.detail}`);
    });

    // 4 ── the full-size view opens
    await step('view.open', 'The full-size live view opens', async (s) => {
      if (await V.open()) { s.detail = 'already open'; return; }
      const ways = [
        // #4016: the panel's header button and its live screen open the view in a browser tab of its own.
        ['the panel\'s "open in a new tab" button', page.getByRole('button', { name: 'open in a new tab', exact: true })],
        ['a click on the live screen', page.locator('.brw-screen[role="button"]')],
        // Before #4016: the view opened over the dashboard.
        ['the panel\'s "open full size" button', page.locator('[aria-label="open full size"]')],
        ['the panel\'s "Open a tab" button (the screen is not live, so it cannot be clicked)', page.getByRole('button', { name: /Open a tab/ })],
      ];
      for (const [how, loc] of ways) {
        if (!await loc.first().isVisible().catch(() => false)) continue;
        const popup = ctx.waitForEvent('page', { timeout: 10_000 }).catch(() => null);
        await loc.first().click({ timeout: 5000 }).catch(() => {});
        const tab = await popup;
        if (tab) {
          v.viewFrom = rel();
          await tab.waitForLoadState('domcontentloaded', { timeout: 120_000 }).catch(() => {});
          const VT = view(tab);
          let where = tab.url();
          try { const u = new URL(where); where = u.pathname + u.search + u.hash; } catch {}
          if (!where.includes(`browser=${v.browserId}`)) fail(`${how} opened a browser tab at ${where}, not this browser's view`);
          if (!await until(() => VT.open(), 60_000, 500)) fail(`${how} opened a browser tab at ${where}, but no full-size view in it`);
          vp = tab; V = VT;
          await tab.bringToFront().catch(() => {});
          s.detail = `opened by ${how}, in a browser tab of its own (${where})`;
          return;
        }
        if (await until(() => V.open(), 10_000)) { s.detail = `opened by ${how}, over the dashboard`; return; }
      }
      fail('nothing on the panel opened the full-size view (no "open in a new tab", the screen is not clickable, no "open full size", no "Open a tab")');
    });

    // 5 ── the view is live: frames, a live dot, Take control enabled
    await step('view.live', 'The full-size view shows frames, its dot goes live and Take control enables', async (s) => {
      if (!await V.open()) fail('the full-size view is not open');
      const t = Date.now();
      const ok = await until(async () => (await V.dot()) === 'on' && await V.take.isEnabled().catch(() => false) && rendered(await canvasStats(V.canvas)), 45_000, 250);
      const took = ((Date.now() - t) / 1000).toFixed(1);
      const st = await canvasStats(V.canvas);
      const dot = await V.dot();
      const take = await V.take.isVisible().catch(() => false) ? (await V.take.isEnabled().catch(() => false) ? 'enabled' : 'disabled') : 'missing';
      s.detail = `${ok ? `live after ${took} s` : 'not live after 45 s'}; dot ${dot}; Take control ${take}; ${fmtCanvas(st)}; screencast frames ${frames()}; shows "${await V.shown()}"; tabs in the strip ${await V.tabs.count()}; tabs (CDP) ${JSON.stringify((await pagesNow()).map((p) => p.url))}`;
      if (!ok) fail(s.detail);
    });

    // 6 ── the address bar: type, Enter, the tab goes there
    const omniHost = OMNIBOX.replace(/^https?:\/\//, '').split(/[/?#]/)[0].replace(/^www\./, '');
    await step('omnibox', `Type "${OMNIBOX}" in the address bar and press Enter: the tab goes there`, async (s) => {
      if (!await V.open()) fail('the full-size view is not open');
      if (!await V.address.isVisible().catch(() => false)) fail('the view has no address bar');
      if (!await V.address.isEnabled()) fail('the address bar is disabled');
      const before = await pagesNow();
      await V.address.click();
      await V.address.fill(OMNIBOX);
      await V.address.press('Enter');
      const went = await until(async () => (await pagesNow()).find((p) => p.url.includes(omniHost)), 30_000, 700);
      const ui = await until(async () => (await V.shown()).includes(omniHost) || (await V.tabs.filter({ hasText: new RegExp(omniHost.split('.')[0], 'i') }).count()) > 0, went ? 15_000 : 1000);
      const after = await pagesNow();
      s.detail = `tabs (CDP) before ${JSON.stringify(before.map((p) => p.url))}, after ${JSON.stringify(after.map((p) => p.url))}; view shows "${await V.shown()}"`;
      if (!went) fail(`no tab went to ${omniHost}: ${s.detail}`);
      if (!ui) fail(`the tab went to ${omniHost} but the view does not show it: ${s.detail}`);
      const st = await canvasStats(V.canvas);
      s.detail += `; ${fmtCanvas(st)}`;
    });

    // 6b ── the display stream (#4018): a headful browser's view draws its whole display (RFB on
    // SCREEN_PATH, noVNC) when flags.browser_display_stream is on for the org. Skipped when it is off,
    // or the control plane has none; the view must then open no stream.
    await step('screen.live', 'A headful browser\'s view shows its display stream when it is on for the org (skipped when off)', async (s) => {
      const mints = () => v.liveLinks.map((l) => `${l.mode} ${l.status} screen_url ${l.screen}`).join(', ') || 'none';
      if (!wantHeadful) {
        if (screenSockets().length) fail(`a headless browser's view opened ${screenSockets().length} display stream socket(s)`);
        s.detail = 'headless: no display stream; the view is the CDP screencast and opened no stream';
        return 'skip';
      }
      if (!await V.open()) fail('the full-size view is not open');
      // Whether the stream is on for this org, asked of the API: a view link's screen_url (null while it is off).
      let link;
      try { link = await api('POST', `/v1/browsers/${v.browserId}/live-url`, { mode: 'view', ttl_seconds: 60 }); }
      catch (e) { fail(`a view link for the judge: ${e.message}`); }
      if (link?.id) await api('DELETE', `/v1/browsers/${v.browserId}/live-url/${link.id}`).catch(() => {});
      if (!link || !('screen_url' in link) || !link.screen_url) {
        const why = !link || !('screen_url' in link) ? 'this control plane has no display stream (a live link carries no screen_url)'
          : 'the display stream is off for this org (flags.browser_display_stream, limits.org_overrides[org].browserDisplayStream): a view link\'s screen_url is null';
        if (screenSockets().length) fail(`${why}, yet the view opened ${screenSockets().length} stream socket(s)`);
        s.detail = `${why}; the view keeps the CDP screencast and opened no stream; the dashboard's live links: ${mints()}`;
        return 'skip';
      }
      if (!v.liveLinks.some((l) => l.mode === 'view' && l.screen === 'set')) fail(`the stream is on for this org, but the view minted no view link with a screen_url (its live links: ${mints()})`);
      // Live: stream frames arrive, noVNC draws the display, and the screencast canvas under it is hidden.
      const t = Date.now();
      const live = await until(async () => screenSockets().some((x) => x.rfbFrames > 0 && x.closed == null)
        && !(await V.cast.isVisible().catch(() => false)) && rendered(await canvasStats(V.screen)), 30_000, 300);
      const took = ((Date.now() - t) / 1000).toFixed(1);
      const rfb = screenSockets().reduce((a, x) => ({ frames: a.frames + x.rfbFrames, bytes: a.bytes + x.rfbBytes }), { frames: 0, bytes: 0 });
      s.detail = `${live ? `live after ${took} s` : 'not live after 30 s'}; stream sockets ${screenSockets().length} (open ${screenSockets().filter((x) => x.closed == null).length}), RFB frames ${rfb.frames}, ${Math.round(rfb.bytes / 1024)} kB; display ${fmtCanvas(await canvasStats(V.screen))}; screencast canvas ${await V.cast.isVisible().catch(() => false) ? 'shown' : 'hidden'}; the dashboard's live links: ${mints()}`;
      if (!live) fail(s.detail);
      // Once the stream is live the view stops its CDP screencast (use-live.ts setScreenShown).
      await sleep(1000);
      const f0 = viewFrames();
      await sleep(3000);
      const cast = viewFrames() - f0;
      s.detail += `; screencast frames on the view's CDP link in 3 s under the live stream: ${cast}`;
      if (vp !== page && cast > 3) fail(`the view keeps screencasting under a live display stream: ${s.detail}`);
      // A change on the shown page reaches the display: cover it in magenta over CDP and watch the drawn pixels.
      const shown = await V.shown();
      const tab = (await pagesNow()).find((p) => { try { const h = new URL(p.url).host.replace(/^www\./, ''); return !!h && shown.includes(h); } catch { return false; } });
      if (!agent || !tab) fail(`could not judge the display's pixels: ${!agent ? `no CDP connection (${v.agentError})` : `no tab matches the shown "${shown}"`}; ${s.detail}`);
      const before = await canvasStats(V.screen);
      await agent.evaluate(tab.id, "(() => { const d = document.createElement('div'); d.id = '__pt_paint'; d.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#e0218a'; document.documentElement.appendChild(d); return true; })()");
      const moved = await until(async () => { const a = await canvasStats(V.screen); return Math.abs(a.mean - before.mean) >= 20 ? a : null; }, 8000, 250);
      await agent.evaluate(tab.id, "(document.getElementById('__pt_paint')?.remove(), true)").catch(() => {});
      s.detail += `; the shown page painted magenta over CDP: display mean ${before.mean} -> ${moved ? moved.mean : `${(await canvasStats(V.screen)).mean} (no change in 8 s)`}`;
      if (!moved) fail(`a change on the page never reached the display: ${s.detail}`);
    });

    // 7 ── New tab
    await step('newtab', '"+" opens a new tab and it appears in the tab strip', async (s) => {
      if (!await V.open()) fail('the full-size view is not open');
      if (!await V.newTab.isVisible().catch(() => false)) fail('the view has no New tab button');
      if (!await V.newTab.isEnabled()) fail('the New tab button is disabled');
      const before = (await pagesNow()).length, uiBefore = await V.tabs.count();
      await V.newTab.click();
      const cdp = await until(async () => (await pagesNow()).length > before, 15_000);
      const ui = await until(async () => (await V.tabs.count()) > uiBefore, cdp ? 10_000 : 1000);
      s.detail = `tabs (CDP) ${before} -> ${(await pagesNow()).length}; tabs in the strip ${uiBefore} -> ${await V.tabs.count()}`;
      if (!cdp) fail(`no tab opened: ${s.detail}`);
      if (!ui) fail(`a tab opened but the strip did not grow: ${s.detail}`);
    });

    // 8-10 ── Back, Forward, Reload in a tab with history (two pages loaded by the agent)
    let hist = null;
    const histSetup = async () => {
      if (hist) return hist;
      if (!agent) fail(`no CDP connection to the browser: ${v.agentError}`);
      const a = 'https://example.com/?pt=h1', b = 'https://example.com/?pt=h2';
      const loaded = (id, m) => until(async () => {
        const r = await agent.evaluate(id, 'document.readyState + " " + location.href').catch(() => '');
        return r.startsWith('complete ') && r.includes(m);
      }, 30_000, 500);
      const id = await agent.open(a);
      if (!await loaded(id, 'pt=h1')) fail('setup: the agent\'s first page never finished loading');
      await agent.navigate(id, b, 'pt=h2');
      if (!await loaded(id, 'pt=h2')) fail('setup: the agent\'s second page never finished loading');
      const h = await agent.session(id, (sid) => agent.send('Page.getNavigationHistory', {}, sid));
      const urls = (h.entries || []).map((e) => e.url);
      if (!(h.currentIndex >= 1 && urls[h.currentIndex - 1]?.includes('pt=h1'))) fail(`setup: the tab's history is ${JSON.stringify(urls)} at ${h.currentIndex}, wanted h1 then h2`);
      const tab = V.tabByText('pt=h2');
      if (!await until(() => tab.isVisible(), 15_000)) fail('the tab the agent loaded never appeared in the strip');
      await tab.click();
      if (!await until(async () => (await V.shown()).includes('pt=h2'), 10_000)) fail(`clicking the tab did not show it (view shows "${await V.shown()}")`);
      await until(async () => rendered(await canvasStats(V.canvas)), 10_000);
      hist = { id };
      return hist;
    };
    const urlOf = async (id) => (await pagesNow()).find((p) => p.id === id)?.url || '(gone)';
    await step('history.back', 'Back goes to the previous page', async (s) => {
      if (!await V.open()) fail('the full-size view is not open');
      const { id } = await histSetup();
      if (!await V.back.isEnabled().catch(() => false)) fail('Back is disabled on a tab with history');
      await V.back.click();
      const ok = await until(async () => (await urlOf(id)).includes('pt=h1'), 25_000);
      s.detail = `tab (CDP) at ${await urlOf(id)}; view shows "${await V.shown()}"`;
      if (!ok) fail(`Back did not go back: ${s.detail}`);
    });
    await step('history.forward', 'Forward goes to the next page', async (s) => {
      if (!hist) fail('no tab with history (Back\'s setup failed)');
      const { id } = hist;
      if (!(await urlOf(id)).includes('pt=h1')) {
        // Back failed: step back through the agent so Forward has somewhere to go.
        await agent.session(id, async (sid) => {
          const h = await agent.send('Page.getNavigationHistory', {}, sid);
          const prev = h.entries?.[h.currentIndex - 1];
          if (prev) await agent.send('Page.navigateToHistoryEntry', { entryId: prev.id }, sid);
        });
        if (!await until(async () => (await urlOf(id)).includes('pt=h1'), 30_000)) fail(`setup: the agent could not step back to h1 (tab at ${await urlOf(id)})`);
        s.detail = 'stepped back through the agent first (Back failed); ';
      }
      await until(() => V.forward.isEnabled(), 5000);
      if (!await V.forward.isEnabled().catch(() => false)) fail(`${s.detail}Forward is disabled on a tab that has a next page`);
      await V.forward.click();
      const ok = await until(async () => (await urlOf(id)).includes('pt=h2'), 25_000);
      s.detail += `tab (CDP) at ${await urlOf(id)}; view shows "${await V.shown()}"`;
      if (!ok) fail(`Forward did not go forward: ${s.detail}`);
    });
    await step('reload', 'Reload reloads the page', async (s) => {
      if (!hist) fail('no tab to reload (Back\'s setup failed)');
      const { id } = hist;
      const mark = `m${Date.now()}`;
      // A Back or Forward through a slow proxy may still be loading: mark the page once it has loaded.
      const marked = await until(async () => (await agent.evaluate(id, `document.readyState === 'complete' ? (window.__ptMark = '${mark}') : ''`)) === mark, 40_000, 500);
      if (!marked) fail(`setup: the tab never finished loading (at ${await urlOf(id)})`);
      if (!await V.reload.isEnabled().catch(() => false)) fail('Reload is disabled');
      await V.reload.click();
      const ok = await until(async () => (await agent.evaluate(id, 'window.__ptMark || null').catch(() => mark)) !== mark, 12_000);
      s.detail = ok ? 'the page lost a value set before the click: it was reloaded' : 'the page still holds a value set before the click';
      if (!ok) fail(s.detail);
    });

    // 11-13 ── Take control: the person's mouse and keys reach the page; Release gives it back
    const INPUT_HTML = '<title>pt-e2e-input</title><body style="margin:0;background:#fff" onmousedown="window.__clicks=(window.__clicks||0)+1">'
      + '<input id="q" placeholder="type here" style="position:fixed;inset:0;width:100%;height:100%;box-sizing:border-box;border:0;padding:40px;font:56px sans-serif;background:#fff;color:#111">';
    const readInput = () => agent.evaluate(inputTarget, 'JSON.stringify({ value: document.getElementById("q").value, clicks: window.__clicks || 0, focused: document.activeElement && document.activeElement.id })').then((j) => JSON.parse(j));
    let pendingRead = null;
    await step('control.take', 'Take control puts the person in control of the shown tab', async (s) => {
      if (!await V.open()) fail('the full-size view is not open');
      if (!agent) fail(`no CDP connection to the browser: ${v.agentError}`);
      inputTarget = await agent.open('data:text/html;charset=utf-8,' + encodeURIComponent(INPUT_HTML));
      const tab = V.tabByText('pt-e2e-input');
      if (!await until(() => tab.isVisible(), 15_000)) fail('the input page the agent opened never appeared in the strip');
      await tab.click();
      await until(async () => rendered(await canvasStats(V.canvas)) && (await V.dot()) === 'on', 15_000);
      if (!await V.take.isEnabled().catch(() => false)) fail(`Take control is disabled (dot ${await V.dot()}, ${fmtCanvas(await canvasStats(V.canvas))})`);
      await V.take.click();
      const ok = await until(() => V.driving(), 10_000);
      s.detail = ok ? 'the view says the person is driving' : 'the view never showed the person in control';
      if (!ok) fail(s.detail);
    });
    await step('control.input', 'While in control, a click and typed keys reach the page (read back over CDP)', async (s) => {
      if (!inputTarget) fail('no input page (Take control\'s setup failed)');
      if (!await V.driving()) fail('not in control');
      const box = await V.canvas.boundingBox();
      if (!box) fail('the canvas has no box');
      await vp.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await sleep(400);
      await vp.keyboard.type('hello platinum', { delay: 35 });
      await sleep(1200);
      let got;
      try { got = await readInput(); } catch (e) {
        // A handoff may hold the agent's CDP connection: read it back after Release.
        pendingRead = s; s.detail = `read back after Release (${short(e.message, 120)})`; return;
      }
      s.detail = `page input holds ${JSON.stringify(got.value)}, ${got.clicks} click(s), focus on #${got.focused}; Input.* sent ${JSON.stringify(Object.fromEntries(Object.entries(v.sent).filter(([k]) => k.startsWith('Input.'))))}`;
      if (got.value !== 'hello platinum') fail(s.detail);
    });
    await step('control.release', 'Release gives control back; keys no longer reach the page', async (s) => {
      if (!inputTarget) fail('no input page (Take control\'s setup failed)');
      if (await V.release.isVisible().catch(() => false)) await V.release.click();
      else if (await V.driving()) await V.take.click();
      const released = await until(async () => !(await V.driving()), 10_000);
      if (pendingRead) {
        const got = await readInput().catch((e) => ({ err: e.message }));
        pendingRead.detail += `; page input holds ${JSON.stringify(got.value)}, ${got.clicks} click(s)${got.err ? ' ' + got.err : ''}`;
        if (got.value !== 'hello platinum') { pendingRead.status = 'fail'; }
      }
      if (!released) fail('the view still shows the person in control');
      const before = await readInput().catch(() => null);
      await V.canvas.focus().catch(() => {});
      await vp.keyboard.type('zzz', { delay: 30 });
      await sleep(1200);
      const after = await readInput().catch(() => null);
      s.detail = `input before ${JSON.stringify(before?.value)}, after typing "zzz" ${JSON.stringify(after?.value)}`;
      if (before && after && after.value !== before.value) fail(`keys still reach the page after Release: ${s.detail}`);
    });

    // 14 ── Follow agent: an agent (Playwright over the CDP URL) navigates; the view follows it
    await step('follow', 'Follow agent: the view follows an agent (Playwright over CDP) as it opens and moves tabs', async (s) => {
      if (!await V.open()) fail('the full-size view is not open');
      if (!v.cdpUrl) fail(`no CDP URL for the agent: ${v.agentError}`);
      if (!await V.follow.isVisible().catch(() => false)) fail('the view has no Follow agent button');
      if (!await V.following()) await V.follow.click();
      if (!await V.following()) fail('Follow agent did not turn on');
      pwAgent = await chromium.connectOverCDP(v.cdpUrl, { timeout: 30_000 });
      const actx = pwAgent.contexts()[0] || await pwAgent.newContext();
      const ap = await actx.newPage();
      await ap.goto('https://example.com/?pt=follow1', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      const one = await until(async () => (await V.shown()).includes('pt=follow1'), 15_000);
      const shot1 = await canvasStats(V.canvas);
      await ap.goto('https://example.org/?pt=follow2', { waitUntil: 'domcontentloaded', timeout: 45_000 });
      const two = await until(async () => (await V.shown()).includes('pt=follow2'), 15_000);
      const st = await canvasStats(V.canvas);
      s.detail = `agent opened example.com/?pt=follow1: view ${one ? 'followed' : 'did not follow'} (${fmtCanvas(shot1)}); agent moved to example.org/?pt=follow2: view ${two ? 'followed' : 'did not follow'} (${fmtCanvas(st)}); view shows "${await V.shown()}"`;
      if (!one || !two) fail(s.detail);
      if (!rendered(st)) fail(`followed, but the canvas is black: ${s.detail}`);
    });

    // 15 ── the full-size view at its own URL (open in a new tab), when the branch has one
    await step('view.url', 'The full-size view opens from its own URL (open in a new tab), when the branch has one', async (s) => {
      // The view's own address (browser-view.ts viewHref): /dashboard?browser=<id>#browsers.
      const url = `${web}/dashboard?browser=${v.browserId}#browsers`;
      const p2 = await ctx.newPage();
      try {
        await p2.goto(url, { waitUntil: 'domcontentloaded', timeout: 120_000 });
        const V2 = view(p2);
        const opened = await until(() => V2.open(), 20_000, 500);
        if (!opened) throw new NotPresent(`${url.replace(web, '')} opens no full-size view on this branch`);
        const live = await until(async () => (await V2.dot()) === 'on' && rendered(await canvasStats(V2.canvas)), 45_000, 500);
        const st = await canvasStats(V2.canvas);
        s.detail = `${url.replace(web, '')}: view open, dot ${await V2.dot()}, ${fmtCanvas(st)}`;
        await p2.screenshot({ path: join(dir, 'view-url.png') }).catch(() => {});
        if (!live) fail(`the view from its URL never went live: ${s.detail}`);
      } finally {
        await p2.close().catch(() => {});
        const raw = await p2.video()?.path().catch(() => null);
        if (raw && existsSync(raw)) renameSync(raw, join(dir, 'view-url.webm'));
      }
    });
  } finally {
    if (pwAgent) await pwAgent.close().catch(() => {});
    if (agent) agent.close();
    const vid = page.video();
    const viewVid = vp !== page ? vp.video() : null;
    await ctx.close().catch(() => {});
    try {
      const raw = await vid?.path();
      if (raw && existsSync(raw)) { const to = join(dir, `${variant}.webm`); renameSync(raw, to); v.video = to; }
    } catch {}
    try {
      const raw = await viewVid?.path();
      if (raw && existsSync(raw)) { const to = join(dir, `${variant}-view.webm`); renameSync(raw, to); v.viewVideo = to; }
    } catch {}
    if (v.video) cutClips(v, dir);
    v.cleanup = {};
    for (const id of ids) v.cleanup[id] = await deleteBrowser(id);
  }
  return v;
}

/** One short clip per step from the run's video (ffmpeg, when there is one). */
function cutClips(v, dir) {
  if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) return;
  for (const [i, s] of v.steps.entries()) {
    // Steps after the view opened in a tab of its own are cut from that tab's video (it starts at v.viewFrom).
    const inView = v.viewVideo && v.viewFrom != null && s.from >= v.viewFrom;
    const start = inView ? s.from - v.viewFrom : s.from;
    const from = Math.max(0, start - 0.5), dur = Math.max(1, (s.to - s.from) + 1);
    const out = join(dir, `${String(i + 1).padStart(2, '0')}-${s.id.replace(/[^a-z0-9.-]/gi, '_')}.mp4`);
    const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', from.toFixed(2), '-i', inView ? v.viewVideo : v.video, '-t', dur.toFixed(2),
      '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p', '-vf', 'scale=960:-2', out]);
    if (r.status === 0) s.clip = out;
  }
}

// ── the run ─────────────────────────────────────────────────────────────────

function summarize(res) {
  const lines = [];
  lines.push(`dashboard browser control e2e — run ${res.run}`);
  lines.push(`web: ${res.web.dir ? relative(REPO, res.web.dir) || '.' : res.web.origin} @ ${res.web.git?.branch || '?'} ${String(res.web.git?.sha || '').slice(0, 9)}${res.web.git?.dirty ? ` (+${res.web.git.dirty} local changes)` : ''}`);
  lines.push(`api: ${res.api} (${res.apiVersion || '?'})   proxy: ${PROXY === 'NONE' ? 'none' : 'managed ' + PROXY}   out: ${res.out}`);
  for (const v of res.variants) {
    lines.push('');
    lines.push(`── ${v.variant}: browser ${v.browserId || '(none)'} ──`);
    for (const s of v.steps) {
      lines.push(`${s.status.toUpperCase().padEnd(4)}  ${s.id.padEnd(16)} ${s.title}`);
      if (s.detail) lines.push(`      ${s.detail}`);
      const errs = [...new Set(s.cdpErrors.map((e) => `${e.method}: ${e.message}`))];
      for (const e of errs) lines.push(`      live socket error: ${e}`);
      for (const e of s.apiErrors) lines.push(`      api error: ${e.method} ${e.path} -> ${e.status} ${e.body}`);
      if (s.status === 'fail') {
        if (s.sentDuring && Object.keys(s.sentDuring).length) lines.push(`      the view sent over its live socket: ${JSON.stringify(s.sentDuring)}`);
        for (const n of s.notes) lines.push(`      the page shows: ${n}`);
        if (!s.notes.length) lines.push('      the page shows no error or note');
      }
      if (s.shot) lines.push(`      screenshot: ${s.shot}`);
    }
    if (v.video) lines.push(`video: ${v.video}`);
    if (v.viewVideo) lines.push(`view tab video: ${v.viewVideo}`);
    lines.push(`cleanup: ${JSON.stringify(v.cleanup)}`);
  }
  const all = res.variants.flatMap((v) => v.steps);
  const n = (st) => all.filter((s) => s.status === st).length;
  lines.push('');
  lines.push(`steps: ${n('pass')} pass, ${n('fail')} fail, ${n('n/a')} n/a, ${n('skip')} skip; browsers left: ${res.left.length ? res.left.join(', ') : 'none'}`);
  return lines.join('\n');
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  console.log(`dash-e2e run ${RUN}: api ${API}, web ${env.DASH_E2E_WEB_URL || WEB_DIR}, out ${OUT}`);
  const res = { run: RUN, api: API, out: OUT, started: new Date().toISOString(), web: {}, variants: [], stale: {}, left: [] };
  try { res.apiVersion = (await (await fetch(`${API}/health`, { headers: { 'user-agent': UA } })).json()).version; } catch {}
  // A run killed before its cleanup leaves tagged browsers: delete those older than two hours.
  for (const b of await listTagged({ bench: 'dash-e2e' }).catch(() => [])) {
    if (Date.now() - Date.parse(b.created_at) > 2 * 3600_000) res.stale[b.id] = await deleteBrowser(b.id);
  }
  const webApp = await startWeb();
  res.web = { origin: webApp.origin, dir: env.DASH_E2E_WEB_URL ? null : WEB_DIR, git: env.DASH_E2E_WEB_URL ? null : gitInfo(WEB_DIR) };
  let browser;
  const stopAll = async () => {
    await browser?.close().catch(() => {});
    await webApp.stop();
  };
  process.once('SIGINT', async () => {
    console.error('interrupted: cleaning up');
    for (const b of await listTagged(TAG).catch(() => [])) await deleteBrowser(b.id);
    await stopAll(); process.exit(130);
  });
  try {
    browser = await chromium.launch({ headless: !HEADED, args: ['--no-sandbox'] });
    for (const variant of VARIANTS) {
      console.log(`variant ${variant}`);
      res.variants.push(await runVariant(browser, webApp.origin, variant));
    }
  } finally {
    await stopAll();
    // Anything of this run still listed is deleted again, then must be gone.
    for (const b of await listTagged(TAG).catch(() => [])) await deleteBrowser(b.id);
    await sleep(1500);
    res.left = (await listTagged(TAG).catch((e) => [{ id: `list failed: ${e.message}`, status: '?' }]))
      .filter((b) => !['deleted', 'deleting'].includes(b.status)).map((b) => `${b.id} (${b.status})`);
    res.finished = new Date().toISOString();
    for (const v of res.variants) delete v.cdpUrl;   // a credential: never written
    writeFileSync(join(OUT, 'results.json'), JSON.stringify(res, scrub, 2));
    const text = summarize(res);
    writeFileSync(join(OUT, 'summary.txt'), text + '\n');
    console.log('\n' + text);
  }
  const failed = res.variants.some((v) => v.steps.some((s) => s.status === 'fail')) || res.left.length > 0;
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(`dash-e2e: ${e.stack || e.message}`); process.exit(2); });
