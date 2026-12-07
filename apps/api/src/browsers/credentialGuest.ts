// The in-guest half of browser credentials (credentials.ts): a one-shot Node script run as root
// inside the browser's sandbox (execInvm) that signs in to a site with one credential, on
// Chromium's own DevTools endpoint (127.0.0.1:9222), never through the CDP proxy clients use.
//
//   node -e <script> <payload-file>
//
// The payload is a root-owned 0600 file in the launch directory (an exec's argv is readable by
// every guest user), read and deleted before anything else: {v, origins, url, username,
// password, totp}, where `totp` is the codes of the 30-second windows around now, computed by
// the control plane. The TOTP secret never enters the guest; a code is chosen from the windows
// at the moment it is typed. Prints one JSON line, {"ok":true,"status":...} or
// {"ok":false,"code":...,"error":...}. Nothing it prints carries a username, a password or a
// code.
//
// Where the password is typed: a page no CDP client can see. The script makes a browser context
// of its own (Target.createBrowserContext: its own cookie jar, storage and service workers, so
// nothing a client planted in the default context reaches the login) and names it in the private
// directory (PRIVATE_DIR) before it opens a tab there. The restricted CDP filter
// (guest/cdp-filter.cjs) reads that directory: a client never hears of a target in a named
// context, is never left attached to one (an auto-attach is released and detached on its
// behalf), cannot name one in a command, and may not intercept requests browser-wide
// (Fetch.enable on the browser target), which is the one way a client could reach into another
// context's requests. So the script refuses to run unless the browser's CDP is restricted by a
// filter that does this (RESTRICTED_MARK in the filter file): with full CDP, a client can attach
// to any target, read a filled field or the request that sends it. Before it types anything it
// proves the hiding: a client of the proxy (127.0.0.1, the port agents reach) must not list the tab
// or the context, nor attach to the tab (proveHidden; login_not_hidden otherwise).
//
// What it types, and where:
//   - only into a frame whose document is on one of the credential's origins, exactly (scheme,
//     host, port), over https with a secure connection (the main document's response
//     securityState), and for a frame below the top, only a same-origin frame whose every ancestor
//     is on that same origin: never a cross-origin iframe, never a lookalike, a subdomain, http,
//     or a page a redirect took elsewhere;
//   - by focusing the field (from an isolated world of its own, which page script cannot see or
//     patch) and sending trusted input (Input.insertText, or one key at a time for a code), and
//     only after the field is seen to hold the focus; afterwards the field must still hold it
//     with the right length, or the login stops.
// Steps: up to MAX_STEPS forms in a row (username then password then a code, in any of the
// usual shapes), each submitted with Enter and, when that changes nothing, a click on the
// form's submit button. After the login the context's cookies are copied into the default
// context, so every tab of the browser is signed in; then the context is disposed with its
// tab, and its name removed.
//
// The context starts empty: no cookie of the browser's own (which a client may set) reaches the
// login, so nothing a client planted can steer where the login lands. While it runs, every
// response in the tab (every frame, worker and resource type) must come over a secure https
// connection, or nothing more is typed ("insecure", checked again right before each value and
// each submit): a script that a network path served despite a certificate error could read the
// fields. Requests to origins the credential does not name are refused when they are not GET or
// HEAD, or when their URL, headers or body carry a value typed so far (raw or URL-encoded). That
// covers the requests Chromium's request interception sees: not WebSocket handshakes, not a value
// in another encoding (base64, or any a script picks), not DNS lookups. A page's own scripts,
// third-party ones it loads included, can still send what is typed there anywhere, as when a
// person types there. A window the login's page opens, or a shared worker it starts, is caught
// and closed as soon as it appears, before anything is typed: each is held from its start, and
// only this script lets it go (the CDP proxy's own session, the filter for a client, and another
// login running at the same time do not). On a loaded machine Chromium does not always hold one
// from its start, so its first requests can leave before it is caught, as a request of the page's
// own can (credentials.e2e, the quarantined window tests). Each value is typed at most once, in order
// (username, password, then a code right after the password); a code field must say it is one
// (autocomplete one-time-code or one-time-code wording; never a zip, postal, promo or coupon code). A form is
// typed into only when the submit Enter makes (the form's first submit button in tree order, shown
// or not, inside it or tied to it by form=) and the button a click would press both send to this
// origin, in this window.
//
// Statuses: logged_in (typed, and no login form is left), no_login_form (nothing to type: the
// browser is already signed in, or the page needs a click to show its form), login_failed (the
// same form came back after a submit), needs_code (a code is asked for and the credential has no
// TOTP secret), other_origin (the page is on an origin the credential does not name, before or
// after a step: never a success; nothing was typed there), insecure (the page or one of its responses is not secure https), unexpected_form
// (a form out of order: a second password form, a code with no password before it),
// cross_origin_form (the form posts to another origin or into another window), navigation_failed.

import { BROWSER_PORT } from './image';

