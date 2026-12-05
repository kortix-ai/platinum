// The in-guest half of CAPTCHA solving (browsers/captcha.ts): finds CAPTCHAs on the browser's pages,
// asks the control plane for a token, and puts the token where the page looks for it. It holds no
// solver key: the control plane solves (the key never enters the guest), bills each success, and
// keeps the caps. The create writes this file and its config beside the launch settings
// (image.ts CAPTCHA_AGENT_FILE, CAPTCHA_CONFIG), both root's, the config 0600; the supervisor runs
// it as root while the config is there, so the per-browser token is out of the browser user's reach.
//
//   node captcha-agent.cjs <config.json>                    auto: watch every page until killed
//   node captcha-agent.cjs <config.json> --once [<json>]    manual: one pass over the open pages,
//                                                           one JSON line on stdout, then exit
//
// The config is {"endpoint","token","mode","wait":{type:ms}}. Mode "manual" never solves by itself:
// the process idles (so the supervisor does not start it again each second), and the control plane
// runs a --once pass for each POST /v1/browsers/:id/captcha/solve.
//
// How it looks, and what a page can see of it:
//   - Its own CDP session on Chromium's DevTools port (127.0.0.1), attached to every page and
//     out-of-process frame (Target.setAutoAttach, never holding a target: waitForDebuggerOnStart
//     false). It never enables the Runtime domain, so nothing changes in what a page measures.
//   - Each frame's DOM is read from an isolated world of its own (Page.createIsolatedWorld): the
//     page's scripts never see the reader, and it runs no code in the page's world.
//   - A token goes into the page's own world once, when there is one to give: the hidden field
//     the widget fills (g-recaptcha-response, cf-turnstile-response) and the callback the site
//     registered (reCAPTCHA's client config, a data-callback). A clearance cookie (Cloudflare's
//     challenge page, AWS WAF) is set with Network.setCookie and the page is loaded again.
//
// The escalation ladder for each CAPTCHA it finds (docs/browsers-captcha.md):
//   (a) the browser's identity alone: many widgets pass without asking anything;
//   (b) a wait for that pass (config.wait[type], measured per type): nothing is solved before it;
//   (c) the control plane's solver; IP-bound types only through a proxy of the customer's own
//       (captcha.ts solverExitFor: a managed exit is never given to the solver);
//   (d) when the site is rejecting this exit (MOVE_AFTER hard challenges, no wait passed them, on
//       one site within HARD_WINDOW_MS, or a clearance it rejected), once per site: by default
//       ADVICE, a captcha_repeats failure telling the client to start a new browser on another
//       exit. Only where the control plane's automatic exit move is on (captcha.ts moveCaptchaExit,
//       off by default, never for a saved profile's browser) is a managed browser moved to an
//       exit in the same country and timezone; a challenge page is then loaded again from it. A
//       clearance rejected again (or with no move) leaves the site alone for REPEAT_HOLD_MS;
//       widgets keep being solved within the caps.
// Anything that fails leaves the page as it was: the agent never blocks a client and never
// clicks; a solver that is down or out of balance is reported, and the page stays untouched.
'use strict';

const fs = require('fs');

/** What one scan of a frame finds: run in an isolated world of that frame, so it reads the DOM
 *  (and open shadow roots) only. Every CAPTCHA is { type, url, sitekey?, ..., solved }. */
