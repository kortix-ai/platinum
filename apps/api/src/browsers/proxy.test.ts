// A browser's proxy: what a create may ask for, what reads show of it, the geo it
// starts with, the in-guest forwarder run for real (node, as in the guest)
// against stand-in HTTP and SOCKS5 upstreams that demand a username and password,
// and the guest step (applyProxy) over a stand-in guest.
//
// Installs a module mock (../invmAgent): run in its own process (scripts/test-files.sh does).

import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { BROWSER_SUPERVISOR, DOH_POLICY, DOH_POLICY_FILE, DOH_TEMPLATES, HEADFUL_SUPERVISOR, expandedSupervisor, guestFiles, RESTART_NOW_FILE, writeDohPolicyCmd, writeRestrictedPolicyCmd } from './image';
import { PROXY_FORWARDER_JS } from './proxyGuest';
import { adHostsCmd, applyProxy, checkProxy, saverFlags, switchesInForceCmd, DOH_PROBE_URLS, EXIT_ACQUIRE, EXIT_CHECK_DEADLINE_MS, EXIT_CHECK_URL, EXIT_MOVE_MIN_LEFT_MS, EXIT_TRIES, fingerprintLaunch, forwarderConfig, GEO_FALLBACK_URL, GEO_LOOKUP_URL, LAUNCH_FP_FILE, launchEnv, launchFlags, LOOKUP_TRIES_S, managedExit, openUpstream, parseServer, ProxyInput, proxyView, resolveProxy, sealUpstream, sandboxNetwork, type ResolvedProxy } from './proxy';
import { browserResidential } from '../api/network';
import { launchGeo, parseLookup, type Geo } from './geo';
import { fingerprintFor } from './fingerprint';
import { BrowserError } from './service';
import { RESIDENTIAL_DEFAULT_BYPASS } from '../residentialProxy';
import { KILL_CHROMIUM } from './image';
import { RESTART_CHROMIUM } from './proxy';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
const SECRET = 'hunter2-sekr3t';

// The guest as applyProxy sees it: a probe answers what `guestProbe` says for its URL (an Error
// is an exec that fails), every other step succeeds. `probed` is each probe's [conf, url].
type Answer = { exit_code?: number; stdout?: string } | Error;
let guestProbe: (url: string) => Answer | Promise<Answer> = () => ({ exit_code: 0, stdout: '' });
const probed: [string, string][] = [];
const wroteFlags: string[] = [];
// Each Chromium restart's script.
const restarts: string[] = [];
// Every guest step in order: each probe's shell text, `doh` (the DoH policy write, image.ts
// writeDohPolicyCmd), `switch` (the switch check, proxy.ts switchesInForceCmd), `flags` (the
// launch file), `restart` (Chromium killed for the supervisor).
const steps: string[] = [];
let dohExit = 0;
let switchCheckExit = 0;   // what the guest's switch check answers (proxy.ts switchesInForceCmd)
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (_sid: string, cmd: string[]) => {
    if ((cmd[2] ?? '').includes('kill -9')) restarts.push(cmd[2]);
    if ((cmd[2] ?? '').includes('pt-saver-ads')) { probed.push(['hosts', cmd[2]!]); return { ok: true, exit_code: 0, stdout: '448\n' }; }
    if ((cmd[2] ?? '').includes('*--disable-quic*')) { steps.push('switch'); return { ok: true, exit_code: switchCheckExit, stdout: '' }; }
    if (cmd[3] === 'doh-policy') { steps.push('doh'); return { ok: true, exit_code: dohExit, stdout: '' }; }
    if ((cmd[2] ?? '').includes('chromium*')) steps.push('restart');
    const m = /fwd\.js probe (\S+) '([^']+)'$/.exec(cmd[2] ?? '');
    if (!m) return { ok: true, exit_code: 0, stdout: '' };
    probed.push([m[1], m[2]]);
    steps.push(cmd[2]);
    const a = await guestProbe(m[2]);
    if (a instanceof Error) throw a;
    return { ok: true, ...a };
  },
  writeFile: async (_sid: string, path: string, body: Uint8Array) => {
    if (path.endsWith('/flags')) { wroteFlags.push(new TextDecoder().decode(body).trim()); steps.push('flags'); }
  },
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
  // get.geojs.io names the country in `country` and gives its code in `country_code`.
  expect(parseLookup({ ip: '198.51.100.40', country: 'United States', country_code: 'US', timezone: 'America/Denver' }))
    .toEqual({ ip: '198.51.100.40', country: 'US', timezone: 'America/Denver' });
  expect(parseLookup({ country: 'Germany', timezone: { id: 'Europe/Berlin' } })).toEqual({ ip: null, country: null, timezone: null });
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
// A managed proxy's DNS-over-HTTPS probes (proxy.ts DOH_PROBE_URLS) answer through the exit unless
// the test says otherwise (`doh` false: `f` answers them too, as `answers` below does).
const guest = (f: (url: string) => Answer | Promise<Answer>, doh = true) => {
  guestProbe = doh ? (url) => (isDoh(url) ? say(OK_200) : f(url)) : f;
  probed.length = 0; wroteFlags.length = 0; restarts.length = 0; steps.length = 0;
};
/** What was probed but the DNS-over-HTTPS probes, which run beside the lookups. */
const probedNoDoh = () => probed.filter(([, u]) => !isDoh(u));
const OK_200 = { ok: true, status: 200, body: null };
const asked = (url: string) => probed.filter(([, u]) => u === url).length;
const isDoh = (url: string) => DOH_PROBE_URLS.includes(url);
const cmdsFor = (url: string) => steps.filter((s) => s.endsWith(`'${url}'`));
// A guest whose lookup, DoH resolvers and exit check each answer as given.
const answers = (a: { lookup: (n: number) => Answer; doh?: (url: string, n: number) => Answer; check?: Answer }) => {
  const n: Record<string, number> = {};
  guest((url) => {
    n[url] = (n[url] ?? 0) + 1;
    if (url === GEO_LOOKUP_URL) return a.lookup(n[url]);
    if (isDoh(url)) return (a.doh ?? (() => say(OK_200)))(url, n[url]);
    return a.check ?? say(OK_200);
  }, false);
};

test('the exit check and the second lookup leave through the residential exit: other hosts than the lookup, on no bypass entry, and a browser bypasses only the API', () => {
  const check = new URL(EXIT_CHECK_URL), lookup = new URL(GEO_LOOKUP_URL), fallback = new URL(GEO_FALLBACK_URL);
  expect(check.protocol).toBe('https:');
  expect(fallback.protocol).toBe('https:');
  expect(check.hostname).not.toBe(lookup.hostname);
  // Another operator, so another geo database and another outage.
  expect(fallback.hostname.split('.').slice(-2).join('.')).not.toBe(lookup.hostname.split('.').slice(-2).join('.'));
  // host-agent policy.go MatchOne: "*.x" matches a strict subdomain of x, any other entry exactly.
  const bypassed = (h: string) => RESIDENTIAL_DEFAULT_BYPASS.some((d) => (d.startsWith('*.') ? h.endsWith(d.slice(1)) : h === d));
  expect(bypassed('api.platinum.dev')).toBe(true);
  expect(bypassed(check.hostname)).toBe(false);
  expect(bypassed(lookup.hostname)).toBe(false);
  expect(bypassed(fallback.hostname)).toBe(false);
  // A browser's sandbox bypasses the platform's API alone (api/network.ts browserResidential):
  // github.com and the rest of *.platinum.dev, which a plain residential sandbox dials directly,
  // go through the exit, and so do the lookup, the exit check and both DoH resolvers.
  const plain = { v: 2 as const, allow: [], deny: [], domains: [], allowDns: [], rules: [], proxy: true,
    residential: { country: 'us', bypass: [...RESIDENTIAL_DEFAULT_BYPASS] } };
  expect(browserResidential(plain, 'api.platinum.dev').residential).toEqual({ country: 'us', bypass: ['api.platinum.dev'], webOnly: true });
  for (const u of [EXIT_CHECK_URL, GEO_LOOKUP_URL, ...DOH_PROBE_URLS]) expect(new URL(u).hostname).not.toBe('api.platinum.dev');
});

