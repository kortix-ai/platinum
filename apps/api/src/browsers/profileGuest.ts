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
// three places and keeps the origins that turn out to hold items: the open
// tabs and frames, the cookie domains, and the origin keys of the profile's
// localStorage database on disk (recent writes may not be on disk yet, which
// the open tabs cover).

export const PROFILE_GUEST_SCRIPT = String.raw`
const fs = require('fs');
const [mode, arg] = process.argv.slice(1);
const CALL_MS = 15000;
const MAX_ORIGINS = 400;

function fail(msg) { process.stdout.write(JSON.stringify({ ok: false, error: msg }) + '\n'); process.exit(1); }

async function connect() {
  let version;
  try { version = await (await fetch('http://127.0.0.1:9222/json/version')).json(); }
  catch { fail('Chromium is not answering on its DevTools endpoint'); }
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

async function candidateOrigins(cdp, cookies, userDataDir) {
  const out = new Set();
  const { targetInfos } = await cdp.send('Target.getTargets');
  for (const t of targetInfos) if (t.type === 'page' || t.type === 'iframe') { const o = httpOrigin(t.url); if (o) out.add(o); }
  for (const c of cookies) {
    const host = c.domain.replace(/^\./, '');
    for (const o of ['https://' + host, 'http://' + host]) out.add(o);
    if (c.domain.startsWith('.')) out.add('https://www.' + host);
  }
  const dir = userDataDir + '/Default/Local Storage/leveldb';
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /\.(log|ldb)$/.test(f)); } catch {}
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(dir + '/' + f).toString('latin1'); } catch { continue; }
    for (const m of text.matchAll(/META:(https?:\/\/[A-Za-z0-9.\-\[\]:]+)/g)) { const o = httpOrigin(m[1]); if (o) out.add(o); }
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
  const tab = await scratchTab(cdp);
  const origins = [];
  try {
    for (const origin of await candidateOrigins(cdp, cookies, userDataDir)) {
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

(async () => {
  if (mode === 'capture') {
    const cdp = await connect();
    const state = await capture(cdp, arg);
    process.stdout.write(JSON.stringify({ ok: true, state }) + '\n');
  } else if (mode === 'load') {
    let text = null;
    try { text = fs.readFileSync(arg, 'utf8'); } catch {}
    try { fs.unlinkSync(arg); } catch {}
    let state;
    try { state = JSON.parse(text); } catch {}
    if (!state || typeof state !== 'object') fail('the profile state could not be read');
    const cdp = await connect();
    const r = await load(cdp, state);
    process.stdout.write(JSON.stringify({ ok: true, ...r }) + '\n');
  } else fail('unknown mode');
  process.exit(0);
})().catch((e) => fail(String(e && e.message || e)));
`;

/** argv for execInvm: capture the running browser's cookies and localStorage. */
export const captureCmd = (userDataDir: string): string[] => ['node', '-e', PROFILE_GUEST_SCRIPT, 'capture', userDataDir];

/** argv for execInvm: load the state file (written just before, deleted by the script). */
export const loadCmd = (statePath: string): string[] => ['node', '-e', PROFILE_GUEST_SCRIPT, 'load', statePath];