const DETECT = `(() => {
  const out = [], seen = new Set();
  const add = (c) => { const k = c.type + '|' + (c.sitekey || c.captcha_id || c.gt || ''); if (!seen.has(k)) { seen.add(k); out.push(c); } };
  const all = (sel, root, depth) => {
    root = root || document; depth = depth || 0;
    const r = Array.from(root.querySelectorAll(sel));
    if (depth < 4) for (const e of root.querySelectorAll('*')) if (e.shadowRoot) r.push(...all(sel, e.shadowRoot, depth + 1));
    return r;
  };
  const filled = (sel) => all(sel).some((e) => (e.value || '').length > 20);
  const scripts = Array.from(document.scripts);
  const href = location.href, ua = navigator.userAgent;
  // Cloudflare's challenge page ("Just a moment..."), never the bot-management script on a normal page.
  if (/^(just a moment|un instant|einen moment|attention required|un momento|один момент)/i.test(document.title)
    && document.querySelector('#challenge-form, #challenge-stage, #challenge-error-text, script[src*="/cdn-cgi/challenge-platform/"]:not([src*="/scripts/jsd/"])')) {
    add({ type: 'cloudflare_challenge', url: href, user_agent: ua, solved: false });
  }
  // Turnstile: the widget's markup, or its frame (the sitekey is in the frame's path).
  const tsSolved = filled('input[name="cf-turnstile-response"], .cf-turnstile input[name="g-recaptcha-response"]');
  for (const e of all('.cf-turnstile[data-sitekey], [data-sitekey^="0x4"]')) {
    add({ type: 'turnstile', url: href, sitekey: e.getAttribute('data-sitekey'), action: e.getAttribute('data-action') || undefined,
      cdata: e.getAttribute('data-cdata') || undefined, callback: e.getAttribute('data-callback') || undefined, solved: tsSolved });
  }
  for (const f of all('iframe[src*="challenges.cloudflare.com"]')) {
    const m = /\\/(0x[0-9A-Za-z_-]{16,})\\//.exec(f.src || '');
    if (m && !/^(just a moment)/i.test(document.title)) add({ type: 'turnstile', url: href, sitekey: m[1], solved: tsSolved });
  }
  // reCAPTCHA: v3 is the key api.js renders; an anchor frame with any other key is v2 (invisible
  // when its size says so). Enterprise when it loads from /enterprise.
  let v3 = null;
  for (const s of scripts) { const m = /recaptcha\\/(api|enterprise)\\.js\\?(?:[^#]*&)?render=([\\w-]{20,})/.exec(s.src || ''); if (m) v3 = { key: m[2], enterprise: m[1] === 'enterprise' }; }
  const rcSolved = filled('textarea[name="g-recaptcha-response"]');
  const v2keys = new Set();
  for (const f of all('iframe[src*="/recaptcha/api2/anchor"], iframe[src*="/recaptcha/enterprise/anchor"]')) {
    let u; try { u = new URL(f.src); } catch (e) { continue; }
    const k = u.searchParams.get('k');
    if (!k || (v3 && k === v3.key)) continue;
    v2keys.add(k);
    const box = f.getBoundingClientRect();
    add({ type: 'recaptcha_v2', url: href, sitekey: k, invisible: u.searchParams.get('size') === 'invisible',
      enterprise: u.pathname.includes('/enterprise/'), s: u.searchParams.get('s') || undefined, visible: box.width > 0 && box.height > 0, solved: rcSolved });
  }
  for (const e of all('.g-recaptcha[data-sitekey]')) {
    const k = e.getAttribute('data-sitekey');
    if (!v2keys.has(k) && !(v3 && k === v3.key)) add({ type: 'recaptcha_v2', url: href, sitekey: k, invisible: e.getAttribute('data-size') === 'invisible',
      action: e.getAttribute('data-action') || undefined, callback: e.getAttribute('data-callback') || undefined, solved: rcSolved });
  }
  if (v3) add({ type: 'recaptcha_v3', url: href, sitekey: v3.key, enterprise: v3.enterprise, solved: false });
  // AWS WAF's CAPTCHA page: gokuProps (key, iv, context) in an inline script, the captcha script's URL.
  const goku = scripts.map((s) => /gokuProps\\s*=\\s*(\\{[\\s\\S]*?\\})\\s*;?\\s*(?:\\n|$)/.exec(s.textContent || '')).find(Boolean);
  const awsJs = scripts.map((s) => s.src || '').find((s) => /\\.awswaf\\.com\\/.*\\/(captcha|challenge)\\.js/.test(s));
  if (goku || (awsJs && document.querySelector('#captcha-container, awswaf-captcha, #amzn-captcha-verify-button'))) {
    let p = {}; try { p = goku ? JSON.parse(goku[1]) : {}; } catch (e) { /* the page's own syntax */ }
    add({ type: 'aws_waf', url: href, aws_key: p.key, aws_iv: p.iv, aws_context: p.context,
      aws_challenge_js: scripts.map((s) => s.src || '').find((s) => /awswaf\\.com\\/.*\\/challenge\\.js/.test(s)) || undefined,
      aws_captcha_js: awsJs, user_agent: ua, solved: false });
  }
  // GeeTest: v3 asks get.php with gt and challenge (a script), v4 loads with its captcha_id.
  for (const s of scripts) {
    let u; try { u = new URL(s.src); } catch (e) { continue; }
    if (/(^|\\.)geetest\\.com$/.test(u.hostname) && u.searchParams.get('gt') && u.searchParams.get('challenge')) {
      add({ type: 'geetest', version: 3, url: href, gt: u.searchParams.get('gt'), challenge: u.searchParams.get('challenge'),
        solved: filled('input[name="geetest_validate"]') });
    }
    if (/(^|\\.)geetest\\.com$/.test(u.hostname) && u.searchParams.get('captcha_id')) {
      add({ type: 'geetest', version: 4, url: href, captcha_id: u.searchParams.get('captcha_id'),
        solved: filled('input[name="pass_token"]') });
    }
  }
  return out;
})()`;

// ── injection, run once in the page's own world on the frame's document (this) ──

/** reCAPTCHA v2: every response field, then each callback its client config holds for the key
 *  (grecaptcha.render's, or data-callback's by name). Returns how many callbacks ran. */
