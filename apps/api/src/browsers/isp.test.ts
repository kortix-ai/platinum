// ISP mode without a database: the create schema, the stored view, the sandbox network, the
// Bright Data ISP adapter against its documented grammar and API shapes (a fake fetch; nothing
// leaves the process), and the reserved metadata key.
//
// Run: bun test src/browsers/isp.test.ts

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { ProxyInput, proxyView, resolveProxy, sandboxNetwork, launchFlags } from './proxy';
import { brightDataIsp, configuredIspProviders, ispProxyUrl, ispZoneEnvProblem, ResidentialProxyUnavailable } from '../residentialProxy';
import { ispReuseCooldownDays } from '../ispPool';
import { checkIspZoneEnv } from '../ispSweep';
import * as sandboxes from '../api/sandboxes';

const KEYS = ['BRIGHTDATA_CUSTOMER_ID', 'BRIGHTDATA_ISP_ZONE', 'BRIGHTDATA_ISP_ZONE_PASSWORD', 'BRIGHTDATA_API_TOKEN',
  'BRIGHTDATA_ISP_ZONE_ENV_TAG', 'PT_ENV', 'PT_SENTRY_ENV', 'ISP_REUSE_COOLDOWN_DAYS'] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, {
    BRIGHTDATA_CUSTOMER_ID: 'hl_1a2b3c', BRIGHTDATA_ISP_ZONE: 'isp_test', BRIGHTDATA_ISP_ZONE_PASSWORD: 'p@ss:w/rd', BRIGHTDATA_API_TOKEN: 'tok',
    BRIGHTDATA_ISP_ZONE_ENV_TAG: 'test',
  });
});
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

test('the create schema takes {type: "isp", country}, and the country is required', () => {
  expect(ProxyInput.parse({ type: 'isp', country: 'us' })).toEqual({ type: 'isp', country: 'US' });
  expect(ProxyInput.safeParse({ type: 'isp' }).success).toBe(false);
  expect(ProxyInput.safeParse({ type: 'isp', country: 'usa' }).success).toBe(false);
  // Nothing else rides along: no server, no credentials, no IP of the caller's choosing.
  expect(ProxyInput.safeParse({ type: 'isp', country: 'us', ip: '1.2.3.4' }).success).toBe(false);
  expect(ProxyInput.safeParse({ type: 'isp', country: 'us', server: 'http://x:1' }).success).toBe(false);
});

test('an ISP proxy rides the managed channel: the sandbox gets the residential proxy, Chromium the managed flags', () => {
  const p = resolveProxy(ProxyInput.parse({ type: 'isp', country: 'de' }));
  expect(p).toEqual({ type: 'isp', country: 'DE', ip: null, claim: null });
  expect(sandboxNetwork(p)).toEqual({ network: { residential_proxy: { country: 'de' } } });
  expect(launchFlags(null, 'isp')).toEqual(launchFlags(null, 'managed'));
  expect(launchFlags(null, 'isp')).not.toContain(expect.stringMatching(/^--proxy-server/));
});

test('reads show the static IP, and nothing of the claim', () => {
  const p = resolveProxy(ProxyInput.parse({ type: 'isp', country: 'us' }));
  if (p.type !== 'isp') throw new Error('isp');
  p.ip = '203.0.113.9';
  p.claim = { id: 'ispc_01KZ00000000000000000000AA', fresh: true };
  const v = proxyView(p, { exitIp: '203.0.113.9', geo: { country: 'US', timezone: 'America/New_York', locale: 'en-US', languages: ['en-US', 'en'] } });
  expect(v).toEqual({
    type: 'isp', server: null, authenticated: false, exit_ip: '203.0.113.9',
    country: 'US', timezone: 'America/New_York', locale: 'en-US', ip: '203.0.113.9',
  });
  expect(JSON.stringify(v)).not.toContain('ispc_');
  // A managed proxy's view has no ip.
  expect('ip' in proxyView(resolveProxy({ type: 'managed', country: 'US' }))).toBe(false);
});