/** The mark a filter file carries when it hides private contexts (guest/cdp-filter.cjs). */
export const RESTRICTED_MARK = 'pt-private-contexts-v1';
/** Where the script names its contexts for the filter (root's; readable by the proxy's user). */
export const PRIVATE_DIR = '/var/lib/pt-browser-launch/private-contexts';
/** The most forms one login goes through. */
export const MAX_STEPS = 5;
/** The script stops a login at this age (login_timeout), closing its tab as it always does, before the
 *  control plane's exec timeout kills it (credentials.ts LOGIN_TIMEOUT_MS): a killed script leaves the
 *  tab to Chromium's dispose with the page's script still on, free to send what was typed as it goes.
 *  Room below that for close (CLOSE_WAIT_MS three times) and the exit. */
export const LOGIN_DEADLINE_MS = 100_000;
/** The longest close() waits on the page's renderers at each step: a page that never yields answers nothing. */
export const CLOSE_WAIT_MS = 5_000;

export const CREDENTIAL_GUEST_SCRIPT = String.raw`
'use strict';
const fs = require('fs'), path = require('path');
const [payloadPath] = process.argv.slice(1);
const DEVTOOLS = Number(process.env.PT_CHROMIUM_PORT || 9222);
/** The CDP proxy clients connect to (image.ts BROWSER_PORT), for proveHidden. */
const PROXY_PORT = Number(process.env.PT_PROXY_PORT || ${BROWSER_PORT});
const FILTER_FILE = process.env.PT_CDP_FILTER_FILE || '/var/lib/pt-browser-launch/cdp-filter.cjs';
const PRIVATE_DIR = process.env.PT_CDP_PRIVATE_DIR || ${JSON.stringify(PRIVATE_DIR)};
const MARK = ${JSON.stringify(RESTRICTED_MARK)};
const MAX_STEPS = ${MAX_STEPS};
/** PT_LOGIN_DEADLINE_MS may only shorten it (tests). */
const DEADLINE_MS = Math.min(Number(process.env.PT_LOGIN_DEADLINE_MS) || Infinity, ${LOGIN_DEADLINE_MS}), CLOSE_WAIT_MS = ${CLOSE_WAIT_MS};
const STARTED = Date.now();
/** Set at the deadline (its Stop): the login's own work, left running while the tab closes, types,
 *  presses Enter and clicks nothing more. */
let stopped = null;
const going = () => { if (stopped) throw stopped; };
const CALL_MS = 20000, LOAD_MS = 20000, SETTLE_MS = 700, REACT_MS = 2500, AFTER_MS = 10000;
const WORLD = 'pt-credentials';

const out = (o) => { process.stdout.write(JSON.stringify(o) + '\n'); };
class Stop extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── the payload ──────────────────────────────────────────────────────────────
function readPayload() {
  let text = null;
  try { text = fs.readFileSync(payloadPath, 'utf8'); } catch {}
  try { fs.unlinkSync(payloadPath); } catch {}
  let p = null;
  try { p = JSON.parse(text); } catch {}
  text = null;
  if (!p || p.v !== 1 || !Array.isArray(p.origins) || !p.origins.length || typeof p.url !== 'string'
    || typeof p.username !== 'string' || typeof p.password !== 'string') throw new Stop('bad_payload', 'the login could not be read');
  return p;
}

/** The URL's origin when it is https, else null. */
const httpsOrigin = (u) => { try { const x = new URL(u); return x.protocol === 'https:' ? x.origin : null; } catch { return null; } };

// ── Chromium ────────────────────────────────────────────────────────────────
async function connect() {
  let version;
  try { version = await (await fetch('http://127.0.0.1:' + DEVTOOLS + '/json/version')).json(); }
  catch { throw new Stop('browser_not_ready', 'Chromium is not answering on its DevTools endpoint'); }
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Stop('browser_not_ready', 'cannot open the DevTools connection')); });
  let seq = 0;
  const pending = new Map(), handlers = new Set();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id); clearTimeout(p.t);
      if (m.error) p.reject(new Error(p.method + ': ' + (m.error.message || 'failed'))); else p.resolve(m.result);
    } else for (const h of handlers) h(m);
  };
  ws.onclose = () => { for (const p of pending.values()) p.reject(new Error(p.method + ': the connection closed')); pending.clear(); };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    const t = setTimeout(() => { pending.delete(id); reject(new Error(method + ': no answer')); }, CALL_MS);
    pending.set(id, { resolve, reject, method, t });
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  });
  return { ws, send, handlers };
}

/** Only with a restricted filter that hides this script's contexts (see the file's header). */
function restrictedReady() {
  try { return fs.readFileSync(FILTER_FILE, 'utf8').includes(MARK); } catch { return false; }
}

// The CDP proxy runs as the browser's user, so the name must be readable by it whatever umask
// this process inherited (an exec's 077 made the directory root's only, and the filter, unable to
// read it, treated the context as a client's: found on Dev). Modes are set explicitly.
function nameContext(ctx) {
  if (!/^[0-9A-Fa-f]{16,64}$/.test(ctx)) throw new Stop('browser_error', 'Chromium named an unexpected browser context');
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o755 });
  fs.chmodSync(PRIVATE_DIR, 0o755);
  const file = path.join(PRIVATE_DIR, ctx);
  fs.writeFileSync(file, '', { mode: 0o644 });
  fs.chmodSync(file, 0o644);
}

/** The filter hides a context from the moment it is named; for the few milliseconds before, a
 *  client could have seen its id (Target.getBrowserContexts) and used it. Anything done with it
 *  then, a target opened in it or a cookie set in it, is found here (once after naming, and again
 *  before the first page loads, after anything sent before naming has landed) and the login stops. */
async function untouched(cdp, ctx, ours) {
  const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{}] });
  // What a client could have opened is a page and what runs in one (frames, workers). Chromium's own
  // targets are not that: a page's "tab" wrapper, browser UI, and the worker its component
  // extensions start in every context with a page (chrome-extension://, which no client can load).
  const foreign = (t) => t.browserContextId === ctx && t.targetId !== ours
    && /^(page|iframe|worker|shared_worker|service_worker)$/.test(t.type) && !/^chrome(-extension|-untrusted)?:\/\//.test(t.url);
  const other = targetInfos.find(foreign);
  if (other) throw new Stop('login_not_hidden', 'a ' + other.type + ' target was opened in the login\'s context before it was hidden; nothing was typed');
  const { cookies } = await cdp.send('Storage.getCookies', { browserContextId: ctx });
  if (cookies.length) throw new Stop('login_not_hidden', 'cookies were set in the login\'s context before it was hidden; nothing was typed');
}

/** Before anything is typed: a client of the CDP proxy, as an agent connects, must not see the
 *  login's tab or context. A proof of the filter actually running, not of a file on disk: an old
 *  filter still loaded, a name it cannot read, or a proxy that is not restricted all stop here. */
async function proveHidden(targetId, ctx) {
  let ws;
  const fail = (why) => new Stop('login_not_hidden', 'the login could not be hidden from CDP clients (' + why + '); nothing was typed');
  try {
    ws = new WebSocket('ws://127.0.0.1:' + PROXY_PORT + '/');
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('no connection')); setTimeout(() => reject(new Error('no answer')), CALL_MS); });
  } catch (e) { throw fail('the CDP proxy did not take a client: ' + e.message); }
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const ask = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.delete(id)) resolve({ error: { message: 'no answer' } }); }, CALL_MS);
  });
  try {
    const targets = await ask('Target.getTargets');
    const contexts = await ask('Target.getBrowserContexts');
    const attach = await ask('Target.attachToTarget', { targetId, flatten: true });
    if (!targets.result || !contexts.result) throw fail('the proxy answered no target list');
    if (targets.result.targetInfos.some((t) => t.targetId === targetId || t.browserContextId === ctx)) throw fail('a client sees its tab');
    if ((contexts.result.browserContextIds || []).includes(ctx)) throw fail('a client sees its context');
    if (!attach.error) throw fail('a client could attach to its tab');
  } finally { try { ws.close(); } catch {} }
}

// ── cookies ─────────────────────────────────────────────────────────────────
function cookieParam(c) {
  const p = { name: c.name, value: c.value, domain: c.domain, path: c.path || '/', secure: !!c.secure, httpOnly: !!c.httpOnly };
  if (c.sameSite) p.sameSite = c.sameSite;
  if (!c.session && typeof c.expires === 'number' && c.expires > 0) p.expires = c.expires;
  if (c.priority) p.priority = c.priority;
  if (c.sourceScheme) p.sourceScheme = c.sourceScheme;
  if (typeof c.sourcePort === 'number') p.sourcePort = c.sourcePort;
  if (c.partitionKey && typeof c.partitionKey === 'object') p.partitionKey = c.partitionKey;
  return p;
}
/** Every cookie the login left goes into the default context. */
async function copyCookies(cdp, ctx) {
  const { cookies } = await cdp.send('Storage.getCookies', { browserContextId: ctx });
  const all = cookies.filter((c) => !c.partitionKeyOpaque).map(cookieParam);
  if (all.length) await cdp.send('Storage.setCookies', { cookies: all });
  return all.length;
}

// ── what leaves the tab ─────────────────────────────────────────────────────
/** A request's URL, headers (a Referer) and body, as sent and URL-decoded (once and twice), carry
 *  one of the values typed so far. Case-insensitive; a value's UTF-8 bytes read as Latin-1 too
 *  (what a lenient decode of a percent-encoded value gives). Only requests Fetch pauses are seen:
 *  a WebSocket handshake, a value in another encoding (base64) or a DNS lookup is not. */
function decodeOnce(t) {
  const plus = t.replace(/\+/g, ' ');
  try { return decodeURIComponent(plus); } catch { return plus.replace(/%([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))); }
}
function carries(r, values) {
  if (!values.length) return false;
  const raw = [r.url || '', ...Object.values(r.headers || {}), r.postData || ''].join('\n');
  const once = decodeOnce(raw);
  const hay = [raw, once, decodeOnce(once)].map((x) => x.toLowerCase());
  return values.some((v) => [v, Buffer.from(v, 'utf8').toString('latin1')].some((n) => hay.some((h) => h.includes(n.toLowerCase()))));
}

/** A context another login named private: a second credential's, on this browser at the same time
 *  (the lock is per credential). Its windows and shared workers are that login's to let go. */
function otherLogin(ctx, c) {
  return c !== ctx && typeof c === 'string' && /^[0-9A-Fa-f]{16,64}$/.test(c) && fs.existsSync(path.join(PRIVATE_DIR, c));
}

/** The login never needs a second window, nor a shared worker: one its page opens (window.open, a
 *  form or link with a target) or starts is caught paused before it starts (browser-wide
 *  auto-attach, waiting for the debugger). A window has every request refused, and is closed. A
 *  shared worker is closed before it runs (Fetch does not see a shared worker's requests).
 *  Another login's (otherLogin) is detached without being released: Chromium runs a window on the
 *  first release of any session holding it, and a shared worker on a release sent as it is
 *  attached, as below. Every other new page or shared worker, the agent's in its own context, is
 *  released at once and left alone (a target whose only holder detaches stays held). Set once the
 *  login's tab exists, so the tab is not taken for one. */
async function closeNewWindows(cdp, ctx, ours, state) {
  const caught = new Set();
  cdp.handlers.add((m) => {
    if (m.method === 'Fetch.requestPaused' && caught.has(m.sessionId)) {
      cdp.send('Fetch.failRequest', { requestId: m.params.requestId, errorReason: 'BlockedByClient' }, m.sessionId).catch(() => {});
      return;
    }
    if (m.method !== 'Target.attachedToTarget' || m.sessionId) return;
    const t = m.params.targetInfo, ps = m.params.sessionId;
    if (t.browserContextId === ctx && t.targetId !== ours) {
      if (t.type === 'shared_worker') { cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {}); return; }
      caught.add(ps); state.windows++;
      cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, ps).catch(() => {})
        .then(() => cdp.send('Runtime.runIfWaitingForDebugger', {}, ps).catch(() => {}))
        .then(() => cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {}));
      return;
    }
    if (((t.type === 'page' && t.openerId) || t.type === 'shared_worker') && otherLogin(ctx, t.browserContextId)) {
      cdp.send('Target.detachFromTarget', { sessionId: ps }).catch(() => {});
      return;
    }
    cdp.send('Runtime.runIfWaitingForDebugger', {}, ps).catch(() => {})
      .then(() => cdp.send('Target.detachFromTarget', { sessionId: ps }).catch(() => {}));
  });
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }, { type: 'shared_worker' }] });
}

// ── the tab ─────────────────────────────────────────────────────────────────
async function openTab(cdp, ctx, origins) {
  // A plain page, not a hidden target (hidden: true makes a target of type "other", which the CDP
  // proxy's fingerprint session leaves alone: the site would see a different machine). Minimized
  // where Chromium has windows (headful), so a view of the display does not show it.
  let t;
  try { t = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx, background: true, windowState: 'minimized' }); }
  catch { t = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: ctx, background: true }); }
  const targetId = t.targetId;
  const { sessionId: s } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  // The main frame's document as committed: whether its response came over a secure https
  // connection (by the loader that fetched it); the page as Chromium judges it (visible security
  // state); whether ANY response in the tab, of any frame, worker or resource type, came over
  // anything but a secure https connection ("tainted": a script served by a network path that
  // certificate checks did not stop could read the fields); and counters a submit's answer is read
  // from. Requests other than GET and HEAD to an origin the credential does not name are refused
  // (Fetch, on the tab and every target under it), so nothing typed is posted elsewhere.
  const state = { secure: false, visible: 'unknown', tainted: null, blocked: 0, navs: 0, loads: 0, posts: 0, loaded: null, values: [], windows: 0 };
  const secureLoads = new Map();
  const sessions = new Set([s]);
  const httpsOk = (u) => { try { const x = new URL(u); return x.protocol === 'https:'; } catch { return false; } };
  const webUrl = (u) => /^https?:/i.test(u);
  cdp.handlers.add((m) => {
    if (!sessions.has(m.sessionId)) return;
    const p = m.params || {};
    if (m.method === 'Network.responseReceived' && p.response) {
      if (webUrl(p.response.url) && !(p.response.securityState === 'secure' && httpsOk(p.response.url)) && !state.tainted) {
        state.tainted = (() => { try { return new URL(p.response.url).origin; } catch { return 'a response'; } })();
      }
      if (m.sessionId === s && p.type === 'Document' && p.frameId === targetId) {
        if (secureLoads.size > 64) secureLoads.clear();
        secureLoads.set(p.loaderId, p.response.securityState === 'secure' && httpsOk(p.response.url));
      }
    } else if (m.method === 'Fetch.requestPaused') {
      const r = p.request || {};
      let o = null; try { o = new URL(r.url).origin; } catch {}
      if (!origins.includes(o) && ((r.method !== 'GET' && r.method !== 'HEAD') || carries(r, state.values))) {
        state.blocked++;
        cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }, m.sessionId).catch(() => {});
      } else cdp.send('Fetch.continueRequest', { requestId: p.requestId }, m.sessionId).catch(() => {});
    } else if (m.method === 'Target.attachedToTarget' && p.sessionId) {
      // An out-of-process frame or a worker of the tab: watched and held to the same rule.
      sessions.add(p.sessionId);
      const q = (method, params) => cdp.send(method, params || {}, p.sessionId).catch(() => {});
      Promise.all([q('Network.enable'), q('Network.setBypassServiceWorker', { bypass: true }),
        q('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }),
        q('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })])
        .then(() => q('Runtime.runIfWaitingForDebugger'));
    } else if (m.sessionId !== s) return;
    else if (m.method === 'Security.visibleSecurityStateChanged' && p.visibleSecurityState) state.visible = p.visibleSecurityState.securityState;
    else if (m.method === 'Page.frameNavigated' && p.frame && !p.frame.parentId) {
      state.secure = secureLoads.get(p.frame.loaderId) === true; state.navs++;
    } else if (m.method === 'Network.requestWillBeSent' && p.request && p.request.method !== 'GET') state.posts++;
    else if (m.method === 'Page.loadEventFired') { state.loads++; if (state.loaded) state.loaded(); }
  });
  await cdp.send('Page.enable', {}, s);
  await cdp.send('Network.enable', {}, s);
  await cdp.send('Security.enable', {}, s);
  // No service worker answers for the network: every response's security state is the network's.
  await cdp.send('Network.setBypassServiceWorker', { bypass: true }, s);
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, s);
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, s);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, s);
  await closeNewWindows(cdp, ctx, targetId, state);
  const call = (method, params) => cdp.send(method, params || {}, s);
  return {
    targetId, s, state, call,
    async navigate(url) {
      const done = new Promise((r) => { state.loaded = r; setTimeout(r, LOAD_MS); });
      const nav = await call('Page.navigate', { url });
      if (nav.errorText) { state.loaded = null; throw new Stop('navigation_failed', 'the login page did not load (' + nav.errorText + ')'); }
      await done; state.loaded = null;
      await sleep(SETTLE_MS);
    },
    // The page runs no more script before it is closed, in none of its frames (sessions: the tab's and
    // each out-of-process frame's, another renderer the page can hand a value by postMessage): what it
    // would send as it goes (a timer's tick, a pagehide or unload handler's keepalive request) leaves
    // once the tab's requests are no longer refused, and a request paused as a session ends goes on.
    // Then each frame stops loading: loads its document queued that the browser has not been sent are
    // dropped (a page that floods images had 2-48 with the values out after the close without it, 0
    // with it). Not a navigation to about:blank: that dropped them too, but unloaded a frame of another
    // site in its own renderer, which then sent what it held. A round trip to each session's Fetch
    // after that answers whatever was paused before (Fetch.enable again, as set: the browser answers
    // it, where a renderer call waits out a pending navigation). A page that never yields answers
    // nothing and runs nothing more: each step waits at most CLOSE_WAIT_MS.
    async close() {
      const all = (method, params) => Promise.race([Promise.all([...sessions].map((x) => cdp.send(method, params, x).catch(() => {}))), sleep(CLOSE_WAIT_MS)]);
      await all('Emulation.setScriptExecutionDisabled', { value: true });
      await all('Page.stopLoading', {});
      await sleep(50);
      await all('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    },
  };
}

// ── finding the form ────────────────────────────────────────────────────────
// Page functions: never run here, their source is sent to Chromium. DETECT runs in the script's
// isolated world of one frame: it finds the visible login fields, keeps them on that world's own
// global (page script sees neither the world nor its global) and answers what it found.
function detectForm() {
  const deep = (root, sel, acc = []) => { for (const el of root.querySelectorAll(sel)) acc.push(el);
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) deep(el.shadowRoot, sel, acc); return acc; };
  const shown = (el) => { if (!el.isConnected || el.disabled || el.readOnly) return false; const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false; const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05; };
  const words = (el) => [el.name, el.id, el.getAttribute('aria-label'), el.placeholder, el.getAttribute('autocomplete'),
    el.labels ? [...el.labels].map((l) => l.textContent).join(' ') : ''].filter(Boolean).join(' ').toLowerCase();
  const inputs = deep(document, 'input').filter(shown);
  const textual = (i) => /^(text|email|tel|number|)$/.test(i.type);
  const ac = (i) => (i.getAttribute('autocomplete') || '').toLowerCase();
  const pass = inputs.filter((i) => i.type === 'password' && !/new-password/.test(ac(i)));
  // A code field says so: autocomplete one-time-code, or explicit one-time-code wording. A bare
  // "code" is not enough (a zip, postal, promo, coupon or invite code is not one), and any of
  // those words rules a field out whatever else it says.
  const notCode = /(zip|postal|post ?code|postcode|promo|coupon|discount|voucher|gift|referral|invit|country|area|phone|tax|vat|iban|swift|sort ?code|cvc|cvv|card)/;
  const isCode = (i) => textual(i) && !notCode.test(words(i)) && (/one-time-code/.test(ac(i))
    || /(^|[^a-z])(otp|totp|2fa|two[- ]?factor|mfa|one[- ]?time (pass)?code|one[- ]?time password|verification code|authenticator|authentication code|security code|passcode)([^a-z]|$)/.test(words(i)));
  const isUser = (i) => textual(i) && (/username|email/.test(ac(i)) || i.type === 'email' || /(user|e-?mail|login|account|identifier)/.test(words(i)));
  const g = globalThis.__ptLogin = {};
  const formOf = (el) => el.form || el.closest('form');
  const before = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  const isSubmit = (b) => (b.tagName === 'BUTTON' && b.type === 'submit') || (b.tagName === 'INPUT' && (b.type === 'submit' || b.type === 'image'));
  // The button Enter submits a form with, as the browser picks it: the first submit button in tree
  // order whose form is this one, shown or not, inside the form or tied to it from outside (form=).
  // form.elements leaves out image buttons, so those are looked up beside it.
  const defaultButton = (f) => {
    if (!f) return null;
    const owned = [...f.elements].filter(isSubmit);
    for (const i of f.getRootNode().querySelectorAll('input[type=image]')) if (i.form === f) owned.push(i);
    owned.sort((a, b) => (before(a, b) ? -1 : 1));
    return owned[0] || null;
  };
  const submitOf = (el) => {
    const f = formOf(el);
    const d = defaultButton(el.form);
    if (d && shown(d)) return d;
    const buttons = deep(f || el.getRootNode(), 'button, input[type=submit], input[type=image], [role=button]').filter(shown);
    return buttons.find(isSubmit)
      || buttons.find((b) => /^(log ?in|sign ?in|continue|next|submit|verify|confirm|ok)$/i.test((b.textContent || b.value || '').trim()));
  };
  // Where a submit of form f by button b goes: another origin (the button's formaction, else the
  // form's action), or another window (the button's formtarget, else the form's target, else the
  // document's <base target>) is "elsewhere".
  const sendsElsewhere = (f, b) => {
    if (!f) return false;
    const base = f.ownerDocument.querySelector('base[target]');
    const target = (b && b.hasAttribute('formtarget') ? b.getAttribute('formtarget') : f.hasAttribute('target') ? f.getAttribute('target') : base ? base.getAttribute('target') : '') || '';
    if (!/^(_self)?$/i.test(target.trim())) return true;
    const action = b && b.hasAttribute('formaction') ? b.formAction : f.action;
    try { return new URL(action, location.href).origin !== location.origin; } catch (e) { return true; }
  };
  // A field whose form would send what is typed elsewhere is never typed into: by Enter (the
  // form's default button) or by a click on the button found for it.
  const elsewhere = (el, click) => sendsElsewhere(el.form, defaultButton(el.form))
    || !!(click && isSubmit(click) && click.form && sendsElsewhere(click.form, click));
  if (pass.length) {
    g.pass = pass[0];
    const f = formOf(g.pass);
    const users = inputs.filter((i) => i !== g.pass && isUser(i) && !isCode(i) && before(i, g.pass) && (!f || formOf(i) === f));
    g.user = users[users.length - 1] || null;
    g.submit = submitOf(g.pass) || null;
    return { kind: 'password', user: !!g.user, submit: !!g.submit, elsewhere: elsewhere(g.pass, g.submit) };
  }
  const codes = inputs.filter(isCode);
  if (codes.length) {
    g.code = codes[0];
    const boxes = inputs.filter((i) => textual(i) && i.maxLength === 1 && formOf(i) === formOf(g.code));
    g.split = boxes.length >= 4;
    if (g.split) g.code = boxes[0];
    g.submit = submitOf(g.code) || null;
    return { kind: 'code', split: g.split, submit: !!g.submit, elsewhere: elsewhere(g.code, g.submit) };
  }
  const users = inputs.filter((i) => isUser(i) && !isCode(i));
  if (users.length === 1) {
    g.user = users[0]; g.submit = submitOf(g.user) || null;
    return { kind: 'username', submit: !!g.submit, elsewhere: elsewhere(g.user, g.submit) };
  }
  return { kind: 'none' };
}
/** Focus an element, and every same-origin frame above it from the top down: true when it holds the focus. */
function focusField() {
  const chain = [];
  for (let w = this.ownerDocument.defaultView; w && w.frameElement; w = w.parent) chain.unshift(w.frameElement);
  for (const f of chain) f.focus();
  this.scrollIntoView({ block: 'center', inline: 'nearest' });
  this.focus();
  if (typeof this.select === 'function') { try { this.select(); } catch (e) { /* not selectable */ } }
  return this.ownerDocument.activeElement === this && this.ownerDocument.hasFocus();
}
/** Still focused, and (n >= 0) holding n characters. */
function holdsField(n) { return this.isConnected && this.ownerDocument.activeElement === this && (n < 0 || this.value.length === n); }
/** The element's center in the top frame's viewport. */
function centerOf() {
  const r = this.getBoundingClientRect();
  let x = r.left + r.width / 2, y = r.top + r.height / 2;
  for (let w = this.ownerDocument.defaultView; w && w.frameElement; w = w.parent) {
    const f = w.frameElement.getBoundingClientRect(); x += f.left + w.frameElement.clientLeft; y += f.top + w.frameElement.clientTop;
  }
  return r.width > 0 && r.height > 0 ? { x, y } : null;
}
const DETECT = '(' + detectForm.toString() + ')()';
const FOCUS = focusField.toString(), HOLDS = holdsField.toString(), CENTER = centerOf.toString();

/** The top document came over a secure connection, no response in the tab came over anything
 *  else, and Chromium shows the page as secure. */
const stillSecure = (tab) => tab.state.secure && !tab.state.tainted && tab.state.visible === 'secure';

/** The frames a credential may be typed into, top first: the top frame on one of its origins,
 *  over a secure connection, and below it only frames on that same origin all the way up. */
async function eligibleFrames(tab, origins) {
  const { frameTree } = await tab.call('Page.getFrameTree');
  const top = frameTree.frame;
  const origin = httpsOrigin(top.url);
  if (!origin || !origins.includes(origin) || (top.securityOrigin && top.securityOrigin !== origin)) return { origin, frames: [], why: 'other_origin' };
  if (!stillSecure(tab)) return { origin, frames: [], why: 'insecure' };
  const frames = [];
  const walk = (node) => {
    const f = node.frame;
    if (httpsOrigin(f.url) !== origin || (f.securityOrigin && f.securityOrigin !== origin)) return;
    frames.push(f.id);
    for (const c of node.childFrames || []) walk(c);
  };
  walk(frameTree);
  return { origin, frames, why: null };
}

async function worldOf(tab, frameId) {
  const { executionContextId } = await tab.call('Page.createIsolatedWorld', { frameId, worldName: WORLD, grantUniveralAccess: false });
  return executionContextId;
}
async function evaluate(tab, ctx, expression, byValue = true) {
  const r = await tab.call('Runtime.evaluate', { expression, contextId: ctx, returnByValue: byValue, silent: true });
  if (r.exceptionDetails) throw new Stop('browser_error', 'the page refused the login step');
  return byValue ? r.result.value : r.result.objectId;
}
async function callOn(tab, objectId, fn, args = []) {
  const r = await tab.call('Runtime.callFunctionOn', { objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, silent: true });
  if (r.exceptionDetails) throw new Stop('browser_error', 'the page refused the login step');
  return r.result.value;
}

/** What the page shows now: the first eligible frame with a login form, or why there is none. */
async function detect(tab, origins) {
  const e = await eligibleFrames(tab, origins);
  if (e.why) return { kind: e.why, origin: e.origin };
  for (const frameId of e.frames) {
    let ctx;
    try { ctx = await worldOf(tab, frameId); } catch { continue; }
    const found = await evaluate(tab, ctx, DETECT).catch(() => null);
    if (found && found.kind !== 'none') return { ...found, ctx, frameId, origin: e.origin };
  }
  return { kind: 'none', origin: e.origin };
}

// ── typing ──────────────────────────────────────────────────────────────────
const KEY = (type, ch) => ({ type, key: ch, text: type === 'keyDown' ? ch : undefined, unmodifiedText: type === 'keyDown' ? ch : undefined });
async function fill(tab, f, ref, value, keys) {
  // From here on, a request to another origin carrying it is refused (openTab).
  tab.state.values.push(value);
  const obj = await evaluate(tab, f.ctx, 'globalThis.__ptLogin.' + ref, false);
  if (!obj || !(await callOn(tab, obj, FOCUS))) throw new Stop('fill_failed', 'the ' + ref + ' field could not be focused');
  going();
  if (keys) for (const ch of value) { await tab.call('Input.dispatchKeyEvent', KEY('keyDown', ch)); await tab.call('Input.dispatchKeyEvent', KEY('keyUp', ch)); }
  else await tab.call('Input.insertText', { text: value });
  // A split code moves the focus box by box: only a single field is checked for its length.
  if (!keys && !(await callOn(tab, obj, HOLDS, [value.length]))) throw new Stop('fill_failed', 'the ' + ref + ' field lost the focus while it was typed into');
  return obj;
}
async function pressEnter(tab) {
  going();
  const k = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await tab.call('Input.dispatchKeyEvent', { type: 'keyDown', ...k, text: '\r', unmodifiedText: '\r' });
  await tab.call('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
}
async function clickSubmit(tab, f) {
  const obj = await evaluate(tab, f.ctx, 'globalThis.__ptLogin.submit', false).catch(() => null);
  const at = obj && await callOn(tab, obj, CENTER).catch(() => null);
  if (!at) return false;
  going();
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await tab.call('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
  }
  return true;
}

/** The code of the window that holds now; with under 3 s of it left, the next window's, once it starts. */
async function codeNow(windows) {
  for (let i = 0; i < 2; i++) {
    const now = Date.now() / 1000;
    const w = windows.find((x) => now >= x.from && now < x.from + x.period);
    if (!w) return null;
    if (w.from + w.period - now >= 3) return w.code;
    await sleep((w.from + w.period - now) * 1000 + 150);
  }
  return null;
}

/** The page's answer to a submit: a new document (once loaded), or the form changed in place.
 *  Enter that sent nothing (no navigation, no request but GET) is followed by one click on the
 *  form's submit button; a submit that did send is never repeated (a second try could lock the
 *  account). */
async function answered(tab, origins, before, mark) {
  const start = Date.now();
  let clicked = false;
  while (Date.now() - start < AFTER_MS) {
    await sleep(100);
    if (tab.state.navs !== mark.navs) {
      // A new document: read once its load event has fired (it may have, before this looked).
      for (const until = Date.now() + LOAD_MS; tab.state.loads === mark.loads && Date.now() < until;) await sleep(50);
      await sleep(SETTLE_MS);
      return detect(tab, origins);
    }
    const d = await detect(tab, origins).catch(() => null);
    if (d && (d.kind !== before.kind || d.frameId !== before.frameId)) { await sleep(SETTLE_MS); return detect(tab, origins); }
    if (!clicked && before.submit && tab.state.posts === mark.posts && Date.now() - start > REACT_MS) {
      clicked = await clickSubmit(tab, before).catch(() => false) || true;
    }
  }
  return detect(tab, origins);
}

async function login(tab, p) {
  const typed = { username: false, password: false, totp: false };
  let steps = 0, last = null;
  await tab.navigate(p.url);
  let d = await detect(tab, p.origins);
  for (;;) {
    // Nothing is typed on an origin the credential does not name. After a submit, a move to one
    // is where the site sends a signed-in user.
    // An origin the credential does not name, before or after a step, is never a success: a login
    // that lands elsewhere names that origin too.
    if (d.kind === 'other_origin') return { status: 'other_origin', typed, steps, origin: d.origin };
    if (d.kind === 'insecure') return { status: 'insecure', typed, steps, origin: d.origin };
    if (d.kind === 'none') return { status: steps ? 'logged_in' : 'no_login_form', typed, steps, origin: d.origin };
    if (last && d.kind === last.kind) return { status: 'login_failed', typed, steps, origin: d.origin, form: d.kind };
    if (steps >= MAX_STEPS) return { status: 'login_failed', typed, steps, origin: d.origin, form: d.kind };
    // Each value is typed at most once, in the order a login asks for them: the username (alone,
    // or with the password), the password, then a code, and a code only right after the password.
    // Any other form (a second password form, a code with no password before it) gets nothing.
    const outOfOrder = (d.kind === 'username' && (typed.username || typed.password)) || (d.kind === 'password' && typed.password)
      || (d.kind === 'code' && (typed.totp || !last || last.kind !== 'password'));
    if (outOfOrder) return { status: 'unexpected_form', typed, steps, origin: d.origin, form: d.kind };
    if (d.elsewhere) return { status: 'cross_origin_form', typed, steps, origin: d.origin, form: d.kind };
    if (d.kind === 'code' && !p.totp) return { status: 'needs_code', typed, steps, origin: d.origin };
    // The page stays secure while it is typed into: checked again right before each value and the
    // submit (a response that arrived after the form was judged counts).
    const insecure = () => (stillSecure(tab) ? null : { status: 'insecure', typed, steps, origin: d.origin });
    let stop;
    if (d.kind === 'password') {
      if (d.user && !typed.username) { if ((stop = insecure())) return stop; await fill(tab, d, 'user', p.username, false); typed.username = true; }
      if ((stop = insecure())) return stop;
      await fill(tab, d, 'pass', p.password, false); typed.password = true;
    } else if (d.kind === 'username') {
      if ((stop = insecure())) return stop;
      await fill(tab, d, 'user', p.username, false); typed.username = true;
    } else if (d.kind === 'code') {
      const code = await codeNow(p.totp);
      if (!code) throw new Stop('totp_clock', 'no TOTP code covers the guest clock now');
      if ((stop = insecure())) return stop;
      await fill(tab, d, 'code', code, true); typed.totp = true;
    }
    if ((stop = insecure())) return stop;
    steps++;
    // The field just typed into still holds the focus (fill checked it): Enter submits its form.
    const mark = { navs: tab.state.navs, loads: tab.state.loads, posts: tab.state.posts };
    await pressEnter(tab);
    last = d;
    d = await answered(tab, p.origins, d, mark);
  }
}

(async () => {
  let cdp = null, ctx = null;
  try {
    const p = readPayload();
    const start = httpsOrigin(p.url);
    if (!start || !p.origins.includes(start)) throw new Stop('origin_not_allowed', 'the login URL is not on one of the credential\'s origins');
    if (!restrictedReady()) throw new Stop('credentials_need_restricted_cdp', 'this browser\'s CDP is not restricted by a filter that hides the login');
    cdp = await connect();
    ({ browserContextId: ctx } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true }));
    nameContext(ctx);
    await untouched(cdp, ctx, null);
    const tab = await openTab(cdp, ctx, p.origins);
    let r, timer;
    try {
      // At DEADLINE_MS the login stops where it is, and its tab is closed below as always.
      const work = (async () => { await proveHidden(tab.targetId, ctx); await untouched(cdp, ctx, tab.targetId); return login(tab, p); })();
      work.catch(() => {});
      r = await Promise.race([work, new Promise((_, stop) => {
        timer = setTimeout(() => stop(stopped = new Stop('login_timeout', 'the login did not finish in ' + Math.round(DEADLINE_MS / 1000) + ' s; it was stopped and its tab closed')), DEADLINE_MS - (Date.now() - STARTED));
      })]);
    } finally { clearTimeout(timer); await tab.close(); }
    p.password = p.username = ''; p.totp = null;
    if (r.status === 'logged_in') r.cookies = await copyCookies(cdp, ctx);
    out({ ok: true, ...r });
  } catch (e) {
    out({ ok: false, code: e instanceof Stop ? e.code : 'browser_error', error: e instanceof Stop ? e.message : 'the login step failed (' + String(e && e.message || e).slice(0, 200) + ')' });
    process.exitCode = 1;
  } finally {
    if (cdp && ctx) await cdp.send('Target.disposeBrowserContext', { browserContextId: ctx }).catch(() => {});
    if (ctx) { try { fs.unlinkSync(path.join(PRIVATE_DIR, ctx)); } catch {} }
    if (cdp) try { cdp.ws.close(); } catch {}
    setTimeout(() => process.exit(process.exitCode || 0), 50);
  }
})();
`;

/** argv for execInvm: sign in with the payload file (written just before, deleted by the script first). */
export const loginCmd = (payloadPath: string): string[] => ['node', '-e', CREDENTIAL_GUEST_SCRIPT, payloadPath];
