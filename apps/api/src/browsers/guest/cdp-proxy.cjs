// The CDP proxy on the browser's one exposed port (image.ts BROWSER_PORT), run by node from the
// image as the browser user. Five jobs:
//
// 1. Clients. Chromium's DevTools server stays on 127.0.0.1 and accepts a WebSocket only at
//    /devtools/browser/<id>, with a Host of an IP or localhost; a client's URL is the edge's host
//    with any path. Each upgrade is answered by opening that path on Chromium (its id read from
//    Chromium's own /json/version) and relaying the two sockets frame by frame (part 4), so a
//    message of any size passes and every client library works as it would against Chromium
//    itself. Only the WebSocket headers go on, without Sec-WebSocket-Extensions (frames stay
//    uncompressed); Origin is dropped, so Chromium needs no --remote-allow-origins and its own
//    port refuses every page in the browser.
//
//    An upgrade that carries an Origin from inside the guest is refused: that is a page in this
//    very browser (on 127.0.0.1 or the guest's own address) reaching for its controls. Clients
//    without a browser send none, and the edge's connection comes from the host, so the
//    dashboard's live view (which does send one) is let through. Anything that is not an upgrade
//    answers 404, and an upgrade that is not a WebSocket handshake answers 400: this is the only
//    listener reachable from outside the guest.
//
// 2. The fingerprint (PT_BROWSER_FP, browsers/fingerprint.ts). The proxy holds a CDP session of
//    its own on the browser, auto-attached to every target with the target paused before its
//    first script (waitForDebuggerOnStart). Each page, frame and worker gets the fingerprint's
//    overrides and the init script (stealth.cjs) from that session before it runs, then is let go.
//    A target waits for every session that asked to hold it, the client's too, so the order is
//    always ours first, the page's script after, whatever the client is and whenever it attached.
//    The session never enables the Runtime domain, so it adds nothing a page can see.
//
//    A client upgrade waits (up to INJECTOR_WAIT_MS) for the session to be attached, so no target a
//    client opens can start before it. Should the session be down, clients still get through
//    (a browser without its fingerprint beats no browser), and it is opened again.
//
// 3. Restricted CDP (cdp-filter.cjs). A browser created with cdp_access "restricted" has the
//    filter written beside its launch settings by the create (CDP_FILTER_FILE, root's in a
//    directory only root writes to), and its sandbox env names the mode. Once either is seen,
//    every later upgrade goes through the filter, for the life of this process; the filter faces
//    the client and part 4 faces Chromium. Named by the env but no filter loaded yet (the create
//    writes it once the guest runs), or a filter that does not load: every upgrade answers 503,
//    so no client gets through unfiltered.
//
// 4. The client's Runtime domain, hidden from the page (hide). With any CDP session's Runtime
//    domain on, Chromium serializes every console call's arguments for it, and a page times that:
//    20 console.debug calls of a 200k-element array took 546-603 ms with Playwright or Puppeteer
//    attached (both enable Runtime on every page, frame and worker) and 0 ms with no client, and
//    Fingerprint's and iphey's "developer tools" checks said yes. So a client's Runtime.enable on
//    a page, frame or worker never reaches Chromium: the proxy answers it, and tells the client
//    of the session's execution contexts as Chromium would have (Runtime.executionContextCreated,
//    executionContextDestroyed, executionContextsCleared), read without the Runtime domain:
//      - a named world's id is what Page.createIsolatedWorld answers (the same world for the same
//        name, so a client's own utility world is the one it gets), for each name the client gave
//        Page.addScriptToEvaluateOnNewDocument (Chromium makes those worlds in each new document);
//      - the main world's id is in the remote object id of the frame's document resolved there
//        (Runtime.evaluate "document" in one of those worlds, DOM.describeNode, DOM.resolveNode);
//      - a worker's is that of its global (Runtime.evaluate "self").
//    They are read for every frame when the client enables Runtime, and again for a frame each
//    time it commits a document (Page.frameNavigated, which Chromium sends for every document,
//    an iframe's first about:blank too); a frame's contexts end when it navigates or detaches
//    (the session's own frame: executionContextsCleared). A binding the client adds for every
//    context (Runtime.addBinding with no context id; exposeFunction's) is added to each new
//    context the proxy reports: Chromium adds them only with Runtime on. Until then, from the
//    document's start, a stand-in of the proxy's (stubFor, an init script on the client's session)
//    keeps the page's calls, and they are made through the binding once it is in place, in order.
//    Playwright's setContent waits for the console message it logs after document.open(): the
//    proxy sends that one message itself, before the call runs.
//    What the client no longer gets: the page's console calls and uncaught exceptions
//    (Runtime.consoleAPICalled, exceptionThrown), which only exist with the domain on, and a
//    context's uniqueId. Playwright's and Puppeteer's page.on("pageerror") never fires, and their
//    page.on("console") hears only Chromium's own log entries (Log.entryAdded). An exposed
//    function is the stand-in, a function of page script, for the first moments of a document.
//    Navigations are followed through the client's own Page events, so a client that enables
//    Runtime without Page hears of the contexts that exist then and of no later ones. The relay
//    holds each message whole, so one over MAX_MESSAGE (from the client) or MAX_MESSAGE_DOWN (from
//    Chromium) closes the connection with 1009. Calls a page makes in the first moments of a
//    document that it leaves before the proxy has read it are lost (the binding never reached it).
//
//    A browser created with console_events (its env names it, and the create writes it beside the
//    launch settings: CONSOLE_EVENTS_FILE) is relayed as it was before part 4: byte for byte
//    without a filter, the client's Runtime.enable reaches Chromium, and the client gets console
//    messages and uncaught exceptions. Pages can then time
//    the client's console use, as above; the init script's console guard (stealth.cjs) keeps the
//    page's own Error.prepareStackTrace from running and console.table from costing more than a
//    log, which is what it can do.
//
// 5. A page, always. A browser with no page has nothing to show or drive: a client that closed the
//    last tab, or a Chromium that started with none, left the dashboard's live view on "no open
//    page". The proxy watches the targets (one discovery session of its own, which attaches to
//    nothing) and, once there has been no page for KEEP_PAGE_MS, opens about:blank, which commits
//    at once. A client that closes its last page and opens another within that second is never
//    fought. A page counts until Chromium destroys it: a crashed tab is still a tab. Clients and
//    connections play no part, and the keeper never closes a page.
//
// The proxy may start before Chromium answers (a browser restored from the template's image
// starts both at once, and the create hands it out once this listens: image.ts CAPTURE_HOLD).
// Until Chromium answers, the session is tried again every CHROMIUM_POLL_MS, and an upgrade waits
// for Chromium up to UPGRADE_WAIT_MS before it answers 503.

