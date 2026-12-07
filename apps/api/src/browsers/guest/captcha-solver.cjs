// The browser's own CAPTCHA click, for a browser created with solve_captchas: true. Not in the
// template: the create writes this file beside the launch settings (image.ts CAPTCHA_SOLVER_FILE,
// root's), and the CDP proxy (cdp-proxy.cjs) loads it from there and offers it every
// out-of-process frame. A Cloudflare Turnstile frame, which the interstitial challenge page shows
// too, gets clicked. So it works for every client, whatever it is, and for none at all.
//
// It does what browser_captcha_solve does (packages/captcha-turnstile), from the proxy's own CDP
// session: it waits a few seconds for a pass without a click; then, while the widget shows its
// checkbox, it moves the mouse to it along a human path (a bowed curve, eased, with tremor drawn
// apart for x and y, a Fitts-like duration, in whole pixels as a mouse reports them), rests,
// presses and releases, up to MAX_CLICKS times, MS_BETWEEN apart. It reads the DOM and sends
// Input.dispatchMouseEvent, and runs nothing in the page's own world. The moves go to the page;
// the press and the release go to the widget's own frame (its session), at the point in the frame.
// The press carries pressure 0.5, what an X11 mouse button gives Chromium (the release 0). Measured
// on Chrome for Testing 159 (captcha-solver-input.e2e.test.ts): a press sent on the frame's session
// gives the frame the same fields as one the page's session routes there (isTrusted, client and
// screen position, buttons, detail, pressure, user activation), and an X11 click's pointerdown has
// pressure 0.5. It stops once the widget shows no checkbox for good, the frame goes away, or after
// MS_TOTAL.
//
// The page cannot aim it elsewhere:
//   - The press goes to the widget's frame itself, never through the page: a page that shows
//     another site's frame over the checkbox only while frames are drawn (on in
//     requestAnimationFrame, off in a task right after) gets nothing, though a hit test between
//     frames never sees it and Chromium routes a press sent to the page to what it drew last.
//   - The frame must still be the widget's when the press goes, and when the release goes: its
//     frame's session follows it if the page navigates it, so a page that took the widget's iframe
//     and sent it to another site during the approach would get the press. The proxy passes on
//     every navigation it sees (event below); one of that frame since the checkbox was read, or a
//     frame URL that is no longer Cloudflare's challenge platform (read just before each), calls the
//     press, or the release, off. A navigation off Cloudflare uses up the site's hourly budget, so
//     the race is not tried again for free.
//   - The click point is a whole pixel, the same one for the hit test, the press and the release.
//     What is under it must be the widget's own frame, as a real click finds it (an element with
//     pointer-events: none is passed through, so a widget made click-through over another site's
//     frame does not count): twice, a frame apart, just before the press, and again before the
//     release. A widget the page covers, before or during the mouse's approach, gets no press.
//     The hit test reads document coordinates, the press viewport ones: the page's scroll offset,
//     read just before each test, joins them, and a scroll between the two tests calls it off.
//   - The whole browser (one proxy, one copy of this module) gets at most CAP_MINUTE clicks a
//     minute and CAP_HOUR an hour, however many widgets, tabs or popups its pages make, and one
//     site (the top page's last two host labels) SITE_HOUR an hour of those. A click's slot is
//     taken before the mouse moves. The times are kept in STATE_FILE, so a proxy restart keeps them.
//     The control plane also caps how many solve_captchas browsers an org creates an hour.
//   - One widget at a time drives the mouse, and no try can hold it: every command gives up after
//     CMD_MS and a try after TRY_MS (Chromium never answers input for a tab in the background, nor
//     a page that loops), and then that widget is left alone. A tab that is not visible is not tried.
// And it keeps out of the way of whoever else uses the browser:
//   - While a person has it (a handoff, browsers/live.ts), the control plane writes HOLD_FILE (root's,
//     in the launch directory) with the handoff's end and id, and removes it when the person gives
//     the browser back, if it still names that handoff; past that end it holds nothing, so a
//     handoff that times out lets go by itself.
//     No try starts while it holds, and a try under way stops where it is, before the press.
//   - Around each try only, listeners in an isolated world of the page's main frame and of every
//     same-site frame under it (which the page's scripts never see) watch for a trusted key or
//     press: one during the look before the approach or during the approach calls the try off
//     before the press. A key or press the page makes up itself does not count, nor the solver's
//     own press, which goes to the widget's frame. They are removed when the try ends. No try is
//     made while the focus is in another site's frame, whose keys cannot be watched.
//   - The focus stays in the widget after a click, as a person's click leaves it, unless keys
//     called a try on this widget off in the last REFOCUS_MS: then it goes back where it was, so
//     a client that was typing keeps typing into its field.
//
// What it does not do: a widget inside another site's frame (its box is not in the page's
// viewport), and the pass is read from the widget's English "Success!" (other languages end when
// the frame goes away, or at MS_TOTAL).

