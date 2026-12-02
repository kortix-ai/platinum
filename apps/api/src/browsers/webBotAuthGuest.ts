// The in-guest half of Web Bot Auth: a small Node script beside Chromium that
// adds an HTTP Message Signature (RFC 9421, the web-bot-auth profile) to every
// http(s) request the browser sends. It holds no key: it asks the control
// plane to sign an authority (browsers/webBotAuth.ts) and reuses the answer for
// that authority until shortly before it expires.
//
// Why here and in this way: the signature has to go on after TLS is chosen and
// inside the browser, so a forward proxy (which sees only CONNECT for https)
// cannot add it without breaking TLS, and an extension's declarative rules
// cannot compute a per-request value. The browser's own DevTools Fetch domain
// can: one connection to Chromium's browser target on 127.0.0.1:9222 with
// Fetch.enable pauses every request of every tab and worker before it is sent,
// and Fetch.continueRequest sends it on with the three headers added.
//
// argv: <config.json> <ready-file> [DevTools host:port, default 127.0.0.1:9222].
// The config is {"endpoint","token"}, root's and 0600 (Chromium runs as another user and cannot read it). The ready file
// is written once interception is on, which the create waits for.
//
// What it costs (measured against the same Chromium unsigned): every header value is the
// same, but the headers a request is continued with go out in DevTools' sorted order rather
// than Chromium's own; CDP gives them as an unordered object and has no add-only call. A
// browser that signs says it is automated, so its header order is not hidden; a request
// left alone (data:, a caller's own Signature) keeps the native order.
//
// A request is never held for the signer: any failure to get a signature
// (control plane slow or down, token refused) sends it on unsigned, and an
// authority that failed is not asked again for MISS_MS. A request that already
// carries a Signature header (the caller signs it themselves) is left as it is.
// The script exits when Chromium's connection closes; the supervisor starts it
// again, so a Chromium restart is followed within a few seconds.
//
// Never logs a token or a signature.

export const WBA_SIGNER_SCRIPT = String.raw`
const fs = require('fs');
const [configPath, readyPath, devtools = '127.0.0.1:9222'] = process.argv.slice(2);
let cfg;
try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch { process.exit(3); }
if (!cfg || typeof cfg.endpoint !== 'string' || typeof cfg.token !== 'string') process.exit(3);

const ASK_MS = 2500;
const MISS_MS = 10000;
const EARLY_S = 15;
// Headers Fetch.continueRequest is not given back. Ours are replaced. Referer and Cookie
// are left to Chromium, which adds both after interception: a Referer given back becomes an
// explicit header that a cross-origin redirect no longer trims to the origin (measured: the
// full URL went to the other origin), and the Cookie it adds is the jar's own.
const DROP = /^(signature(-input|-agent)?|referer|cookie)$/i;
const cache = new Map();

function ask(authority) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ASK_MS);
  return fetch(cfg.endpoint, {
    method: 'POST', signal: ctl.signal,
    headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
    body: JSON.stringify({ authority }),
  }).then(async (r) => {
    if (!r.ok) throw new Error('sign answered ' + r.status);
    const b = await r.json();
    if (!b || !b.headers || typeof b.expires !== 'number') throw new Error('sign answered no headers');
    return b;
  }).finally(() => clearTimeout(t));
}

async function headersFor(authority) {
  const now = Date.now() / 1000;
  const c = cache.get(authority);
  if (c && c.p) return c.p;
  if (c && c.until > now) return c.headers;
  const p = ask(authority).then((b) => {
    cache.set(authority, { headers: b.headers, until: b.expires - EARLY_S });
    return b.headers;
  }, (e) => {
    cache.set(authority, { headers: null, until: Date.now() / 1000 + MISS_MS / 1000 });
    console.error('[pt-wba] no signature for a request (' + e.message + '); sent unsigned');
    return null;
  });
  cache.set(authority, { p });
  if (cache.size > 2000) for (const [k, v] of cache) { if (!v.p && v.until <= now) cache.delete(k); }
  return p;
}

async function main() {
  const version = await (await fetch('http://' + devtools + '/json/version')).json();
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  let seq = 0;
  const send = (method, params) => ws.send(JSON.stringify({ id: ++seq, method, params }));
  ws.onclose = ws.onerror = () => process.exit(0);
  ws.onopen = () => {
    const id = seq + 1;
    send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === id) {
        if (m.error) { console.error('[pt-wba] Fetch.enable failed: ' + m.error.message); process.exit(1); }
        fs.writeFileSync(readyPath, '1');
        return;
      }
      if (m.method === 'Fetch.requestPaused') paused(m.params).catch(() => send('Fetch.continueRequest', { requestId: m.params.requestId }));
    };
  };
  async function paused({ requestId, request }) {
    let u = null;
    try { u = new URL(request.url); } catch {}
    const hs = request.headers || {};
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || Object.keys(hs).some((k) => /^signature$/i.test(k))) {
      return send('Fetch.continueRequest', { requestId });
    }
    const add = await headersFor(u.host);
    if (!add) return send('Fetch.continueRequest', { requestId });
    const headers = [];
    for (const [name, value] of Object.entries(hs)) if (!DROP.test(name)) headers.push({ name, value: String(value) });
    for (const [name, value] of Object.entries(add)) headers.push({ name, value });
    send('Fetch.continueRequest', { requestId, headers });
  }
}
main().catch((e) => { console.error('[pt-wba] ' + e.message); process.exit(1); });
`;
