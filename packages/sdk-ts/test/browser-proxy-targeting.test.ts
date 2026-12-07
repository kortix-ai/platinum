// browsers.create({ proxy: { type: 'managed', state, city, asn, network } }): the targeting is
// sent as given, and the read's exit fields come back typed.
import { expect, test } from 'bun:test';
import { Platinum, type BrowserProxyView } from '../src/index';

test('browsers.create sends a managed proxy\'s targeting as given; reads type the exit it reports', async () => {
  const bodies: unknown[] = [];
  const view: BrowserProxyView = {
    type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.30', country: 'US', timezone: 'America/Los_Angeles', locale: 'en-US',
    state: 'US-CA', city: 'Los Angeles', asn: null, network: 'mobile', exit_city: 'Los Angeles', exit_region: 'California', exit_in_target: true,
  };
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: 'brw_1', cdp_url: 'wss://x', cdp_url_expires_at: 'z', proxy: view }), { status: 201 });
  }) as typeof globalThis.fetch;
  const dn = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch });
  const b = await dn.browsers.create({ proxy: { type: 'managed', state: 'US-CA', city: 'Los Angeles', network: 'mobile' } });
  await dn.browsers.create({ proxy: { type: 'managed', country: 'US', asn: 'AS7922' } });
  expect(bodies).toEqual([
    { proxy: { type: 'managed', state: 'US-CA', city: 'Los Angeles', network: 'mobile' } },
    { proxy: { type: 'managed', country: 'US', asn: 'AS7922' } },
  ]);
  expect(b.proxy?.exit_in_target).toBe(true);
  expect(b.proxy?.exit_city).toBe('Los Angeles');
});

test('strict_target is sent as given; the exit ASN reads back typed', async () => {
  const bodies: unknown[] = [];
  const view: BrowserProxyView = {
    type: 'managed', server: null, authenticated: false, exit_ip: '198.51.100.31', country: 'US', timezone: 'America/Chicago', locale: 'en-US',
    state: null, city: 'Austin', asn: 7922, network: 'residential', strict_target: true, exit_city: 'Austin', exit_region: 'Texas', exit_asn: 7922, exit_in_target: true,
  };
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: 'brw_2', cdp_url: 'wss://x', cdp_url_expires_at: 'z', proxy: view }), { status: 201 });
  }) as typeof globalThis.fetch;
  const dn = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch });
  const b = await dn.browsers.create({ proxy: { type: 'managed', country: 'US', city: 'Austin', asn: 7922, strict_target: true } });
  expect(bodies).toEqual([{ proxy: { type: 'managed', country: 'US', city: 'Austin', asn: 7922, strict_target: true } }]);
  expect([b.proxy?.strict_target, b.proxy?.exit_asn]).toEqual([true, 7922]);
});
