// A browser's proxy: what a create may ask for, what reads show of it, the geo it
// starts with, the in-guest forwarder run for real (node, as in the guest)
// against stand-in HTTP and SOCKS5 upstreams that demand a username and password,
// and the guest step (applyProxy) over a stand-in guest.
//
// Installs a module mock (../invmAgent): run in its own process (scripts/test-files.sh does).

import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR, guestFiles } from './image';
import { PROXY_FORWARDER_JS } from './proxyGuest';
import { applyProxy, checkProxy, switchesInForceCmd, EXIT_CHECK_URL, fingerprintLaunch, forwarderConfig, GEO_LOOKUP_URL, LAUNCH_FP_FILE, launchEnv, launchFlags, openUpstream, parseServer, ProxyInput, proxyView, resolveProxy, sealUpstream, sandboxNetwork } from './proxy';
import { launchGeo, parseLookup } from './geo';
import { fingerprintFor } from './fingerprint';
import { BrowserError } from './service';
import { RESIDENTIAL_DEFAULT_BYPASS } from '../residentialProxy';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
const SECRET = 'hunter2-sekr3t';

// The guest as applyProxy sees it: a probe answers what `guestProbe` says for its URL (an Error
// is an exec that fails), every other step succeeds. `probed` is each probe's [conf, url].
type Answer = { exit_code?: number; stdout?: string } | Error;
let guestProbe: (url: string) => Answer = () => ({ exit_code: 0, stdout: '' });
const probed: [string, string][] = [];
const wroteFlags: string[] = [];
let switchCheckExit = 0;   // what the guest's switch check answers (proxy.ts switchesInForceCmd)
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (_sid: string, cmd: string[]) => {
    if ((cmd[2] ?? '').includes('*--disable-quic*')) return { ok: true, exit_code: switchCheckExit, stdout: '' };
    const m = /fwd\.js probe (\S+) '([^']+)'$/.exec(cmd[2] ?? '');
    if (!m) return { ok: true, exit_code: 0, stdout: '' };
    probed.push([m[1], m[2]]);
    const a = guestProbe(m[2]);
    if (a instanceof Error) throw a;
    return { ok: true, ...a };
  },
  writeFile: async (_sid: string, path: string, body: Uint8Array) => { if (path.endsWith('/flags')) wroteFlags.push(new TextDecoder().decode(body).trim()); },
  deletePath: async () => ({ ok: true }),
}));

const refusal = (f: () => unknown): BrowserError => {
  try { f(); } catch (e) { if (e instanceof BrowserError) return e; throw e; }
  throw new Error('not refused');
};

test('a custom proxy is scheme://host:port with credentials beside it or in the URL, never both', () => {
  expect(parseServer('socks5://10.0.0.1:1080')).toEqual({ scheme: 'socks5', host: '10.0.0.1', port: 1080 });
  expect(parseServer('socks5h://p.example')).toEqual({ scheme: 'socks5', host: 'p.example', port: 1080 });
  expect(parseServer('p.example:3128')).toEqual({ scheme: 'http', host: 'p.example', port: 3128 });
  expect(parseServer('https://[2001:db8::1]:8443')).toEqual({ scheme: 'https', host: '2001:db8::1', port: 8443 });
  expect(parseServer(`http://us%40er:${SECRET}@p.example:8080`)).toEqual({ scheme: 'http', host: 'p.example', port: 8080, username: 'us@er', password: SECRET });
  for (const bad of ['socks4://p:1', 'ftp://p:1', 'http://p:1/path', 'http://p:1?x=1', 'http://']) {
    expect(refusal(() => parseServer(bad)).code).toBe('proxy_invalid');
  }
  const both = refusal(() => checkProxy(ProxyInput.parse({ server: `http://u:${SECRET}@p:1`, username: 'u', password: SECRET })));
  expect(both.message).not.toContain(SECRET);
  expect(refusal(() => checkProxy(ProxyInput.parse({ server: 'http://p:1', password: SECRET }))).code).toBe('proxy_invalid');
  // No type: a server makes it custom. A credential past RFC 1929's 255 bytes is refused by the schema.
  expect(ProxyInput.parse({ server: 'http://p:1' })).toMatchObject({ type: 'custom' });
  expect(ProxyInput.safeParse({ type: 'custom', server: 'http://p:1', username: 'u', password: 'x'.repeat(256) }).success).toBe(false);
  expect(ProxyInput.safeParse({ type: 'custom', server: 'http://p:1', username: 'u\r\nX: y' }).success).toBe(false);
  expect(ProxyInput.safeParse({ type: 'managed', country: 'USA' }).success).toBe(false);
});

