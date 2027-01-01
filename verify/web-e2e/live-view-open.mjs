#!/usr/bin/env node
// The dashboard's full-size browser view, opened in a real browser: how fast it shows the page, and that it
// never looks stuck. Serves (or uses) a web app against a real control plane, signs in the way
// verify/web-e2e does (the key rides only on the dashboard's own API calls), makes one headless browser with
// the managed US proxy, and opens /dashboard?browser=<id>#browsers (what "Open in a new tab" opens) again
// and again. It fails when:
//
//   open      the first painted frame's p50 or p90 over LIVE_E2E_OPENS opens is over its budget, or an
//             open does not read "Live" within 15 s
//   static    on a page that never changes (example.com), the status leaves "Live" (Connecting,
//             Reconnecting) within LIVE_E2E_STATIC_S, the picture goes black, or it stays at the first
//             frames' size (800 px wide) instead of stepping up to the view's
//   background the agent's tab is behind another in Chromium's window (which draws only its front tab): the
//             view must show a picture within LIVE_E2E_CONNECTING_MAX_MS and say "background tab", never
//             "Connecting" past that
//   crash     the shown tab's page crashes (the agent sends Page.crash): the view must say so within 5 s,
//             and its Reload must bring the page back
//
// The budgets come from Dev, 12-05 (apps/web app/dashboard live-session.ts header, evidence/): this box,
// next start, one tab, managed US proxy: p50 1082 ms before, see the PR's evidence for after.
//
//   node verify/web-e2e/live-view-open.mjs                      # starts `next dev` for apps/web against Dev
//   DASH_E2E_WEB_URL=http://127.0.0.1:3000 node verify/web-e2e/live-view-open.mjs   # a web app already up
//
// Environment (shared with dashboard-browsers.mjs where the name is DASH_E2E_*):
//   DASH_E2E_API        control plane (default https://api-dev.platinum.dev; Production is refused)
//   DASH_E2E_KEY_FILE   API key file (default ~/.config/pt-climb/dev.key), or DASH_E2E_KEY; never printed
//   DASH_E2E_WEB_DIR    the apps/web to serve with `next dev` (default this checkout's)
//   DASH_E2E_WEB_URL    a web app already running (a `next start` build measures what users get)
//   DASH_E2E_OUT        run dir (default $TMPDIR/live-view-open/<time>)
//   DASH_E2E_DEPS       where Playwright is installed (default ~/.cache/pt-dash-e2e)
//   LIVE_E2E_OPENS      measured opens (default 20; one more warms the caches first)
//   LIVE_E2E_FIRST_FRAME_P50_MS / _P90_MS   budgets for navigation start -> first painted frame (900 / 1500)
//   LIVE_E2E_CONNECTING_MAX_MS             the longest "Connecting" allowed once a page is open (3000)
//   LIVE_E2E_STATIC_S   how long the static page is watched (default 8)
//   LIVE_E2E_STEPS      which steps (default open,static,background,crash)
//   LIVE_E2E_MODE_SHIM  control: when the API has no drive live links yet (Dev before #4016), the view's drive
//                       mint asks for a control link instead (the session's path over the link is the same)
//   LIVE_E2E_PROXY      managed proxy exit country (default US), or "none"
//
// The browser it makes carries metadata bench=live-view-open, run=<run>, and is deleted at the end (by id,
// then by tag); tagged ones older than two hours are deleted at the start. Exit 0 = every step passed and
// nothing is left; 1 = a step failed or a browser is left; 2 = the run could not start.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
const HERE = dirname(fileURLToPath(import.meta.url));
const API = (env.DASH_E2E_API || 'https://api-dev.platinum.dev').replace(/\/+$/, '');
if (/^https?:\/\/api\.platinum\.dev$/i.test(API)) die('refusing Production (api.platinum.dev): this run creates and deletes a browser');
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const RUN = `${STAMP}-${Math.random().toString(36).slice(2, 6)}`;
const OUT = resolve(env.DASH_E2E_OUT || join(tmpdir(), 'live-view-open', STAMP));
const WEB_DIR = resolve(env.DASH_E2E_WEB_DIR || join(HERE, '../../apps/web'));
const OPENS = Number(env.LIVE_E2E_OPENS || 20);
const BUDGET = {
  p50: Number(env.LIVE_E2E_FIRST_FRAME_P50_MS || 900),
  p90: Number(env.LIVE_E2E_FIRST_FRAME_P90_MS || 1500),
  connecting: Number(env.LIVE_E2E_CONNECTING_MAX_MS || 3000),
};
const STATIC_S = Number(env.LIVE_E2E_STATIC_S || 8);
const STEPS = new Set((env.LIVE_E2E_STEPS || 'open,static,background,crash').split(',').map((s) => s.trim()));
const PROXY = (env.LIVE_E2E_PROXY ?? 'US').trim().toUpperCase();
const SHIM = env.LIVE_E2E_MODE_SHIM || '';
const TAG = { bench: 'live-view-open', run: RUN };
const UA = 'platinum-live-view-open/1';
const KEY = readKey();
const { chromium } = loadPlaywright();