function injectRecaptcha(token, sitekey) {
  const doc = this, w = doc.defaultView;
  for (const t of doc.querySelectorAll('textarea[name="g-recaptcha-response"], textarea[id^="g-recaptcha-response"]')) { t.value = token; t.textContent = token; }
  let called = 0;
  const seen = new Set();
  const visit = (o, depth, key) => {
    if (!o || typeof o !== 'object' || depth > 5 || seen.has(o)) return;
    seen.add(o);
    const k = o.sitekey || key;
    for (const name of Object.keys(o)) {
      const v = o[name];
      if (name === 'callback' && (!sitekey || !k || k === sitekey)) {
        const f = typeof v === 'function' ? v : typeof v === 'string' ? w[v] : null;
        if (typeof f === 'function') { try { f(token); called++; } catch (e) { /* the site's own */ } }
      } else visit(v, depth + 1, k);
    }
  };
  const cfg = w.___grecaptcha_cfg;
  if (cfg && cfg.clients) for (const c of Object.values(cfg.clients)) visit(c, 0, null);
  if (!called) {
    for (const e of doc.querySelectorAll('.g-recaptcha[data-callback]')) {
      const f = w[e.getAttribute('data-callback')];
      if (typeof f === 'function') { try { f(token); called++; } catch (e2) { /* the site's own */ } }
    }
  }
  return called;
}

/** Turnstile: the response fields (one is made in the widget when it has none yet), then the
 *  data-callback it names. Returns { fields, called }. */
function injectTurnstile(token, callback) {
  const doc = this, w = doc.defaultView;
  const fields = Array.from(doc.querySelectorAll('input[name="cf-turnstile-response"], .cf-turnstile input[name="g-recaptcha-response"]'));
  const box = doc.querySelector('.cf-turnstile');
  if (!fields.length && box) {
    const i = doc.createElement('input');
    i.type = 'hidden'; i.name = 'cf-turnstile-response';
    box.appendChild(i); fields.push(i);
  }
  for (const i of fields) { i.value = token; i.dispatchEvent(new Event('change', { bubbles: true })); }
  let called = 0;
  const names = new Set([callback, ...Array.from(doc.querySelectorAll('.cf-turnstile[data-callback]')).map((e) => e.getAttribute('data-callback'))].filter(Boolean));
  for (const name of names) {
    const f = w[name];
    if (typeof f === 'function') { try { f(token); called++; } catch (e) { /* the site's own */ } }
  }
  return { fields: fields.length, called };
}

/** GeeTest v3: the three fields its form posts (made when missing, in the widget's form). */
function injectGeetest3(sol) {
  const doc = this;
  const form = (doc.querySelector('.geetest_holder, .geetest_radar, #captcha, #embed-captcha') || doc.body).closest('form') || doc.querySelector('form');
  let n = 0;
  for (const [name, v] of [['geetest_challenge', sol.challenge], ['geetest_validate', sol.validate], ['geetest_seccode', sol.seccode]]) {
    let i = doc.querySelector(`input[name="${name}"]`);
    if (!i && form) { i = doc.createElement('input'); i.type = 'hidden'; i.name = name; form.appendChild(i); }
    if (i) { i.value = v; n++; }
  }
  return n;
}

/** GeeTest v4: the four values a v4 form or verify call carries. */
function injectGeetest4(sol) {
  const doc = this;
  const form = doc.querySelector('form');
  let n = 0;
  for (const name of ['captcha_id', 'lot_number', 'pass_token', 'gen_time', 'captcha_output']) {
    let i = doc.querySelector(`input[name="${name}"]`);
    if (!i && form) { i = doc.createElement('input'); i.type = 'hidden'; i.name = name; form.appendChild(i); }
    if (i && sol[name] !== undefined) { i.value = String(sol[name]); n++; }
  }
  return n;
}

// ── CDP ────────────────────────────────────────────────────────────────────

