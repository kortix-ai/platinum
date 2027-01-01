// The in-guest half of a browser's proxy: a small Node forwarder Chromium uses as
// its proxy on 127.0.0.1, which adds the upstream's credentials itself.
//
// Chromium's --proxy-server takes no credentials, and of the two ways to give it
// some, this one is used:
//
//   - CDP Fetch.authRequired needs a CDP client attached to every target for the
//     browser's whole life (service workers and popups included), competes with
//     the customer's own Fetch.enable, and covers HTTP proxies only: Chromium has
//     no SOCKS5 authentication at all.
//   - A local forwarder holds the credentials outside Chromium, speaks HTTP CONNECT,
//     HTTPS and SOCKS5 (RFC 1928 + RFC 1929 username/password) upstream, and works
//     the same whatever the customer does over CDP. Chromium only ever sees
//     http://127.0.0.1:<port>, with no credentials on its command line.
//
// Chromium sends every request to the forwarder (CONNECT for TLS and WebSockets,
// absolute-URI requests for plain HTTP), so names are resolved by the upstream,
// never in the guest. The forwarder runs as `nobody` and reads its config from a
// file only `nobody` can read: a renderer (Chromium runs with --no-sandbox, as the
// image's user) cannot read the credentials.
//
//   node fwd.js serve <conf>        listen on 127.0.0.1:<conf.l> until killed
//   node fwd.js probe <conf>|direct <url>  one HTTPS GET of <url> through the upstream; prints
//                                   {"ok":true,"status":n,"body":{...}|null} or
//                                   {"ok":false,"code":"proxy_auth_failed"|"proxy_unreachable"|"proxy_refused","error":"..."}
//
// Nothing it prints or logs carries the credentials. Its probe sends curl's User-Agent: a
// distinct one would mark every residential exit it is run through as Platinum's to the lookup
// services (ipinfo.io and the rest), and nothing keys on it.