test('a managed proxy is the sandbox residential proxy, with the exit country lower-cased for it', () => {
  const p = resolveProxy(ProxyInput.parse({ type: 'managed', country: 'us' }));
  expect(p).toEqual({ type: 'managed', country: 'US' });
  expect(sandboxNetwork(p)).toEqual({ network: { residential_proxy: { country: 'us' } } });
  expect(sandboxNetwork(resolveProxy(ProxyInput.parse({ type: 'managed' })))).toEqual({ network: { residential_proxy: true } });
  // A custom proxy leaves the sandbox network alone: the guest forwarder carries it.
  expect(sandboxNetwork(resolveProxy(ProxyInput.parse({ server: 'http://p:1' })))).toEqual({});
  expect(sandboxNetwork(null)).toEqual({});
  expect(proxyView(p)).toEqual({ type: 'managed', server: null, authenticated: false, exit_ip: null, country: 'US', timezone: null, locale: null });
});

test('reads show the server and nothing that signs in; the credentials are only ever sealed', async () => {
  const p = resolveProxy(ProxyInput.parse({ server: 'socks5://p.example:1080', username: 'alice', password: SECRET, country: 'de' }));
  if (p.type !== 'custom') throw new Error('custom');
  const v = proxyView(p, { exitIp: '203.0.113.9', geo: launchGeo('DE') });
  expect(v).toEqual({ type: 'custom', server: 'socks5://p.example:1080', authenticated: true, exit_ip: '203.0.113.9', country: 'DE', timezone: 'Europe/Berlin', locale: 'de-DE' });
  expect(JSON.stringify(v)).not.toMatch(/alice|hunter2/);
  const sealed = sealUpstream(p.upstream, 'o', 'b');
  expect(JSON.stringify(sealed)).not.toMatch(/alice|hunter2/);
  expect(openUpstream(sealed, 'o', 'b')).toEqual(p.upstream);
  // Bound to its browser: the same ciphertext under another browser's row does not open.
  expect(() => openUpstream(sealed, 'o', 'other')).toThrow();
});

test('the geo follows the exit: the lookup zone within the country, else the country main zone', () => {
  expect(launchGeo('US', { country: 'US', timezone: 'America/Los_Angeles' }))
    .toEqual({ country: 'US', timezone: 'America/Los_Angeles', locale: 'en-US', languages: ['en-US', 'en'] });
  // The caller's country wins; a lookup zone outside it is not used.
  expect(launchGeo('FR', { country: 'US', timezone: 'America/Chicago' }).timezone).toBe('Europe/Paris');
  expect(launchGeo(null, parseLookup({ ip: '198.51.100.4', country: 'jp', timezone: 'Asia/Tokyo' })))
    .toEqual({ country: 'JP', timezone: 'Asia/Tokyo', locale: 'ja-JP', languages: ['ja-JP', 'ja', 'en-US', 'en'] });
  expect(launchGeo('US', { country: 'US', timezone: 'Not/AZone' }).timezone).toBe('America/New_York');
  expect(launchGeo(null, null)).toEqual({ country: null, timezone: null, locale: 'en-US', languages: ['en-US', 'en'] });
  expect(parseLookup({ query: '1.2.3.4', countryCode: 'BR', timezone: 'America/Sao_Paulo' })).toEqual({ ip: '1.2.3.4', country: 'BR', timezone: 'America/Sao_Paulo' });
  expect(launchFlags(launchGeo('DE'), 'custom')).toEqual([
    '--proxy-server=http://127.0.0.1:18120', '--webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic',
    '--lang=de-DE', '--accept-lang=de-DE,de,en-US,en',
  ]);
  expect(launchFlags(launchGeo('JP'), 'managed')).toEqual([
    '--webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic', '--lang=ja-JP', '--accept-lang=ja-JP,ja,en-US,en',
  ]);
  expect(launchFlags(launchGeo(null), null)).toEqual(['--lang=en-US', '--accept-lang=en-US,en']);
  // With a fingerprint on, the languages are its own: only the proxy's flags go in.
  expect(launchFlags(null, 'custom')).toEqual([
    '--proxy-server=http://127.0.0.1:18120', '--webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic',
  ]);
  expect(launchEnv(launchGeo('DE'))).toEqual(['TZ=Europe/Berlin', 'LANG=de_DE.UTF-8']);
  expect(launchEnv(launchGeo(null))).toEqual(['LANG=en_US.UTF-8']);
});

