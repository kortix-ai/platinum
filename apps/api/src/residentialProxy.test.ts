// Residential proxy, the pure half: the provider URL, the policy field and the
// host payload. The DB half (grants, metering, the charge feed) is in
// residentialProxy.int.test.ts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { normalizeNetwork, storedPolicy, toHostPayload, toPublicView } from './api/network';
import { RESIDENTIAL_DEFAULT_BYPASS, ResidentialProxyUnavailable, residentialProxyUrl } from './residentialProxy';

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
