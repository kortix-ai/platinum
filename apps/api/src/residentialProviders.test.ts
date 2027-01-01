// Residential providers, the pure half: each adapter's URL grammar, the
// deployment's provider list, which provider one sandbox gets (health,
// stickiness, a per-org override), the health cooldown and the probe. Nothing
// here reaches a real provider: the probe talks to a loopback server.
// The DB half (the recorded provider, the per-org override read from config)
// is in residentialProvider.int.test.ts.
//
// Run: cd apps/api && bun test src/residentialProviders.test.ts
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import net from 'node:net';
import {
  chooseResidentialProvider, configuredResidentialProviders, PROVIDERS, RESIDENTIAL_PROVIDER_NAMES,
  ResidentialProxyUnavailable, residentialProviderOrder, residentialProviderUrl, residentialProxyConfigured,
  residentialProxyUrl, residentialSessionId, residentialSessionKey, RESIDENTIAL_MOVE_HOLD_MS,
} from './residentialProxy';
import { COOLDOWN_MS, MOVE_AFTER_MS, probeResidentialProviders, probeResidentialProxy, ResidentialHealth, type ProbeResult } from './residentialHealth';
import { residentialGrantFor, residentialProviderOf } from './residentialGrants';
import { callerMetadata } from './compat/core/userMetadata';

const ENV = [
  'RESIDENTIAL_PROXY_PROVIDERS', 'RESIDENTIAL_PROXY_PROVIDER',
  'IPROYAL_PROXY_USERNAME', 'IPROYAL_PROXY_PASSWORD',
  'BRIGHTDATA_CUSTOMER_ID', 'BRIGHTDATA_ZONE', 'BRIGHTDATA_ZONE_PASSWORD',
  'MASSIVE_PROXY_USERNAME', 'MASSIVE_API_KEY',
] as const;

// Every secret carries a character a URL has to encode.
const SECRET = {
  IPROYAL_PROXY_PASSWORD: 'iproyal:pa@ss/w%rd',
  BRIGHTDATA_ZONE_PASSWORD: 'brd#zone?pass&1+é',
  MASSIVE_API_KEY: 'mk_live:a/b@c%d',
};
const ALL = {
  IPROYAL_PROXY_USERNAME: 'resiuser',
  IPROYAL_PROXY_PASSWORD: SECRET.IPROYAL_PROXY_PASSWORD,
  BRIGHTDATA_CUSTOMER_ID: 'hl_1a2b3c4d',
  BRIGHTDATA_ZONE: 'residential_1',
  BRIGHTDATA_ZONE_PASSWORD: SECRET.BRIGHTDATA_ZONE_PASSWORD,
  MASSIVE_PROXY_USERNAME: 'ops+proxy@example.com',
  MASSIVE_API_KEY: SECRET.MASSIVE_API_KEY,
};

let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, ALL);
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

const parts = (raw: string) => {
  const u = new URL(raw);
  return {
    scheme: u.protocol, at: `${u.hostname}:${u.port}`,
    user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password),
  };
};
const KEY = residentialSessionKey('sbx_a', { country: null });
const allSecretsIn = (s: string) => Object.values(SECRET).flatMap((v) => [v, encodeURIComponent(v)]).filter((v) => s.includes(v));

describe('the session key', () => {
  test('16 hex characters; IPRoyal\'s 8 are its first 8, so a running IPRoyal sandbox keeps its session', () => {
    expect(KEY).toMatch(/^[0-9a-f]{16}$/);
    expect(residentialSessionId('sbx_a', { country: null })).toBe(KEY.slice(0, 8));
    const profile = { orgId: 'org_a', profileId: 'bpf_01KZ00000000000000000000AA' };
    expect(residentialSessionId('sbx_a', { country: 'us', profile })).toBe(residentialSessionKey('sbx_b', { country: 'us', profile }).slice(0, 8));
  });
});