// ── the managed check ───────────────────────────────────────────────────────

const say = (o: object, exit = 0): Answer => ({ exit_code: exit, stdout: JSON.stringify(o) + '\n' });
const LOOKUP = { ok: true, status: 200, body: { ip: '198.51.100.20', country: 'US', timezone: 'America/Chicago' } };
// What a managed probe prints when the host took the connection and the exit carried nothing.
const NO_ANSWER = { ok: true, status: 0, body: null };
const GUEST_DNS_FAILED = { ok: false, code: 'proxy_unreachable', error: 'cannot connect (ENOTFOUND)' };
const managed = () => resolveProxy(ProxyInput.parse({ type: 'managed', country: 'US' }));
const guest = (f: (url: string) => Answer) => { guestProbe = f; probed.length = 0; wroteFlags.length = 0; };

test('the exit check leaves through the residential exit: another host than the lookup, on no bypass entry', () => {
  const check = new URL(EXIT_CHECK_URL), lookup = new URL(GEO_LOOKUP_URL);
  expect(check.protocol).toBe('https:');
  expect(check.hostname).not.toBe(lookup.hostname);
  // host-agent policy.go MatchOne: "*.x" matches a strict subdomain of x, any other entry exactly.
  const bypassed = (h: string) => RESIDENTIAL_DEFAULT_BYPASS.some((d) => (d.startsWith('*.') ? h.endsWith(d.slice(1)) : h === d));
  expect(bypassed('api.platinum.dev')).toBe(true);
  expect(bypassed(check.hostname)).toBe(false);
  expect(bypassed(lookup.hostname)).toBe(false);
});

test('a managed lookup that answers sets the exit, and nothing else is asked', async () => {
  guest(() => say(LOOKUP));
  const r = await applyProxy('sbx_t', managed());
  expect(r.exitIp).toBe('198.51.100.20');
  expect(r.geo.timezone).toBe('America/Chicago');
  expect(probed).toEqual([['direct', GEO_LOOKUP_URL]]);
});

test('a managed lookup that fails, through an exit that answers elsewhere, starts with no exit IP', async () => {
  // No answer from the lookup (down, slow, dropped), a guest that cannot resolve it, a failed exec:
  // the exit check answers, so the browser starts on the caller's country.
  for (const lookup of [say(NO_ANSWER), say(GUEST_DNS_FAILED, 1), new Error('exec timed out'), { exit_code: 137, stdout: '' }]) {
    guest((url) => (url === GEO_LOOKUP_URL ? lookup : say({ ok: true, status: 200, body: null })));
    const r = await applyProxy('sbx_t', managed());
    expect(r.exitIp).toBeNull();
    expect(r.geo).toEqual(launchGeo('US'));
    expect(probed).toEqual([['direct', GEO_LOOKUP_URL], ['direct', EXIT_CHECK_URL]]);
    expect(wroteFlags).toHaveLength(1);
  }
  // Any HTTP answer from the lookup proves the exit, whatever its status or body: no second request.
  for (const lookup of [{ ok: true, status: 403, body: null }, { ok: true, status: 429, body: { error: 'rate limited' } }, { ok: true, status: 200, body: null }, { ok: true, status: 200, body: { nope: 1 } }]) {
    guest(() => say(lookup));
    const r = await applyProxy('sbx_t', managed());
    expect(r.exitIp).toBeNull();
    expect(probed).toEqual([['direct', GEO_LOOKUP_URL]]);
  }
});

