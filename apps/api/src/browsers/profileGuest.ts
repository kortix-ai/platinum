// The in-guest half of saved profiles: a small Node script run inside the
// browser's sandbox (execInvm) that talks plain CDP to Chromium's own DevTools
// endpoint on 127.0.0.1:9222. It depends on nothing of the browser server's
// HTTP API, only on Chromium and the image's `node` (22: global fetch and
// WebSocket).
//
//   capture <user-data-dir>  prints {"ok":true,"state":{cookies,origins}}
//   load <state-file>        reads and deletes the file, prints {"ok":true,"cookies":n,"origins":n}
//
// Either prints {"ok":false,"error":"..."} and exits 1 on failure. Errors never
// carry a cookie or storage value.
//
// The state is Playwright's storageState shape. Cookies go through the
// browser-wide Storage domain, so httpOnly and session cookies are included.
// localStorage lives per origin, so it is read and written from a scratch tab
// navigated to each origin with every request answered by an empty page: no
// site code runs, nothing reaches the network, and a value is written once
// (the site's own later writes stand). The tab is closed afterwards.
//
// Chromium cannot list the origins that hold localStorage, so capture asks
// four places and keeps the origins that turn out to hold items, in this order:
// the open tabs and frames, each tab's history, the origin keys of the
// profile's localStorage database on disk, then guesses from cookie domains.
// Chromium writes localStorage to disk a few seconds late, so a site a tab
// left just before the save is found only through the tab's history. The
// guesses come last because most hold nothing: they never push a known origin
// past the MAX_PROFILE_ORIGINS cap.
//
// The answer is one JSON line that can be megabytes long, written to a pipe.
// The script exits only once all of it is written: exiting sooner cuts it at
// the pipe's 64 KiB.

/** Most origins a capture visits, and so most a profile holds (profiles.ts). The script's MAX_ORIGINS. */
export const MAX_PROFILE_ORIGINS = 400;