function die(msg) { console.error(`live-view-open: ${msg}`); process.exit(2); }
function readKey() {
  if (env.DASH_E2E_KEY) return env.DASH_E2E_KEY.trim();
  const f = env.DASH_E2E_KEY_FILE || join(homedir(), '.config/pt-climb/dev.key');
  if (!existsSync(f)) die(`no API key: set DASH_E2E_KEY_FILE (default ${f} is missing)`);
  return readFileSync(f, 'utf8').replace(/\s+/g, '') || die(`API key file ${f} is empty`);
}
function loadPlaywright() {
  const tries = [env.DASH_E2E_DEPS && join(env.DASH_E2E_DEPS, 'package.json'), join(homedir(), '.cache/pt-dash-e2e/package.json'), join(WEB_DIR, 'package.json')];
  for (const from of tries.filter(Boolean)) { try { return createRequire(from)('playwright'); } catch { /* next */ } }
  die('Playwright is not installed: npm i --prefix ~/.cache/pt-dash-e2e playwright@1.65.1 && (cd ~/.cache/pt-dash-e2e && npx playwright install chromium)');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (a, p) => { const s = a.filter((x) => typeof x === 'number').sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null; };
async function until(fn, ms, every = 100) {
  const end = Date.now() + ms;
  for (;;) { let v; try { v = await fn(); } catch { v = undefined; } if (v || Date.now() > end) return v; await sleep(every); }
}

// ── the control plane, and the browser's own CDP URL (the agent) ──────────────

async function api(method, path, body) {
  const r = await fetch(API + path, {
    method, headers: { authorization: `Bearer ${KEY}`, 'user-agent': UA, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(180_000),
  });
  const text = await r.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!r.ok) throw Object.assign(new Error(`${method} ${path} -> ${r.status}: ${String(json?.error || text).slice(0, 200)}`), { status: r.status });
  return json;
}
async function tagged(maxAgeMs = 0) {
  const q = Object.entries({ bench: TAG.bench, ...(maxAgeMs ? {} : { run: RUN }) }).map(([k, v]) => `metadata[${k}]=${encodeURIComponent(v)}`).join('&');
  const rows = (await api('GET', `/v1/browsers?limit=100&${q}`))?.rows || [];
  // Checked here too: an ignored filter must never widen a cleanup.
  return rows.filter((b) => b.metadata?.bench === TAG.bench && (maxAgeMs ? Date.now() - Date.parse(b.created_at) > maxAgeMs : b.metadata?.run === RUN));
}

class Cdp {
  static async forBrowser(id) {
    const { cdp_url: url } = await api('POST', `/v1/browsers/${id}/cdp-url`, {});
    return new Promise((res, rej) => { const ws = new WebSocket(url); ws.onopen = () => res(new Cdp(ws)); ws.onerror = () => rej(new Error('agent CDP connect failed')); });
  }
  constructor(ws) {
    this.ws = ws; this.seq = 0; this.wait = new Map();
    ws.onmessage = (ev) => { const m = JSON.parse(String(ev.data)); const w = m.id && this.wait.get(m.id); if (w) { this.wait.delete(m.id); w(m); } };
  }
  send(method, params = {}, sessionId) {
    return new Promise((res, rej) => {
      const id = ++this.seq;
      const t = setTimeout(() => { this.wait.delete(id); rej(new Error(`${method}: no answer in 20 s`)); }, 20_000);
      this.wait.set(id, (m) => { clearTimeout(t); m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result || {}); });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async pages() { return ((await this.send('Target.getTargets')).targetInfos || []).filter((t) => t.type === 'page'); }
  async on(targetId, fn) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    try { return await fn(sessionId); } finally { await this.send('Target.detachFromTarget', { sessionId }).catch(() => {}); }
  }
  close() { try { this.ws.close(); } catch {} }
}

// ── the web app ─────────────────────────────────────────────────────────────

async function startWeb() {
  if (env.DASH_E2E_WEB_URL) return { origin: new URL(env.DASH_E2E_WEB_URL).origin, stop: async () => {} };
  if (!existsSync(join(WEB_DIR, 'node_modules'))) die(`${WEB_DIR}/node_modules is missing: run bun install there`);
  const port = await new Promise((res, rej) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => res(p)); }); s.on('error', rej); });
  const log = openSync(join(OUT, 'web.log'), 'a');
  const child = spawn('bun', ['run', 'dev:lite', '-p', String(port), '-H', '127.0.0.1'], {
    cwd: WEB_DIR, detached: true, stdio: ['ignore', log, log], env: { ...env, NEXT_PUBLIC_API_ORIGIN: API, NEXT_TELEMETRY_DISABLED: '1' },
  });
  const origin = `http://127.0.0.1:${port}`;
  // The process group is ours alone: stopped by its id, never by a name pattern.
  const stop = async () => { try { process.kill(-child.pid, 'SIGTERM'); } catch {} await sleep(1500); try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  const up = await until(async () => child.exitCode == null && (await fetch(`${origin}/dashboard`, { signal: AbortSignal.timeout(120_000) })).status === 200, 240_000, 1000);
  if (!up) { await stop(); die(`the web app did not come up on ${origin}; see ${join(OUT, 'web.log')}`); }
  return { origin, stop };
}