test('a managed lookup that answers sets the exit; both DoH resolvers are asked beside it, and nothing else', async () => {
  answers({ lookup: () => say(LOOKUP) });
  const r = await applyProxy('sbx_t', managed());
  expect(r.exitIp).toBe('198.51.100.20');
  expect(r.geo.timezone).toBe('America/Chicago');
  expect(asked(GEO_LOOKUP_URL)).toBe(1);
  expect(DOH_PROBE_URLS.map(asked)).toEqual([1, 1]);
  expect(asked(EXIT_CHECK_URL)).toBe(0);
  // In parallel: every first try is out before any answer is read.
  expect(probed.slice(0, 3).map(([, u]) => u).sort()).toEqual([GEO_LOOKUP_URL, ...DOH_PROBE_URLS].sort());
});

// What get.geojs.io answers (GEO_FALLBACK_URL): the country's name in `country`, its code in `country_code`.
const GEOJS = { ok: true, status: 200, body: { ip: '198.51.100.40', country: 'United States', country_code: 'US', timezone: 'America/Denver' } };
const anyCountry = () => resolveProxy(ProxyInput.parse({ type: 'managed' }));

test('a managed lookup that names no country is followed by a second lookup through the same exit, which locates it', async () => {
  // No answer from the lookup (down, slow, dropped), a guest that cannot resolve it, a failed exec:
  // the second lookup and the exit check run side by side, and the second lookup's country decides.
  for (const lookup of [say(NO_ANSWER), say(GUEST_DNS_FAILED, 1), new Error('exec timed out'), { exit_code: 137, stdout: '' }]) {
    guest((url) => (url === GEO_LOOKUP_URL ? lookup : url === GEO_FALLBACK_URL ? say(GEOJS) : say({ ok: true, status: 200, body: null })));
    const r = await applyProxy('sbx_t', managed());
    expect(r.exitIp).toBe('198.51.100.40');
    expect(r.geo).toEqual(launchGeo('US', { country: 'US', timezone: 'America/Denver' }));
    // The failed lookup gets its rising tries (LOOKUP_TRIES_S) first.
    expect(probedNoDoh()).toEqual([['direct', GEO_LOOKUP_URL], ['direct', GEO_LOOKUP_URL], ['direct', GEO_LOOKUP_URL], ['direct', GEO_FALLBACK_URL], ['direct', EXIT_CHECK_URL]]);
    expect(wroteFlags).toHaveLength(1);
  }
  // An HTTP answer that names no country proves the exit, so only the second lookup is asked.
  for (const lookup of [{ ok: true, status: 403, body: null }, { ok: true, status: 429, body: { error: 'rate limited' } }, { ok: true, status: 200, body: null }, { ok: true, status: 200, body: { nope: 1 } }]) {
    guest((url) => (url === GEO_LOOKUP_URL ? say(lookup) : say(GEOJS)));
    const r = await applyProxy('sbx_t', managed());
    expect(r.exitIp).toBe('198.51.100.40');
    expect(probedNoDoh()).toEqual([['direct', GEO_LOOKUP_URL], ['direct', GEO_FALLBACK_URL]]);
  }
});

test('a managed proxy with no country takes any exit: a failed lookup only leaves it unlocated, as before', async () => {
  for (const lookup of [say(NO_ANSWER), say(GUEST_DNS_FAILED, 1), new Error('exec timed out'), { exit_code: 137, stdout: '' }]) {
    guest((url) => (url === GEO_LOOKUP_URL ? lookup : say({ ok: true, status: 200, body: null })));
    const r = await applyProxy('sbx_t', anyCountry());
    expect(r.exitIp).toBeNull();
    expect(r.geo).toEqual(launchGeo(null));
    expect(probedNoDoh()).toEqual([['direct', GEO_LOOKUP_URL], ['direct', GEO_LOOKUP_URL], ['direct', GEO_LOOKUP_URL], ['direct', EXIT_CHECK_URL]]);
  }
  for (const lookup of [{ ok: true, status: 403, body: null }, { ok: true, status: 429, body: { error: 'rate limited' } }]) {
    guest(() => say(lookup));
    const r = await applyProxy('sbx_t', anyCountry());
    expect(r.exitIp).toBeNull();
    expect(probedNoDoh()).toEqual([['direct', GEO_LOOKUP_URL]]);
  }
  // Wherever the exit is, it is taken, and nothing is moved.
  let rotated = 0;
  guest(() => say({ ok: true, status: 200, body: { ip: '23.147.168.75', country: 'PT', timezone: 'Europe/Lisbon' } }));
  const r = await applyProxy('sbx_t', anyCountry(), { rotate: async () => { rotated++; } });
  expect([r.exitIp, r.geo.country, r.geo.timezone, rotated]).toEqual(['23.147.168.75', 'PT', 'Europe/Lisbon', 0]);
});

test('a managed exit that answers no request fails with 500 proxy_exit_unreachable, before Chromium restarts', async () => {
  const cases: [Answer, Answer, string][] = [
    [say(NO_ANSWER), say(NO_ANSWER), 'answered through it.'],
    [say(NO_ANSWER), say(GUEST_DNS_FAILED, 1), '(cannot connect (ENOTFOUND))'],
    [new Error('exec timed out'), new Error('exec timed out'), '(the check could not run (exec timed out))'],
  ];
  for (const [proxy, named, asked] of [
    [managed(), 'none of ipinfo.io, get.geojs.io and www.cloudflare.com answered through it', [GEO_LOOKUP_URL, GEO_FALLBACK_URL, EXIT_CHECK_URL]],
    [anyCountry(), 'neither ipinfo.io nor www.cloudflare.com answered through it', [GEO_LOOKUP_URL, EXIT_CHECK_URL]],
  ] as const) {
    for (const [lookup, check, why] of cases) {
      let rotated = 0;
      // A dead exit reaches no DNS-over-HTTPS resolver either.
      guest((url) => (url === GEO_LOOKUP_URL ? lookup : check), false);
      const e = await applyProxy('sbx_t', proxy, { rotate: async () => { rotated++; } }).then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(BrowserError);
      const b = e as BrowserError;
      expect([b.status, b.code]).toEqual([500, 'proxy_exit_unreachable']);
      expect(b.message).toContain(named);
      expect(b.message).toContain(why);
      // The failed lookup gets its rising tries (LOOKUP_TRIES_S) first.
      expect(probedNoDoh().map(([, u]) => u)).toEqual([GEO_LOOKUP_URL, GEO_LOOKUP_URL, ...asked]);
      expect(wroteFlags).toEqual([]);
      // A dead exit is not moved on from: it fails as it always did.
      expect(rotated).toBe(0);
    }
  }
});

test('the restart that puts the proxy in asks the supervisor for no pause before it kills Chromium', async () => {
  expect(RESTART_CHROMIUM).toStartWith(`: >${RESTART_NOW_FILE} 2>/dev/null; `);
  guest(() => say(LOOKUP));
  await applyProxy('sbx_t', managed());
  expect(restarts).toEqual([RESTART_CHROMIUM]);
});

// ── the exit's country ──────────────────────────────────────────────────────

// The exit seen on Dev 2026-12-04 (brw_01M909AY1A7JAVZCMM4J33ED8X): asked for US, ipinfo.io placed it in Lisbon.
const LISBON = { ok: true, status: 200, body: { ip: '23.147.168.75', city: 'Lisbon', region: 'Lisbon', country: 'PT', timezone: 'Europe/Lisbon', org: 'AS200454 Tomas Oliveira Valente Leite de Castro' } };
const US_EXIT = { ok: true, status: 200, body: { ip: '198.51.100.50', country: 'US', timezone: 'America/Los_Angeles' } };
/** A guest whose lookups answer each exit in turn: `exits[k]` once the sandbox was moved k times. */
const exitsInTurn = (exits: Record<string, Answer>[]) => {
  const state = { moves: 0 };
  guest((url) => { const e = exits[Math.min(state.moves, exits.length - 1)]; return e[url] ?? say(NO_ANSWER); });
  return { state, rotate: async () => { state.moves++; } };
};