export const PROFILE_GUEST_SCRIPT = String.raw`
const fs = require('fs');
const [mode, arg, waitArg] = process.argv.slice(1);
const CALL_MS = 15000;
const MAX_ORIGINS = 400;

function fail(msg) { process.stdout.write(JSON.stringify({ ok: false, error: msg }) + '\n'); process.exit(1); }

// A load can start while Chromium is still starting (a restored browser's create loads the
// profile right after the restore, not after waiting for Chromium): it asks every POLL_MS for up to
// the wait it is given (argv, the create's own wait for Chromium), each ask for at most 2 s. A capture
// finds Chromium running and asks once. A Chromium that never answers exits 3, which the control
// plane reports as a start that failed, not as the profile's fault.
const POLL_MS = 50;
const WAIT_MS = mode === 'load' ? Math.max(0, Number(waitArg) || 0) : 0;
const PORT = /^[0-9]{1,5}$/.test(process.env.PT_PROFILE_CDP_PORT || '') ? process.env.PT_PROFILE_CDP_PORT : '9222';

async function connect() {
  let version;
  const end = Date.now() + WAIT_MS;
  for (;;) {
    try { version = await (await fetch('http://127.0.0.1:' + PORT + '/json/version', { signal: AbortSignal.timeout(2000) })).json(); break; }
    catch {
      if (Date.now() >= end) {
        process.stdout.write(JSON.stringify({ ok: false, error: 'Chromium is not answering on its DevTools endpoint' }) + '\n');
        process.exit(3);
      }
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  // Only Chromium's own browser endpoint on this port: whatever answers is not trusted to name another.
  if (typeof version.webSocketDebuggerUrl !== 'string' || !version.webSocketDebuggerUrl.startsWith('ws://127.0.0.1:' + PORT + '/devtools/browser/')) {
    fail('the DevTools endpoint named an unexpected address');
  }
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('cannot open the DevTools connection')); });
  let seq = 0;
  const pending = new Map();
  const handlers = new Set();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id); clearTimeout(p.t);
      if (m.error) p.reject(new Error(p.method + ': ' + (m.error.message || 'failed'))); else p.resolve(m.result);
    } else for (const h of handlers) h(m);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    const t = setTimeout(() => { pending.delete(id); reject(new Error(method + ': no answer')); }, CALL_MS);
    pending.set(id, { resolve, reject, method, t });
    ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
  });
  return { ws, send, handlers };
}

// A background tab whose every request is answered by an empty page, so
// visiting an origin runs none of its code and never leaves the guest.
async function scratchTab(cdp) {
  const { send, handlers } = cdp;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', background: true });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  let loaded = null;
  const onEvent = (m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Fetch.requestPaused') {
      send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: '' }, sessionId).catch(() => {});
    } else if (m.method === 'Page.loadEventFired' && loaded) loaded();
  };
  handlers.add(onEvent);
  await send('Page.enable', {}, sessionId);
  await send('Network.enable', {}, sessionId);
  await send('Network.setBypassServiceWorker', { bypass: true }, sessionId);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
  return {
    // True when the tab now shows an empty page of exactly this origin.
    async open(origin) {
      const done = new Promise((resolve) => { loaded = resolve; setTimeout(resolve, CALL_MS); });
      const nav = await send('Page.navigate', { url: origin + '/' }, sessionId);
      if (nav.errorText) return false;
      await done; loaded = null;
      const r = await send('Runtime.evaluate', { expression: 'location.origin', returnByValue: true }, sessionId);
      return r.result && r.result.value === origin;
    },
    async evaluate(expression) {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error('the page refused the storage call');
      return r.result.value;
    },
    async close() { handlers.delete(onEvent); await send('Target.closeTarget', { targetId }).catch(() => {}); },
  };
}

const httpOrigin = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.origin : null; } catch { return null; } };

// The origins a tab has shown, newest first. Best effort: a tab that closes meanwhile adds none.
async function historyOrigins(cdp, targetId) {
  let sessionId;
  try {
    ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true }));
    const { entries } = await cdp.send('Page.getNavigationHistory', {}, sessionId);
    return (entries || []).map((e) => httpOrigin(e.url)).filter(Boolean).reverse();
  } catch { return []; }
  finally { if (sessionId) await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {}); }
}

// Known places first, cookie guesses last, deduplicated before the cap.
async function candidateOrigins(cdp, cookies, userDataDir) {
  const out = new Set();
  const { targetInfos } = await cdp.send('Target.getTargets');
  for (const t of targetInfos) if (t.type === 'page' || t.type === 'iframe') { const o = httpOrigin(t.url); if (o) out.add(o); }
  const pages = targetInfos.filter((t) => t.type === 'page');
  for (const list of await Promise.all(pages.map((t) => historyOrigins(cdp, t.targetId)))) for (const o of list) out.add(o);
  const dir = userDataDir + '/Default/Local Storage/leveldb';
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /\.(log|ldb)$/.test(f)); } catch {}
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(dir + '/' + f).toString('latin1'); } catch { continue; }
    for (const m of text.matchAll(/META:(https?:\/\/[A-Za-z0-9.\-\[\]:]+)/g)) { const o = httpOrigin(m[1]); if (o) out.add(o); }
  }
  for (const c of cookies) {
    const host = c.domain.replace(/^\./, '');
    for (const o of ['https://' + host, 'http://' + host]) out.add(o);
    if (c.domain.startsWith('.')) out.add('https://www.' + host);
  }
  return [...out].slice(0, MAX_ORIGINS);
}

const READ_STORAGE = '(() => { const out = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); out.push({ name: k, value: localStorage.getItem(k) }); } return out; })()';

async function capture(cdp, userDataDir) {
  const { cookies: raw } = await cdp.send('Storage.getCookies');
  // Partitioned cookies are left out: loading one unpartitioned would widen where it is sent.
  const cookies = raw.filter((c) => !c.partitionKey).map((c) => ({
    name: c.name, value: c.value, domain: c.domain, path: c.path,
    expires: c.session ? -1 : c.expires, httpOnly: !!c.httpOnly, secure: !!c.secure, sameSite: c.sameSite || 'Lax',
  }));
  // Before the scratch tab exists, so its own blank page is not among the tabs asked.
  const candidates = await candidateOrigins(cdp, cookies, userDataDir);
  const tab = await scratchTab(cdp);
  const origins = [];
  try {
    for (const origin of candidates) {
      if (!(await tab.open(origin))) continue;
      const localStorage = await tab.evaluate(READ_STORAGE);
      if (localStorage.length) origins.push({ origin, localStorage });
    }
  } finally { await tab.close(); }
  return { cookies, origins };
}

async function load(cdp, state) {
  const cookies = (state.cookies || []).map((c) => {
    const p = { name: c.name, value: c.value, domain: c.domain, path: c.path || '/', httpOnly: !!c.httpOnly, secure: !!c.secure };
    if (c.sameSite) p.sameSite = c.sameSite;
    if (typeof c.expires === 'number' && c.expires > 0) p.expires = c.expires;
    return p;
  });
  if (cookies.length) await cdp.send('Storage.setCookies', { cookies });
  let origins = 0;
  const wanted = (state.origins || []).filter((o) => o.localStorage && o.localStorage.length);
  if (!wanted.length) return { cookies: cookies.length, origins };
  const tab = await scratchTab(cdp);
  try {
    for (const o of wanted) {
      if (!(await tab.open(o.origin))) throw new Error('could not open a page of ' + o.origin);
      await tab.evaluate('((items) => { for (const i of items) localStorage.setItem(i.name, i.value); return true; })(' + JSON.stringify(o.localStorage) + ')');
      origins++;
    }
  } finally { await tab.close(); }
  return { cookies: cookies.length, origins };
}

// The success answer: exits once the whole line is written (the pipe takes 64 KiB at a time).
function done(answer) { process.stdout.write(JSON.stringify(answer) + '\n', (e) => process.exit(e ? 1 : 0)); }

(async () => {
  if (mode === 'capture') {
    const cdp = await connect();
    const state = await capture(cdp, arg);
    done({ ok: true, state });
  } else if (mode === 'load') {
    let text = null;
    try { text = fs.readFileSync(arg, 'utf8'); } catch {}
    try { fs.unlinkSync(arg); } catch {}
    let state;
    try { state = JSON.parse(text); } catch {}
    if (!state || typeof state !== 'object') fail('the profile state could not be read');
    const cdp = await connect();
    const r = await load(cdp, state);
    done({ ok: true, ...r });
  } else fail('unknown mode');
})().catch((e) => fail(String(e && e.message || e)));
`;

/** argv for execInvm: capture the running browser's cookies and localStorage. */
export const captureCmd = (userDataDir: string): string[] => ['node', '-e', PROFILE_GUEST_SCRIPT, 'capture', userDataDir];

/** argv for execInvm: load the state file (written just before, deleted by the script), waiting up
 *  to `waitMs` for Chromium to answer first. */
export const loadCmd = (statePath: string, waitMs = 0): string[] => ['node', '-e', PROFILE_GUEST_SCRIPT, 'load', statePath, String(waitMs)];