test('a managed exit that answers neither request fails with 502 proxy_exit_unreachable, before Chromium restarts', async () => {
  const cases: [Answer, Answer, string][] = [
    [say(NO_ANSWER), say(NO_ANSWER), 'answered through it.'],
    [say(NO_ANSWER), say(GUEST_DNS_FAILED, 1), '(cannot connect (ENOTFOUND))'],
    [new Error('exec timed out'), new Error('exec timed out'), '(the check could not run (exec timed out))'],
  ];
  for (const [lookup, check, why] of cases) {
    guest((url) => (url === GEO_LOOKUP_URL ? lookup : check));
    const e = await applyProxy('sbx_t', managed()).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(BrowserError);
    const b = e as BrowserError;
    expect([b.status, b.code]).toEqual([502, 'proxy_exit_unreachable']);
    expect(b.message).toContain('neither ipinfo.io nor www.cloudflare.com answered through it');
    expect(b.message).toContain(why);
    expect(probed).toEqual([['direct', GEO_LOOKUP_URL], ['direct', EXIT_CHECK_URL]]);
    expect(wroteFlags).toEqual([]);
  }
});

test('a managed check with the switches already in Chromium writes nothing and restarts nothing', async () => {
  guestProbe = () => ({ exit_code: 0, stdout: JSON.stringify({ ok: true, status: 200, body: { ip: '198.51.100.30', country: 'US' } }) });
  probed.length = 0; wroteFlags.length = 0;
  const r = await applyProxy('sbx_t', managed(), { geo: false, launch: false });
  expect(r.exitIp).toBe('198.51.100.30');
  expect(probed.map(([, u]) => u)).toEqual([GEO_LOOKUP_URL]);
  expect(wroteFlags).toEqual([]);
  // With the geo to apply (no fingerprint), the launch file is still written: launch false is only
  // for switches the env already carries.
  await applyProxy('sbx_t', managed(), { geo: true, launch: false });
  expect(wroteFlags.length).toBe(1);
});

test('a custom proxy keeps its own check: a tunnel whose lookup gets no answer passes, with no second request', async () => {
  guest(() => say(NO_ANSWER));
  const r = await applyProxy('sbx_t', resolveProxy(ProxyInput.parse({ server: 'http://p.example:3128' })));
  expect(r.exitIp).toBeNull();
  expect(probed).toEqual([['/var/lib/pt-browser-launch/upstream.json', GEO_LOOKUP_URL]]);
});

test('the supervisor starts the forwarder as nobody and Chromium with the launch settings', () => {
  // Switches a create already knows come from the env, and a launch file written later replaces them.
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) expect(sup).toContain('x=$PT_BROWSER_LAUNCH_FLAGS; [ -f $L/flags ] && x=$(cat $L/flags)');
  expect(BROWSER_SUPERVISOR).toContain('setpriv --reuid=nobody --regid=nogroup --clear-groups -- node $R/fwd.js serve $L/upstream.json');
  expect(BROWSER_SUPERVISOR).toContain('env $e HOME=/var/lib/platinum-browser setpriv --reuid=kernel');
  expect(BROWSER_SUPERVISOR).toMatch(/\$\(cat \$R\/chromium\.flags\) .*\$\{PT_BROWSER_SCREEN:\+"--screen-info=\$PT_BROWSER_SCREEN"\} \$x &/);
  expect(guestFiles(BROWSER_SUPERVISOR)['fwd.js']).toBeTruthy();
});

