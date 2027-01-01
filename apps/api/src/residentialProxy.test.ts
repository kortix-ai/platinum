// Residential proxy, the pure half: the provider URL, the policy field and the
// host payload. The DB half (grants, metering, the charge feed) is in
// residentialProxy.int.test.ts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { browserNetworkUpdate, browserResidential, GUEST_RESOLVERS, normalizeNetwork, platformApiHost, storedPolicy, toHostPayload, toPublicView } from './api/network';
import { createHash } from 'node:crypto';
import { RESIDENTIAL_DEFAULT_BYPASS, ResidentialProxyUnavailable, residentialProxyUrl, residentialSessionId } from './residentialProxy';

const ENV = ['IPROYAL_PROXY_USERNAME', 'IPROYAL_PROXY_PASSWORD', 'RESIDENTIAL_PROXY_PROVIDER'] as const;
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.IPROYAL_PROXY_USERNAME = 'resiuser';
  process.env.IPROYAL_PROXY_PASSWORD = 'resipass';
  delete process.env.RESIDENTIAL_PROXY_PROVIDER;
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe('provider URL', () => {
  test('iproyal: sticky session per sandbox, country in the password', () => {
    const raw = residentialProxyUrl('sbx_a', { country: 'us' });
    const a = new URL(raw);
    expect(a.protocol).toBe('http:');
    expect(`${a.hostname}:${a.port}`).toBe('geo.iproyal.com:12321');
    expect(a.username).toBe('resiuser');
    const pw = decodeURIComponent(a.password);
    expect(pw).toMatch(/^resipass_country-us_session-[0-9a-f]{8}_lifetime-7d$/);
    // Same sandbox, same exit; another sandbox, another session.
    expect(residentialProxyUrl('sbx_a', { country: 'us' })).toBe(raw);
    expect(residentialProxyUrl('sbx_b', { country: 'us' })).not.toBe(raw);
    expect(decodeURIComponent(new URL(residentialProxyUrl('sbx_a', { country: null })).password))
      .toMatch(/^resipass_session-[0-9a-f]{8}_lifetime-7d$/);
  });

  test('no credential: unavailable, with a stable error code', () => {
    delete process.env.IPROYAL_PROXY_PASSWORD;
    expect(() => residentialProxyUrl('sbx_a', { country: null })).toThrow(ResidentialProxyUnavailable);
    try { normalizeNetwork({ network: { residential_proxy: true } }); throw new Error('accepted'); }
    catch (e: any) { expect(e.code).toBe('residential_proxy_unavailable'); }
    // Off is always accepted, with or without a provider.
    expect(normalizeNetwork({ network: { residential_proxy: false } })?.residential).toBeUndefined();
  });
});

// Every browser started from one saved profile leaves from one residential IP:
// the profile already makes them one machine with one set of cookies, and a new
// IP on every run read as a new location (challenges, logouts).
describe('session id', () => {
  const ORG = 'org_resi_a', PROFILE = 'bpf_01KZ00000000000000000000AA';
  const profiled = (sandboxId: string, country: string | null, profile = PROFILE, orgId = ORG) =>
    residentialSessionId(sandboxId, { country, profile: { orgId, profileId: profile } });

  test('a profile keys the session by (org, profile, country), whatever the sandbox', () => {
    const s = profiled('sbx_a', 'us');
    expect(profiled('sbx_a', 'us')).toBe(s);
    expect(profiled('sbx_b', 'us')).toBe(s); // a second browser from the profile
  });

  test('another profile, org or country is another session', () => {
    const s = profiled('sbx_a', 'us');
    expect(profiled('sbx_a', 'us', 'bpf_01KZ00000000000000000000AB')).not.toBe(s);
    expect(profiled('sbx_a', 'us', PROFILE, 'org_resi_b')).not.toBe(s);
    expect(profiled('sbx_a', 'de')).not.toBe(s);
    expect(profiled('sbx_a', null)).not.toBe(s);
    expect(profiled('sbx_a', null)).not.toBe(profiled('sbx_a', 'de'));
    // Not the sandbox's own session either.
    expect(s).not.toBe(residentialSessionId('sbx_a', { country: 'us' }));
  });

  test('exactly 8 alphanumerics, the provider\'s session rule', () => {
    for (const id of [profiled('sbx_a', 'us'), profiled('sbx_a', null), residentialSessionId('sbx_a', { country: null })]) {
      expect(id).toMatch(/^[0-9a-z]{8}$/);
    }
  });

  test('without a profile the sandbox keeps the session it had before profiles keyed one', () => {
    const before = (sandboxId: string) => createHash('sha256').update(`pt-resi:${sandboxId}`).digest('hex').slice(0, 8);
    for (const opts of [{ country: 'us' }, { country: null }, { country: 'de', profile: null }]) {
      expect(residentialSessionId('sbx_a', opts)).toBe(before('sbx_a'));
    }
    expect(residentialSessionId('sbx_b', { country: 'us' })).toBe(before('sbx_b'));
  });

  // A managed browser whose exit was outside its country moves to the session's next exit
  // (browsers/exitSession.ts): a new key, so the provider hands out a new exit.
  test('each session number is another session; 0 or none is the session every sandbox had', () => {
    const before = (seed: string) => createHash('sha256').update(seed).digest('hex').slice(0, 8);
    for (const session of [undefined, 0, -1, 1.5, Number.NaN]) {
      expect(residentialSessionId('sbx_a', { country: 'us', session })).toBe(before('pt-resi:sbx_a'));
    }
    expect(residentialSessionId('sbx_a', { country: 'us', session: 1 })).toBe(before('pt-resi:sbx_a#1'));
    const seen = new Set([0, 1, 2, 3].map((n) => residentialSessionId('sbx_a', { country: 'us', session: n })));
    expect(seen.size).toBe(4);
    // A profile's: still one per (org, profile, country) whatever the sandbox, and moved on by the number.
    const p = (sandboxId: string, session?: number) => residentialSessionId(sandboxId, { country: 'us', profile: { orgId: ORG, profileId: PROFILE }, session });
    expect(p('sbx_a', 0)).toBe(profiled('sbx_a', 'us'));
    expect(p('sbx_a', 1)).toBe(p('sbx_b', 1));
    expect(p('sbx_a', 1)).toBe(before(`pt-resi-profile:${JSON.stringify([ORG, PROFILE, 'us', 1])}`));
    expect(new Set([p('sbx_a'), p('sbx_a', 1), p('sbx_a', 2)]).size).toBe(3);
  });

  test('the URL carries the profile\'s session, with the same lifetime', () => {
    const profile = { orgId: ORG, profileId: PROFILE };
    const pw = (sandboxId: string) => decodeURIComponent(new URL(residentialProxyUrl(sandboxId, { country: 'us', profile })).password);
    expect(pw('sbx_a')).toBe(`resipass_country-us_session-${profiled('sbx_a', 'us')}_lifetime-7d`);
    expect(pw('sbx_b')).toBe(pw('sbx_a'));
  });
});