test('a managed exit outside the country is moved on from, and the browser starts on the next exit inside it', async () => {
  const { state, rotate } = exitsInTurn([{ [GEO_LOOKUP_URL]: say(LISBON) }, { [GEO_LOOKUP_URL]: say(US_EXIT) }]);
  const r = await applyProxy('sbx_t', managed(), { rotate });
  expect(state.moves).toBe(1);
  expect(r.exitIp).toBe('198.51.100.50');
  // The geo is the accepted exit's, never the refused one's.
  expect(r.geo).toEqual(launchGeo('US', { country: 'US', timezone: 'America/Los_Angeles' }));
  expect(probedNoDoh().map(([, u]) => u)).toEqual([GEO_LOOKUP_URL, GEO_LOOKUP_URL]);
  // Chromium was restarted once, on the accepted exit.
  expect(wroteFlags).toHaveLength(1);
  // The country compares in any case the caller gave it.
  const again = exitsInTurn([{ [GEO_LOOKUP_URL]: say(LISBON) }, { [GEO_LOOKUP_URL]: say(US_EXIT) }]);
  expect((await applyProxy('sbx_t', resolveProxy(ProxyInput.parse({ type: 'managed', country: 'us' })), { rotate: again.rotate })).exitIp).toBe('198.51.100.50');
  expect(again.state.moves).toBe(1);
});

const UNPLACED: Record<string, Answer> = { [GEO_LOOKUP_URL]: say({ ok: true, status: 429, body: null }), [GEO_FALLBACK_URL]: say({ ok: true, status: 503, body: null }) };

// ── a targeted managed exit (residentialTargeting.ts): the ASN, and with strict_target the state and city ──

const exitIn = (ip: string, o: { asn?: number; city?: string; region?: string; country?: string } = {}) => say({
  ok: true, status: 200,
  body: { ip, country: o.country ?? 'US', timezone: 'America/Los_Angeles', ...(o.city ? { city: o.city } : {}), ...(o.region ? { region: o.region } : {}),
    ...(o.asn ? { org: `AS${o.asn} Example Network` } : {}) },
});
const targeted = (target: { state?: string; city?: string; asn?: number; strict_target?: true }): ResolvedProxy => ({ type: 'managed', country: 'US', target });

test('a targeted exit outside the ASN asked for is moved on from like one outside the country: the same one request per exit, and the next exit is served', async () => {
  const { state, rotate } = exitsInTurn([
    { [GEO_LOOKUP_URL]: exitIn('203.0.113.1', { asn: 701 }) },
    { [GEO_LOOKUP_URL]: exitIn('203.0.113.2', { asn: 7922, city: 'Austin', region: 'Texas' }) },
  ]);
  const r = await applyProxy('sbx_t', targeted({ asn: 7922 }), { rotate });
  expect(state.moves).toBe(1);
  expect(r.exitIp).toBe('203.0.113.2');
  expect(r.place).toEqual({ city: 'Austin', region: 'Texas', asn: 7922 });
  // Targeting asks nothing more of the exit than a country does: one lookup per exit, no second lookup, no exit check.
  expect(probedNoDoh().map(([, u]) => u)).toEqual([GEO_LOOKUP_URL, GEO_LOOKUP_URL]);
  // And the browser records the exit it ended on.
  const view = proxyView(targeted({ asn: 7922 }), { exitIp: r.exitIp, geo: r.geo, place: r.place });
  expect([view.exit_ip, view.exit_asn, view.exit_city, view.exit_region, view.exit_in_target]).toEqual(['203.0.113.2', 7922, 'Austin', 'Texas', true]);
});

test('no exit in the ASN after EXIT_TRIES exits fails closed with 502 proxy_exit_asn_mismatch, before Chromium restarts', async () => {
  const { state, rotate } = exitsInTurn([{ [GEO_LOOKUP_URL]: exitIn('203.0.113.1', { asn: 701 }) }]);
  const e = await applyProxy('sbx_t', targeted({ asn: 7922 }), { rotate }).then(() => null, (x: unknown) => x) as BrowserError;
  expect([e.status, e.code]).toEqual([500, 'proxy_exit_asn_mismatch']);
  expect(e.message).toContain(`${EXIT_TRIES} exits were tried`);
  expect(state.moves).toBe(EXIT_TRIES - 1);
  expect(wroteFlags).toEqual([]);
  expect(restarts).toEqual([]);
  // With no way to move, it fails closed on the first exit.
  const none = await applyProxy('sbx_t', targeted({ asn: 7922 })).then(() => null, (x: unknown) => x) as BrowserError;
  expect([none.code, none.message.includes('tried')]).toEqual(['proxy_exit_asn_mismatch', false]);
});

test('an exit whose lookup does not name its network is not judged by it: served without a move', async () => {
  const { state, rotate } = exitsInTurn([{ [GEO_LOOKUP_URL]: exitIn('203.0.113.3') }]);
  const r = await applyProxy('sbx_t', targeted({ asn: 7922 }), { rotate });
  expect([state.moves, r.exitIp, r.place?.asn ?? null]).toEqual([0, '203.0.113.3', null]);
});

test('a state or city is a reason to move only with strict_target; without it the exit is served and the view says it is outside', async () => {
  const outside = { [GEO_LOOKUP_URL]: exitIn('203.0.113.4', { city: 'Dallas', region: 'Texas' }) };
  const inside = { [GEO_LOOKUP_URL]: exitIn('203.0.113.5', { city: 'Los Angeles', region: 'California' }) };
  const strict = exitsInTurn([outside, inside]);
  const r = await applyProxy('sbx_t', targeted({ state: 'US-CA', strict_target: true }), { rotate: strict.rotate });
  expect([strict.state.moves, r.exitIp]).toEqual([1, '203.0.113.5']);
  const loose = exitsInTurn([outside, inside]);
  const l = await applyProxy('sbx_t', targeted({ state: 'US-CA' }), { rotate: loose.rotate });
  expect([loose.state.moves, l.exitIp]).toEqual([0, '203.0.113.4']);
  expect(proxyView(targeted({ state: 'US-CA' }), { exitIp: l.exitIp, geo: l.geo, place: l.place }).exit_in_target).toBe(false);
  const never = exitsInTurn([outside]);
  const e = await applyProxy('sbx_t', targeted({ state: 'US-CA', strict_target: true }), { rotate: never.rotate }).then(() => null, (x: unknown) => x) as BrowserError;
  expect([e.status, e.code, never.state.moves]).toEqual([500, 'proxy_exit_outside_target', EXIT_TRIES - 1]);
});

test('a target that is missed moves only with the time a move needs, within the same deadline as a country', async () => {
  const realNow = Date.now;
  let clock = 1_000_000;
  Date.now = () => clock;
  try {
    let moves = 0;
    const late = async () => { clock += EXIT_CHECK_DEADLINE_MS - EXIT_MOVE_MIN_LEFT_MS + 1; return { ok: true, status: 200, body: { ip: '203.0.113.1', country: 'US', org: 'AS701 Example' } }; };
    const miss = (l: any) => (l.asn === 7922 ? null : { code: 'proxy_exit_asn_mismatch' as const, message: 'the exit is in another network' });
    const e = await managedExit(late as any, 'US', async () => { moves++; }, { accept: miss }).then(() => null, (x: unknown) => x) as BrowserError;
    expect([e.code, moves]).toEqual(['proxy_exit_asn_mismatch', 0]);
    expect(e.message).toContain(', and the check ran out of time');
  } finally { Date.now = realNow; }
});