'use strict';
const http = require('http'), net = require('net'), path = require('path');

const PORT = Number(process.env.PT_PROXY_PORT || 3000);
const CHROMIUM_PORT = Number(process.env.PT_CHROMIUM_PORT || 9222);
const INJECTOR_WAIT_MS = 5000;
/** The create's console_events (browsers/service.ts): part 4 is off. The create puts it in the env
 *  (image.ts CONSOLE_EVENTS_ENV) and writes it as a file beside the launch settings
 *  (CONSOLE_EVENTS_FILE), read at each client and each target: a guest restored from the template's
 *  image may start this proxy before the host wrote the create's env (image.ts CAPTURE_HOLD). */
const CONSOLE_EVENTS_FILE = process.env.PT_CONSOLE_EVENTS_FILE || '/var/lib/pt-browser-launch/console-events';
const consoleEvents = () => process.env.PT_BROWSER_CONSOLE_EVENTS === '1' || require('fs').existsSync(CONSOLE_EVENTS_FILE);
const UPGRADE_WAIT_MS = 15000;
const CHROMIUM_POLL_MS = 50;
const KEEP_PAGE_MS = 1000;
const log = (...a) => console.log('[pt-cdp-proxy]', ...a);

const keep = new Set(['upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']);
const local = (s) => s.remoteAddress === s.localAddress || /^(::ffff:)?127\./.test(s.remoteAddress || '') || s.remoteAddress === '::1';
// The browser target's path, as Chromium names it on /json/version; null while it does not answer.
const browserVersion = () => new Promise((resolve) => {
  const g = http.get({ host: '127.0.0.1', port: CHROMIUM_PORT, path: '/json/version', timeout: 5000 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (d) => { b += d; });
    r.on('end', () => {
      try {
        const v = JSON.parse(b);
        const m = /^ws:\/\/[^/]+(\/devtools\/browser\/[\w-]+)$/.exec(v.webSocketDebuggerUrl);
        resolve(m ? { path: m[1], product: String(v.Browser || '') } : null);
      } catch { resolve(null); }
    });
  });
  g.on('error', () => resolve(null)); g.on('timeout', () => { g.destroy(); resolve(null); });
});
const browserPath = async () => (await browserVersion())?.path ?? null;

// ── the fingerprint ─────────────────────────────────────────────────────────

// The create's (PT_BROWSER_FP), unless a launch replaced it (browsers/proxy.ts applyLaunch: a
// fingerprint drawn again for the proxy's exit), which is read again each time the session opens:
// the launch restarts Chromium, and the session opens again on the new one.
const FP_FILE = process.env.PT_BROWSER_FP_FILE || '/var/lib/pt-browser-launch/fp';
const decode = (b64, from) => {
  try { return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); }
  catch (e) { log(`${from} is not base64 JSON; running without it:`, e.message); return null; }
};
const loadFp = () => {
  let f = '';
  try { f = require('fs').readFileSync(FP_FILE, 'utf8').trim(); } catch { /* none written */ }
  if (f) { const v = decode(f, FP_FILE); if (v) return v; }
  return process.env.PT_BROWSER_FP ? decode(process.env.PT_BROWSER_FP, 'PT_BROWSER_FP') : null;
};
let fp = loadFp();