describe('adapters: URL grammar', () => {
  beforeEach(() => { process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal,brightdata,massive'; });

  test('iproyal: geo.iproyal.com:12321, targeting in the password, 8-character session, 7-day lifetime', () => {
    const us = parts(residentialProviderUrl('iproyal', { key: KEY, country: 'us' }));
    expect(us).toEqual({
      scheme: 'http:', at: 'geo.iproyal.com:12321', user: 'resiuser',
      pass: `${SECRET.IPROYAL_PROXY_PASSWORD}_country-us_session-${KEY.slice(0, 8)}_lifetime-7d`,
    });
    expect(parts(residentialProviderUrl('iproyal', { key: KEY, country: null })).pass)
      .toBe(`${SECRET.IPROYAL_PROXY_PASSWORD}_session-${KEY.slice(0, 8)}_lifetime-7d`);
  });

  test('brightdata: brd.superproxy.io:44445, options in the username, lowercase country, a global session', () => {
    const de = parts(residentialProviderUrl('brightdata', { key: KEY, country: 'de' }));
    expect(de).toEqual({
      scheme: 'http:', at: 'brd.superproxy.io:44445',
      user: `brd-customer-hl_1a2b3c4d-zone-residential_1-country-de-session-glob_${KEY}`,
      pass: SECRET.BRIGHTDATA_ZONE_PASSWORD,
    });
    expect(parts(residentialProviderUrl('brightdata', { key: KEY, country: null })).user)
      .toBe(`brd-customer-hl_1a2b3c4d-zone-residential_1-session-glob_${KEY}`);
    // Bright Data's session rule: alphanumerics only after its glob_ prefix.
    expect(de.user.split('-session-glob_')[1]).toMatch(/^[0-9a-z]+$/);
  });

  test('massive: network.joinmassive.com:65534 (plain HTTP CONNECT), options in the username, 24-hour flex session', () => {
    const us = parts(residentialProviderUrl('massive', { key: KEY, country: 'us' }));
    expect(us).toEqual({
      scheme: 'http:', at: 'network.joinmassive.com:65534',
      user: `ops+proxy@example.com-country-US-session-${KEY}-sessionttl-1440-sessionmode-flex`,
      pass: SECRET.MASSIVE_API_KEY,
    });
    expect(parts(residentialProviderUrl('massive', { key: KEY, country: null })).user)
      .toBe(`ops+proxy@example.com-session-${KEY}-sessionttl-1440-sessionmode-flex`);
  });

  test('every special character is percent-encoded: the URL parses as the host parses it, and the raw secret never appears', () => {
    for (const name of RESIDENTIAL_PROVIDER_NAMES) {
      const raw = residentialProviderUrl(name, { key: KEY, country: 'us' });
      const u = new URL(raw);
      // One userinfo, one host: nothing in a secret split the URL.
      expect(u.protocol).toBe('http:');
      expect(u.pathname).toBe('/');
      expect(u.search + u.hash).toBe('');
      expect(raw.split('@').length).toBe(2);
      for (const v of Object.values(SECRET)) expect(raw).not.toContain(v);
      // Only unreserved characters and %XX in the userinfo: what Go's url.Parse
      // (upstream.go fetchUpstreamURL) accepts and decodes back.
      expect(raw.slice('http://'.length, raw.lastIndexOf('@'))).toMatch(/^[A-Za-z0-9\-_.!~*'()%:]+$/);
    }
  });

  test('the host speaks only http:// CONNECT proxies, and every adapter hands out one', () => {
    for (const name of RESIDENTIAL_PROVIDER_NAMES) {
      expect(new URL(PROVIDERS[name]!.proxyUrl({ key: KEY, country: null })).protocol).toBe('http:');
    }
    expect(RESIDENTIAL_PROVIDER_NAMES).toEqual(['iproyal', 'brightdata', 'massive']);
  });
});

describe('the provider list', () => {
  test('nothing set: iproyal, as before', () => {
    expect(residentialProviderOrder()).toEqual(['iproyal']);
    expect(configuredResidentialProviders()).toEqual(['iproyal']);
  });

  test('RESIDENTIAL_PROXY_PROVIDER is a list of one', () => {
    process.env.RESIDENTIAL_PROXY_PROVIDER = 'brightdata';
    expect(configuredResidentialProviders()).toEqual(['brightdata']);
    // The first configured provider serves a URL without a named provider.
    expect(parts(residentialProxyUrl('sbx_a', { country: null })).at).toBe('brd.superproxy.io:44445');
  });

  test('RESIDENTIAL_PROXY_PROVIDERS is ordered, trimmed, lower-cased, deduplicated, and wins over the alias', () => {
    process.env.RESIDENTIAL_PROXY_PROVIDER = 'iproyal';
    process.env.RESIDENTIAL_PROXY_PROVIDERS = ' BrightData , massive,brightdata ,, iproyal';
    expect(residentialProviderOrder()).toEqual(['brightdata', 'massive', 'iproyal']);
    expect(configuredResidentialProviders()).toEqual(['brightdata', 'massive', 'iproyal']);
  });

  test('a provider missing a key, or with a blank one, is not configured; an unknown name is skipped', () => {
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'brightdata,nosuch,__proto__,constructor,massive,iproyal';
    delete process.env.BRIGHTDATA_ZONE_PASSWORD;
    process.env.MASSIVE_API_KEY = '   ';
    expect(configuredResidentialProviders()).toEqual(['iproyal']);
    expect(() => residentialProviderUrl('brightdata', { key: KEY, country: null })).toThrow(ResidentialProxyUnavailable);
    expect(() => residentialProviderUrl('nosuch', { key: KEY, country: null })).toThrow(ResidentialProxyUnavailable);
    delete process.env.IPROYAL_PROXY_USERNAME;
    expect(configuredResidentialProviders()).toEqual([]);
    expect(residentialProxyConfigured()).toBe(false);
    expect(() => residentialProxyUrl('sbx_a', { country: null })).toThrow(ResidentialProxyUnavailable);
  });

  test('a configured provider that is not listed is not used', () => {
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal';
    expect(() => residentialProviderUrl('brightdata', { key: KEY, country: null })).toThrow(ResidentialProxyUnavailable);
    expect(() => residentialProxyUrl('sbx_a', { country: null, provider: 'massive' })).toThrow(ResidentialProxyUnavailable);
  });
});

describe('which provider a session gets', () => {
  const order = ['brightdata', 'iproyal', 'massive'];
  const all = () => true;
  const without = (...down: string[]) => (n: string) => !down.includes(n);
  const pick = (c: Parameters<typeof chooseResidentialProvider>[0]) => {
    const d = chooseResidentialProvider(c);
    return d === null ? null : 'refused' in d ? `refused:${d.provider}` : d.provider;
  };

  test('a first grant: the first healthy provider in order', () => {
    expect(pick({ order, healthy: all })).toBe('brightdata');
    expect(pick({ order, healthy: without('brightdata') })).toBe('iproyal');
    expect(pick({ order, healthy: without('brightdata', 'iproyal') })).toBe('massive');
    expect(pick({ order: [], healthy: all })).toBeNull();
  });

  test('a session keeps the provider it has unless that provider is DOWN, not merely in a cooldown', () => {
    expect(pick({ order, current: 'iproyal', healthy: all })).toBe('iproyal');
    expect(pick({ order, current: 'massive', healthy: without('brightdata') })).toBe('massive');
    // In a cooldown but not down (one bad pass, or another node's view): it stays.
    expect(pick({ order, current: 'iproyal', healthy: without('iproyal'), down: () => false })).toBe('iproyal');
    // Down: it moves to the first healthy one, and says it moved.
    expect(chooseResidentialProvider({ order, current: 'iproyal', healthy: without('iproyal'), down: (n) => n === 'iproyal' }))
      .toEqual({ provider: 'brightdata', moved: true });
    // Down with nowhere healthy to go: it stays (health never refuses).
    expect(pick({ order, current: 'iproyal', healthy: () => false })).toBe('iproyal');
    // Its provider no longer listed or configured: a first grant.
    expect(pick({ order: ['brightdata'], current: 'iproyal', healthy: all })).toBe('brightdata');
  });

  test('a session that moved does not move again within the hold, whatever this node sees', () => {
    const now = 10 * RESIDENTIAL_MOVE_HOLD_MS;
    const downBd = { healthy: without('brightdata'), down: (n: string) => n === 'brightdata' };
    expect(pick({ order, current: 'brightdata', movedAt: now - RESIDENTIAL_MOVE_HOLD_MS + 1, now, ...downBd })).toBe('brightdata');
    expect(pick({ order, current: 'brightdata', movedAt: now - RESIDENTIAL_MOVE_HOLD_MS, now, ...downBd })).toBe('iproyal');
  });

  test('the operator\'s per-org provider picks a session\'s FIRST provider only', () => {
    expect(pick({ order, preferred: 'massive', healthy: all })).toBe('massive');
    expect(pick({ order, preferred: 'massive', healthy: without('massive') })).toBe('brightdata');
    expect(pick({ order: ['brightdata', 'iproyal'], preferred: 'massive', healthy: all })).toBe('brightdata');
    // A session that has a provider keeps it: the override neither moves it nor pulls it back.
    expect(pick({ order, current: 'brightdata', preferred: 'massive', healthy: all })).toBe('brightdata');
    expect(pick({ order, current: 'iproyal', preferred: 'massive', healthy: without('massive') })).toBe('iproyal');
  });

  test('nothing healthy on a first grant: health is ignored', () => {
    const none = () => false;
    expect(pick({ order, healthy: none })).toBe('brightdata');
    expect(pick({ order, preferred: 'iproyal', healthy: none })).toBe('iproyal');
  });

  test('an EXHAUSTED provider refuses its sessions instead of moving them to the next provider', () => {
    const out = (n: string) => n === 'iproyal';
    // A session on it: refused, not moved, even with every other provider healthy.
    expect(chooseResidentialProvider({ order, current: 'iproyal', healthy: all, exhausted: out }))
      .toEqual({ refused: 'residential_provider_exhausted', provider: 'iproyal' });
    // A first grant whose turn lands on it (the provider ahead of it down): refused too.
    expect(pick({ order, healthy: without('brightdata'), exhausted: out })).toBe('refused:iproyal');
    // A first grant whose turn does not reach it: unaffected.
    expect(pick({ order, healthy: all, exhausted: out })).toBe('brightdata');
    // residential.failover_past_cap: skipped like a down provider.
    expect(chooseResidentialProvider({ order, current: 'iproyal', healthy: all, exhausted: out, failoverPastCap: true }))
      .toEqual({ provider: 'brightdata', moved: true });
    expect(pick({ order, healthy: without('brightdata'), exhausted: out, failoverPastCap: true })).toBe('massive');
    // Past the cap but nowhere else to go: still refused.
    expect(pick({ order: ['iproyal'], current: 'iproyal', healthy: all, exhausted: out, failoverPastCap: true })).toBe('refused:iproyal');
  });
});

describe('failover and stickiness over time', () => {
  test('a provider DOWN moves a session once; it stays where it went when the provider recovers; new sessions go back', () => {
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'brightdata,iproyal';
    let now = 1_000_000;
    const health = new ResidentialHealth(COOLDOWN_MS, () => now);
    const row = { id: 'sbx_a', orgId: 'org_none', metadata: {} as Record<string, unknown> };
    const refresh = () => {
      const g = residentialGrantFor(row, 'us', health, undefined, { now });
      if ('refused' in g) throw new Error('refused');
      // What residentialGrants records on the row.
      row.metadata = { ...row.metadata, residentialProvider: g.provider, ...(g.moved ? { residentialProviderMovedAt: now } : {}) };
      return g.url;
    };
    const fresh = () => {
      const g = residentialGrantFor({ id: 'sbx_new', orgId: 'org_none', metadata: {} }, 'us', health, undefined, { now });
      return 'refused' in g ? 'refused' : g.provider;
    };

    const first = refresh();
    expect(first).toContain('brd.superproxy.io');
    // Grant refreshes every 5 minutes while healthy: the same URL.
    for (let i = 0; i < 12; i++) { now += 5 * 60_000; expect(refresh()).toBe(first); }

    // One failed pass: a cooldown for NEW sessions, no move for this one.
    health.markFailed('brightdata');
    expect([health.healthy('brightdata'), health.down('brightdata')]).toEqual([false, false]);
    expect(refresh()).toBe(first);
    expect(fresh()).toBe('iproyal');
    // Still failing a pass later: down, and the session moves once.
    now += MOVE_AFTER_MS;
    health.markFailed('brightdata');
    expect(health.down('brightdata')).toBe(true);
    const moved = refresh();
    expect(moved).toContain('geo.iproyal.com');

    // Skipped for exactly COOLDOWN_MS after its last failed pass.
    now += COOLDOWN_MS - 1;
    expect(health.healthy('brightdata')).toBe(false);
    expect(fresh()).toBe('iproyal');
    now += 1;
    expect(health.healthy('brightdata')).toBe(true);
    expect(health.skipped()).toEqual({});
    // Back for new sessions; the one that moved does not jump back.
    expect(fresh()).toBe('brightdata');
    for (let i = 0; i < 12; i++) { now += 5 * 60_000; expect(refresh()).toBe(moved); }
  });

  test('two nodes that disagree on health never bounce a session: 24 refreshes alternating between them move it once', () => {
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'brightdata,iproyal';
    let now = 5_000_000;
    // Node A sees Bright Data down for good; node B sees iproyal fail one pass in three.
    const a = new ResidentialHealth(COOLDOWN_MS, () => now);
    const b = new ResidentialHealth(COOLDOWN_MS, () => now);
    const row = { id: 'sbx_two', orgId: 'org_none', metadata: {} as Record<string, unknown> };
    const providers: string[] = [];
    const first = residentialGrantFor(row, 'us', b, undefined, { now });
    if ('refused' in first) throw new Error('refused');
    row.metadata = { residentialProvider: first.provider };
    providers.push(first.provider);
    for (let i = 0; i < 24; i++) {
      now += 5 * 60_000;
      a.markFailed('brightdata');
      if (i % 3 === 0) b.markFailed('iproyal'); else b.markOk('iproyal');
      const node = i % 2 === 0 ? a : b;
      const g = residentialGrantFor(row, 'us', node, undefined, { now });
      if ('refused' in g) throw new Error('refused');
      row.metadata = { ...row.metadata, residentialProvider: g.provider, ...(g.moved ? { residentialProviderMovedAt: now } : {}) };
      providers.push(g.provider);
    }
    const changes = providers.filter((p, i) => i > 0 && p !== providers[i - 1]).length;
    console.log(`[metric] provider_changes: ${changes} over 24 refreshes alternating between two disagreeing nodes`);
    expect(providers[0]).toBe('brightdata');
    expect(changes).toBe(1);
  });

  test('a failure during the cooldown restarts it; a success ends the failure run, not the cooldown', () => {
    let now = 0;
    const health = new ResidentialHealth(COOLDOWN_MS, () => now);
    health.markFailed('massive');
    now += COOLDOWN_MS / 2;
    health.markFailed('massive');
    expect(health.down('massive')).toBe(true);
    health.markOk('massive');
    expect([health.healthy('massive'), health.down('massive')]).toEqual([false, false]);
    now += COOLDOWN_MS / 2;
    expect(health.healthy('massive')).toBe(false);
    expect(health.skipped()).toEqual({ massive: COOLDOWN_MS * 1.5 });
    now += COOLDOWN_MS / 2;
    expect(health.healthy('massive')).toBe(true);
  });
});

describe('the probe pass', () => {
  type Seen = { probes: string[]; logs: string[]; pages: string[] };
  const deps = (health: ResidentialHealth, answers: Record<string, ProbeResult[]>, seen: Seen,
    exhausted: (name: string, failure: string) => Promise<string | null> = async () => null) => ({
    health,
    probe: async (url: string) => {
      const name = Object.keys(answers).find((n) => url.includes(n === 'brightdata' ? 'superproxy' : n === 'massive' ? 'joinmassive' : 'iproyal'))!;
      seen.probes.push(name);
      return answers[name]!.shift() ?? { ok: true as const };
    },
    exhausted,
    log: (l: string) => { seen.logs.push(l); },
    page: (l: string, key: string) => { seen.pages.push(`${key} ${l}`); },
  });

  test('one configured provider: no probe at all', async () => {
    const seen: Seen = { probes: [], logs: [], pages: [] };
    expect(await probeResidentialProviders(deps(new ResidentialHealth(), { iproyal: [{ ok: false, reason: 'x' }] }, seen))).toEqual({});
    expect(seen.probes).toEqual([]);
  });

  test('one failure is retried at once; two in a row mark the provider and page once', async () => {
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'brightdata,iproyal';
    let now = 0;
    const health = new ResidentialHealth(COOLDOWN_MS, () => now);
    const seen: Seen = { probes: [], logs: [], pages: [] };
    const fail = { ok: false as const, reason: 'CONNECT answered 407' };
    const r = await probeResidentialProviders(deps(health, { brightdata: [fail, fail], iproyal: [fail, { ok: true }] }, seen));
    expect(r).toEqual({ brightdata: fail, iproyal: { ok: true } });
    expect(seen.probes.sort()).toEqual(['brightdata', 'brightdata', 'iproyal', 'iproyal']);
    expect([health.healthy('brightdata'), health.healthy('iproyal')]).toEqual([false, true]);
    expect(seen.pages.length).toBe(1);
    expect(seen.pages[0]).toContain('residential.provider_unhealthy.brightdata');
    expect(seen.pages[0]).toContain('brightdata: CONNECT answered 407');

    // Still failing a minute later: the cooldown restarts, logged, not paged again.
    now += 60_000;
    await probeResidentialProviders(deps(health, { brightdata: [fail, fail], iproyal: [] }, seen));
    expect(seen.pages.length).toBe(1);
    expect(seen.logs.length).toBe(2);
    expect(health.skipped()).toEqual({ brightdata: 60_000 + COOLDOWN_MS });
  });

  test('a capped IPRoyal (407 and an empty sub-user) is EXHAUSTED, not unhealthy, and pages once; a 200 clears it', async () => {
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal,brightdata';
    const health = new ResidentialHealth();
    const seen: Seen = { probes: [], logs: [], pages: [] };
    const fail = { ok: false as const, reason: 'CONNECT answered 407' };
    const asked: string[] = [];
    const empty = async (name: string, failure: string) => { asked.push(`${name} ${failure}`); return name === 'iproyal' ? 'the sub-user holds 0 GB' : null; };
    await probeResidentialProviders(deps(health, { iproyal: [fail, fail], brightdata: [] }, seen, empty));
    expect(asked).toEqual(['iproyal CONNECT answered 407']);
    expect([health.healthy('iproyal'), health.down('iproyal'), health.exhausted('iproyal')]).toEqual([true, false, true]);
    expect(seen.pages.length).toBe(1);
    expect(seen.pages[0]).toContain('residential.provider_exhausted.iproyal');
    await probeResidentialProviders(deps(health, { iproyal: [fail, fail], brightdata: [] }, seen, empty));
    expect(seen.pages.length).toBe(1);
    // The refill moved traffic again: the next 200 clears it.
    await probeResidentialProviders(deps(health, { iproyal: [], brightdata: [] }, seen, empty));
    expect(health.exhausted('iproyal')).toBe(false);
  });
});

// A loopback CONNECT proxy: answers each CONNECT with `status` and records the
// Proxy-Authorization it was sent.
async function fakeProxy(status: string | null): Promise<{ port: number; auths: string[]; close: () => void }> {
  const auths: string[] = [];
  const server = net.createServer((c) => {
    let head = '';
    c.on('data', (d) => {
      head += d.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      const auth = /proxy-authorization: basic (\S+)/i.exec(head)?.[1];
      if (auth) auths.push(Buffer.from(auth, 'base64').toString('utf8'));
      if (status === null) return void c.destroy();
      c.end(`${status}\r\nContent-Length: 0\r\n\r\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as net.AddressInfo).port, auths, close: () => server.close() };
}

describe('the probe', () => {
  test('200 is healthy; the credential arrives decoded, as the host sends it', async () => {
    const px = await fakeProxy('HTTP/1.1 200 Connection established');
    try {
      const url = `http://${encodeURIComponent('brd-customer-x-zone-y')}:${encodeURIComponent(SECRET.BRIGHTDATA_ZONE_PASSWORD)}@127.0.0.1:${px.port}`;
      expect(await probeResidentialProxy(url, 'www.cloudflare.com:443', 2000)).toEqual({ ok: true });
      expect(px.auths).toEqual([`brd-customer-x-zone-y:${SECRET.BRIGHTDATA_ZONE_PASSWORD}`]);
    } finally { px.close(); }
  });

  test('a 407, a 502, a closed connection and a refused dial fail, and no reason carries the credential', async () => {
    const reasons: string[] = [];
    for (const [status, want] of [
      ['HTTP/1.1 407 Proxy Authentication Required', 'CONNECT answered 407'],
      ['HTTP/1.1 502 Bad Gateway', 'CONNECT answered 502'],
      ['HTTP/1.1 470 No Nodes Available', 'CONNECT answered 470'],
      [null, 'closed before answering'],
      ['garbage', 'malformed answer'],
    ] as const) {
      const px = await fakeProxy(status);
      try {
        const url = `http://u:${encodeURIComponent(SECRET.MASSIVE_API_KEY)}@127.0.0.1:${px.port}`;
        const r = await probeResidentialProxy(url, 'www.cloudflare.com:443', 2000);
        expect(r).toEqual({ ok: false, reason: want });
        reasons.push((r as { reason: string }).reason);
      } finally { px.close(); }
    }
    const dead = await fakeProxy(null);
    dead.close();
    const refused = await probeResidentialProxy(`http://u:${encodeURIComponent(SECRET.MASSIVE_API_KEY)}@127.0.0.1:${dead.port}`, 'x:443', 2000);
    expect(refused).toEqual({ ok: false, reason: 'dial failed (ECONNREFUSED)' });
    reasons.push((refused as { reason: string }).reason);
    expect(allSecretsIn(reasons.join('\n'))).toEqual([]);
  });

  test('an unparseable URL fails without quoting it', async () => {
    const r = await probeResidentialProxy(`http://u:${SECRET.IPROYAL_PROXY_PASSWORD} bad@[::1`);
    expect(r).toEqual({ ok: false, reason: 'unusable proxy URL' });
  });
});

describe('credentials stay out of errors and logs', () => {
  test('the unavailable error names no provider value', () => {
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'brightdata';
    delete process.env.BRIGHTDATA_CUSTOMER_ID;
    let msg = '';
    try { residentialProxyUrl('sbx_a', { country: 'us' }); } catch (e) { msg = `${(e as Error).message} ${String(e)} ${JSON.stringify(e)}`; }
    expect(msg).toContain('residential proxies are not available');
    expect(allSecretsIn(msg)).toEqual([]);
    expect(msg).not.toContain('residential_1');
  });

  test('the probe pass logs and pages the provider name and the reason only', async () => {
    process.env.RESIDENTIAL_PROXY_PROVIDERS = 'iproyal,brightdata,massive';
    const lines: string[] = [];
    const urls: string[] = [];
    await probeResidentialProviders({
      health: new ResidentialHealth(),
      probe: async (url) => { urls.push(url); return probeResidentialProxy('http://u:p@127.0.0.1:1', 'x:443', 500); },
      exhausted: async () => null,
      log: (l) => lines.push(l),
      page: (l) => lines.push(l),
    });
    // The probe really was handed each credential...
    expect(urls.length).toBe(6);
    expect(allSecretsIn(urls.join('\n')).sort()).toEqual(Object.values(SECRET).map(encodeURIComponent).sort());
    // ...and none of it reached a log line or a page.
    expect(lines.length).toBe(6);
    expect(allSecretsIn(lines.join('\n'))).toEqual([]);
    for (const v of Object.values(ALL)) if (v.length > 4) expect(lines.join('\n')).not.toContain(v);
  });
});

describe('apps/api/.env.example', () => {
  // A local copy of the example must configure no provider: configured() counts
  // any non-blank value as set, so a filled-in stand-in would list every
  // provider and send a local sandbox's grant to a URL built from it.
  test('a copy configures no residential provider', async () => {
    const text = await Bun.file(new URL('../.env.example', import.meta.url).pathname).text();
    for (const k of [...ENV, 'IPROYAL_API_TOKEN']) {
      const set = text.split('\n').filter((l) => new RegExp(`^\\s*${k}\\s*=\\s*\\S`).test(l));
      expect(set, k).toEqual([]);
    }
  });
});

describe('the provider record', () => {
  test('read from the row only as a non-empty string', () => {
    expect(residentialProviderOf({ metadata: { residentialProvider: 'brightdata' } })).toBe('brightdata');
    for (const metadata of [null, {}, { residentialProvider: '' }, { residentialProvider: 7 }, { residentialProvider: ['iproyal'] }]) {
      expect(residentialProviderOf({ metadata })).toBeNull();
    }
  });

  test('vendor APIs do not echo it as the caller\'s metadata', () => {
    expect(callerMetadata({ team: 'growth', residentialProvider: 'iproyal', residentialProviderMovedAt: '2026-12-03T00:00:00.000Z' })).toEqual({ team: 'growth' });
    // Nor which exit of its session the sandbox has (browsers/exitSession.ts).
    expect(callerMetadata({ team: 'growth', residentialSession: 2 })).toEqual({ team: 'growth' });
  });
});