export const PROXY_FORWARDER_JS = String.raw`
'use strict';
const net = require('net'), tls = require('tls'), http = require('http'), fs = require('fs');
const [mode, confPath, probeUrl] = process.argv.slice(2);
// 'direct': no upstream (a probe of a managed proxy, which the host applies outside the guest).
const up = confPath === 'direct' ? { s: 'direct' } : JSON.parse(fs.readFileSync(confPath, 'utf8'));
const STEP_MS = 15000;
// What curl sends: the lookup services see a common client, not one that labels the exit as ours.
const PROBE_UA = 'curl/8.5.0';
const basic = up.u != null ? 'Basic ' + Buffer.from(up.u + ':' + (up.w || '')).toString('base64') : null;

class ProxyErr extends Error { constructor(code, msg) { super(msg); this.code = code; } }

function dial() {
  return new Promise((resolve, reject) => {
    const s = up.s === 'https'
      ? tls.connect({ host: up.h, port: up.p, servername: net.isIP(up.h) ? undefined : up.h, ALPNProtocols: ['http/1.1'] })
      : net.connect(up.p, up.h);
    const t = setTimeout(() => { s.destroy(); reject(new ProxyErr('proxy_unreachable', 'the proxy did not answer in time')); }, STEP_MS);
    s.once(up.s === 'https' ? 'secureConnect' : 'connect', () => { clearTimeout(t); s.setNoDelay(true); resolve(s); });
    s.once('error', (e) => { clearTimeout(t); reject(new ProxyErr('proxy_unreachable', 'cannot reach the proxy (' + (e.code || 'error') + ')')); });
  });
}

// Reads exactly what a handshake needs, then hands the socket back with anything
// read past it pushed back in front.
function reader(s) {
  let buf = Buffer.alloc(0), want = null, done = null, fail = null;
  const t = setTimeout(() => fail && fail(new ProxyErr('proxy_unreachable', 'the proxy stopped answering')), STEP_MS);
  const check = () => { if (!want) return; const n = want(buf); if (n >= 0) { const got = buf.subarray(0, n); buf = buf.subarray(n); want = null; done(got); } };
  const onData = (d) => { buf = Buffer.concat([buf, d]); if (buf.length > 65536) return fail(new ProxyErr('proxy_refused', 'the proxy answer is too long')); check(); };
  const onEnd = () => fail && fail(new ProxyErr('proxy_refused', 'the proxy closed the connection'));
  s.on('data', onData); s.on('end', onEnd); s.on('error', onEnd);
  return {
    read: (fn) => new Promise((res, rej) => { want = fn; done = res; fail = rej; check(); }),
    bytes: (n) => (b) => b.length >= n ? n : -1,
    release() { clearTimeout(t); s.removeListener('data', onData); s.removeListener('end', onEnd); s.removeListener('error', onEnd); s.pause(); if (buf.length) s.unshift(buf); return s; },
  };
}

async function connectTunnel(host, port) {
  if (up.s === 'direct') return new Promise((resolve, reject) => {
    const s = net.connect(port, host, () => { s.pause(); resolve(s); });
    s.once('error', (e) => reject(new ProxyErr('proxy_unreachable', 'cannot connect (' + (e.code || 'error') + ')')));
  });
  const s = await dial();
  try {
    const r = reader(s);
    if (up.s === 'socks5') {
      s.write(Buffer.from(basic ? [5, 2, 0, 2] : [5, 1, 0]));
      const [, method] = await r.read(r.bytes(2));
      if (method === 2) {
        const u = Buffer.from(up.u || ''), w = Buffer.from(up.w || '');
        s.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([w.length]), w]));
        const [, st] = await r.read(r.bytes(2));
        if (st !== 0) throw new ProxyErr('proxy_auth_failed', 'the proxy refused the username and password');
      } else if (method !== 0) {
        throw new ProxyErr(method === 0xff && !basic ? 'proxy_auth_failed' : 'proxy_refused', 'the proxy accepts none of the offered sign-in methods');
      }
      const v = net.isIP(host);
      const addr = v === 4 ? Buffer.from([1, ...host.split('.').map(Number)])
        : v === 6 ? Buffer.concat([Buffer.from([4]), ip6(host)])
        : Buffer.concat([Buffer.from([3, Buffer.byteLength(host)]), Buffer.from(host)]);
      s.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, Buffer.from([port >> 8, port & 255])]));
      const head = await r.read(r.bytes(5));
      if (head[1] !== 0) throw new ProxyErr('proxy_refused', 'the proxy refused the connection (SOCKS reply ' + head[1] + ')');
      const rest = head[3] === 1 ? 4 + 2 - 1 : head[3] === 4 ? 16 + 2 - 1 : head[4] + 2;
      await r.read(r.bytes(rest));
    } else {
      const target = (net.isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port;
      s.write('CONNECT ' + target + ' HTTP/1.1\r\nHost: ' + target + '\r\n' + (basic ? 'Proxy-Authorization: ' + basic + '\r\n' : '') + '\r\n');
      const head = (await r.read((b) => { const i = b.indexOf('\r\n\r\n'); return i < 0 ? -1 : i + 4; })).toString('latin1');
      const status = Number((/^HTTP\/1\.[01] (\d{3})/.exec(head) || [])[1] || 0);
      // 407 is the standard answer; some proxies send 401 for a bad Proxy-Authorization.
      if (status === 407 || status === 401) throw new ProxyErr('proxy_auth_failed', 'the proxy refused the username and password (' + status + ')');
      if (status < 200 || status > 299) throw new ProxyErr('proxy_refused', 'the proxy refused the connection (' + (status || 'no status') + ')');
    }
    return r.release();
  } catch (e) { s.destroy(); throw e; }
}

function ip6(a) {
  const [l, r = ''] = a.split('::');
  const p = (x) => x ? x.split(':') : [];
  const L = p(l), R = p(r), mid = Array(8 - L.length - R.length).fill('0');
  const out = Buffer.alloc(16);
  [...L, ...(a.includes('::') ? mid : []), ...R].forEach((h, i) => out.writeUInt16BE(parseInt(h, 16) || 0, i * 2));
  return out;
}

// Hop-by-hop headers of a request to a proxy, never passed on.
const HOP = new Set(['proxy-authorization', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const pairs = (raw, drop) => { const o = []; for (let i = 0; i < raw.length; i += 2) if (!drop.has(raw[i].toLowerCase())) o.push(raw[i], raw[i + 1]); return o; };

function serve() {
  const srv = http.createServer(async (q, res) => {
    let u;
    try { u = new URL(q.url); } catch { u = null; }
    if (!u || u.protocol !== 'http:') { res.writeHead(400, { 'content-length': 0 }).end(); return; }
    const port = Number(u.port || 80);
    const headers = pairs(q.rawHeaders, HOP);
    const opts = { method: q.method, headers };
    let sock;
    try {
      if (up.s === 'socks5') { sock = await connectTunnel(u.hostname.replace(/^\[|\]$/g, ''), port); opts.path = u.pathname + u.search; }
      else { sock = await dial(); opts.path = q.url; if (basic) headers.push('Proxy-Authorization', basic); }
    } catch { res.writeHead(502, { 'content-length': 0 }).end(); return; }
    sock.resume();
    const pq = http.request({ ...opts, createConnection: () => sock }, (pr) => {
      res.writeHead(pr.statusCode, pr.statusMessage, pairs(pr.rawHeaders, new Set(['proxy-connection', 'keep-alive'])));
      pr.pipe(res);
    });
    pq.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-length': 0 }); res.end(); });
    res.on('close', () => sock.destroy());
    q.pipe(pq);
  });
  srv.on('connect', async (q, c, head) => {
    c.on('error', () => {});
    const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(q.url || '');
    if (!m) return c.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
    let t;
    try { t = await connectTunnel(m[1], Number(m[2])); }
    catch (e) { return c.end('HTTP/1.1 ' + (e.code === 'proxy_auth_failed' ? '407 Proxy Authentication Required' : '502 Bad Gateway') + '\r\nContent-Length: 0\r\n\r\n'); }
    t.on('error', () => c.destroy()); c.on('close', () => t.destroy()); t.on('close', () => c.destroy());
    c.setNoDelay(true);
    c.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) t.write(head);
    t.pipe(c); c.pipe(t); t.resume();
  });
  srv.on('clientError', (e, s) => s.destroy());
  srv.listen(up.l, '127.0.0.1');
}

async function probe() {
  const say = (o) => { process.stdout.write(JSON.stringify(o) + '\n'); process.exit(o.ok ? 0 : 1); };
  const u = new URL(probeUrl);
  let s;
  try { s = await connectTunnel(u.hostname, Number(u.port || 443)); }
  catch (e) { return say({ ok: false, code: e.code || 'proxy_unreachable', error: e.message }); }
  // The proxy works from here on: a lookup that fails still answers ok, with no body.
  const t = tls.connect({ socket: s, servername: u.hostname, ALPNProtocols: ['http/1.1'] });
  s.resume();
  const timer = setTimeout(() => { t.destroy(); say({ ok: true, status: 0, body: null }); }, STEP_MS);
  let raw = Buffer.alloc(0);
  t.on('secureConnect', () => t.write('GET ' + u.pathname + u.search + ' HTTP/1.1\r\nHost: ' + u.host + '\r\nAccept: application/json\r\nUser-Agent: ' + PROBE_UA + '\r\nConnection: close\r\n\r\n'));
  t.on('data', (d) => { if (raw.length < 65536) raw = Buffer.concat([raw, d]); });
  t.on('error', () => { clearTimeout(timer); say({ ok: true, status: 0, body: null }); });
  t.on('end', () => {
    clearTimeout(timer);
    const i = raw.indexOf('\r\n\r\n');
    const head = raw.subarray(0, Math.max(i, 0)).toString('latin1');
    const status = Number((/^HTTP\/1\.[01] (\d{3})/.exec(head) || [])[1] || 0);
    let body = raw.subarray(i + 4);
    if (/\r\ntransfer-encoding:\s*chunked/i.test(head)) {
      const out = [];
      for (let rest = body; ;) {
        const j = rest.indexOf('\r\n'); const n = parseInt(rest.subarray(0, j).toString('latin1'), 16);
        if (!(n > 0)) break;
        out.push(rest.subarray(j + 2, j + 2 + n)); rest = rest.subarray(j + 2 + n + 2);
      }
      body = Buffer.concat(out);
    }
    let json = null;
    try { json = JSON.parse(body.toString('utf8')); } catch {}
    say({ ok: true, status, body: json && typeof json === 'object' ? json : null });
  });
}

// A fault in one connection must not take the others down; only its code is logged.
process.on('uncaughtException', (e) => { console.error('[pt-proxy] ' + ((e && e.code) || 'internal error')); });

if (mode === 'serve') serve(); else if (mode === 'probe') probe(); else process.exit(2);
`;