// Beside this file, found from the path node was given (the guest ships this file minified, and
// a minified module has no directory name of its own).
const { scriptFor } = require(path.join(path.dirname(process.argv[1]), 'stealth.cjs'));

/** Chrome's GREASE brand list for a major version (its user-agent utils; the same function as
 *  fingerprint.ts chromeBrands, which a test holds to this one). */
function chromeBrands(major, fullVersion) {
  const chars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
  const grease = `Not${chars[major % chars.length]}A${chars[(major + 1) % chars.length]}Brand`;
  const greaseVersion = ['8', '99', '24'][major % 3];
  const order = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]][major % 6];
  const list = (full) => {
    const out = new Array(3);
    out[order[0]] = { brand: grease, version: full ? `${greaseVersion}.0.0.0` : greaseVersion };
    out[order[1]] = { brand: 'Chromium', version: full ? fullVersion : String(major) };
    out[order[2]] = { brand: 'Google Chrome', version: full ? fullVersion : String(major) };
    return out;
  };
  return { brands: list(false), fullVersionList: list(true) };
}

/** The Chromium that answers may not be the build the fingerprint was drawn for (an image pin
 *  moved without fingerprint.ts CHROME_FULL_VERSION): the UA and the client hints then name the
 *  real one, so they never disagree with what the engine does, and it is logged. */
function matchVersion(f, product) {
  const full = /\/(\d+\.\d+\.\d+\.\d+)$/.exec(product)?.[1];
  if (!full || f.uaMetadata.fullVersion === full) return f;
  log(`the fingerprint names Chrome ${f.uaMetadata.fullVersion}, Chromium is ${full}; following Chromium`);
  const major = Number(full.split('.')[0]);
  return {
    ...f,
    userAgent: f.userAgent.replace(/Chrome\/\d+\.0\.0\.0/, `Chrome/${major}.0.0.0`),
    uaMetadata: { ...f.uaMetadata, ...chromeBrands(major, full), fullVersion: full },
  };
}

// ── the injector session ────────────────────────────────────────────────────

// `ok` says whether the session is attached now; an upgrade polls it, so a session opened again
// (a new `ready`) while the upgrade waits still lets it through.
const injector = { ws: null, ready: null, ok: false };
let markReady = () => {};
const resetReady = () => { injector.ok = false; injector.ready = new Promise((r) => { markReady = () => { injector.ok = true; r(); }; }); };
resetReady();