test('a targeted exit is acquired within EXIT_ACQUIRE.capMs too, however its probes hang, and a move that finds the target costs no more than one that finds the country', async () => {
  const was = EXIT_ACQUIRE.capMs;
  EXIT_ACQUIRE.capMs = 300;
  try {
    let rotated = 0;
    guest(() => new Promise<Answer>(() => {}), false);
    const t0 = Date.now();
    const e = await applyProxy('sbx_t', targeted({ asn: 7922, state: 'US-CA', strict_target: true }), { rotate: async () => { rotated++; } }).then(() => null, (x: unknown) => x) as BrowserError;
    const took = Date.now() - t0;
    expect([e.status, e.code, rotated]).toEqual([500, 'proxy_exit_unreachable', 0]);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(1_500);
    expect(wroteFlags).toEqual([]);
  } finally { EXIT_ACQUIRE.capMs = was; }
});

test('an exit no lookup places is asked once more, and is served once a lookup places it in the country', async () => {
  // The lookups fail on the first asking (rate limited, an outage) and answer on the second.
  let asks = 0, moves = 0;
  guest((url) => {
    if (url === GEO_LOOKUP_URL) asks++;
    return asks < 2 ? (UNPLACED[url] ?? say(NO_ANSWER)) : say(US_EXIT);
  });
  const r = await applyProxy('sbx_t', managed(), { rotate: async () => { moves++; }, sticky: true });
  expect([moves, r.exitIp]).toEqual([0, '198.51.100.50']);
  expect(probedNoDoh().map(([, u]) => u)).toEqual([GEO_LOOKUP_URL, GEO_FALLBACK_URL, GEO_LOOKUP_URL]);
});

test('an exit no lookup places, asked twice, is neither served nor moved from: 503 proxy_exit_unverified, which passes', async () => {
  let moves = 0;
  guest((url) => UNPLACED[url] ?? say(NO_ANSWER));
  const e = await applyProxy('sbx_t', managed(), { rotate: async () => { moves++; }, sticky: true }).then(() => null, (x: unknown) => x) as BrowserError;
  expect(e).toBeInstanceOf(BrowserError);
  expect([e.status, e.code]).toEqual([503, 'proxy_exit_unverified']);
  expect(e.message).toBe('proxy: the residential exit could not be confirmed to be in US: neither ipinfo.io nor get.geojs.io named its country. '
    + 'The lookups are failing for now, which passes; nothing was left behind. Create the browser again in a moment');
  // Not a wrong country: no other exit was asked for (a profile keeps its exit), and no advice to change country.
  expect(moves).toBe(0);
  expect(e.message).not.toContain('another country');
  expect(probedNoDoh().map(([, u]) => u)).toEqual([GEO_LOOKUP_URL, GEO_FALLBACK_URL, GEO_LOOKUP_URL, GEO_FALLBACK_URL]);
  expect(wroteFlags).toEqual([]);
  // After a move, an unplaced exit names the ones before it.
  const { state, rotate } = exitsInTurn([{ [GEO_LOOKUP_URL]: say(LISBON) }, UNPLACED]);
  const after = await applyProxy('sbx_t', managed(), { rotate }).then(() => null, (x: unknown) => x) as BrowserError;
  expect([after.code, state.moves]).toEqual(['proxy_exit_unverified', 1]);
  expect(after.message).toContain('(the exits before it were in: PT)');
});

test('the second lookup can be the one that places the exit elsewhere, which is moved from', async () => {
  const other = exitsInTurn([
    { [GEO_LOOKUP_URL]: say({ ok: true, status: 429, body: null }), [GEO_FALLBACK_URL]: say({ ok: true, status: 200, body: { ip: '203.0.113.9', country: 'Germany', country_code: 'DE' } }) },
    { [GEO_LOOKUP_URL]: say(US_EXIT) },
  ]);
  expect((await applyProxy('sbx_t', managed(), { rotate: other.rotate })).exitIp).toBe('198.51.100.50');
  expect(other.state.moves).toBe(1);
});

test('no exit in the country after EXIT_TRIES exits fails closed with 502 proxy_exit_country_mismatch, before Chromium restarts', async () => {
  expect(EXIT_TRIES).toBe(3);
  const { state, rotate } = exitsInTurn([
    { [GEO_LOOKUP_URL]: say(LISBON) },
    { [GEO_LOOKUP_URL]: say({ ok: true, status: 429, body: null }), [GEO_FALLBACK_URL]: say({ ok: true, status: 200, body: { country_code: 'PT' } }) },
    { [GEO_LOOKUP_URL]: say({ ok: true, status: 200, body: { ip: '203.0.113.10', country: 'DE', timezone: 'Europe/Berlin' } }) },
    { [GEO_LOOKUP_URL]: say(US_EXIT) },
  ]);
  const e = await applyProxy('sbx_t', managed(), { rotate }).then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(BrowserError);
  const b = e as BrowserError;
  expect([b.status, b.code]).toEqual([500, 'proxy_exit_country_mismatch']);
  expect(b.message).toBe("proxy: no residential exit in US was found after 3 tries (the exits' countries: PT, PT, DE, located by ipinfo.io, else get.geojs.io). "
    + 'Nothing was left behind; create the browser again, or ask for another country');
  // A profile's browser says what its next browser does: it starts past every exit tried here.
  const sticky = exitsInTurn([{ [GEO_LOOKUP_URL]: say(LISBON) }]);
  const s = await applyProxy('sbx_t', managed(), { rotate: sticky.rotate, sticky: true }).then(() => null, (x: unknown) => x) as BrowserError;
  expect(s.code).toBe('proxy_exit_country_mismatch');
  expect(s.message).toContain("Nothing was left behind; the profile's next browser starts on exits not tried here: create it again, or ask for another country");
  // Two moves for three exits; the fourth, which would have passed, is never asked for.
  expect(state.moves).toBe(2);
  expect(wroteFlags).toEqual([]);
});

test('a move that fails, or no way to move, fails closed on the first exit outside the country', async () => {
  guest(() => say(LISBON));
  const noMove = await applyProxy('sbx_t', managed()).then(() => null, (x: unknown) => x) as BrowserError;
  expect([noMove.status, noMove.code]).toEqual([500, 'proxy_exit_country_mismatch']);
  expect(noMove.message).toContain('after 1 try (the exits\' countries: PT,');
  guest(() => say(LISBON));
  const failed = await applyProxy('sbx_t', managed(), { rotate: async () => { throw new Error('the host did not take the new exit in time'); } })
    .then(() => null, (x: unknown) => x) as BrowserError;
  expect([failed.status, failed.code]).toEqual([500, 'proxy_exit_country_mismatch']);
  expect(failed.message).toContain(', and no other exit could be set up (the host did not take the new exit in time)');
  expect(probedNoDoh().map(([, u]) => u)).toEqual([GEO_LOOKUP_URL]);
  expect(wroteFlags).toEqual([]);
});

test('the whole check ends within EXIT_CHECK_DEADLINE_MS, however the exits hang', async () => {
  expect(EXIT_CHECK_DEADLINE_MS).toBe(40_000);
  const realNow = Date.now;
  let clock = 1_000_000;
  Date.now = () => clock;
  try {
    // A probe that hangs takes the forwarder's own 15 s, or the time it was given if that is less
    // (its exec is cut: no answer). The first exit's lookup hangs and its second lookup places it
    // in Portugal 4 s later; on the next exit both lookups hang and only the exit check answers.
    const given: number[] = [];
    let moves = 0;
    const run = async (url: string, timeoutMs?: number) => {
      const t = timeoutMs ?? 45_000;
      given.push(t);
      const hang = () => { clock += Math.min(15_000, t); return t < 15_000 ? { ok: false, error: 'the check could not run (exec timed out)' } : NO_ANSWER; };
      if (url === EXIT_CHECK_URL) return { ok: true, status: 200, body: null };
      if (moves === 0 && url === GEO_FALLBACK_URL) { clock += 4_000; return { ok: true, status: 200, body: { country_code: 'PT' } }; }
      return hang();
    };
    const started = clock;
    const e = await managedExit(run as any, 'US', async () => { moves++; clock += 200; }).then(() => null, (x: unknown) => x) as BrowserError;
    expect(e).toBeInstanceOf(BrowserError);
    expect(clock - started).toBeLessThanOrEqual(EXIT_CHECK_DEADLINE_MS);
    expect(moves).toBe(1);
    // Every probe was given no more than what was left of the deadline.
    expect(Math.max(...given)).toBeLessThanOrEqual(45_000);
    expect(given.at(-1)).toBeLessThan(15_000);
    expect(e.code).toBe('proxy_exit_unverified');
    expect(e.message).toContain(', and the check ran out of time');
    // No move starts without the time it needs.
    clock = 1_000_000; moves = 0;
    const late = async (url: string) => { if (url === GEO_LOOKUP_URL) { clock += EXIT_CHECK_DEADLINE_MS - EXIT_MOVE_MIN_LEFT_MS + 1; return LISBON; } return NO_ANSWER; };
    const refused = await managedExit(late as any, 'US', async () => { moves++; }).then(() => null, (x: unknown) => x) as BrowserError;
    expect([refused.code, moves]).toEqual(['proxy_exit_country_mismatch', 0]);
    expect(refused.message).toContain('after 1 try');
    expect(refused.message).toContain(', and the check ran out of time');
  } finally { Date.now = realNow; }
});

