// Static ISP IPs for browsers (POST /v1/browsers proxy {type: 'isp'}), offline: every request
// goes through an injected fetch.
import { expect, test } from 'bun:test';
import { Platinum, type BrowserProxy, type BrowserProxyView, type BrowserProfile } from '../src/index.js';

type Call = { method: string; url: URL; body?: unknown };
function client(answer: unknown) {
  const calls: Call[] = [];
  const f = (async (url: any, init?: any) => {
    calls.push({ method: init?.method ?? 'GET', url: new URL(String(url)), body: init?.body });
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { dn: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch: f }), calls };
}

test('browsers.create sends an ISP proxy as given, with a profile', async () => {
  const { dn, calls } = client({ id: 'brw_1', cdp_url: 'wss://x', cdp_url_expires_at: 'z', proxy: { type: 'isp', ip: '203.0.113.9' } });
  const proxy: BrowserProxy = { type: 'isp', country: 'US' };
  const b = await dn.browsers.create({ profile_id: 'bpf_1', proxy });
  expect(JSON.parse(calls[0].body as string)).toEqual({ profile_id: 'bpf_1', proxy: { type: 'isp', country: 'US' } });
  const view = b.proxy as BrowserProxyView;
  expect(view.ip).toBe('203.0.113.9');
});

test('profiles.releaseIspIp is DELETE /v1/browsers/profiles/:id/isp-ip, and checks the id first', async () => {
  const { dn, calls } = client({ profile_id: 'bpf_1', released: true, ip: '203.0.113.9' });
  expect(await dn.browsers.profiles.releaseIspIp('bpf_1')).toEqual({ profile_id: 'bpf_1', released: true, ip: '203.0.113.9' });
  expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(['DELETE /v1/browsers/profiles/bpf_1/isp-ip']);
  await expect(dn.browsers.profiles.releaseIspIp('../x')).rejects.toMatchObject({ code: 'invalid_resource_id' });
  const p: Pick<BrowserProfile, 'isp'> = { isp: { ip: '203.0.113.9', country: 'US', claimed_at: 'a', last_used_at: 'b' } };
  expect(p.isp?.ip).toBe('203.0.113.9');
});