function startInjector() {
  fp = loadFp();
  if (!fp) { markReady(); return; }
  let id = 0;
  const pending = new Map();
  const send = (ws, method, params, sessionId) => new Promise((resolve) => {
    if (ws.readyState !== 1) return resolve(null);
    const i = ++id;
    pending.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
  });
  const retry = (ms = 1000) => { injector.ws = null; resetReady(); setTimeout(startInjector, ms); };

  (async () => {
    const v = await browserVersion();
    if (!v) return retry(CHROMIUM_POLL_MS);
    const f = matchVersion(fp, v.product);
    const ws = new WebSocket(`ws://127.0.0.1:${CHROMIUM_PORT}${v.path}`);
    ws.onerror = () => {};
    ws.onclose = () => { for (const r of pending.values()) r(null); pending.clear(); log('the injector session closed; opening it again'); retry(); };
    ws.onmessage = (m) => {
      let msg; try { msg = JSON.parse(m.data); } catch { return; }
      if (msg.id) { const r = pending.get(msg.id); if (r) { pending.delete(msg.id); r(msg.error ? null : msg.result); } return; }
      if (msg.method === 'Target.attachedToTarget') prepare(ws, f, msg.params);
    };
    ws.onopen = async () => {
      injector.ws = ws;
      const r = await send(ws, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      if (!r) { ws.close(); return; }
      log(`injector attached (${v.product})`);
      markReady();
    };
  })().catch((e) => { log('injector:', e.message); retry(); });

  // With and without the console guard (only for a browser created with console_events).
  const scripts = [false, true].map((guard) => ({ page: scriptFor(fp, false, guard), worker: scriptFor(fp, true, guard) }));

  /** Everything for one target, sent in one go (a session runs its commands in order), the
   *  release last. A command a target type does not have answers an error, which is ignored. */
  function prepare(ws, f, { sessionId: s, targetInfo: t, waitingForDebugger }) {
    const q = (method, params) => send(ws, method, params, s);
    const ua = { userAgent: f.userAgent, platform: f.navigatorPlatform, userAgentMetadata: f.uaMetadata };
    const all = [], { page: pageScript, worker: workerScript } = scripts[consoleEvents() ? 1 : 0];
    if (t.type === 'page' || t.type === 'iframe') {
      all.push(
        q('Emulation.setUserAgentOverride', ua),
        q('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: f.hardwareConcurrency }),
        q('Emulation.setLocaleOverride', { locale: f.languages[0] }),
        // The script needs the Page domain on in this session; it sends this session page events only.
        q('Page.enable'),
        q('Page.addScriptToEvaluateOnNewDocument', { source: pageScript, runImmediately: true }),
        // This target's own children: its out-of-process frames and its workers.
        q('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      );
    } else if (t.type === 'worker' || t.type === 'shared_worker' || t.type === 'service_worker') {
      all.push(
        q('Network.setUserAgentOverride', ua),
        q('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: f.hardwareConcurrency }),
        // The worker's host for stealth.cjs (navigator.connection): its URL's, as in Chromium; a blob
        // or data worker has none.
        q('Runtime.evaluate', { expression: `${workerScript.slice(0, -2)}, ${JSON.stringify(/^https?:\/\//.test(t.url) ? new URL(t.url).hostname : '')});`, silent: true }),
        // A worker's own workers (a dedicated worker may start more): held for this session too.
        q('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      );
    }
    if (waitingForDebugger) all.push(q('Runtime.runIfWaitingForDebugger'));
    Promise.all(all).catch(() => {});
  }
}

// ── a page, always (part 5) ─────────────────────────────────────────────────

// The page targets discovery has reported and Chromium has not destroyed.
const keeper = { pages: new Set(), timer: 0, opening: false };

function startKeeper() {
  const pages = keeper.pages;
  let ws = null;
  const retry = (ms) => { ws = null; pages.clear(); clearTimeout(keeper.timer); setTimeout(startKeeper, ms || 1000); };
  (async () => {
    const path = await browserPath();
    if (!path) return retry(CHROMIUM_POLL_MS);
    const sock = ws = new WebSocket(`ws://127.0.0.1:${CHROMIUM_PORT}${path}`);
    let id = 0;
    const pending = new Map();
    const call = (method, params) => new Promise((resolve) => {
      if (sock.readyState !== 1) return resolve();
      pending.set(++id, resolve);
      sock.send(JSON.stringify({ id, method, params }));
    });
    // No page: wait KEEP_PAGE_MS (a client may be opening one), then open about:blank, one at a time.
    // Discovery replays the targets that exist in one burst, so a page among them clears the wait.
    const check = () => {
      clearTimeout(keeper.timer);
      keeper.timer = !pages.size && setTimeout(async () => {
        if (pages.size || keeper.opening || ws !== sock) return;
        keeper.opening = true;
        await call('Target.createTarget', { url: 'about:blank' });
        keeper.opening = false;
        log('no page: opened one');
      }, KEEP_PAGE_MS);
    };
    sock.onerror = () => {};
    sock.onclose = () => { for (const r of pending.values()) r(); pending.clear(); if (ws === sock) retry(); };
    sock.onmessage = (m) => {
      const msg = JSON.parse(m.data), p = msg.params || {}, t = p.targetInfo || {};
      if (msg.id) { const r = pending.get(msg.id); pending.delete(msg.id); return r?.(msg.result); }
      if (msg.method === 'Target.targetDestroyed') pages.delete(p.targetId);
      else if (t.type === 'page' && /^Target\.target(Created|InfoChanged)$/.test(msg.method)) pages.add(t.targetId);
      else return;
      check();
    };
    sock.onopen = async () => {
      // A session closed before discovery answered is retried by its close, not used.
      if (await call('Target.setDiscoverTargets', { discover: true }) && ws === sock) check();
      else sock.close();
    };
  })().catch(() => retry());
}

// ── the client's Runtime domain, hidden (part 4) ────────────────────────────

/** The targets whose Runtime.enable the proxy answers. */
const HIDDEN = /^(page|iframe|worker|shared_worker|service_worker)$/;
/** The world a frame's document is read through while the client has named none of its own. */
const WORLD = '__pt_world__';
/** Ids of the proxy's own commands on a client's connection: far above any client's count, and
 *  matched with their session, so a client's own id in this range is never taken for one. */
const FIRST_ID = 2e9, LAST_ID = 2 ** 31 - 1;
/** A message over these closes the connection with 1009 (too big), the client told why: the relay
 *  holds each message whole. From the client, the restricted filter's own cap (cdp-filter.cjs
 *  MAX_CLIENT_MESSAGE); from Chromium, what the edge relays to a client (128 MiB), so a message the
 *  edge would refuse is not held in full first. PT_PROXY_MAX_MESSAGE_DOWN: tests set it lower. */
const MAX_MESSAGE = 256 * 1024 * 1024;
const MAX_MESSAGE_DOWN = Number(process.env.PT_PROXY_MAX_MESSAGE_DOWN) || 128 * 1024 * 1024;
const TOO_BIG = Buffer.from([0x88, 0x02, 0x03, 0xf1]);
/** What Playwright's setContent logs, from its utility world, right after document.open(), and
 *  waits for as a console message before it waits for the load (its frames.ts setContent). */
const SET_CONTENT = /"(--playwright--set--content--[\w-]{1,128}--)"/;

/** A frame's header: FIN, the opcode, the length, and for Chromium a mask bit with an all-zero
 *  key, which leaves the payload as it is (the key guards caches on shared paths; this hop is
 *  loopback). */
function frameHead(op, n, masked) {
  const h = Buffer.alloc((n < 126 ? 2 : n < 65536 ? 4 : 10) + (masked ? 4 : 0));
  h[0] = 128 | op;
  h[1] = (masked ? 128 : 0) | (n < 126 ? n : n < 65536 ? 126 : 127);
  if (n > 65535) h.writeBigUInt64BE(BigInt(n), 2); else if (n > 125) h.writeUInt16BE(n, 2);
  return h;
}

/** Reads WebSocket frames off a byte stream: each whole message goes to on(payload, raw, op),
 *  raw being the frame as it came when the message is one unmasked frame (to pass on as is),
 *  and each control frame to on(null, raw). Chunks are joined only once a frame is whole. A
 *  client's payload is unmasked in place. */
function frames(masked, on, max) {
  let q = [], have = 0, need = 2, parts = [], size = 0, first = 0;
  return (d) => {
    q.push(d); have += d.length;
    while (have >= need) {
      const b = q.length > 1 ? Buffer.concat(q, have) : q[0];
      q = [b];
      let n = b[1] & 127, o = n < 126 ? 2 : n < 127 ? 4 : 10;
      if (have < o) { need = o; continue; }
      if (n > 125) n = o > 4 ? Number(b.readBigUInt64BE(2)) : b.readUInt16BE(2);
      if ((b[0] & 15) < 8 && size + n > max) throw Object.assign(new Error('a message over the size limit'), { tooBig: true });
      if (masked) o += 4;
      if (have < (need = o + n)) continue;
      const raw = b.subarray(0, need), p = raw.subarray(o), op = b[0] & 15;
      q = have > need ? [b.subarray(need)] : []; have -= need; need = 2;
      if (op > 7) { on(null, raw); continue; }
      if (masked) for (let i = 0; i < n; i++) p[i] ^= raw[o - 4 + (i & 3)];
      if (op) first = op;
      parts.push(p); size += n;
      if (b[0] & 128) {
        const one = parts.length === 1;
        on(one ? p : Buffer.concat(parts), one && !masked ? raw : null, first);
        parts = []; size = 0;
      }
    }
  };
}

/** A binding's stand-in for the start of each new document (part 4), until the proxy puts the
 *  binding itself in its place: it keeps the page's calls, and hands them over to the one caller
 *  that knows the connection's secret (FLUSH). After that, a call through a reference the page
 *  kept to it (Playwright before 1.53 keeps one from the document's start) goes straight to the
 *  binding, through the apply it took then. Calls kept when the page leaves, with the binding in
 *  place but not yet flushed, are made through it then (pagehide). It answers a call that is not
 *  one string with the binding's own error (a plain Error, its message). It is not there when the
 *  page already has the name. */
const stubFor = (name, secret) => `(() => { const g = globalThis, n = ${JSON.stringify(name)}, k = ${JSON.stringify(secret)}, q = [], apply = Reflect.apply;
  if (Object.getOwnPropertyDescriptor(g, n)) return;
  let drained = false;
  const s = { [n](p) {
    if (arguments.length !== 1 || typeof p !== 'string') throw new Error('Invalid arguments: should be exactly one string.');
    if (p === k) { drained = true; return q.splice(0); }
    if (drained && g[n] !== s) return apply(g[n], g, [p]);
    if (q.length < 10000) q.push(p);
  } }[n];
  g[n] = s;
  g.addEventListener('pagehide', () => { if (!drained && g[n] !== s) { drained = true; for (const p of q.splice(0)) apply(g[n], g, [p]); } });
})();`;
/** Called on the stand-in, once the binding has replaced it: each kept call, through the binding. */
const FLUSH = 'function (k, n) { const q = this(k); if (Array.isArray(q)) for (const p of q) globalThis[n](p); }';

/** Relays one client connection (c, the client's side; u, Chromium's socket with the upgrade
 *  request written) and answers the client's Runtime.enable on pages, frames and workers itself
 *  (part 4). Chromium's handshake answer goes on as it is; any error closes both. */
function hide(c, u, first) {
  const sessions = new Map(), mine = new Map(), worlds = new Map();
  let next = FIRST_ID, gen = 0;
  const close = (e) => { if (e && e.tooBig && !c.destroyed) c.write(TOO_BIG); c.destroy(); u.destroy(); };
  const key = (sessionId, id) => `${sessionId || ''} ${id}`;
  // What a binding's stand-in (stubFor) answers with its queue: no page knows it.
  const secret = require('crypto').randomBytes(16).toString('hex');
  // Backpressure: a destination that buffers pauses its source until it drains.
  const write = (to, from, ...bufs) => {
    let ok = true;
    for (const b of bufs) ok = to.write(b) && ok;
    if (!ok && !from.isPaused()) { from.pause(); to.once('drain', () => from.resume()); }
  };
  const toClient = (o) => { const b = Buffer.from(JSON.stringify(o)); write(c, u, frameHead(1, b.length), b); };
  const emit = (sessionId, method, params) => toClient({ method, params, sessionId });
  /** One command of the proxy's own in a client's session: its result, or null. */
  const call = (sessionId, method, params) => new Promise((resolve) => {
    const id = next = next < LAST_ID ? next + 1 : FIRST_ID;
    mine.set(key(sessionId, id), resolve);
    const b = Buffer.from(JSON.stringify({ id, method, params, sessionId }));
    write(u, c, frameHead(1, b.length, true), b);
  });
  const contextOf = (r) => Number(/^-?\d+\.(\d+)\./.exec(r && r.objectId)?.[1]);

  /** A binding the client added for every context, in a new main world (part 4): the stand-in's
   *  queue is read, the binding put in its place, and each queued call made through it, in order. */
  async function bind(sessionId, id, name) {
    const stub = await call(sessionId, 'Runtime.evaluate', { expression: `globalThis[${JSON.stringify(name)}]`, contextId: id });
    await call(sessionId, 'Runtime.addBinding', { name, executionContextId: id });
    // Only the stand-in (its method's text, as V8 describes it, not as the page's toString would say):
    // in a document from before the binding there is none, or the binding itself.
    if (stub?.result?.objectId && String(stub.result.description).includes('q.splice(0)')) {
      call(sessionId, 'Runtime.callFunctionOn', { objectId: stub.result.objectId, functionDeclaration: FLUSH,
        arguments: [{ value: secret }, { value: name }], silent: true });
    }
  }

  /** A context the client is told of once, with the session's bindings for it added first. */
  function report(sessionId, s, id, frameId, name, isDefault) {
    if (!(id > 0) || s.contexts.has(id)) return;
    s.contexts.set(id, frameId);
    for (const [binding, world] of s.bindings) {
      if (world === null && isDefault && frameId && s.stubs.has(binding)) bind(sessionId, id, binding).catch(close);
      else if (world === null || world === name) call(sessionId, 'Runtime.addBinding', { name: binding, executionContextId: id });
    }
    const origin = frameId ? s.frames.get(frameId)?.origin ?? '' : s.url;
    emit(sessionId, 'Runtime.executionContextCreated', { context: {
      id, origin, name, ...(frameId ? { auxData: { isDefault, type: isDefault ? 'default' : 'isolated', frameId } } : {}),
    } });
  }

  /** One frame's main world and the client's named worlds, as its current document has them. */
  async function readFrame(sessionId, s, f) {
    const g = ++gen;
    s.frames.set(f.id, { parent: f.parentId, origin: f.securityOrigin || '', gen: g });
    const names = [...s.worlds];
    const ids = await Promise.all((names.length ? names : [WORLD]).map((worldName) =>
      call(sessionId, 'Page.createIsolatedWorld', { frameId: f.id, worldName, grantUniveralAccess: true })));
    const doc = await call(sessionId, 'Runtime.evaluate', { expression: 'document', contextId: ids[0]?.executionContextId });
    const node = await call(sessionId, 'DOM.describeNode', { objectId: doc?.result?.objectId });
    const main = await call(sessionId, 'DOM.resolveNode', { backendNodeId: node?.node?.backendNodeId });
    // A later document in this frame, the frame gone or Runtime disabled: this one is stale.
    if (!s.on || s.frames.get(f.id)?.gen !== g) return;
    report(sessionId, s, contextOf(main?.object), f.id, '', true);
    names.forEach((name, i) => report(sessionId, s, ids[i]?.executionContextId, f.id, name, false));
  }

  /** The contexts of a frame and of every frame under it end. */
  function gone(sessionId, s, frameId) {
    const under = (id) => { for (let x = id, n = 0; x !== undefined && n < 64; x = s.frames.get(x)?.parent, n++) if (x === frameId) return true; return false; };
    for (const [id, f] of s.contexts) {
      if (under(f)) { s.contexts.delete(id); emit(sessionId, 'Runtime.executionContextDestroyed', { executionContextId: id }); }
    }
    for (const id of [...s.frames.keys()]) if (under(id)) s.frames.delete(id);
  }

  async function enable(sessionId, s, id) {
    if (!s.on) {
      s.on = true;
      if (!/^(page|iframe)$/.test(s.type)) {
        report(sessionId, s, contextOf((await call(sessionId, 'Runtime.evaluate', { expression: 'self' }))?.result), undefined, '', true);
      } else {
        const all = [], walk = (t) => { if (!t) return; all.push(readFrame(sessionId, s, t.frame)); (t.childFrames || []).forEach(walk); };
        walk((await call(sessionId, 'Page.getFrameTree'))?.frameTree);
        await Promise.all(all);
      }
    }
    toClient({ id, result: {}, sessionId });
  }

  const fromClient = frames(true, (p, raw, op) => {
    if (!p) return write(u, c, raw);
    const text = p.toString();
    let m = null;
    if (/"(Runtime\.(enable|disable|addBinding|removeBinding)|Page\.(createIsolatedWorld|addScriptToEvaluateOnNewDocument))"/.test(text)
      || text.includes('--playwright--set--content--')) {
      try { m = JSON.parse(text); } catch { /* Chromium answers it */ }
    }
    const s = m && sessions.get(m.sessionId), q = (m && m.params) || {};
    if (s) {
      if (m.method === 'Runtime.enable') return enable(m.sessionId, s, m.id).catch(close);
      if (m.method === 'Runtime.disable') { s.on = false; s.contexts.clear(); s.bindings.clear(); return toClient({ id: m.id, result: {}, sessionId: m.sessionId }); }
      if (m.method === 'Runtime.addBinding' && q.executionContextId === undefined && typeof q.name === 'string') {
        s.bindings.set(q.name, q.executionContextName ?? null);
        // Chromium adds a binding to a new document's context only with Runtime on: a stand-in
        // is there from the document's start, until the proxy reads the context (bind).
        if (q.executionContextName === undefined && /^(page|iframe)$/.test(s.type) && !s.stubs.has(q.name)) {
          s.stubs.set(q.name, null);
          call(m.sessionId, 'Page.addScriptToEvaluateOnNewDocument', { source: stubFor(q.name, secret) })
            .then((r) => { if (s.stubs.has(q.name)) s.stubs.set(q.name, r && r.identifier); });
        }
      }
      if (m.method === 'Runtime.removeBinding') {
        s.bindings.delete(q.name);
        const stub = s.stubs.get(q.name);
        s.stubs.delete(q.name);
        if (stub) call(m.sessionId, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: stub });
      }
      // Playwright's setContent waits for the console message it logs after document.open(),
      // which Chromium sends only with Runtime on: the proxy sends it, before the call runs.
      const tag = s.on && /^Runtime\.(callFunctionOn|evaluate)$/.test(m.method) && SET_CONTENT.exec(text);
      if (tag) {
        const context = q.executionContextId ?? q.contextId ?? contextOf(q);
        if (context > 0) emit(m.sessionId, 'Runtime.consoleAPICalled', { type: 'debug', args: [{ type: 'string', value: tag[1] }], executionContextId: context, timestamp: Date.now() });
      }
      if (m.method === 'Page.addScriptToEvaluateOnNewDocument' && q.worldName) s.worlds.add(q.worldName);
      if (m.method === 'Page.createIsolatedWorld') worlds.set(m.id, { sessionId: m.sessionId, frameId: q.frameId, name: q.worldName || '' });
    }
    write(u, c, frameHead(op, p.length, true), p);
  }, MAX_MESSAGE);

  const fromChromium = frames(false, (p, raw, op) => {
    const pass = () => (raw ? write(c, u, raw) : write(c, u, frameHead(op, p.length), p));
    if (!p) return write(c, u, raw);
    const h = /^\{"(?:id":(\d+)|method":"(Target\.attachedToTarget|Target\.detachedFromTarget|Page\.frameNavigated|Page\.frameDetached)")/.exec(p.toString('latin1', 0, 64));
    const id = h && Number(h[1]);
    if (!h || (h[1] && id < FIRST_ID && !worlds.has(id))) return pass();
    const m = JSON.parse(p.toString()), q = m.params || {}, s = sessions.get(m.sessionId);
    if (h[1] && mine.has(key(m.sessionId, id))) { mine.get(key(m.sessionId, id))(m.result || null); return mine.delete(key(m.sessionId, id)); }
    if (h[1] && !worlds.has(id)) return pass();
    if (worlds.has(id)) {
      const w = worlds.get(id);
      if (w.sessionId === m.sessionId) {
        worlds.delete(id);
        if (s && s.on && m.result) report(m.sessionId, s, m.result.executionContextId, w.frameId, w.name, false);
      }
    } else if (h[2] === 'Target.attachedToTarget') {
      const t = q.targetInfo || {};
      if (HIDDEN.test(t.type)) {
        sessions.set(q.sessionId, { type: t.type, target: t.targetId, url: t.url, on: false, contexts: new Map(), frames: new Map(),
          worlds: new Set(), bindings: new Map(), stubs: new Map() });
      }
    } else if (h[2] === 'Target.detachedFromTarget') sessions.delete(q.sessionId);
    else if (s && s.on && h[2] === 'Page.frameDetached') gone(m.sessionId, s, q.frameId);
    else if (s && s.on && q.frame) {
      // As Chromium orders it: the old document's contexts end before the navigation is told.
      if (q.frame.id === s.target) { s.contexts.clear(); s.frames.clear(); emit(m.sessionId, 'Runtime.executionContextsCleared', {}); }
      else gone(m.sessionId, s, q.frame.id);
      pass();
      return readFrame(m.sessionId, s, q.frame).catch(close);
    }
    pass();
  }, MAX_MESSAGE_DOWN);

  let answer = Buffer.alloc(0);
  u.on('data', (d) => {
    try {
      if (answer) {
        answer = Buffer.concat([answer, d]);
        const end = answer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const rest = answer.subarray(end + 4), ok = /^HTTP\/1\.1 101 /.test(answer.toString('latin1', 0, 13));
        write(c, u, answer.subarray(0, end + 4));
        answer = null;
        // A refusal (no WebSocket) goes on as it came.
        if (!ok) { u.removeAllListeners('data'); u.on('data', (x) => write(c, u, x)); return write(c, u, rest); }
        d = rest;
      }
      if (d.length) fromChromium(d);
    } catch (e) { close(e); }
  });
  c.on('data', (d) => { try { fromClient(d); } catch (e) { close(e); } });
  if (first && first.length) { try { fromClient(first); } catch (e) { close(e); } }
}

// ── clients ─────────────────────────────────────────────────────────────────

const FILTER_FILE = process.env.PT_CDP_FILTER_FILE || '/var/lib/pt-browser-launch/cdp-filter.cjs';
let filter = null;
/** The restricted filter (part 3 above), null for a browser with full access, or false when this
 *  browser is restricted and has no filter that loads. */
function cdpFilter() {
  if (filter) return filter;
  if (require('fs').existsSync(FILTER_FILE)) {
    try { const f = require(FILTER_FILE); if (typeof f.relay === 'function') return (filter = f); log('restricted CDP: the filter has no relay'); }
    catch (e) { log('restricted CDP: the filter does not load:', e.message); }
    return false;
  }
  return process.env.PT_BROWSER_CDP_ACCESS === 'restricted' ? false : null;
}

const refuse = (s, status) => s.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
const srv = http.createServer((q, r) => { r.writeHead(404, { 'content-length': 0 }).end(); });
srv.on('upgrade', async (q, c, head) => {
  c.on('error', () => {});
  if (!/^websocket$/i.test(q.headers.upgrade || '') || !q.headers['sec-websocket-key']) return refuse(c, '400 Bad Request');
  if (q.headers.origin && local(c)) return refuse(c, '403 Forbidden');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const end = Date.now() + INJECTOR_WAIT_MS; !injector.ok && Date.now() < end && !c.destroyed;) await sleep(CHROMIUM_POLL_MS);
  let path = await browserPath();
  for (const end = Date.now() + UPGRADE_WAIT_MS; !path && Date.now() < end && !c.destroyed;) {
    await sleep(CHROMIUM_POLL_MS);
    path = await browserPath();
  }
  if (!path) return refuse(c, '503 Service Unavailable');
  // Asked last, so a filter the create wrote while this upgrade waited is the one it gets.
  const f = cdpFilter(), events = consoleEvents();
  if (f === false) return refuse(c, '503 Service Unavailable');
  let req = 'GET ' + path + ' HTTP/1.1\r\nHost: 127.0.0.1:' + CHROMIUM_PORT + '\r\n';
  for (let i = 0; i < q.rawHeaders.length; i += 2) {
    const h = q.rawHeaders[i].toLowerCase();
    if (keep.has(h) && !(h === 'sec-websocket-extensions' && (f || !events))) req += q.rawHeaders[i] + ': ' + q.rawHeaders[i + 1] + '\r\n';
  }
  const u = net.connect(CHROMIUM_PORT, '127.0.0.1');
  const end = () => { u.destroy(); c.destroy(); };
  u.on('error', end); u.on('close', end); c.on('close', end);
  u.on('connect', () => {
    u.setNoDelay(true); c.setNoDelay(true);
    u.write(req + '\r\n');
    if (events) {
      if (f) return f.relay(c, u, head, log);
      if (head && head.length) u.write(head);
      return void (u.pipe(c), c.pipe(u));
    }
    if (!f) return hide(c, u, head);
    const [a, b] = require('stream').duplexPair();
    f.relay(c, a, head, log);
    hide(b, u);
  });
});
srv.listen(PORT, process.env.PT_PROXY_HOST || '0.0.0.0');
startInjector();
startKeeper();
