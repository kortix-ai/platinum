// Residential proxy, the pure half: the provider URL, the policy field and the
// host payload. The DB half (grants, metering, the charge feed) is in
// residentialProxy.int.test.ts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { normalizeNetwork, storedPolicy, toHostPayload, toPublicView } from './api/network';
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

  test('a stored residential policy keeps proxy=true through the read-side repair', () => {
    const p = normalizeNetwork({ network: { residential_proxy: true } })!;
    const stored = storedPolicy({ metadata: { network: { ...p, rules: [{ host: 'x.example', headers: { a: '<org-secret>' } }] } } })!;
    expect(stored.rules).toEqual([]);
    expect(stored.proxy).toBe(true);
    expect(stored.residential).toEqual(p.residential);
  });
});