// ── the exit quality filter (exitQuality.ts): a hosting or proxy network's exit is moved from, never refused ──

test('the quality filter: an exit from a hosting network is moved from to a consumer line, with the same one lookup per exit', async () => {
  const { state, rotate } = exitsInTurn([
    { [GEO_LOOKUP_URL]: exitIn('154.6.49.203', { asn: 21743 }) },
    { [GEO_LOOKUP_URL]: exitIn('76.89.108.134', { asn: 20001 }) },
  ]);
  const r = await applyProxy('sbx_t', managed(), { rotate, hosting: true });
  expect([state.moves, r.exitIp]).toEqual([1, '76.89.108.134']);
  expect(probedNoDoh().map(([, u]) => u)).toEqual([GEO_LOOKUP_URL, GEO_LOOKUP_URL]);
  // Off: the hosting exit is served as before, nothing moved.
  const off = exitsInTurn([{ [GEO_LOOKUP_URL]: exitIn('154.6.49.203', { asn: 21743 }) }, { [GEO_LOOKUP_URL]: exitIn('76.89.108.134', { asn: 20001 }) }]);
  expect([(await applyProxy('sbx_t', managed(), { rotate: off.rotate })).exitIp, off.state.moves]).toEqual(['154.6.49.203', 0]);
});

test('the quality filter never fails a create: every exit a hosting network\'s, the last is kept after the exit check\'s own tries; no way to move, the first', async () => {
  const all = exitsInTurn(Array.from({ length: EXIT_TRIES + 2 }, (_, i) => ({ [GEO_LOOKUP_URL]: exitIn(`154.6.49.${i + 1}`, { asn: 21743 }) })));
  const r = await applyProxy('sbx_t', managed(), { rotate: all.rotate, hosting: true });
  expect(all.state.moves).toBe(EXIT_TRIES - 1);
  expect(r.exitIp).toBe(`154.6.49.${EXIT_TRIES}`);
  const fixed = exitsInTurn([{ [GEO_LOOKUP_URL]: exitIn('154.6.49.9', { asn: 62816 }) }]);
  expect((await applyProxy('sbx_t', managed(), { hosting: true })).exitIp).toBe('154.6.49.9');
  expect(fixed.state.moves).toBe(0);
});

test('the quality filter moves only with the time a move needs: late, the hosting exit is kept', async () => {
  const realNow = Date.now;
  let clock = 1_000_000;
  Date.now = () => clock;
  try {
    let moves = 0;
    const late = async () => { clock += EXIT_CHECK_DEADLINE_MS - EXIT_MOVE_MIN_LEFT_MS + 1; return { ok: true, status: 200, body: { ip: '154.6.49.1', country: 'US', org: 'AS21743 Atlas Networks Corporation' } }; };
    const got = await managedExit(late as any, 'US', async () => { moves++; }, { prefer: (l) => (l.asn === 21743 ? 'hosting' : null) });
    expect([got?.ip, moves]).toEqual(['154.6.49.1', 0]);
  } finally { Date.now = realNow; }
});

test('managedExit alone: the accepted exit\'s lookup; with no country, the first exit\'s', async () => {
  const exits = [LISBON, US_EXIT];
  let k = 0;
  const run = async () => exits[k];
  const got = await managedExit(run, 'US', async () => { k++; });
  expect(got).toEqual({ ip: '198.51.100.50', country: 'US', timezone: 'America/Los_Angeles' });
  // No country asked for: the first lookup, wherever it is.
  k = 0;
  expect((await managedExit(run, null))?.country).toBe('PT');
});

test('a quick managed check moves on from an exit elsewhere, then checks the switches', async () => {
  const { state, rotate } = exitsInTurn([{ [GEO_LOOKUP_URL]: say(LISBON) }, { [GEO_LOOKUP_URL]: say(US_EXIT) }]);
  const r = await applyProxy('sbx_t', managed(), { geo: false, launch: false, rotate });
  expect([state.moves, r.exitIp]).toEqual([1, '198.51.100.50']);
  expect(wroteFlags).toEqual([]);
});

test('a fingerprint that follows the exit follows the accepted one', async () => {
  const { rotate } = exitsInTurn([{ [GEO_LOOKUP_URL]: say(LISBON) }, { [GEO_LOOKUP_URL]: say(US_EXIT) }]);
  const followed: Geo[] = [];
  const r = await applyProxy('sbx_t', managed(), { geo: false, rotate, follow: (g) => { followed.push(g); return fingerprintFor('brw_t', { country: g.country!, ...(g.timezone ? { timezone: g.timezone } : {}) }); } });
  expect(followed).toEqual([launchGeo('US', { country: 'US', timezone: 'America/Los_Angeles' })]);
  expect(r.fingerprint?.timezone).toBe('America/Los_Angeles');
});

test('a managed lookup is tried with rising cut-offs: a stalled first try is cut off at 4 s and the next one answers', async () => {
  answers({ lookup: (n) => (n === 1 ? { exit_code: 124, stdout: '' } : say(LOOKUP)) });
  const r = await applyProxy('sbx_t', managed());
  expect(r.exitIp).toBe('198.51.100.20');
  expect(asked(GEO_LOOKUP_URL)).toBe(2);
  expect([...LOOKUP_TRIES_S]).toEqual([4, 6, 8]);
  expect(cmdsFor(GEO_LOOKUP_URL)).toEqual([4, 6].map((s) =>
    `exec timeout -k 1 ${s} setpriv --reuid=nobody --regid=nogroup --clear-groups -- node /run/pt-browser/fwd.js probe direct '${GEO_LOOKUP_URL}'`));
  // The command runs as written: coreutils timeout kills a probe that outlives its try.
  const t0 = Date.now();
  const cut = Bun.spawnSync(['sh', '-c', 'exec timeout -k 1 1 sleep 5']);
  expect(cut.exitCode).toBe(124);
  expect(Date.now() - t0).toBeLessThan(3_000);
});

test('a managed proxy with no country whose lookup fails starts with no exit IP when a DoH resolver answered through the exit', async () => {
  // No answer from the lookup (down, slow, dropped), a guest that cannot resolve it, a failed exec,
  // a try cut off: all three tries fail, and the DoH resolver's answer has already proved the exit.
  // (With a country the exit must be placed: an unplaced one is proxy_exit_unverified, below.)
  for (const lookup of [say(NO_ANSWER), say(GUEST_DNS_FAILED, 1), new Error('exec timed out'), { exit_code: 137, stdout: '' }, { exit_code: 124, stdout: '' }]) {
    answers({ lookup: () => lookup });
    const r = await applyProxy('sbx_t', anyCountry());
    expect(r.exitIp).toBeNull();
    expect(r.geo).toEqual(launchGeo(null));
    expect(cmdsFor(GEO_LOOKUP_URL).map((c) => c.split(' ')[4])).toEqual(['4', '6', '8']);
    // The exit check runs beside the second step of the lookup, as for any lookup that got no answer.
    expect(asked(EXIT_CHECK_URL)).toBe(1);
    expect(wroteFlags).toHaveLength(1);
  }
  // Any HTTP answer from the lookup proves the exit, whatever its status or body.
  for (const lookup of [{ ok: true, status: 403, body: null }, { ok: true, status: 429, body: { error: 'rate limited' } }, { ok: true, status: 200, body: null }, { ok: true, status: 200, body: { nope: 1 } }]) {
    answers({ lookup: () => say(lookup) });
    const r = await applyProxy('sbx_t', anyCountry());
    expect(r.exitIp).toBeNull();
    expect([asked(GEO_LOOKUP_URL), asked(EXIT_CHECK_URL)]).toEqual([1, 0]);
  }
});