// ── the forwarder, for real ─────────────────────────────────────────────────

const dir = mkdtempSync(join(tmpdir(), 'pt-fwd-'));
const fwdPath = join(dir, 'fwd.js');
writeFileSync(fwdPath, PROXY_FORWARDER_JS);
const servers: { close(): void }[] = [];
const procs: { kill(): void }[] = [];
const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
const seen = { auth: [] as string[] };

// The site: plain HTTP, echoing what it was asked.
let sitePort = 0;
// An HTTP proxy that wants Basic alice:<SECRET>, CONNECTs to anything and forwards absolute URIs.
let httpUp = 0;
// A SOCKS5 proxy that wants RFC 1929 alice:<SECRET>.
let socksUp = 0;

beforeAll(async () => {
  const site = http.createServer((q, r) => r.end(JSON.stringify({ path: q.url, via: q.headers['x-via'] ?? null, pa: q.headers['proxy-authorization'] ?? null })));
  servers.push(site); sitePort = await listen(site);
  const want = 'Basic ' + Buffer.from(`alice:${SECRET}`).toString('base64');
  const hp = http.createServer((q, r) => {
    seen.auth.push(String(q.headers['proxy-authorization']));
    if (q.headers['proxy-authorization'] !== want) { r.writeHead(407).end(); return; }
    const u = new URL(q.url!);
    const { 'proxy-authorization': _drop, ...h } = q.headers;
    const f = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: q.method, headers: { ...h, 'x-via': 'http-up' } }, (fr) => { r.writeHead(fr.statusCode!, fr.headers); fr.pipe(r); });
    q.pipe(f);
  });
  hp.on('connect', (q, c, head) => {
    if (q.headers['proxy-authorization'] !== want) { c.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return; }
    const [h, p] = q.url!.split(':');
    const t = net.connect(Number(p), h, () => { c.write('HTTP/1.1 200 OK\r\n\r\n'); t.write(head); t.pipe(c); c.pipe(t); });
    t.on('error', () => c.destroy());
  });
  servers.push(hp); httpUp = await listen(hp);
  const sx = net.createServer((c) => {
    let stage = 0, buf = Buffer.alloc(0);
    c.on('data', function onData(d: Buffer) {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 2 + buf[1]) { const m = [...buf.subarray(2, 2 + buf[1])]; buf = buf.subarray(2 + buf[1]); c.write(Buffer.from([5, m.includes(2) ? 2 : 0xff])); stage = m.includes(2) ? 1 : 9; }
      if (stage === 1 && buf.length >= 2 && buf.length >= 3 + buf[1] && buf.length >= 3 + buf[1] + buf[2 + buf[1]]) {
        const ul = buf[1], u = buf.subarray(2, 2 + ul).toString(), pl = buf[2 + ul], p = buf.subarray(3 + ul, 3 + ul + pl).toString();
        buf = buf.subarray(3 + ul + pl);
        const ok = u === 'alice' && p === SECRET; c.write(Buffer.from([1, ok ? 0 : 1])); stage = ok ? 2 : 9;
      }
      if (stage === 2 && buf.length >= 7 && buf[3] === 3 && buf.length >= 7 + buf[4]) {
        const host = buf.subarray(5, 5 + buf[4]).toString(), port = buf.readUInt16BE(5 + buf[4]);
        buf = buf.subarray(7 + buf[4]); stage = 3; c.removeListener('data', onData);
        const t = net.connect(port, host === 'site.test' ? '127.0.0.1' : host, () => {
          c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])); if (buf.length) t.write(buf); t.pipe(c); c.pipe(t);
        });
        t.on('error', () => c.write(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])));
      }
    });
    c.on('error', () => {});
  });
  servers.push(sx); socksUp = await listen(sx);
});
afterAll(() => { for (const p of procs) p.kill(); for (const s of servers) s.close(); });