test('Bright Data ISP: brd-customer-<id>-zone-<zone>-ip-<address> on brd.superproxy.io:44445, the zone password percent-encoded', () => {
  // https://docs.brightdata.com/api-reference/proxy/select_a_specific_ip
  const url = ispProxyUrl('brightdata', '203.0.113.9');
  expect(url).toBe('http://brd-customer-hl_1a2b3c-zone-isp_test-ip-203.0.113.9:p%40ss%3Aw%2Frd@brd.superproxy.io:44445');
  const u = new URL(url);
  expect(decodeURIComponent(u.username)).toBe('brd-customer-hl_1a2b3c-zone-isp_test-ip-203.0.113.9');
  expect(decodeURIComponent(u.password)).toBe('p@ss:w/rd');
  // Only a dotted quad goes into the username.
  for (const bad of ['203.0.113', '203.0.113.9-country-us', '::1', 'x', '203.0.113.9:80', '']) {
    expect(() => brightDataIsp.proxyUrl(bad)).toThrow('an ISP IP must be an IPv4 address');
  }
  expect(configuredIspProviders()).toEqual(['brightdata']);
  delete process.env.BRIGHTDATA_ISP_ZONE_PASSWORD;
  expect(configuredIspProviders()).toEqual([]);
  expect(() => ispProxyUrl('brightdata', '203.0.113.9')).toThrow(ResidentialProxyUnavailable);
  expect(() => ispProxyUrl('iproyal', '203.0.113.9')).toThrow(ResidentialProxyUnavailable);
});

test('Bright Data ISP account API: GET /zone/ips (country from maxmind), POST /zone/ips {customer, zone, count, country}', async () => {
  const seen: { url: string; init: any }[] = [];
  const fake = (async (url: string, init: any) => {
    seen.push({ url, init });
    if (init.method === 'GET') {
      return new Response(JSON.stringify({ ips: [
        { ip: '1.1.1.1', maxmind: 'au', ext: { dbip: 'au', ip2location: 'au', google: 'au' } },
        { ip: '1.1.1.2', maxmind: 'US' }, { ip: 'not-an-ip', maxmind: 'us' }, { ip: '1.1.1.3' },
      ] }), { status: 200 });
    }
    return new Response(JSON.stringify({ ips: ['1.1.1.1', '1.1.1.9'], new_ips: ['1.1.1.9', 'junk'] }), { status: 200 });
  }) as unknown as typeof fetch;
  // An IP without a geolocation is still the zone's (the sync must not retire it): listed with no country.
  expect(await brightDataIsp.listIps(fake)).toEqual([{ ip: '1.1.1.1', country: 'au' }, { ip: '1.1.1.2', country: 'us' }, { ip: '1.1.1.3', country: null }]);
  expect(seen[0].url).toBe('https://api.brightdata.com/zone/ips?zone=isp_test');
  expect(seen[0].init.headers.authorization).toBe('Bearer tok');
  expect(await brightDataIsp.addIps('us', 5, fake)).toEqual(['1.1.1.9']);
  expect(seen[1].url).toBe('https://api.brightdata.com/zone/ips');
  expect(JSON.parse(seen[1].init.body)).toEqual({ customer: 'hl_1a2b3c', zone: 'isp_test', count: 5, country: 'us' });
  await expect(brightDataIsp.addIps('US', 1, fake)).rejects.toThrow('lowercase');
  // A refusal names the call and the status, never the token.
  const refuse = (async () => new Response('no', { status: 403 })) as unknown as typeof fetch;
  const err = await brightDataIsp.listIps(refuse).then(() => new Error('answered'), (e: Error) => e);
  expect(err.message).toBe('Bright Data GET /zone/ips answered 403');
  expect(err.message).not.toContain('tok');
  expect(brightDataIsp.apiConfigured()).toBe(true);
  delete process.env.BRIGHTDATA_API_TOKEN;
  expect(brightDataIsp.apiConfigured()).toBe(false);
});

test('browser_isp_claim is reserved: a caller cannot set it, the service channel carries it only beside browser_id', () => {
  const { stripReservedMetadata, serviceMetadataOf } = sandboxes;
  const claim = 'ispc_01KZ00000000000000000000AA', id = 'brw_01KZ00000000000000000000AA';
  expect(stripReservedMetadata({ browser_isp_claim: claim, team: 'growth' })).toEqual({ team: 'growth' });
  expect(serviceMetadataOf({ env: { __serviceMetadata: { browser_id: id, browser_isp_claim: claim } } }))
    .toEqual({ browser_id: id, browser_isp_claim: claim });
  expect(serviceMetadataOf({ env: { __serviceMetadata: { browser_isp_claim: claim } } })).toBeNull();
  for (const bad of ['ispc_x', `${claim}/x`, 'bpf_01KZ00000000000000000000AA', 42, null, '']) {
    expect(serviceMetadataOf({ env: { __serviceMetadata: { browser_id: id, browser_isp_claim: bad } } })).toEqual({ browser_id: id });
  }
  // A fork or clone does not carry it.
  expect(sandboxes.carriedMetadata({ browser_isp_claim: claim, team: 'growth' })).toEqual({ team: 'growth' });
});