'use strict';
const FRAME = /^https:\/\/challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\//;
const AUTO_MS = 3000, MS_BETWEEN = 8000, MS_TOTAL = 60000, MAX_CLICKS = 3, TICK_MS = 1000, URL_WAIT_MS = 15000;
const CAP_MINUTE = 3, CAP_HOUR = 10, SITE_HOUR = 5, LOOK_MS = 300, FRAME_MS = 17, CMD_MS = 2500, TRY_MS = 10000, REFOCUS_MS = 15000;
/** The press's pressure: an X11 mouse button's, as Chromium reports it (0 is what no real mouse gives). */
const PRESS_FORCE = 0.5;
const STATE_FILE = process.env.PT_CAPTCHA_STATE || '/tmp/pt-captcha/clicks.json';
const HOLD_FILE = process.env.PT_CAPTCHA_HOLD_FILE || '/var/lib/pt-browser-launch/captcha-hold';
const fs = require('fs'), nodePath = require('path');
const HIDDEN = /display:\s*none|visibility:\s*hidden/;
const SKIP = new Set(['STYLE', 'SCRIPT', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE']);

const attr = (n, k) => { const a = n.attributes || []; for (let i = 0; i < a.length; i += 2) if (a[i] === k) return a[i + 1]; return undefined; };

/** The widget's visible checkbox and text, from its document (a shadow-piercing snapshot). */
function readWidget(root) {
  let box = null; const text = [];
  const walk = (n, hidden) => {
    if (SKIP.has(n.nodeName)) return;
    const h = hidden || HIDDEN.test(attr(n, 'style') || '');
    if (!h && n.nodeName === 'INPUT' && attr(n, 'type') === 'checkbox') box = n;
    if (!h && n.nodeType === 3 && n.nodeValue && n.nodeValue.trim()) text.push(n.nodeValue.trim());
    for (const c of n.children || []) walk(c, h);
    for (const c of n.shadowRoots || []) walk(c, h);
    if (n.contentDocument) walk(n.contentDocument, h);
  };
  walk(root, false);
  return { checkbox: box, text: text.join(' ') };
}

/** A box from a box model's quad: `content` for a frame (where its document starts), `border` for the checkbox. */
const boxOf = (m, q = 'border') => m && m[q] && { x: Math.min(m[q][0], m[q][6]), y: Math.min(m[q][1], m[q][3]), w: Math.abs(m[q][2] - m[q][0]), h: Math.abs(m[q][5] - m[q][1]) };

/** What every widget of the browser shares: the clicks of the last hour ({ t, site }), kept in `file`
 *  when one is given, and the mouse. */
function browserState(file) {
  let presses = [];
  if (file) try { presses = JSON.parse(fs.readFileSync(file, 'utf8')).filter((p) => p && typeof p.t === 'number'); } catch { /* none yet */ }
  return { presses, mouse: Promise.resolve(), file };
}
function save(b) {
  if (!b.file) return;
  try {
    fs.mkdirSync(nodePath.dirname(b.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${b.file}.new`, JSON.stringify(b.presses), { mode: 0o600 });
    fs.renameSync(`${b.file}.new`, b.file);
  } catch { /* the cap still holds for this process */ }
}
const BROWSER = browserState(STATE_FILE);

/** The site a top page is on: its host's last two labels (an address as it is). Coarser than the
 *  registrable domain for a multi-part suffix (co.uk), which only makes the budget stricter. */
const siteOf = (url) => { try { const h = new URL(url).hostname; return /^[\d.]+$|:/.test(h) ? h : h.split('.').slice(-2).join('.'); } catch { return ''; } };

/** Takes a click's slot now, if the browser has one left this minute and this hour and the site this hour; the slot, or null.
 *  A burned entry (burnSite) counts for its site only. */
function reserve(b, t, site) {
  b.presses = b.presses.filter((p) => t - p.t < 3600000);
  const clicks = b.presses.filter((p) => !p.burn);
  if (clicks.length >= CAP_HOUR || clicks.filter((p) => t - p.t < 60000).length >= CAP_MINUTE
    || b.presses.filter((p) => p.site === site).length >= SITE_HOUR) return null;
  const slot = { t, site };
  b.presses.push(slot);
  save(b);
  return slot;
}
const release = (b, slot) => { const i = b.presses.indexOf(slot); if (i >= 0) { b.presses.splice(i, 1); save(b); } };
/** The rest of the site's hour, used up: its page sent the widget's frame elsewhere during a try. */
function burnSite(b, t, site) {
  let left = SITE_HOUR - b.presses.filter((p) => t - p.t < 3600000 && p.site === site).length;
  while (left-- > 0) b.presses.push({ t, site, burn: true });
  save(b);
}

/** Navigations of the frames being watched, by target id (a frame's target id is its frame id): how
 *  many the proxy has passed on, the count at the last one that went anywhere but Cloudflare's
 *  challenge platform, and how many watchers use the entry (a frame attached again, after the
 *  injector's session reconnects, gets a second watcher that shares it). */
const navs = new Map();
/** Every CDP event of the proxy's own session (cdp-proxy.cjs): a navigation of a watched frame,
 *  asked for (by its parent), started or committed, is counted. */
function event(msg) {
  const p = msg && msg.params;
  if (!p) return;
  const committed = msg.method === 'Page.frameNavigated';
  if (!committed && msg.method !== 'Page.frameRequestedNavigation' && msg.method !== 'Page.frameStartedNavigating') return;
  const n = navs.get(committed ? p.frame && p.frame.id : p.frameId);
  if (!n) return;
  n.count++;
  if (!FRAME.test((committed ? p.frame.url : p.url) || '')) n.foreign = n.count;
}

/** Whether a handoff holds the solver at time t: HOLD_FILE says until when (epoch ms), then the
 *  handoff's id. A file that says no time holds it (only the control plane writes there); no file,
 *  or a time past, does not. */
function held(t, file = HOLD_FILE) {
  let v;
  try { v = fs.readFileSync(file, 'utf8'); } catch { return false; }
  const until = Number(v.trim().split(/\s+/)[0]);
  return !Number.isFinite(until) || t < until;
}

/** Runs fn once no other widget of the browser is driving the mouse. */
function exclusive(b, fn) {
  const run = b.mouse.then(fn, fn);
  b.mouse = run.then(() => {}, () => {});
  return run;
}

// Run in the isolated world, around one try: start watching for keys and presses, in the main frame
// and every same-site frame under it (another site's frame refuses the listener and is skipped);
// was there any, or is the focus in a same-site document the watch never saw (a frame that loaded
// or appeared since: keys go to the focused document, and there they went unseen); stop. FOCUS_ELSEWHERE: the focus is in another site's frame (not the widget's),
// whose keys cannot be watched. REFOCUS puts the focus back where it was.
const WATCHED = JSON.stringify(['keydown', 'beforeinput', 'input', 'pointerdown', 'mousedown']);
const WATCH_KEYS = `(() => { window.__ptKey = false; window.__ptOn = (e) => { if (e.isTrusted) window.__ptKey = true; }; window.__ptWins = []; window.__ptDocs = [];
  const add = (w) => { try { for (const t of ${WATCHED}) w.addEventListener(t, window.__ptOn, true); window.__ptWins.push(w); window.__ptDocs.push(w.document); for (let i = 0; i < w.frames.length; i++) add(w.frames[i]); } catch {} };
  add(window); })()`;
const KEYED = `(() => { if (window.__ptKey === true) return true; const docs = window.__ptDocs || []; let d = document;
  for (let i = 0; i < 16; i++) { if (!docs.includes(d)) return true; const a = d.activeElement;
    if (!a || (a.tagName !== 'IFRAME' && a.tagName !== 'FRAME')) return false; let n = null; try { n = a.contentDocument; } catch {} if (!n) return false; d = n; }
  return false; })()`;
const UNWATCH_KEYS = `(() => { for (const w of window.__ptWins || []) { try { for (const t of ${WATCHED}) w.removeEventListener(t, window.__ptOn, true); } catch {} }
  delete window.__ptOn; delete window.__ptKey; delete window.__ptWins; delete window.__ptDocs; })()`;
const FOCUS_ELSEWHERE = `(() => { let d = document;
  for (let i = 0; i < 16; i++) { const a = d.activeElement; if (!a || (a.tagName !== 'IFRAME' && a.tagName !== 'FRAME')) return false;
    let n = null; try { n = a.contentDocument; } catch {} if (!n) return !String(a.src || '').startsWith('https://challenges.cloudflare.com/'); d = n; }
  return false; })()`;
const REFOCUS = 'function () { if (this !== document.body && this.isConnected && document.activeElement !== this) this.focus({ preventScroll: true }); }';

/** A human pointer path from a to b: a quadratic curve bowed to one side, eased in and out,
 *  with a little tremor on the way (x and y drawn apart) and none at the end; its duration grows
 *  with the distance and shrinks with the target's size (Fitts). Whole pixels, as a mouse reports
 *  them, and no step that does not move (its time goes to the rest before the next). Each step:
 *  { x, y, dt } in CSS px and ms. */
function path(a, b, size, rnd = Math.random) {
  const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const ms = 220 + 110 * Math.log2(1 + d / Math.max(8, size)) + rnd() * 180;
  const n = Math.max(10, Math.min(60, Math.round(ms / 16)));
  const bow = (rnd() - 0.5) * 0.5 * Math.min(d, 400);
  const c = { x: (a.x + b.x) / 2 - ((b.y - a.y) / d) * bow, y: (a.y + b.y) / 2 + ((b.x - a.x) / d) * bow };
  const out = [];
  let px = Math.round(a.x), py = Math.round(a.y);
  for (let i = 1; i <= n; i++) {
    const s = i / n, t = s < 0.5 ? 2 * s * s : 1 - (2 - 2 * s) ** 2 / 2;
    const jx = i < n ? (rnd() - 0.5) * 1.4 : 0, jy = i < n ? (rnd() - 0.5) * 1.4 : 0;
    const x = Math.round((1 - t) ** 2 * a.x + 2 * (1 - t) * t * c.x + t * t * b.x + jx);
    const y = Math.round((1 - t) ** 2 * a.y + 2 * (1 - t) * t * c.y + t * t * b.y + jy);
    if (x === px && y === py) { if (out.length) out[out.length - 1].dt += ms / n; continue; }
    out.push({ x, y, dt: ms / n });
    px = x; py = y;
  }
  return out;
}

/** Where the pointer of each page is (its session), so the next move starts where the last ended. */
const pointer = new Map();

/**
 * Watches one frame (the proxy offers it every out-of-process frame) until its Turnstile passes
 * or it gives up. `send(method, params, sessionId)` answers a command's result or null; `page` is
 * the session the frame was attached through, `frame` the frame's own session, `target` its
 * targetInfo. Only a frame of a page's own document is clicked: the moves go to the page, in its
 * viewport, and a frame inside another site's frame has no box there; the press and the release
 * go to `frame`. A handoff's HOLD_FILE (`holdFile`) holds it. `browser` is what the
 * browser's widgets share (tests pass their own); `timer(ms)` waits real time for the command and
 * try deadlines, whatever `sleep` does.
 */
function watch({ send: raw, page, frame, target, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, rnd = Math.random,
  browser = BROWSER, cmdMs = CMD_MS, tryMs = TRY_MS, timer = (ms) => new Promise((r) => setTimeout(r, ms).unref()), holdFile = HOLD_FILE }) {
  const targetId = target.targetId;
  let t0 = now(), clicks = 0, last = -Infinity, seen = false, world = 0, site = '', typedAt = -Infinity;
  // Every command answers within cmdMs, or reads as no answer.
  const sendTimed = (method, params, session) => Promise.race([raw(method, params, session), timer(cmdMs).then(() => null)]);
  const send = sendTimed;
  // This watcher's share of the frame's navigation count; the entry goes when its last watcher ends.
  let nav = null;
  const unshare = () => { if (nav && --nav.refs === 0 && navs.get(targetId) === nav) navs.delete(targetId); nav = null; };
  // How each challenge frame ended goes to the guest log (no other frame does).
  return run().then((r) => { unshare(); if (seen) log(`a Turnstile frame ${r.why} after ${r.clicks} click(s)`); return r; },
    (e) => { unshare(); throw e; });
  async function run() {
    // The session it came through is a page's when its frame tree's root has no parent.
    const tree = await send('Page.getFrameTree', {}, page);
    if (!tree || tree.frameTree.frame.parentId) return { clicks, why: 'not in a page' };
    site = siteOf(tree.frameTree.frame.url);
    while (now() - t0 < MS_TOTAL) {
      await sleep(TICK_MS);
      // A frame is attached before its first navigation commits: its URL is empty until then.
      const info = await send('Target.getTargetInfo', { targetId });
      const url = info && info.targetInfo ? info.targetInfo.url : null;
      if (url === null) return { clicks, why: 'gone' };
      if (!url || url === 'about:blank') { if (now() - t0 > URL_WAIT_MS) return { clicks, why: 'not a challenge frame' }; continue; }
      if (!FRAME.test(url)) return { clicks, why: seen ? 'gone' : 'not a challenge frame' };
      if (!seen) {
        nav = navs.get(targetId) || { count: 0, foreign: 0, refs: 0 };
        nav.refs++;
        navs.set(targetId, nav);
        t0 = now();
        world = ((await send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'pt-captcha' }, page)) || {}).executionContextId || 0;
      }
      seen = true;
      if (now() - t0 < AUTO_MS || now() - last < MS_BETWEEN) continue;
      // Navigations of the frame from here on call the try off (attempt).
      const nav0 = nav.count;
      const doc = await send('DOM.getDocument', { depth: -1, pierce: true }, frame);
      if (!doc) return { clicks, why: 'gone' };
      const w = readWidget(doc.root);
      if (!w.checkbox) await send('DOM.disable', {}, frame);
      if (/\bsuccess\b/i.test(w.text) && !w.checkbox) return { clicks, why: 'passed' };
      if (!w.checkbox) continue;
      if (clicks >= MAX_CLICKS) return { clicks, why: 'gave up' };
      // A tab in the background gets no input: not tried, not waited on.
      const vis = world && ((await send('Runtime.evaluate', { expression: 'document.visibilityState', contextId: world, returnByValue: true }, page)) || {}).result;
      if (world && (!vis || vis.value !== 'visible')) { await send('DOM.disable', {}, frame); continue; }
      // A person has the browser (a handoff): no try while that lasts.
      if (held(now(), holdFile)) { await send('DOM.disable', {}, frame); continue; }
      const ctl = { dead: false, pressed: false, released: false, at: null, slot: null, nav0, burn: false };
      const r = await exclusive(browser, () => Promise.race([attempt(w.checkbox.backendNodeId, ctl), timer(tryMs).then(() => {
        ctl.dead = true;
        // Its slot goes back at once when it never pressed.
        if (!ctl.pressed && ctl.slot) { release(browser, ctl.slot); ctl.slot = null; }
        // Pressed and not released: the release goes to the widget's frame, unawaited, so it is not left with the button down,
        // unless the frame has navigated since the checkbox was read.
        if (ctl.pressed && !ctl.released && ctl.at && nav.count === ctl.nav0) raw('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ctl.at.x, y: ctl.at.y, button: 'left', buttons: 0, clickCount: 1 }, frame);
        if (world) raw('Runtime.evaluate', { expression: UNWATCH_KEYS, contextId: world }, page);
        return 'stuck';
      })]));
      await send('DOM.disable', {}, frame);
      await send('DOM.disable', {}, page);
      if (r === 'stuck') { log('a try on the challenge checkbox got no answer in time: the widget is left alone'); return { clicks, why: 'stuck' }; }
      if (r === 'typing') typedAt = now();
      // Sent off Cloudflare: no more tries (the site's hour is used up). Its own navigation within the platform: that try only.
      if (r === 'navigated' && ctl.burn) { log('the challenge frame was sent elsewhere during a try: no press or release there, and no more tries'); return { clicks, why: 'navigated' }; }
      if (r === 'clicked' || r === 'covered during the press') { clicks++; last = now(); log(`clicked the challenge checkbox (${clicks})`); }
      if (r === 'covered' || r === 'covered during the press') { log(`the challenge checkbox is ${r}: no more tries`); return { clicks, why: 'covered' }; }
    }
    return { clicks, why: 'timed out' };
  }

  /** One try, while no other widget drives the mouse: 'clicked', 'covered', 'covered during the press', or why it did not press.
   *  Once `ctl.dead` (the try's deadline passed and the mouse went to another widget), it sends nothing more. */
  async function attempt(checkbox, ctl) {
    // A handoff that started while this try waited for the mouse.
    if (held(now(), holdFile)) return 'held';
    const slot = ctl.slot = reserve(browser, now(), site);
    if (slot === null) return 'capped';
    let pressed = false;
    const send = (method, params, session) => (ctl.dead ? Promise.resolve(null) : sendTimed(method, params, session));
    // Whether the frame is still the widget's: no navigation of it since the checkbox was read, and its URL, read now,
    // still Cloudflare's challenge platform. One that went elsewhere marks the site's budget to be used up (ctl.burn).
    const moved = () => { if (nav.count === ctl.nav0) return false; if (nav.foreign > ctl.nav0) ctl.burn = true; return true; };
    const navigated = async () => {
      if (moved()) return true;
      const info = await send('Target.getTargetInfo', { targetId });
      const url = info && info.targetInfo ? info.targetInfo.url : null;
      if (url && !FRAME.test(url)) { ctl.burn = true; return true; }
      // A navigation passed on while the URL was read counts too.
      return !url || moved();
    };
    const ev = async (expression, byValue = true) => world ? ((await send('Runtime.evaluate', { expression, contextId: world, returnByValue: byValue }, page)) || {}).result : undefined;
    try {
      const owner = await send('DOM.getFrameOwner', { frameId: targetId }, page);
      if (!owner) return 'no frame owner';
      await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId }, page);
      const fb = boxOf((await send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, page) || {}).model, 'content');
      const cb = boxOf((await send('DOM.getBoxModel', { backendNodeId: checkbox }, frame) || {}).model);
      if (!fb || !cb || cb.w < 4) return 'no box';
      // One whole pixel, the point of the hit test, the press and the release alike.
      const to = { x: Math.round(fb.x + cb.x + cb.w * (0.3 + rnd() * 0.4)), y: Math.round(fb.y + cb.y + cb.h * (0.3 + rnd() * 0.4)) };
      // The hit test is in document coordinates: the point plus the scroll offset read just before it. Its answer and the offset.
      const hitTest = async () => {
        const v = ((await send('Page.getLayoutMetrics', {}, page)) || {}).cssLayoutViewport;
        if (!v) return { ok: false, at: '' };
        const hit = await send('DOM.getNodeForLocation', { x: Math.round(to.x + v.pageX), y: Math.round(to.y + v.pageY), includeUserAgentShadowDOM: true, ignorePointerEventsNone: false }, page);
        return { ok: !!hit && hit.backendNodeId === owner.backendNodeId, at: `${v.pageX},${v.pageY}` };
      };
      // Someone typing into the page: a key during a short look, or during the approach, calls it off.
      await ev(WATCH_KEYS);
      await sleep(LOOK_MS);
      if ((await ev(KEYED) || {}).value === true) return 'typing';
      if ((await ev(FOCUS_ELSEWHERE) || {}).value === true) return 'focus in another frame';
      const vp = ((await send('Page.getLayoutMetrics', {}, page)) || {}).cssVisualViewport || { clientWidth: 1280, clientHeight: 720 };
      const from = pointer.get(page) || { x: Math.round(Math.min(vp.clientWidth - 5, to.x + 120 + rnd() * 400)), y: Math.round(Math.min(vp.clientHeight - 5, to.y + 60 + rnd() * 250)) };
      const focused = await ev('document.activeElement', false);
      const mouse = (type, p, extra) => send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...extra }, page);
      for (const s of path(from, to, cb.w, rnd)) {
        // A handoff that starts during the approach stops it where it is.
        if (held(now(), holdFile)) return 'held';
        await mouse('mouseMoved', s, { button: 'none', buttons: 0 });
        // Where the pointer is now, so an approach stopped here is where the next one starts.
        pointer.set(page, { x: s.x, y: s.y });
        await sleep(s.dt);
      }
      pointer.set(page, to);
      await sleep(90 + rnd() * 220);
      if ((await ev(KEYED) || {}).value === true) return 'typing';
      if (ctl.dead) return 'stuck';
      const first = await hitTest();
      if (!first.ok) return 'covered';
      await sleep(FRAME_MS);
      const second = await hitTest();
      // Covered, or scrolled between the two tests (the point the press goes to moved under the page).
      if (!second.ok || second.at !== first.at) return 'covered';
      if (ctl.dead) return 'stuck';
      if (held(now(), holdFile)) return 'held';
      if (await navigated()) return 'navigated';
      // On the widget's own frame, at the point in the frame: no frame the page draws over it, even
      // only while frames are drawn, can take the press, as one routed from the page could.
      const local = { x: to.x - fb.x, y: to.y - fb.y };
      const press = (type, extra) => send('Input.dispatchMouseEvent', { type, x: local.x, y: local.y, ...extra }, frame);
      ctl.at = local;
      await press('mousePressed', { button: 'left', buttons: 1, clickCount: 1, force: PRESS_FORCE });
      pressed = ctl.pressed = true;
      // The slot counts from the press, not the reservation before the approach: the caps hold for presses.
      slot.t = now(); save(browser);
      await sleep(60 + rnd() * 70);
      // Covered after the press: the release still goes (the pressed frame holds the mouse, so
      // nothing else gets it), and that is the last try on this widget.
      const still = (await hitTest()).ok;
      // The release only to the widget: a frame sent elsewhere since gets nothing more.
      if (await navigated()) return 'navigated';
      await press('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 });
      ctl.released = true;
      if (focused && focused.objectId) {
        // Only for a client that was typing: a person's click leaves the focus in the widget.
        if (now() - typedAt < REFOCUS_MS) await send('Runtime.callFunctionOn', { objectId: focused.objectId, functionDeclaration: REFOCUS }, page);
        await send('Runtime.releaseObject', { objectId: focused.objectId }, page);
      }
      return still ? 'clicked' : 'covered during the press';
    } finally {
      if (!ctl.dead) await ev(UNWATCH_KEYS);
      // A frame sent elsewhere keeps the slot and uses up the site's hour; otherwise an unpressed slot goes back.
      if (ctl.burn) burnSite(browser, now(), site);
      else if (!pressed && ctl.slot) { release(browser, slot); ctl.slot = null; }
    }
  }
}

module.exports = { watch, event, path, readWidget, browserState, held, FRAME, WATCH_KEYS, KEYED, UNWATCH_KEYS, FOCUS_ELSEWHERE, PRESS_FORCE };