describe('policy', () => {
  test('`true` turns it on with the default bypass list and arms the proxy', () => {
    const p = normalizeNetwork({ network: { residential_proxy: true } })!;
    expect(p.proxy).toBe(true);
    expect(p.residential).toEqual({ country: null, bypass: [...RESIDENTIAL_DEFAULT_BYPASS] });
    expect(p.deny).toEqual([]); // the network stays open; only the exit changes
  });

  test('options: country lowercased and checked, bypass normalized and added to the defaults', () => {
    const p = normalizeNetwork({ network: { residentialProxy: { country: 'DE', bypass: ['API.Example.com.', '*.internal.example'] } } })!;
    expect(p.residential!.country).toBe('de');
    expect(p.residential!.bypass.slice(-2)).toEqual(['api.example.com', '*.internal.example']);
    expect(() => normalizeNetwork({ network: { residential_proxy: { country: 'usa' } } })).toThrow(/alpha-2/);
    expect(() => normalizeNetwork({ network: { residential_proxy: { bypass: ['https://x.example/path'] } } })).toThrow();
    expect(() => normalizeNetwork({ network: { residential_proxy: { region: 'eu' } } })).toThrow();
  });

  test('host payload: upstream + bypass, and no credential anywhere in it', () => {
    const p = normalizeNetwork({ network: { residential_proxy: { country: 'us' } } })!;
    const wire = toHostPayload('sbx_a', p);
    expect(wire.upstream).toBe(true);
    expect(wire.proxy).toBe(true);
    expect(wire.bypass).toEqual(p.residential!.bypass);
    expect(JSON.stringify(wire)).not.toContain('resipass');
    const off = toHostPayload('sbx_a', normalizeNetwork({ network: {} })!);
    expect([off.upstream, off.bypass]).toEqual([false, []]);
  });

  test('read-back round-trips: owned carries only the caller\'s bypass entries', () => {
    const p = normalizeNetwork({ network: { residential_proxy: { country: 'us', bypass: ['api.example.com'] } } })!;
    const view = toPublicView(p) as any;
    expect(view.residential_proxy).toEqual({ country: 'us', bypass: ['api.example.com'] });
    expect(view.owned.residential_proxy).toEqual({ country: 'us', bypass: ['api.example.com'] });
    const again = normalizeNetwork({ network: view.owned })!;
    expect(again.residential).toEqual(p.residential);
    // Off: the key is absent, so existing clients see no new field.
    expect('residential_proxy' in (toPublicView(normalizeNetwork({ network: {} })!) as any)).toBe(false);
  });

  // A managed-proxy browser's sandbox (the browsers service's create): web traffic only, through
  // the exit, bypassing only the platform's API, and DNS to the image's resolvers. A plain
  // sandbox's is untouched.
  test('a browser\'s residential proxy: webOnly, only the API host bypassed, the image\'s resolvers; the payload says so', () => {
    const plain = normalizeNetwork({ network: { residential_proxy: { country: 'us' } } })!;
    const b = browserResidential(plain, 'api.platinum.dev');
    expect(b.residential).toEqual({ country: 'us', bypass: ['api.platinum.dev'], webOnly: true });
    expect(b.allowDns).toEqual(GUEST_RESOLVERS);
    expect([b.proxy, b.deny, b.allow, b.domains]).toEqual([true, [], [], []]);
    expect(plain.residential).toEqual({ country: 'us', bypass: [...RESIDENTIAL_DEFAULT_BYPASS] });
    const wire = toHostPayload('sbx_a', b);
    expect([wire.upstream, wire.bypass, wire.webOnly, wire.allowDns]).toEqual([true, ['api.platinum.dev'], true, GUEST_RESOLVERS]);
    // Every other payload is the one it was: no webOnly key at all.
    expect('webOnly' in toHostPayload('sbx_a', plain)).toBe(false);
    expect('webOnly' in toHostPayload('sbx_a', normalizeNetwork({ network: {} })!)).toBe(false);
    // No residential proxy: nothing to narrow. An address allow is refused (the host refuses
    // webOnly beside one), so it is a 400 rather than a failed apply.
    const open = normalizeNetwork({ network: {} })!;
    expect(browserResidential(open)).toBe(open);
    expect(() => browserResidential({ ...plain, allow: ['203.0.113.0/24'] })).toThrow(/no address in allow_out/);
    // Stored and replayed as it was applied (start, resume, migration).
    expect(storedPolicy({ metadata: { network: b } })).toEqual(b);
    // The read-back shows web_only and the API host, and sending it back changes nothing: the
    // input takes web_only and asks nothing by it (browserNetworkUpdate keeps the shape).
    const view = toPublicView(b) as any;
    expect(view.residential_proxy).toEqual({ country: 'us', bypass: ['api.platinum.dev'], web_only: true });
    expect(view.owned.residential_proxy).toEqual({ country: 'us', bypass: ['api.platinum.dev'], web_only: true });
    const back = normalizeNetwork({ network: view.owned })!;
    expect(back.residential!.webOnly).toBeUndefined();
    expect(browserNetworkUpdate(back, b)).toEqual({ policy: browserResidential(back) });
    // A plain sandbox never shows it.
    expect('web_only' in (toPublicView(plain) as any).residential_proxy).toBe(false);
  });

  test('the API host a browser bypasses is the public API URL\'s, and only a domain', () => {
    const saved = process.env.PT_PUBLIC_API_URL;
    try {
      delete process.env.PT_PUBLIC_API_URL;
      expect(platformApiHost()).toBe('api.platinum.dev');
      expect(browserResidential(normalizeNetwork({ network: { residential_proxy: true } })!).residential!.bypass).toEqual(['api.platinum.dev']);
      process.env.PT_PUBLIC_API_URL = 'https://API-Dev.Platinum.dev:8443/';
      expect(platformApiHost()).toBe('api-dev.platinum.dev');
      for (const none of ['http://10.0.0.5:3000', 'not a url']) {
        process.env.PT_PUBLIC_API_URL = none;
        expect(platformApiHost()).toBeNull();
        expect(browserResidential(normalizeNetwork({ network: { residential_proxy: true } })!).residential!.bypass).toEqual([]);
      }
    } finally {
      if (saved === undefined) delete process.env.PT_PUBLIC_API_URL; else process.env.PT_PUBLIC_API_URL = saved;
    }
  });

  // POST /:id/network on a browser's sandbox (sandboxes.ts, keyed on metadata.browser_id): a
  // residential proxy keeps the browser's shape whatever the request says; dropping the managed
  // proxy is refused.
  test('a browser sandbox\'s network update keeps webOnly, the bypass and the resolvers, or is refused', () => {
    const stored = browserResidential(normalizeNetwork({ network: { residential_proxy: { country: 'us' } } })!, 'api.platinum.dev');
    const asked = normalizeNetwork({ network: { residential_proxy: { country: 'de', bypass: ['github.com'] }, deny_out: ['198.51.100.0/24'] } })!;
    const kept = browserNetworkUpdate(asked, stored);
    expect('policy' in kept && kept.policy.residential).toEqual({ country: 'de', bypass: [platformApiHost()!], webOnly: true });
    expect('policy' in kept && kept.policy.deny).toEqual(['198.51.100.0/24']);
    expect('policy' in kept && kept.policy.allowDns).toEqual(GUEST_RESOLVERS);
    const off = browserNetworkUpdate(normalizeNetwork({ network: { deny_out: ['198.51.100.0/24'] } })!, stored);
    expect('refused' in off && off.refused).toContain('managed residential proxy');
    // A browser without the managed proxy: any policy, as for every sandbox.
    const none = normalizeNetwork({ network: { deny_out: ['198.51.100.0/24'] } })!;
    expect(browserNetworkUpdate(none, null)).toEqual({ policy: none });
  });

  test('a stored residential policy keeps proxy=true through the read-side repair', () => {
    const p = normalizeNetwork({ network: { residential_proxy: true } })!;
    const stored = storedPolicy({ metadata: { network: { ...p, rules: [{ host: 'x.example', headers: { a: '<org-secret>' } }] } } })!;
    expect(stored.rules).toEqual([]);
    expect(stored.proxy).toBe(true);
    expect(stored.residential).toEqual(p.residential);
  });
});