test('one ISP zone per environment: a zone whose name does not carry the environment is refused', () => {
  delete process.env.BRIGHTDATA_ISP_ZONE_ENV_TAG;
  // No environment known at all: refused.
  expect(ispZoneEnvProblem('isp_prod')).toContain('no environment is known');
  expect(configuredIspProviders()).toEqual([]);
  process.env.PT_ENV = 'production';
  expect(ispZoneEnvProblem('isp_prod')).toBeNull();
  expect(ispZoneEnvProblem('isp-production-2')).toBeNull();
  expect(ispZoneEnvProblem('isp_shared')).toContain('none of prod, production');
  // A word, not a substring: "preprod" is not prod.
  expect(ispZoneEnvProblem('isp_preprod')).not.toBeNull();
  process.env.PT_ENV = 'staging';
  expect(ispZoneEnvProblem('isp_prod')).not.toBeNull();
  process.env.BRIGHTDATA_ISP_ZONE = 'isp_prod';
  expect(configuredIspProviders()).toEqual([]);
  expect(() => ispProxyUrl('brightdata', '203.0.113.9')).toThrow(ResidentialProxyUnavailable);
  // Startup says so, once.
  const pages: string[] = [];
  expect(checkIspZoneEnv((m) => pages.push(m))).not.toBeNull();
  checkIspZoneEnv((m) => pages.push(m));
  expect(pages.length).toBe(1);
  expect(pages[0]).toContain('One ISP zone per environment');
  // The explicit tag wins over PT_ENV.
  process.env.BRIGHTDATA_ISP_ZONE_ENV_TAG = 'prod';
  expect(configuredIspProviders()).toEqual(['brightdata']);
});

test('Bright Data ISP per-country count: GET /zone/ips?ip_per_country=true, a map of country to count', async () => {
  const seen: string[] = [];
  const answer = (body: unknown) => (async (url: string) => { seen.push(url); return new Response(JSON.stringify(body), { status: 200 }); }) as unknown as typeof fetch;
  expect(await brightDataIsp.countIps(answer({ gb: 198, DE: 282, xx1: 3, us: -1 }))).toEqual({ gb: 198, de: 282 });
  expect(seen[0]).toBe('https://api.brightdata.com/zone/ips?zone=isp_test&ip_per_country=true');
  // Not that shape: no count, and the top-up falls back to the pool rows.
  expect(await brightDataIsp.countIps(answer({ ips: [] }))).toBeNull();
  expect(await brightDataIsp.countIps(answer([1, 2]))).toBeNull();
});

test('ISP_REUSE_COOLDOWN_DAYS is at least 1: hosts cache a grant for 5 minutes', () => {
  process.env.ISP_REUSE_COOLDOWN_DAYS = '0';
  expect(ispReuseCooldownDays()).toBe(1);
  process.env.ISP_REUSE_COOLDOWN_DAYS = '-3';
  expect(ispReuseCooldownDays()).toBe(1);
  delete process.env.ISP_REUSE_COOLDOWN_DAYS;
  expect(ispReuseCooldownDays()).toBe(14);
});

test('a copy of apps/api/.env.example turns no ISP zone on', async () => {
  const text = await Bun.file(new URL('../../.env.example', import.meta.url).pathname).text();
  for (const k of ['BRIGHTDATA_ISP_ZONE', 'BRIGHTDATA_ISP_ZONE_PASSWORD', 'BRIGHTDATA_API_TOKEN', 'BRIGHTDATA_ISP_ZONE_ENV_TAG']) {
    expect(text.split('\n').filter((l) => new RegExp(`^\\s*${k}\\s*=\\s*\\S`).test(l)), k).toEqual([]);
  }
});