test('one DoH resolver blocked through the exit is not fatal: the other answers, and the blocked one stops trying', async () => {
  for (const blocked of DOH_PROBE_URLS) {
    answers({ lookup: () => say(LOOKUP), doh: (url) => (url === blocked ? say(NO_ANSWER) : say(OK_200)) });
    const r = await applyProxy('sbx_t', managed());
    expect(r.exitIp).toBe('198.51.100.20');
    expect(asked(DOH_PROBE_URLS.find((u) => u !== blocked)!)).toBe(1);
    expect(asked(blocked)).toBeLessThan(LOOKUP_TRIES_S.length);
    expect(wroteFlags).toHaveLength(1);
  }
});

test('an exit that reaches neither DoH resolver fails with 500 proxy_exit_unreachable, before Chromium restarts', async () => {
  // The lookup answers (the exit carries traffic), and the exit check is not needed for that.
  answers({ lookup: () => say(LOOKUP), doh: () => say(NO_ANSWER) });
  let e = await applyProxy('sbx_t', managed()).then(() => null, (x: unknown) => x) as BrowserError;
  expect(e).toBeInstanceOf(BrowserError);
  expect([e.status, e.code]).toEqual([500, 'proxy_exit_unreachable']);
  expect(e.message).toContain('reaches neither DNS-over-HTTPS resolver (chrome.cloudflare-dns.com, dns.google)');
  expect(DOH_PROBE_URLS.map(asked)).toEqual([3, 3]);
  expect(asked(EXIT_CHECK_URL)).toBe(0);
  expect(steps.filter((s) => s === 'doh' || s === 'restart')).toEqual([]);
  expect(wroteFlags).toEqual([]);
  // The lookup fails too and the exit check answers: the exit works, the resolvers do not.
  answers({ lookup: () => say(NO_ANSWER), doh: () => say(NO_ANSWER), check: say(OK_200) });
  e = await applyProxy('sbx_t', managed()).then(() => null, (x: unknown) => x) as BrowserError;
  expect([e.status, e.code]).toEqual([500, 'proxy_exit_unreachable']);
  expect(e.message).toContain('reaches neither DNS-over-HTTPS resolver');
  // With a country the unplaced exit is asked once more (managedExit), its exit check with it.
  expect(asked(EXIT_CHECK_URL)).toBe(2);
});

test('a managed exit that answers nothing fails with 500 proxy_exit_unreachable, before Chromium restarts', async () => {
  const cases: [Answer, Answer, string][] = [
    [say(NO_ANSWER), say(NO_ANSWER), 'answered through it.'],
    [say(NO_ANSWER), say(GUEST_DNS_FAILED, 1), '(cannot connect (ENOTFOUND))'],
    [new Error('exec timed out'), new Error('exec timed out'), '(the check could not run (exec timed out))'],
  ];
  for (const [lookup, check, why] of cases) {
    answers({ lookup: () => lookup, doh: () => lookup, check });
    const e = await applyProxy('sbx_t', managed()).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(BrowserError);
    const b = e as BrowserError;
    expect([b.status, b.code]).toEqual([500, 'proxy_exit_unreachable']);
    expect(b.message).toContain('none of ipinfo.io, get.geojs.io and www.cloudflare.com answered through it');
    expect(b.message).toContain(why);
    expect([asked(GEO_LOOKUP_URL), ...DOH_PROBE_URLS.map(asked), asked(EXIT_CHECK_URL)]).toEqual([3, 3, 3, 1]);
    // The exit check gets one full try, as before.
    expect(cmdsFor(EXIT_CHECK_URL)[0]).toStartWith('exec setpriv ');
    expect(wroteFlags).toEqual([]);
    expect(steps.filter((s) => s === 'doh' || s === 'restart')).toEqual([]);
  }
});

// A managed proxy's Chromium resolves over HTTPS through the exit (image.ts DOH_POLICY). Chromium
// reads managed policy only when it starts, so the policy goes in before the restart that puts
// the proxy's switches in: on both paths, with the exit's own geo and with a followed identity.
test('a managed proxy writes the DNS-over-HTTPS policy before Chromium restarts; a custom one does not', async () => {
  for (const opts of [{}, { geo: false }, { follow: () => fingerprintFor('br_doh', { country: 'US', timezone: 'America/Chicago' }) }]) {
    guest(() => say(LOOKUP));
    await applyProxy('sbx_t', managed(), opts);
    expect(steps.filter((s) => !s.includes('fwd.js probe'))).toEqual(['doh', 'flags', 'restart']);
  }
  guest(() => say(LOOKUP));
  await applyProxy('sbx_t', resolveProxy(ProxyInput.parse({ server: 'http://p.example:3128' })));
  expect(steps).not.toContain('doh');
  expect(steps.slice(-2)).toEqual(['flags', 'restart']);
  // A policy that cannot be written fails the step before Chromium restarts without it.
  guest(() => say(LOOKUP));
  dohExit = 1;
  try {
    await expect(applyProxy('sbx_t', managed())).rejects.toThrow('the DNS-over-HTTPS policy could not be written');
    expect(steps.filter((s) => !s.includes('fwd.js probe'))).toEqual(['doh']);
  } finally { dohExit = 0; }
});

test('the DNS-over-HTTPS policy: secure mode on two operators\' templates, root\'s, beside the restricted policy, one argv', () => {
  // Both templates, space-separated as DnsOverHttpsTemplates takes them: one resolver the exit
  // cannot reach is not every name failing.
  expect(DOH_POLICY).toEqual({ DnsOverHttpsMode: 'secure', DnsOverHttpsTemplates: 'https://chrome.cloudflare-dns.com/dns-query https://dns.google/dns-query{?dns}' });
  expect(new Set(DOH_TEMPLATES.map((t) => new URL(t).hostname.split('.').slice(-2).join('.'))).size).toBe(2);
  // The create asks each one RFC 8484's own GET query (www.example.com A).
  expect(DOH_PROBE_URLS).toEqual([
    'https://chrome.cloudflare-dns.com/dns-query?dns=AAABAAABAAAAAAAAA3d3dwdleGFtcGxlA2NvbQAAAQAB',
    'https://dns.google/dns-query?dns=AAABAAABAAAAAAAAA3d3dwdleGFtcGxlA2NvbQAAAQAB',
  ]);
  const q = Buffer.from('AAABAAABAAAAAAAAA3d3dwdleGFtcGxlA2NvbQAAAQAB', 'base64url');
  expect(q.subarray(12, 29).toString('latin1')).toBe('\x03www\x07example\x03com\x00');
  const cmd = writeDohPolicyCmd();
  expect(cmd.slice(3)).toEqual(['doh-policy', '/etc/opt/chrome_for_testing/policies/managed', JSON.stringify(DOH_POLICY), DOH_POLICY_FILE]);
  expect(cmd[2]).toBe(writeRestrictedPolicyCmd()[2]);
  // Run for real into a scratch directory: valid JSON, in place by a rename.
  const d = mkdtempSync(join(tmpdir(), 'doh-policy-'));
  const f = join(d, 'managed', 'pt-doh.json');
  const run = Bun.spawnSync(['sh', '-c', cmd[2].replace(' && chown root:root "$3.new"', ''), 'doh-policy', join(d, 'managed'), cmd[5], f]);
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual(DOH_POLICY);
});