async function forwarder(scheme: 'http' | 'socks5', port: number, password = SECRET): Promise<number> {
  const probe = net.createServer();
  const l = await listen(probe);
  await new Promise((r) => probe.close(r));
  const conf = join(dir, `up-${scheme}-${l}.json`);
  writeFileSync(conf, forwarderConfig({ scheme, host: '127.0.0.1', port, username: 'alice', password }).replace(/"l":\d+/, `"l":${l}`));
  const p = Bun.spawn(['node', fwdPath, 'serve', conf], { stdout: 'pipe', stderr: 'pipe' });
  procs.push(p);
  for (let i = 0; i < 50; i++) {
    if (await new Promise((r) => { const s = net.connect(l, '127.0.0.1', () => { s.end(); r(true); }); s.on('error', () => r(false)); })) return l;
    await Bun.sleep(50);
  }
  throw new Error('forwarder did not listen');
}

/** The check, as the control plane runs it in the guest. Async: the upstreams live in this process. */
async function probe(conf: string, url: string): Promise<{ out: string; err: string }> {
  const p = Bun.spawn(['node', fwdPath, 'probe', conf, url], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  return { out, err };
}

/** A plain-HTTP GET through the forwarder, as Chromium sends one to its proxy. */
const viaProxy = (fwd: number, url: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const q = http.request({ host: '127.0.0.1', port: fwd, path: url, headers: { host: new URL(url).host, 'proxy-connection': 'keep-alive' } }, (r) => {
    let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => resolve({ status: r.statusCode!, body: b }));
  });
  q.on('error', reject); q.end();
});
/** A CONNECT through the forwarder, then one HTTP request inside the tunnel. */
const tunnelThrough = (fwd: number, target: string) => new Promise<{ status: string; body: string }>((resolve, reject) => {
  const s = net.connect(fwd, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
  let b = '', sent = false;
  s.on('data', (d) => {
    b += d;
    if (!sent && b.includes('\r\n\r\n')) {
      sent = true;
      if (!b.startsWith('HTTP/1.1 200')) { s.destroy(); resolve({ status: b.split('\r\n')[0], body: '' }); return; }
      b = ''; s.write(`GET /inside HTTP/1.1\r\nHost: ${target}\r\nConnection: close\r\n\r\n`);
    }
  });
  s.on('end', () => resolve({ status: 'HTTP/1.1 200', body: b.slice(b.indexOf('\r\n\r\n') + 4) }));
  s.on('error', reject);
});

test('through an HTTP upstream: CONNECT and plain HTTP both carry the credentials, the site sees none', async () => {
  const fwd = await forwarder('http', httpUp);
  const t = await tunnelThrough(fwd, `127.0.0.1:${sitePort}`);
  expect(JSON.parse(t.body)).toMatchObject({ path: '/inside', pa: null });
  const g = await viaProxy(fwd, `http://127.0.0.1:${sitePort}/plain?q=1`);
  expect(g.status).toBe(200);
  expect(JSON.parse(g.body)).toEqual({ path: '/plain?q=1', via: 'http-up', pa: null });
});

test('through a SOCKS5 upstream with RFC 1929 sign-in, the name is resolved by the upstream', async () => {
  const fwd = await forwarder('socks5', socksUp);
  const t = await tunnelThrough(fwd, `site.test:${sitePort}`);
  expect(JSON.parse(t.body)).toMatchObject({ path: '/inside' });
  const g = await viaProxy(fwd, `http://site.test:${sitePort}/p`);
  expect(JSON.parse(g.body)).toMatchObject({ path: '/p' });
});

test('a wrong password answers 407 to Chromium, and the check says proxy_auth_failed without the password', async () => {
  for (const [scheme, port] of [['http', httpUp], ['socks5', socksUp]] as const) {
    const fwd = await forwarder(scheme, port, 'wrong-pass');
    expect((await tunnelThrough(fwd, `127.0.0.1:${sitePort}`)).status).toBe('HTTP/1.1 407 Proxy Authentication Required');
    const conf = join(dir, `bad-${scheme}.json`);
    writeFileSync(conf, forwarderConfig({ scheme, host: '127.0.0.1', port, username: 'alice', password: 'wrong-pass' }));
    const { out, err } = await probe(conf, `https://127.0.0.1:${sitePort}/json`);
    expect(JSON.parse(out)).toMatchObject({ ok: false, code: 'proxy_auth_failed' });
    expect(out + err).not.toContain('wrong-pass');
  }
  const dead = join(dir, 'dead.json');
  writeFileSync(dead, forwarderConfig({ scheme: 'http', host: '127.0.0.1', port: 1, username: 'a', password: 'b' }));
  expect(JSON.parse((await probe(dead, 'https://x.test/')).out)).toMatchObject({ ok: false, code: 'proxy_unreachable' });
  // The tunnel is made but the lookup is not HTTPS: the proxy passes, with no geo.
  const good = join(dir, 'good.json');
  writeFileSync(good, forwarderConfig({ scheme: 'http', host: '127.0.0.1', port: httpUp, username: 'alice', password: SECRET }));
  expect(JSON.parse((await probe(good, `https://127.0.0.1:${sitePort}/`)).out)).toEqual({ ok: true, status: 0, body: null });
}, 30_000);

test('straight out (a managed proxy), a connection the host takes and then closes reads as no answer', async () => {
  // The host's answer to a guest whose residential exit fails: it accepts the connect, reads the
  // TLS hello for the name, cannot get through the exit, and closes (upstream.go, fail closed).
  const host = net.createServer((c) => { c.on('error', () => {}); c.once('data', () => c.destroy()); });
  servers.push(host);
  const port = await listen(host);
  expect(JSON.parse((await probe('direct', `https://127.0.0.1:${port}/`)).out)).toEqual({ ok: true, status: 0, body: null });
  // Nothing listening at all (the guest cannot connect) is ok: false.
  expect(JSON.parse((await probe('direct', 'https://127.0.0.1:1/')).out)).toMatchObject({ ok: false, code: 'proxy_unreachable' });
}, 30_000);

// ── the identity follows the exit ──────────────────────────────────────────

test('a fingerprint drawn again for the exit becomes plain launch settings', () => {
  const fp = fingerprintFor('br_follow', { country: 'DE', timezone: 'Europe/Berlin' });
  const id = fingerprintLaunch(fp);
  expect(id.flags).toEqual(['--lang=de-DE', '--accept-lang=de-DE,de,en-US,en']);
  expect(id.env).toEqual(['TZ=Europe/Berlin', 'LANG=de_DE.UTF-8']);
  expect(JSON.parse(Buffer.from(id.fp, 'base64').toString())).toEqual(fp);
  // The guest's CDP proxy reads the same path the launch writes.
  expect(LAUNCH_FP_FILE).toBe('/var/lib/pt-browser-launch/fp');
  expect(guestFiles(BROWSER_SUPERVISOR)['cdp-proxy.js']).toContain('/var/lib/pt-browser-launch/fp');
});

test('the CDP proxy applies a launch fingerprint over the create one, read again when its session reopens', async () => {
  const d = mkdtempSync(join(tmpdir(), 'cdp-fp-'));
  const files = guestFiles(BROWSER_SUPERVISOR);
  writeFileSync(join(d, 'cdp-proxy.js'), files['cdp-proxy.js']);
  writeFileSync(join(d, 'stealth.cjs'), files['stealth.cjs']);
  const fpFile = join(d, 'fp');
  const us = fingerprintFor('br_follow', { country: 'US' });
  const de = fingerprintFor('br_follow', { country: 'DE', timezone: 'Europe/Berlin' });
  const b64 = (f: object) => Buffer.from(JSON.stringify(f)).toString('base64');
  // A stand-in Chromium: its version over HTTP, and on the browser target a page to prepare.
  const locales: string[] = [];
  const sockets: { close: () => void }[] = [];
  const chrome = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const u = new URL(req.url);
      if (u.pathname === '/json/version') {
        return Response.json({ Browser: `Chrome/${us.uaMetadata.fullVersion}`, webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666` });
      }
      return srv.upgrade(req) ? undefined : new Response('no', { status: 400 });
    },
    websocket: {
      open(ws) { sockets.push(ws); },
      message(ws, m) {
        const msg = JSON.parse(String(m));
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
        if (msg.method === 'Target.setAutoAttach' && !msg.sessionId) {
          ws.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 's1', targetInfo: { type: 'page' }, waitingForDebugger: true } }));
        }
        if (msg.method === 'Emulation.setLocaleOverride') locales.push(msg.params.locale);
      },
    },
  });
  // Below Linux's ephemeral range (32768-60999): an outgoing connection from a test running beside
  // this one takes its local port from that range, and held a port picked there (EADDRINUSE on CI).
  const port = 22200 + Math.floor(Math.random() * 90);
  const proxy = Bun.spawn(['node', join(d, 'cdp-proxy.js')], {
    stdout: 'ignore', stderr: 'ignore',
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(chrome.port), PT_BROWSER_FP: b64(us), PT_BROWSER_FP_FILE: fpFile },
  });
  const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(50); };
  try {
    // No launch fingerprint yet: the create's.
    await until(() => locales.length > 0);
    expect(locales).toEqual([us.languages[0]]);
    // The launch writes one and restarts Chromium: the session reopens on the new one.
    writeFileSync(fpFile, b64(de) + '\n');
    for (const s of sockets.splice(0)) s.close();
    await until(() => locales.length > 1);
    expect(locales.at(-1)).toBe('de-DE');
  } finally { proxy.kill(); chrome.stop(true); }
}, 20_000);

test('the switch check reads the main Chromium by comm: carries them, runs without them, or none started', () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
  const { join } = require('node:path');
  const { tmpdir } = require('node:os');
  const proc = mkdtempSync(join(tmpdir(), 'fakeproc-'));
  const pid = (n: number, comm: string, argv: string[]) => {
    mkdirSync(join(proc, String(n)));
    writeFileSync(join(proc, String(n), 'comm'), comm + '\n');
    writeFileSync(join(proc, String(n), 'cmdline'), argv.join('\0') + '\0');
  };
  const run = () => Bun.spawnSync(['sh', '-c', switchesInForceCmd(0.2, proc)]).exitCode;
  try {
    expect(Bun.spawnSync(['sh', '-n', '-c', switchesInForceCmd()]).exitCode).toBe(0);
    // No Chromium yet: 2 once the wait is over. A shell whose text names the switch is not Chromium.
    pid(10, 'sh', ['sh', '-c', 'chromium --disable-quic']);
    expect(run()).toBe(2);
    // A renderer (--type=) is not the main process; the main one without the switch: 1.
    pid(20, 'chromium', ['/usr/bin/chromium', '--type=renderer', '--disable-quic']);
    pid(21, 'chromium', ['/usr/bin/chromium', '--remote-debugging-port=9222']);
    expect(run()).toBe(1);
    rmSync(join(proc, '21'), { recursive: true });
    pid(22, 'chromium', ['/usr/bin/chromium', '--remote-debugging-port=9222', '--webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic']);
    expect(run()).toBe(0);
  } finally { rmSync(proc, { recursive: true, force: true }); }
});

test('a quick managed check falls back to the launch file and a restart when Chromium runs without the switches', async () => {
  guestProbe = () => ({ exit_code: 0, stdout: JSON.stringify({ ok: true, status: 200, body: { ip: '198.51.100.31', country: 'US' } }) });
  probed.length = 0; wroteFlags.length = 0; switchCheckExit = 1;
  try {
    await applyProxy('sbx_t', managed(), { geo: false, launch: false });
    expect(wroteFlags).toEqual(['--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic']);
  } finally { switchCheckExit = 0; }
});