/** A CDP connection: send(method, params, sessionId) → result (rejects on an error), on(fn) for events. */
function connect(url, WS) {
  const Socket = WS || globalThis.WebSocket;
  return new Promise((resolve, reject) => {
    const ws = new Socket(url);
    let id = 0;
    const pending = new Map(), listeners = new Set();
    const c = {
      closed: false,
      send(method, params, sessionId, timeoutMs = 10_000) {
        if (c.closed) return Promise.reject(new Error('the CDP connection closed'));
        const i = ++id;
        return new Promise((res, rej) => {
          const t = setTimeout(() => { pending.delete(i); rej(new Error(`${method} timed out`)); }, timeoutMs);
          pending.set(i, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
          ws.send(JSON.stringify({ id: i, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
        });
      },
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      close() { try { ws.close(); } catch { /* gone */ } },
    };
    ws.onopen = () => resolve(c);
    ws.onerror = (e) => { if (!c.opened) reject(new Error(`CDP: ${e && e.message || 'connection failed'}`)); };
    ws.onclose = () => {
      c.closed = true;
      for (const p of pending.values()) p.rej(new Error('the CDP connection closed'));
      pending.clear();
      for (const fn of listeners) { try { fn({ method: '__closed' }); } catch { /* listener's own */ } }
    };
    ws.onmessage = (m) => {
      let msg; try { msg = JSON.parse(typeof m.data === 'string' ? m.data : m.data.toString()); } catch { return; }
      if (msg.id) {
        const p = pending.get(msg.id); if (!p) return;
        pending.delete(msg.id);
        if (msg.error) p.rej(new Error(msg.error.message || 'CDP error')); else p.res(msg.result || {});
        return;
      }
      for (const fn of listeners) { try { fn(msg); } catch { /* listener's own */ } }
    };
  });
}

const WORLD = '__pt_captcha__';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
/** The registrable part of a host, as the caps and the repeat rule count sites (last two labels). */
const siteOf = (u) => hostOf(u).split('.').slice(-2).join('.');

/** Every CAPTCHA on one target's frames: [{ frameId, ...captcha }]. */
async function scanTarget(c, sessionId) {
  const tree = await c.send('Page.getFrameTree', {}, sessionId).catch(() => null);
  if (!tree) return [];
  const frames = [];
  const walk = (t) => { if (!t) return; frames.push(t.frame); (t.childFrames || []).forEach(walk); };
  walk(tree.frameTree);
  const found = [];
  await Promise.all(frames.map(async (f) => {
    if (!/^https?:/.test(f.url || '')) return;
    // A provider's own widget frame holds no CAPTCHA of its own to report: its host page does.
    if (/^https:\/\/((www\.)?(google\.com|recaptcha\.net)\/recaptcha\/(api2|enterprise)\/(anchor|bframe|webworker)|challenges\.cloudflare\.com\/)/.test(f.url)) return;
    try {
      const w = await c.send('Page.createIsolatedWorld', { frameId: f.id, worldName: WORLD, grantUniveralAccess: false }, sessionId);
      const r = await c.send('Runtime.evaluate', { expression: DETECT, contextId: w.executionContextId, returnByValue: true, silent: true }, sessionId);
      for (const x of (r.result && r.result.value) || []) found.push({ frameId: f.id, loaderId: f.loaderId, ...x });
    } catch { /* a frame that went away */ }
  }));
  return found;
}

/** Whether the frame a CAPTCHA was found in still holds the document it was found in (the
 *  frame's loader changes with each navigation): a token for a document that is gone is dropped. */
async function sameDocument(c, sessionId, cap) {
  if (!cap.loaderId) return true;
  const tree = await c.send('Page.getFrameTree', {}, sessionId).catch(() => null);
  if (!tree) return false;
  const find = (t) => !t ? null : t.frame.id === cap.frameId ? t.frame : (t.childFrames || []).map(find).find(Boolean) || null;
  const f = find(tree.frameTree);
  return !!f && f.loaderId === cap.loaderId;
}

/** Runs fn(...args) in the page's own world with `this` = the frame's document. */
async function inMainWorld(c, sessionId, frameId, fn, args) {
  const w = await c.send('Page.createIsolatedWorld', { frameId, worldName: WORLD, grantUniveralAccess: false }, sessionId);
  const doc = await c.send('Runtime.evaluate', { expression: 'document', contextId: w.executionContextId }, sessionId);
  const node = await c.send('DOM.describeNode', { objectId: doc.result.objectId }, sessionId);
  const main = await c.send('DOM.resolveNode', { backendNodeId: node.node.backendNodeId }, sessionId);
  const r = await c.send('Runtime.callFunctionOn', { objectId: main.object.objectId, functionDeclaration: String(fn),
    arguments: args.map((value) => ({ value })), returnByValue: true, silent: true }, sessionId);
  return r.result && r.result.value;
}

/** Puts a solution where the page reads it. Returns what was done, for the event. */
async function inject(c, sessionId, cap, solution) {
  switch (cap.type) {
    case 'recaptcha_v2': case 'recaptcha_v3':
      return { callbacks: await inMainWorld(c, sessionId, cap.frameId, injectRecaptcha, [solution.token, cap.sitekey]) };
    case 'turnstile':
      return inMainWorld(c, sessionId, cap.frameId, injectTurnstile, [solution.token, cap.callback || null]);
    case 'geetest':
      return { fields: await inMainWorld(c, sessionId, cap.frameId, cap.version === 4 ? injectGeetest4 : injectGeetest3, [solution]) };
    case 'cloudflare_challenge': case 'aws_waf': {
      const host = hostOf(cap.url);
      for (const k of solution.cookies || []) {
        await c.send('Network.setCookie', { name: k.name, value: k.value, domain: k.domain || host, path: k.path || '/',
          secure: true, httpOnly: !!k.httpOnly, sameSite: k.sameSite || 'Lax', ...(k.expires ? { expires: k.expires } : {}) }, sessionId);
      }
      await c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
      return { cookies: (solution.cookies || []).length, reloaded: true };
    }
    default: return null;
  }
}

/** Whether the same CAPTCHA (type and key) is still there and open on the target. */
async function stillOpen(c, sessionId, cap) {
  const now = await scanTarget(c, sessionId);
  const same = now.find((x) => x.type === cap.type && (x.sitekey || x.captcha_id || x.gt || '') === (cap.sitekey || cap.captcha_id || cap.gt || ''));
  return !!same && !same.solved;
}

const DEFAULT_WAIT = { turnstile: 6000, cloudflare_challenge: 10000, recaptcha_v2: 1500, recaptcha_v3: 0, aws_waf: 3000, geetest: 1500 };
/** Types whose solve is a cookie bound to the exit: a page that comes back after one rejected it. */
const CLEARANCE = new Set(['cloudflare_challenge', 'aws_waf']);
/** Hard challenges (no wait passed them) on one site within HARD_WINDOW_MS before the exit moves. */
const MOVE_AFTER = 3;
const HARD_WINDOW_MS = 10 * 60_000;
/** Types a solve can do nothing for without the site's own action (reCAPTCHA v3 has no widget:
 *  its token is asked for by the site's script with an action only the site knows). */
const AUTO_SKIP = new Set(['recaptcha_v3']);
/** After a clearance is set and the page loaded again, how long before a challenge still there counts as rejected. */
const SETTLE_MS = 8000;
const REPEAT_HOLD_MS = 10 * 60_000;
const SCAN_EVERY_MS = 2000;
const SCAN_FAST_FOR_MS = 60_000;
const SCAN_SLOW_EVERY_MS = 15_000;

/**
 * The agent: one CDP connection to the browser, every page watched. `solve(cap)` answers
 * { solution } or { error, code }; `report(event)` takes the events (both the control plane's in
 * the guest, the harness's in tests). `once`: one pass over the pages, the result returned.
 */
class Agent {
  constructor({ url, solve, moveExit, report, log, wait, WS, auto = true, onlyType, action }) {
    Object.assign(this, { url, solve, moveExit: moveExit || null, report: report || (() => {}), log: log || (() => {}), WS, auto, onlyType, action });
    this.wait = { ...DEFAULT_WAIT, ...(wait || {}) };
    this.targets = new Map(); // sessionId → { targetId, type, url, navAt, nav, done, timer }
    this.busy = new Set(); // keys of CAPTCHAs being worked on
    this.hard = new Map(); // site → [times a hard challenge reached the solver rung]
    this.moved = new Set(); // sites the exit moved for (rung d, once per site)
    this.held = new Map(); // site → until: left alone
    this.stopped = false;
  }

  async start() {
    this.c = await connect(this.url, this.WS);
    this.c.on((m) => this.onEvent(m));
    await this.c.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    return this;
  }

  stop() { this.stopped = true; for (const t of this.targets.values()) clearTimeout(t.timer); this.c?.close(); }

  onEvent(m) {
    const p = m.params || {};
    if (m.method === '__closed') { this.closed = true; return; }
    if (m.method === 'Target.attachedToTarget') {
      const t = p.targetInfo || {};
      if (t.type !== 'page' && t.type !== 'iframe') return;
      // `done`: the CAPTCHAs worked on in this document; a navigation (a reload included) starts afresh.
      const s = { targetId: t.targetId, type: t.type, url: t.url, navAt: Date.now(), nav: 0, done: new Set(), timer: 0 };
      this.targets.set(p.sessionId, s);
      const q = (method, params) => this.c.send(method, params, p.sessionId).catch(() => null);
      // Page events on this session only (a client's sessions do not see them), and this target's
      // own out-of-process frames. Nothing held, nothing run in the page.
      Promise.all([q('Page.enable'), q('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })])
        .then(() => this.schedule(p.sessionId, 500));
      return;
    }
    if (m.method === 'Target.detachedFromTarget') { const s = this.targets.get(p.sessionId); if (s) clearTimeout(s.timer); this.targets.delete(p.sessionId); return; }
    const s = this.targets.get(m.sessionId);
    if (!s) return;
    if (m.method === 'Page.frameNavigated' && p.frame && !p.frame.parentId) { s.url = p.frame.url; s.navAt = Date.now(); s.nav++; s.done = new Set(); this.schedule(m.sessionId, 300); }
    else if (m.method === 'Page.loadEventFired' || m.method === 'Page.frameStoppedLoading') this.schedule(m.sessionId, 200);
  }

  schedule(sessionId, ms) {
    const s = this.targets.get(sessionId);
    if (!s || this.stopped || !this.auto) return;
    clearTimeout(s.timer);
    s.timer = setTimeout(() => this.tick(sessionId), ms);
  }

  async tick(sessionId) {
    const s = this.targets.get(sessionId);
    if (!s || this.stopped) return;
    try { await this.pass(sessionId); } catch (e) { this.log('captcha scan:', e.message); }
    if (!this.targets.has(sessionId)) return;
    const fast = Date.now() - s.navAt < SCAN_FAST_FOR_MS;
    this.schedule(sessionId, fast ? SCAN_EVERY_MS : SCAN_SLOW_EVERY_MS);
  }

  /** One look at a target: each open CAPTCHA found is worked on (once at a time). */
  async pass(sessionId, opts = {}) {
    const caps = await scanTarget(this.c, sessionId);
    const t = this.targets.get(sessionId);
    const results = [];
    for (const cap of caps) {
      if (cap.solved) continue;
      if (this.onlyType && cap.type !== this.onlyType) continue;
      const key = `${sessionId}|${cap.frameId}|${cap.type}|${cap.sitekey || cap.captcha_id || cap.gt || ''}`;
      if (this.busy.has(key)) continue;
      if (!opts.manual && (AUTO_SKIP.has(cap.type) || (t && t.done.has(key)))) continue;
      if (opts.manual && cap.type === 'recaptcha_v3' && !opts.action && this.onlyType !== 'recaptcha_v3') continue;
      this.busy.add(key);
      try { results.push(await this.work(sessionId, cap, key, opts)); }
      finally { this.busy.delete(key); }
    }
    return results;
  }

  /** Marks a CAPTCHA worked on in the document it was found in (not in the one a reload made). */
  markDone(sessionId, key, nav) {
    const t = this.targets.get(sessionId);
    if (t && t.nav === nav) t.done.add(key);
  }

  /** Hard challenges on a site within HARD_WINDOW_MS, this one included. */
  countHard(site) {
    const now = Date.now();
    const list = (this.hard.get(site) || []).filter((at) => now - at < HARD_WINDOW_MS);
    list.push(now);
    this.hard.set(site, list);
    return list.length;
  }

  /** Rung (d), once per site: 'moved' when the control plane moved the browser to another exit,
   *  'advise' when moves are off for it (off by default; never for a saved profile's browser),
   *  false otherwise (already asked for this site, manual, a move that found no exit). */
  async tryMove(cap, view) {
    const site = siteOf(cap.url);
    if (!this.auto || !this.moveExit || this.moved.has(site)) return false;
    this.moved.add(site);
    const ans = await this.moveExit({ type: cap.type, url: cap.url }).catch((e) => ({ moved: false, code: 'exit_move_failed', error: e.message }));
    this.hard.delete(site);
    this.log('captcha exit move:', ans && ans.moved ? 'moved' : `kept (${ans && ans.code})`);
    if (ans && ans.moved) { this.report({ event: 'captcha.exit_moved', ...view, tries: ans.tries, ms: ans.ms }); return 'moved'; }
    return ans && (ans.code === 'exit_move_off' || ans.code === 'exit_move_profile') ? 'advise' : false;
  }

  /** The advice in place of a move: the client starts a new browser on another exit. */
  advise(view, t0) {
    const r = { ...view, outcome: 'failed', code: 'captcha_repeats', ms: Date.now() - t0 };
    this.report({ event: 'captcha.failed', ...r, reason: 'the site keeps challenging this browser\'s exit: start a new browser on another exit' });
    return r;
  }

  /** The site rejects this exit and none other is coming: leave it alone for a while. */
  hold(cap, view, t0, extra) {
    this.held.set(siteOf(cap.url), Date.now() + REPEAT_HOLD_MS);
    const r = { ...view, outcome: 'failed', code: 'captcha_repeats', ms: Date.now() - t0, ...extra };
    this.report({ event: 'captcha.failed', ...r, reason: 'the site keeps rejecting this browser\'s exit: start a new browser on another exit; this site is left alone for 10 minutes' });
    return r;
  }

  /** The ladder for one CAPTCHA. Returns { type, outcome, rung, ms, ... }. */
  async work(sessionId, cap, key, opts) {
    const t0 = Date.now(), site = siteOf(cap.url);
    const nav = (this.targets.get(sessionId) || {}).nav;
    const view = { type: cap.type, url: cap.url, sitekey: cap.sitekey, ...(cap.version ? { version: cap.version } : {}) };
    this.report({ event: 'captcha.detected', ...view });
    // (b) the pass the identity may earn by itself, given its time.
    const waitMs = opts.manual ? 0 : this.wait[cap.type] ?? 0;
    for (const end = t0 + waitMs; Date.now() < end;) {
      await sleep(Math.min(1000, Math.max(0, end - Date.now())));
      if (!await stillOpen(this.c, sessionId, cap)) {
        this.markDone(sessionId, key, nav);
        this.hard.delete(site);
        const r = { ...view, outcome: 'passed', rung: 'wait', ms: Date.now() - t0 };
        this.report({ event: 'captcha.solved', method: 'waited', ...r });
        return r;
      }
    }
    // Left alone after it kept rejecting the browser.
    const until = this.held.get(site);
    if (!opts.manual && until && until > Date.now()) {
      this.markDone(sessionId, key, nav);
      const r = { ...view, outcome: 'failed', code: 'captcha_repeats', ms: Date.now() - t0 };
      this.report({ event: 'captcha.failed', ...r, reason: 'the site keeps rejecting this exit: it is left alone for 10 minutes' });
      return r;
    }
    // (d) a hard challenge again and again on this site: another exit first. A challenge page is
    // loaded again from it (the ladder starts over there); a widget is still solved below.
    if (!opts.manual && this.countHard(site) >= MOVE_AFTER) {
      const m = await this.tryMove(cap, view);
      if (m === 'moved' && CLEARANCE.has(cap.type)) {
        this.markDone(sessionId, key, nav);
        await this.c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
        return { ...view, outcome: 'failed', code: 'captcha_repeats', rung: 'exit', exit_moved: true, ms: Date.now() - t0 };
      }
      if (m === 'advise') this.advise(view, t0);
    }
    // (c) the solver.
    const { frameId, loaderId, solved, visible, callback, ...challenge } = cap;
    if (opts.action && cap.type === 'recaptcha_v3') challenge.action = opts.action;
    const ans = await this.solve(challenge).catch((e) => ({ error: e.message, code: 'solver_unavailable' }));
    if (!ans || !ans.solution) {
      this.markDone(sessionId, key, nav);
      const r = { ...view, outcome: 'failed', code: (ans && ans.code) || 'solver_failed', error: ans && ans.error, ms: Date.now() - t0 };
      this.report({ event: 'captcha.failed', ...r, solve_id: ans && ans.id });
      // A challenge page no solve can be asked for here (a managed exit is never given to the
      // solver): another exit is the rung left, and the page again from it.
      if (!opts.manual && CLEARANCE.has(cap.type) && r.code === 'needs_own_exit') {
        const m = await this.tryMove(cap, view);
        if (m === 'moved') {
          await this.c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
          return { ...r, exit_moved: true };
        }
        if (m === 'advise') this.advise(view, t0);
      }
      return r;
    }
    // A solve takes seconds: the page may have moved on meanwhile. A token is put only into the
    // document it was asked for.
    if (!await sameDocument(this.c, sessionId, cap)) {
      const r = { ...view, outcome: 'failed', code: 'page_navigated', ms: Date.now() - t0, solve_id: ans.id };
      this.report({ event: 'captcha.failed', ...r, reason: 'the page changed while the CAPTCHA was solved: the token was not used' });
      return r;
    }
    let did = null;
    try { did = await inject(this.c, sessionId, cap, ans.solution); } catch (e) { did = { error: e.message }; }
    this.markDone(sessionId, key, nav);
    // A clearance the site does not take (the challenge is back after the reload): the site
    // rejects the exit. Another exit and the page again from it; else the site is left alone.
    if (CLEARANCE.has(cap.type)) {
      await sleep(SETTLE_MS);
      if (await stillOpen(this.c, sessionId, cap)) {
        const r = { ...view, outcome: 'failed', code: 'clearance_rejected', ms: Date.now() - t0, solve_id: ans.id, injected: did };
        this.report({ event: 'captcha.failed', ...r });
        if (opts.manual) return r;
        if (await this.tryMove(cap, view) === 'moved') {
          await this.c.send('Page.reload', { ignoreCache: false }, sessionId).catch(() => {});
          return { ...r, exit_moved: true };
        }
        this.hold(cap, view, t0, { solve_id: ans.id });
        return r;
      }
    }
    const r = { ...view, outcome: 'solved', rung: 'solver', ms: Date.now() - t0, solve_id: ans.id, injected: did,
      ...(opts.manual && cap.type === 'recaptcha_v3' ? { token: ans.solution.token } : {}) };
    this.report({ event: 'captcha.injected', ...r });
    return r;
  }

  /** Manual: one pass over every page now (no wait), each open CAPTCHA solved. */
  async once() {
    const deadline = Date.now() + 3000;
    while (![...this.targets.values()].some((t) => t.type === 'page') && Date.now() < deadline) await sleep(100);
    const out = [];
    for (const [sessionId, t] of this.targets) {
      if (t.type !== 'page' && t.type !== 'iframe') continue;
      out.push(...await this.pass(sessionId, { manual: true, action: this.action }));
    }
    return out;
  }
}

// ── in the guest ────────────────────────────────────────────────────────────

/** The control plane's guest routes (browsers/captcha.ts GUEST_*), with the per-browser token. */
function controlPlane(cfg, log) {
  const call = async (method, path, body, timeoutMs) => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(cfg.endpoint.replace(/\/+$/, '') + path, {
        method, signal: ac.signal,
        headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json', 'user-agent': 'pt-captcha-agent/1' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const j = await r.json().catch(() => ({}));
      return { status: r.status, body: j };
    } finally { clearTimeout(t); }
  };
  return {
    /** Asks for a solve and waits for its end (the control plane answers within ~25 s, then is asked again). */
    async solve(challenge, manual) {
      let r = await call('POST', '/v1/browser-captcha/solves', { challenge, manual: !!manual }, 40_000);
      for (let i = 0; i < 8 && r.status === 200 && r.body.status === 'pending'; i++) {
        r = await call('GET', `/v1/browser-captcha/solves/${encodeURIComponent(r.body.id)}`, null, 40_000);
      }
      if (r.status === 200 && r.body.status === 'solved') return { id: r.body.id, solution: r.body.solution };
      return { id: r.body && r.body.id, error: (r.body && r.body.error) || `answered ${r.status}`, code: (r.body && r.body.code) || 'solver_failed' };
    },
    /** Asks for another exit (rung d). The control plane answers within ~35 s. */
    async moveExit(at) {
      const r = await call('POST', '/v1/browser-captcha/exit', at, 60_000);
      return r.status === 200 ? r.body : { moved: false, code: (r.body && r.body.code) || 'exit_move_failed', error: (r.body && r.body.error) || `answered ${r.status}` };
    },
    report(ev) {
      // Only what the control plane does not see itself: the free passes and what the agent found.
      // The exit move's own event comes from the control plane.
      if (ev.event !== 'captcha.detected' && !(ev.event === 'captcha.solved' && ev.method === 'waited') && !['captcha_repeats', 'clearance_rejected', 'page_navigated'].includes(ev.code)) return;
      call('POST', '/v1/browser-captcha/events', ev, 10_000).catch((e) => log('captcha event not sent:', e.message));
    },
  };
}

/** Chromium's browser target on the DevTools port, as the CDP proxy finds it. */
async function browserWsUrl(port) {
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      const v = await r.json();
      const m = /^ws:\/\/[^/]+(\/devtools\/browser\/[\w-]+)$/.exec(v.webSocketDebuggerUrl || '');
      if (m) return `ws://127.0.0.1:${port}${m[1]}`;
    } catch { /* Chromium starting */ }
    await sleep(500);
  }
}

async function main(argv) {
  const log = (...a) => console.log('[pt-captcha]', ...a);
  const cfg = JSON.parse(fs.readFileSync(argv[0], 'utf8'));
  if (!cfg || typeof cfg.endpoint !== 'string' || typeof cfg.token !== 'string') process.exit(3);
  const port = Number(cfg.port || process.env.PT_CHROMIUM_PORT || 9222);
  const cp = controlPlane(cfg, log);
  const once = argv[1] === '--once';
  if (!once && cfg.mode !== 'auto') {
    log('manual mode: solving only when asked');
    setInterval(() => {}, 1 << 30);
    return;
  }
  const opts = once && argv[2] ? JSON.parse(argv[2]) : {};
  const agent = new Agent({ url: await browserWsUrl(port), solve: (ch) => cp.solve(ch, once), moveExit: once ? null : (at) => cp.moveExit(at),
    report: (e) => cp.report(e), log, wait: cfg.wait, auto: !once, onlyType: opts.type, action: opts.action });
  await agent.start();
  if (once) {
    const out = await agent.once().catch((e) => [{ outcome: 'failed', code: 'agent_error', error: e.message }]);
    process.stdout.write(JSON.stringify({ captchas: out }) + '\n');
    agent.stop();
    process.exit(0);
  }
  log('watching for CAPTCHAs');
  await new Promise((r) => { const t = setInterval(() => { if (agent.closed) { clearInterval(t); r(); } }, 1000); });
  log('the CDP connection closed; exiting (the supervisor starts it again)');
  process.exit(0);
}

module.exports = { DETECT, Agent, controlPlane, connect, scanTarget, sameDocument, inject, inMainWorld, siteOf, DEFAULT_WAIT, MOVE_AFTER, injectRecaptcha, injectTurnstile };
if (require.main === module) main(process.argv.slice(2)).catch((e) => { console.log('[pt-captcha]', e.message); process.exit(1); });