test('a managed check with the switches already in Chromium writes nothing and restarts nothing', async () => {
  answers({ lookup: () => say({ ok: true, status: 200, body: { ip: '198.51.100.30', country: 'US' } }) });
  const r = await applyProxy('sbx_t', managed(), { geo: false, launch: false });
  expect(r.exitIp).toBe('198.51.100.30');
  expect(asked(GEO_LOOKUP_URL)).toBe(1);
  expect(DOH_PROBE_URLS.map(asked)).toEqual([1, 1]);
  expect(asked(EXIT_CHECK_URL)).toBe(0);
  // The check sees the switches in Chromium: no launch file, no restart, and no DNS-over-HTTPS
  // policy written under the running Chromium (the supervisor wrote it from the same env first).
  expect(steps.filter((s) => !s.includes('fwd.js probe'))).toEqual(['switch']);
  expect(wroteFlags).toEqual([]);
  // With the geo to apply (no fingerprint), the launch file is still written: launch false is only
  // for switches the env already carries. The policy goes in before that restart.
  guest(() => say(LOOKUP));
  await applyProxy('sbx_t', managed(), { geo: true, launch: false });
  expect(wroteFlags.length).toBe(1);
  expect(steps.filter((s) => !s.includes('fwd.js probe'))).toEqual(['doh', 'flags', 'restart']);
});

test('a custom proxy keeps its own check: a tunnel whose lookup gets no answer passes, with no second request', async () => {
  guest(() => say(NO_ANSWER));
  const r = await applyProxy('sbx_t', resolveProxy(ProxyInput.parse({ server: 'http://p.example:3128' })));
  expect(r.exitIp).toBeNull();
  expect(probed).toEqual([['/var/lib/pt-browser-launch/upstream.json', GEO_LOOKUP_URL]]);
});

test('the proxy setup restarts Chromium with the shared scan, no fork per process', () => {
  // image.test.ts holds KILL_CHROMIUM to one read per /proc entry; a copy here could fork again.
  expect(RESTART_CHROMIUM).toBe(`: >${RESTART_NOW_FILE} 2>/dev/null; ${KILL_CHROMIUM}; true`);
});

test('the supervisor starts the forwarder as nobody and Chromium with the launch settings', () => {
  // Switches a create already knows come from the env, and a launch file written later replaces them.
  // Chromium's loop is the bundle's run.sh, which the supervisor sources last (image.ts expandedSupervisor).
  const [headless, headful] = [expandedSupervisor(BROWSER_SUPERVISOR), expandedSupervisor(HEADFUL_SUPERVISOR)];
  for (const sup of [headless, headful]) expect(sup).toContain('x=$PT_BROWSER_LAUNCH_FLAGS; [ -f $L/flags ] && x=$(cat $L/flags)');
  expect(headless).toContain('setpriv --reuid=nobody --regid=nogroup --clear-groups -- node $R/fwd.js serve $L/upstream.json');
  expect(headless).toContain('env $e HOME=/var/lib/platinum-browser setpriv --reuid=kernel');
  expect(headless).toMatch(/\$\(cat \$R\/\$cf\) .*\$\{PT_BROWSER_SCREEN:\+"--screen-info=\$PT_BROWSER_SCREEN"\} \$x &/);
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

// The lookup services see the probe as any curl, not as Platinum's: a distinct User-Agent would
// mark every residential exit it runs through as ours to ipinfo.io and the rest.
test('the probe asks with curl\'s User-Agent, nothing that names Platinum', async () => {
  const certDir = mkdtempSync(join(tmpdir(), 'pt-probe-ua-'));
  const made = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(certDir, 'k.pem'), '-out', join(certDir, 'c.pem'), '-days', '1', '-subj', '/CN=127.0.0.1'], { stdout: 'ignore', stderr: 'ignore' });
  expect(made.exitCode).toBe(0);
  const seen: Record<string, string | undefined>[] = [];
  const site = https.createServer({ key: readFileSync(join(certDir, 'k.pem')), cert: readFileSync(join(certDir, 'c.pem')) }, (q, r) => {
    seen.push({ ua: q.headers['user-agent'], accept: q.headers.accept });
    r.setHeader('content-type', 'application/json');
    r.end(JSON.stringify({ ip: '198.51.100.70', country: 'US' }));
  });
  servers.push(site as unknown as net.Server);
  const port = await listen(site as unknown as net.Server);
  // The guest's lookups are real TLS; this origin's certificate is self-signed, so only this probe skips the check.
  const p = Bun.spawn(['node', fwdPath, 'probe', 'direct', `https://127.0.0.1:${port}/json`], {
    stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: '0' },
  });
  const out = await new Response(p.stdout).text();
  await p.exited;
  expect(JSON.parse(out)).toEqual({ ok: true, status: 200, body: { ip: '198.51.100.70', country: 'US' } });
  expect(seen).toEqual([{ ua: 'curl/8.5.0', accept: 'application/json' }]);
  expect(PROXY_FORWARDER_JS).not.toMatch(/pt-browser-geo|platinum/i);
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

test('the CDP proxy is back on a restarted Chromium at the poll\'s pace, not after a second', async () => {
  // A restart the create asks for starts the next Chromium at once (image.ts RESTART_NOW_FILE); the
  // proxy holds every client until its session is on it, so a fixed second here would be the wait.
  const d = mkdtempSync(join(tmpdir(), 'cdp-reopen-'));
  const files = guestFiles(BROWSER_SUPERVISOR);
  writeFileSync(join(d, 'cdp-proxy.js'), files['cdp-proxy.js']);
  writeFileSync(join(d, 'stealth.cjs'), files['stealth.cjs']);
  const fp = fingerprintFor('br_reopen', { country: 'US' });
  const attaches: number[] = [];
  const sockets: { close: () => void }[] = [];
  const chrome = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (new URL(req.url).pathname === '/json/version') {
        return Response.json({ Browser: `Chrome/${fp.uaMetadata.fullVersion}`, webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666` });
      }
      return srv.upgrade(req) ? undefined : new Response('no', { status: 400 });
    },
    websocket: {
      open(ws) { sockets.push(ws); },
      message(ws, m) {
        const msg = JSON.parse(String(m));
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
        if (msg.method === 'Target.setAutoAttach' && !msg.sessionId) attaches.push(performance.now());
      },
    },
  });
  // Below Linux's ephemeral range (#3934).
  const port = 20000 + Math.floor(Math.random() * 90);
  const proxy = Bun.spawn(['node', join(d, 'cdp-proxy.js')], {
    stdout: 'ignore', stderr: 'ignore',
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(chrome.port), PT_BROWSER_FP: Buffer.from(JSON.stringify(fp)).toString('base64'), PT_BROWSER_FP_FILE: join(d, 'none') },
  });
  const until = async (ok: () => boolean, n = 100) => { for (let i = 0; i < n && !ok(); i++) await Bun.sleep(20); };
  try {
    // The proxy's start (a loaded runner can take seconds); the reconnect below is what is timed.
    await until(() => attaches.length > 0, 250);
    expect(attaches).toHaveLength(1);
    await Bun.sleep(100);
    // Chromium goes away and its successor answers at once.
    const gone = performance.now();
    for (const s of sockets.splice(0)) s.close();
    await until(() => attaches.length > 1);
    expect(attaches).toHaveLength(2);
    expect(attaches[1] - gone).toBeLessThan(600);
  } finally { proxy.kill(); chrome.stop(true); }
}, 20_000);

test('a refused handshake is made again at the poll\'s pace, not after the try\'s limit', async () => {
  // Node 22 fires only `error` for a failed handshake (no `close`): a Chromium that refuses the id of
  // the one it replaced, or closes before the upgrade. Main ignored it and hung for good.
  const d = mkdtempSync(join(tmpdir(), 'cdp-refused-'));
  const files = guestFiles(BROWSER_SUPERVISOR);
  writeFileSync(join(d, 'cdp-proxy.js'), files['cdp-proxy.js']);
  writeFileSync(join(d, 'stealth.cjs'), files['stealth.cjs']);
  const fp = fingerprintFor('br_refused', { country: 'US' });
  // The page keeper (cdp-proxy.cjs part 5) opens a session of its own beside the injector's, so the first two
  // handshakes are refused: the injector's first is one of them, whichever comes first.
  let refused = 0, firstUpgrade = 0;
  const attached: number[] = [];
  const chrome = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (new URL(req.url).pathname === '/json/version') {
        return Response.json({ Browser: `Chrome/${fp.uaMetadata.fullVersion}`, webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666` });
      }
      if (refused < 2) { if (!refused++) firstUpgrade = performance.now(); return new Response('No such target id', { status: 404 }); }
      return srv.upgrade(req) ? undefined : new Response('no', { status: 400 });
    },
    websocket: {
      message(ws, m) {
        const msg = JSON.parse(String(m));
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
        if (msg.method === 'Target.setAutoAttach' && !msg.sessionId) attached.push(performance.now());
      },
    },
  });
  const port = 20100 + Math.floor(Math.random() * 90);
  const proxy = Bun.spawn(['node', join(d, 'cdp-proxy.js')], {
    stdout: 'ignore', stderr: 'ignore',
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(chrome.port), PT_BROWSER_FP: Buffer.from(JSON.stringify(fp)).toString('base64'), PT_BROWSER_FP_FILE: join(d, 'none') },
  });
  try {
    for (let i = 0; i < 250 && attached.length === 0; i++) await Bun.sleep(20);
    expect(attached).toHaveLength(1);
    expect(refused).toBe(2);
    expect(attached[0] - firstUpgrade).toBeLessThan(500);
  } finally { proxy.kill(); chrome.stop(true); }
}, 20_000);

