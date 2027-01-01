// A residential or browser-proxy country is an assigned ISO 3166-1 alpha-2 code,
// not any two letters: `uk` used to pass the /^[a-z]{2}$/ check and reach the
// provider, which targets by ISO code (the United Kingdom is `gb`). Checked here
// at every input that takes one, down to the 400 each route answers.
//
// Run: cd apps/api && bun test src/isoCountry.test.ts

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { ISO_COUNTRY_CODES, isIsoCountry, isoCountryProblem } from './isoCountry';
import { normalizeNetwork } from './api/network';
import { ProxyInput } from './browsers/proxy';

// normalizeNetwork refuses the residential proxy outright on a deployment with no provider.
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

const residential = (country: string) => normalizeNetwork({ network: { residential_proxy: { country } } });
const issues = (r: ReturnType<typeof ProxyInput.safeParse>) => (r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));

describe('the list', () => {
  test('the 249 assigned codes, any case; uk and zz are not among them', () => {
    expect(ISO_COUNTRY_CODES.size).toBe(249);
    for (const cc of ['GB', 'gb', 'Gb', 'US', 'de', 'AX']) expect(isIsoCountry(cc)).toBe(true);
    for (const cc of ['UK', 'uk', 'ZZ', 'zz', 'EU', 'XK']) expect(isIsoCountry(cc)).toBe(false);
  });

  test('every country the browser geo and fingerprint tables know is assigned', async () => {
    const { KNOWN_COUNTRIES } = await import('./browsers/geo');
    const { SUPPORTED_COUNTRIES } = await import('./browsers/fingerprint');
    expect([...KNOWN_COUNTRIES, ...SUPPORTED_COUNTRIES].filter((cc) => !isIsoCountry(cc))).toEqual([]);
  });

  test('uk names the code meant, in the case it was written; an unknown code says it is unassigned', () => {
    expect(isoCountryProblem('gb')).toBeNull();
    expect(isoCountryProblem('uk')).toBe('"uk" is not an ISO 3166-1 alpha-2 country code: use "gb" for the United Kingdom');
    expect(isoCountryProblem('UK')).toContain('use "GB"');
    expect(isoCountryProblem('zz')).toBe('"zz" is not an assigned ISO 3166-1 alpha-2 country code');
  });
});

describe('network.residential_proxy.country', () => {
  test('uk is refused with a gb hint', () => {
    expect(() => residential('uk')).toThrow('residential_proxy.country: "uk" is not an ISO 3166-1 alpha-2 country code: use "gb" for the United Kingdom');
    expect(() => residential('UK')).toThrow(/use "GB"/);
  });

  test('GB and gb are accepted, stored lower case for the provider', () => {
    expect(residential('GB')!.residential!.country).toBe('gb');
    expect(residential('gb')!.residential!.country).toBe('gb');
    expect(residential(' Gb ')!.residential!.country).toBe('gb');
  });

  test('an unassigned code is refused; a wrong shape keeps its own message', () => {
    expect(() => residential('zz')).toThrow('residential_proxy.country: "zz" is not an assigned ISO 3166-1 alpha-2 country code');
    expect(() => residential('usa')).toThrow(/alpha-2 code such as "us"/);
    expect(normalizeNetwork({ network: { residential_proxy: { country: '' } } })!.residential!.country).toBeNull();
  });
});

describe('browser proxy country (custom and managed)', () => {
  const custom = (country: string) => ProxyInput.safeParse({ server: 'http://proxy.example:8080', country });
  const managed = (country: string) => ProxyInput.safeParse({ type: 'managed', country });

  test('uk is refused with a gb hint', () => {
    for (const r of [custom('uk'), managed('uk')]) {
      expect(issues(r)).toEqual(['country: "uk" is not an ISO 3166-1 alpha-2 country code: use "gb" for the United Kingdom']);
    }
  });

  test('GB and gb are accepted, upper-cased', () => {
    for (const cc of ['GB', 'gb']) {
      expect(ProxyInput.parse({ type: 'managed', country: cc })).toEqual({ type: 'managed', country: 'GB' });
      expect(ProxyInput.parse({ server: 'http://proxy.example:8080', country: cc })).toMatchObject({ type: 'custom', country: 'GB' });
    }
  });

  test('an unassigned code is refused; a wrong shape is one issue, not two', () => {
    expect(issues(custom('zz'))).toEqual(['country: "zz" is not an assigned ISO 3166-1 alpha-2 country code']);
    expect(issues(managed('ZZ'))).toEqual(['country: "ZZ" is not an assigned ISO 3166-1 alpha-2 country code']);
    expect(issues(managed('USA'))).toEqual(['country: an ISO 3166-1 alpha-2 country code, e.g. US']);
  });
});

// The refusals are 400s with the hint in `error`, answered before any database read or sandbox.
describe('the routes', () => {
  const app = async () => {
    const [{ browsersRoute }, { sandboxesRoute }] = await Promise.all([import('./api/browsers'), import('./api/sandboxes')]);
    const a = new Hono<any>();
    a.use('*', async (c, next) => { c.set('auth', { orgId: 'org_iso', role: 'admin', scopes: ['*'] }); await next(); });
    a.route('/v1/browsers', browsersRoute as any);
    a.route('/v1/sandboxes', sandboxesRoute as any);
    return a;
  };
  const post = async (a: Hono<any>, path: string, body: unknown) => {
    const r = await a.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as { error: string; code: string } };
  };

  test('POST /v1/browsers: proxy.country uk is a 400 that says gb', async () => {
    const a = await app();
    for (const proxy of [{ type: 'managed', country: 'uk' }, { server: 'socks5://proxy.example:1080', country: 'uk' }]) {
      const r = await post(a, '/v1/browsers', { proxy });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: 'proxy.country: "uk" is not an ISO 3166-1 alpha-2 country code: use "gb" for the United Kingdom', code: 'bad_request' });
    }
    expect((await post(a, '/v1/browsers', { proxy: { type: 'managed', country: 'zz' } })).status).toBe(400);
  });

  test('POST /v1/sandboxes/:id/network: residential_proxy.country uk is a 400 that says gb', async () => {
    const a = await app();
    const r = await post(a, '/v1/sandboxes/sbx_iso/network', { residential_proxy: { country: 'uk' } });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'residential_proxy.country: "uk" is not an ISO 3166-1 alpha-2 country code: use "gb" for the United Kingdom', code: 'network_policy_invalid' });
    const zz = await post(a, '/v1/sandboxes/sbx_iso/network', { network: { residential_proxy: { country: 'zz' } } });
    expect(zz.status).toBe(400);
    expect(zz.body.code).toBe('network_policy_invalid');
  });
});
