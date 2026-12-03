// The CDP proxy on the browser's one exposed port (image.ts BROWSER_PORT), run by node from the
// image as the browser user. Three jobs:
//
// 1. Clients. Chromium's DevTools server stays on 127.0.0.1 and accepts a WebSocket only at
//    /devtools/browser/<id>, with a Host of an IP or localhost; a client's URL is the edge's host
//    with any path. Each upgrade is answered by opening that path on Chromium (its id read from
//    Chromium's own /json/version) and joining the two sockets byte for byte: no client frame is
//    parsed, so a message of any size passes and every client library works as it would against
//    Chromium itself. Only the WebSocket headers go on; Origin is dropped, so Chromium needs no
//    --remote-allow-origins and its own port refuses every page in the browser.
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
//    every later upgrade goes through the filter, for the life of this process: it asks Chromium
//    for no WebSocket extension (frames stay uncompressed) and the filter reads both directions.
//    Named by the env but no filter loaded yet (the create writes it once the guest runs), or
//    a filter that does not load: every upgrade answers 503, so no client gets through unfiltered.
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
const UPGRADE_WAIT_MS = 15000;
const CHROMIUM_POLL_MS = 50;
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
const { ptStealth } = require(path.join(path.dirname(process.argv[1]), 'stealth.cjs'));

/** The init script for one kind of global: the fingerprint's values only, as JSON. */
const scriptFor = (f, inWorker) => `(${ptStealth.toString()})(${JSON.stringify({
  deviceMemory: f?.deviceMemory, webgl: f?.webgl, voices: f?.voices, network: f?.network,
})}, ${inWorker});`;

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

  const pageScript = scriptFor(fp, false), workerScript = scriptFor(fp, true);

  /** Everything for one target, sent in one go (a session runs its commands in order), the
   *  release last. A command a target type does not have answers an error, which is ignored. */
  function prepare(ws, f, { sessionId: s, targetInfo: t, waitingForDebugger }) {
    const q = (method, params) => send(ws, method, params, s);
    const ua = { userAgent: f.userAgent, platform: f.navigatorPlatform, userAgentMetadata: f.uaMetadata };
    const all = [];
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
        q('Runtime.evaluate', { expression: workerScript, silent: true }),
      );
    }
    if (waitingForDebugger) all.push(q('Runtime.runIfWaitingForDebugger'));
    Promise.all(all).catch(() => {});
  }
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
  const f = cdpFilter();
  if (f === false) return refuse(c, '503 Service Unavailable');
  let req = 'GET ' + path + ' HTTP/1.1\r\nHost: 127.0.0.1:' + CHROMIUM_PORT + '\r\n';
  for (let i = 0; i < q.rawHeaders.length; i += 2) {
    const h = q.rawHeaders[i].toLowerCase();
    if (keep.has(h) && !(f && h === 'sec-websocket-extensions')) req += q.rawHeaders[i] + ': ' + q.rawHeaders[i + 1] + '\r\n';
  }
  const u = net.connect(CHROMIUM_PORT, '127.0.0.1');
  const end = () => { u.destroy(); c.destroy(); };
  u.on('error', end); u.on('close', end); c.on('close', end);
  u.on('connect', () => {
    u.setNoDelay(true); c.setNoDelay(true);
    u.write(req + '\r\n');
    if (f) return f.relay(c, u, head, log);
    if (head && head.length) u.write(head);
    u.pipe(c); c.pipe(u);
  });
});
srv.listen(PORT, process.env.PT_PROXY_HOST || '0.0.0.0');
startInjector();