test('a session try that hangs (a handshake or an attach never answered) is dropped and made again', async () => {
  // A Chromium killed as it starts can leave the session's request hanging with no error and no
  // close; the session then never attached and the proxy held every client (Dev: 4 of 30 restarts).
  const d = mkdtempSync(join(tmpdir(), 'cdp-hang-'));
  const files = guestFiles(BROWSER_SUPERVISOR);
  writeFileSync(join(d, 'cdp-proxy.js'), files['cdp-proxy.js']);
  writeFileSync(join(d, 'stealth.cjs'), files['stealth.cjs']);
  const fp = fingerprintFor('br_hang', { country: 'US' });
  for (const hang of ['handshake', 'attach'] as const) {
    // The page keeper (cdp-proxy.cjs part 5) opens a session of its own beside the injector's: the first two
    // handshakes hang (the injector's first is one of them), and an attach is the injector's by its method.
    let upgrades = 0, injectorSessions = 0, hungAttach = false;
    const attached: number[] = [];
    const chrome = Bun.serve<{ n: number }>({
      port: 0,
      fetch(req, srv) {
        if (new URL(req.url).pathname === '/json/version') {
          return Response.json({ Browser: `Chrome/${fp.uaMetadata.fullVersion}`, webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666` });
        }
        upgrades++;
        // The first handshakes are never answered.
        if (hang === 'handshake' && upgrades <= 2) return new Promise<Response>(() => {});
        return srv.upgrade(req, { data: { n: upgrades } }) ? undefined : new Response('no', { status: 400 });
      },
      websocket: {
        message(ws, m) {
          const msg = JSON.parse(String(m));
          const attach = msg.method === 'Target.setAutoAttach' && !msg.sessionId;
          if (attach) injectorSessions++;
          // The injector's first attach is never answered.
          if (hang === 'attach' && attach && !hungAttach) { hungAttach = true; return; }
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          if (attach) attached.push(performance.now());
        },
      },
    });
    const port = 20200 + Math.floor(Math.random() * 90);
    const t0 = performance.now();
    const proxy = Bun.spawn(['node', join(d, 'cdp-proxy.js')], {
      stdout: 'ignore', stderr: 'ignore',
      env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(chrome.port), PT_BROWSER_FP: Buffer.from(JSON.stringify(fp)).toString('base64'), PT_BROWSER_FP_FILE: join(d, 'none') },
    });
    try {
      for (let i = 0; i < 300 && attached.length === 0; i++) await Bun.sleep(20);
      expect([hang, attached.length]).toEqual([hang, 1]);
      // A hung handshake never reached an attach; a hung attach was the first of two.
      expect([hang, injectorSessions]).toEqual([hang, hang === 'handshake' ? 1 : 2]);
      // Back within the try's limit (3 s) and well before a client would give up on the session (5 s).
      expect(attached[0] - t0).toBeLessThan(4500);
    } finally { proxy.kill(); chrome.stop(true); }
  }
}, 30_000);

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
    // The DNS-over-HTTPS policy goes in before that restart, as on every restart.
    expect(steps.filter((s) => !s.includes('fwd.js probe')).slice(-4)).toEqual(['switch', 'doh', 'flags', 'restart']);
  } finally { switchCheckExit = 0; }
});

test('a managed exit is acquired within EXIT_ACQUIRE.capMs (10 s), however its probes hang: 500 proxy_exit_unreachable, before Chromium restarts', async () => {
  // Main's check could take two 15 s probes; Prod saw a managed create spend 29.8 s on its exit (2026-12-05).
  expect(EXIT_ACQUIRE.capMs).toBe(10_000);
  const was = EXIT_ACQUIRE.capMs;
  EXIT_ACQUIRE.capMs = 300;
  try {
    for (const proxy of [managed(), resolveProxy(ProxyInput.parse({ type: 'managed' }))]) {
      // Every lookup, the exit check and both DNS-over-HTTPS resolvers hang.
      let rotated = 0;
      guest(() => new Promise<Answer>(() => {}), false);
      const t0 = Date.now();
      const e = await applyProxy('sbx_t', proxy, { rotate: async () => { rotated++; } }).then(() => null, (x: unknown) => x) as BrowserError;
      const took = Date.now() - t0;
      expect(e).toBeInstanceOf(BrowserError);
      expect([e.status, e.code]).toEqual([500, 'proxy_exit_unreachable']);
      expect(e.message).toContain('no residential exit was confirmed within 0.3 s');
      expect(took).toBeGreaterThanOrEqual(250);
      expect(took).toBeLessThan(1_500);
      expect(wroteFlags).toEqual([]);
      expect(restarts).toEqual([]);
      expect(rotated).toBe(0);
    }
  } finally { EXIT_ACQUIRE.capMs = was; }
});

test('a launch file the check writes for a browser with the residential bytes saver carries its switches too', async () => {
  guestProbe = () => ({ exit_code: 0, stdout: JSON.stringify({ ok: true, status: 200, body: { ip: '198.51.100.32', country: 'US', timezone: 'America/Chicago' } }) });
  probed.length = 0; wroteFlags.length = 0; switchCheckExit = 1;
  try {
    // The quick path's fallback (Chromium started without the env's switches), and a geo to apply.
    await applyProxy('sbx_t', managed(), { geo: false, launch: false, saver: true });
    await applyProxy('sbx_t', managed(), { geo: true, saver: true });
    await applyProxy('sbx_t', managed(), { geo: true });
    expect(wroteFlags).toHaveLength(3);
    expect(wroteFlags[0]).toBe(['--webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic', ...saverFlags()].join(' '));
    expect(wroteFlags[1]).toStartWith(['--webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-quic', '--lang=en-US', '--accept-lang=en-US,en', ...saverFlags()].join(' '));
    expect(wroteFlags[2]).not.toContain('--gcm-');
  } finally { switchCheckExit = 0; }
});

test('the ad and tracker sub-flag writes the hosts block before the exit check, on a managed proxy only', async () => {
  guestProbe = () => ({ exit_code: 0, stdout: JSON.stringify({ ok: true, status: 200, body: { ip: '198.51.100.33', country: 'US', timezone: 'America/Chicago' } }) });
  probed.length = 0;
  await applyProxy('sbx_t', managed(), { geo: false, launch: false, saver: true, ads: true });
  expect(probed[0]).toEqual(['hosts', adHostsCmd()]);
  expect(probed[1]?.[0]).toBe('direct');
  probed.length = 0;
  await applyProxy('sbx_t', managed(), { geo: false, launch: false, saver: true });
  expect(probed.some(([k]) => k === 'hosts')).toBe(false);
});