// What the page records, from its own clock: the first frame painted (an ImageBitmap drawn into a canvas),
// the live socket's first frame or still, and when the status line first read each text.
const INIT = () => {
  const m = (window.__lv = { status: [] });
  const mark = (k) => { if (m[k] === undefined) m[k] = Date.now(); };
  const WS = window.WebSocket;
  window.WebSocket = function (url, p) {
    const ws = new WS(url, p);
    if (/_next|webpack|hmr/.test(String(url))) return ws;
    mark('ws-new');
    ws.addEventListener('open', () => mark('ws-open'));
    ws.addEventListener('message', (e) => { if (typeof e.data === 'string' && e.data.slice(0, 80).includes('Page.screencastFrame')) { mark('ws-frame'); m.frames = (m.frames || 0) + 1; } });
    return ws;
  };
  window.WebSocket.prototype = WS.prototype;
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  const draw = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (src, ...a) {
    if (typeof ImageBitmap !== 'undefined' && src instanceof ImageBitmap) { mark('paint'); m.paints = (m.paints || 0) + 1; }
    return draw.call(this, src, ...a);
  };
  let last = null;
  const tick = () => {
    const t = document.querySelector('div.bv[role="dialog"] .bv-status-phase')?.textContent?.trim() || '';
    if (t !== last) { last = t; m.status.push([Date.now(), t]); }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

/** The longest stretch the status read `re`, from `from` (epoch ms) to `to`. */
function longest(status, re, from, to) {
  let best = 0;
  for (let i = 0; i < status.length; i++) {
    const [t, s] = status[i];
    if (!re.test(s)) continue;
    const end = i + 1 < status.length ? status[i + 1][0] : to;
    best = Math.max(best, Math.min(end, to) - Math.max(t, from));
  }
  return best;
}

async function canvasLit(page) {
  return page.locator('div.bv[role="dialog"] canvas.bv-canvas').evaluate((cv) => {
    if (!cv.width || !cv.height || (cv.width === 300 && cv.height === 150)) return 0;
    const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
    let lit = 0, n = 0;
    for (let i = 0; i < d.length; i += 4 * 97) { n++; if (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2] > 16) lit++; }
    return lit / n;
  }).catch(() => 0);
}

// ── the run ─────────────────────────────────────────────────────────────────

async function main() {
  mkdirSync(OUT, { recursive: true });
  const result = { run: RUN, api: API, budget: BUDGET, steps: [], opens: [], left: null };
  const fail = [];
  for (const b of await tagged(2 * 3600_000).catch(() => [])) await api('DELETE', `/v1/browsers/${b.id}`).catch(() => {});
  const web = await startWeb();
  let id = null, agent = null, browser = null;
  const step = (name, ok, detail) => { result.steps.push({ name, ok, detail }); console.log(`  ${ok ? 'pass' : 'FAIL'} ${name}: ${detail}`); if (!ok) fail.push(name); };
  // Each step on a fresh agent connection (an idle one may be dropped while the opens run), and one step's
  // error is that step's failure, not the run's.
  const run = async (name, fn) => {
    if (!STEPS.has(name)) return;
    try { agent?.close(); agent = await Cdp.forBrowser(id); await fn(); }
    catch (e) { step(name, false, `error: ${e.message}`); }
  };
  try {
    const created = await api('POST', '/v1/browsers', {
      name: `live-view-open-${RUN}`, idle_timeout_minutes: 30, max_duration_minutes: 60, on_expire: 'delete', metadata: TAG,
      ...(PROXY === 'NONE' ? {} : { proxy: { type: 'managed', country: PROXY } }),
    });
    id = created.id;
    console.log(`live-view-open ${RUN}: browser ${id} (${created.status}, ${PROXY === 'NONE' ? 'no proxy' : 'managed ' + PROXY}), web ${web.origin}, out ${OUT}`);
    agent = await Cdp.forBrowser(id);
    let [first] = await agent.pages();
    if (!first) first = { targetId: (await agent.send('Target.createTarget', { url: 'about:blank' })).targetId };
    await agent.on(first.targetId, (s) => agent.send('Page.navigate', { url: 'https://example.com/' }, s));
    await sleep(2500);

    browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    await ctx.route((u) => u.origin === web.origin && /^\/(v1|api|internal)(\/|$)/.test(u.pathname), async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      const headers = { ...req.headers(), authorization: `Bearer ${KEY}` };
      delete headers.host;
      let postData = req.postDataBuffer() ?? undefined;
      if (SHIM && req.method() === 'POST' && /\/live-url$/.test(u.pathname)) {
        const body = JSON.parse(req.postData() || '{}');
        if (body.mode === 'drive') { body.mode = SHIM; postData = Buffer.from(JSON.stringify(body)); }
      }
      const r = await route.fetch({ url: API + u.pathname + u.search, method: req.method(), headers, postData, timeout: 60_000, maxRedirects: 0 });
      const out = { ...r.headers() };
      for (const h of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) delete out[h];
      return route.fulfill({ status: r.status(), headers: out, body: await r.body() });
    });
    await ctx.addInitScript(INIT);
    const href = `${web.origin}/dashboard?browser=${id}#browsers`;
    const open = async () => {
      const page = await ctx.newPage();
      await page.goto(href, { waitUntil: 'commit' });
      const t0 = await page.evaluate(() => performance.timeOrigin);
      const live = await page.waitForFunction(() => window.__lv?.paint && window.__lv.status.some(([, s]) => /^Live/.test(s)), null, { timeout: 15_000 }).then(() => true, () => false);
      const m = await page.evaluate(() => window.__lv);
      return { page, t0, live, m };
    };

    await run('open', async () => {
      for (let i = 0; i <= OPENS; i++) {
        const { page, t0, live, m } = await open();
        const liveAt = m.status.find(([, s]) => /^Live/.test(s))?.[0];
        const row = { live, paint: m.paint ? Math.round(m.paint - t0) : null, status_live: liveAt ? Math.round(liveAt - t0) : null, ws_open: m['ws-open'] ? Math.round(m['ws-open'] - t0) : null };
        if (i > 0) result.opens.push(row);   // the first open warms the web app's and the browser's caches
        await page.close();
      }
      const paints = result.opens.map((r) => r.paint);
      const p50 = pct(paints, 50), p90 = pct(paints, 90), missed = result.opens.filter((r) => !r.live).length;
      step('open', missed === 0 && p50 !== null && p50 <= BUDGET.p50 && p90 <= BUDGET.p90,
        `first frame p50 ${p50} ms (budget ${BUDGET.p50}), p90 ${p90} ms (budget ${BUDGET.p90}), "Live" p50 ${pct(result.opens.map((r) => r.status_live), 50)} ms, ${OPENS - missed}/${OPENS} live within 15 s`);
    });

    await run('static', async () => {
      const { page, t0, live } = await open();
      const from = Date.now();
      await sleep(STATIC_S * 1000);
      const m = await page.evaluate(() => window.__lv);
      const lit = await canvasLit(page);
      const width = await page.locator('div.bv[role="dialog"] canvas.bv-canvas').evaluate((cv) => cv.width).catch(() => 0);
      const off = m.status.filter(([t, s]) => t >= from && !/^Live/.test(s)).map(([, s]) => s);
      step('static', live && off.length === 0 && lit > 0.2 && width > 800,
        `${STATIC_S} s on example.com after "Live" (${Math.round((m.status.find(([, s]) => /^Live/.test(s))?.[0] ?? t0) - t0)} ms): status ${off.length ? 'left Live: ' + [...new Set(off)].join(', ') : 'stayed Live'}, `
        + `${m.frames || 0} frames on the socket, canvas ${width} px wide (over 800: stepped up), ${Math.round(lit * 100)}% lit`);
      await page.close();
    });

    await run('background', async () => {
      // A second tab comes to the front; then the agent moves the first: the view follows it, behind.
      await agent.send('Target.createTarget', { url: 'https://example.org/' });
      await sleep(2500);
      await agent.on(first.targetId, (s) => agent.send('Page.navigate', { url: 'https://example.com/?behind=1' }, s));
      await sleep(2500);
      const { page, t0, m: m0 } = await open();
      const said = await until(async () => (await page.evaluate(() => window.__lv.status.some(([, s]) => /background/i.test(s)))), BUDGET.connecting + 2000);
      const m = await page.evaluate(() => window.__lv);
      const lit = await canvasLit(page);
      const conn = longest(m.status, /^Connecting/, t0, Date.now());
      step('background', !!said && !!m.paint && lit > 0.2 && conn <= BUDGET.connecting,
        `picture ${m.paint ? Math.round(m.paint - t0) + ' ms' : 'never'}, canvas ${Math.round(lit * 100)}% lit, longest "Connecting" ${conn} ms (max ${BUDGET.connecting}), `
        + `says background: ${said ? 'yes' : 'no'} (status ${JSON.stringify(m.status.map(([, s]) => s).filter(Boolean))})`);
      void m0;
      await page.close();
      for (const p of await agent.pages()) if (p.targetId !== first.targetId) await agent.send('Target.closeTarget', { targetId: p.targetId });
      await agent.on(first.targetId, (s) => agent.send('Page.bringToFront', {}, s));
      await sleep(1000);
    });

    await run('crash', async () => {
      const { page, live } = await open();
      const t = Date.now();
      agent.on(first.targetId, (s) => agent.send('Page.crash', {}, s)).catch(() => {});
      const card = page.locator('div.bv[role="dialog"] .bv-card', { hasText: 'This tab crashed' });
      const said = await card.waitFor({ timeout: 5000 }).then(() => Date.now() - t, () => null);
      let back = null;
      if (said !== null) {
        const r = Date.now();
        await card.getByRole('button', { name: 'Reload' }).click();
        back = await until(async () => !(await card.isVisible()) && /^Live/.test(await page.locator('.bv-status-phase').innerText()), 10_000) ? Date.now() - r : null;
      }
      step('crash', live && said !== null && back !== null, `"This tab crashed" ${said === null ? 'never shown (5 s)' : `in ${said} ms`}; Reload ${back === null ? 'did not bring it back (10 s)' : `brought it back in ${back} ms`}`);
      await page.close();
    });
  } catch (e) {
    step('run', false, e.message);
  } finally {
    agent?.close();
    await browser?.close().catch(() => {});
    await web.stop();
    if (id) await api('DELETE', `/v1/browsers/${id}`).catch(() => {});
    for (const b of await tagged().catch(() => [])) await api('DELETE', `/v1/browsers/${b.id}`).catch(() => {});
    result.left = (await tagged().catch(() => [])).map((b) => b.id);
    if (result.left.length) fail.push('cleanup');
  }
  writeFileSync(join(OUT, 'results.json'), JSON.stringify(result, null, 1));
  console.log(`${fail.length ? 'FAIL' : 'PASS'} (${result.steps.filter((s) => s.ok).length}/${result.steps.length} steps; left: ${result.left?.length ?? '?'}) -> ${join(OUT, 'results.json')}`);
  process.exit(fail.length ? 1 : 0);
}

await main();
