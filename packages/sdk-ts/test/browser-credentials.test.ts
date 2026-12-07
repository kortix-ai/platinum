// browsers.credentials, browsers.login and credentials on create: each call's method, path and body.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index';

function rig() {
  const seen: { method: string; url: string; body: unknown }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ method: String(init?.method), url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify({ id: 'x' }), { status: 200 });
  }) as typeof globalThis.fetch;
  return { seen, pt: new Platinum({ token: 'tok', apiUrl: 'http://t', fetch }) };
}

test('credentials: create, list, get by name, update, delete', async () => {
  const { seen, pt } = rig();
  await pt.browsers.credentials.create({ name: 'shop', origins: ['https://shop.example.com'], username: 'u', password: 'p', totp_secret: 'JBSWY3DPEHPK3PXP' });
  await pt.browsers.credentials.list({ limit: 10 });
  await pt.browsers.credentials.get('shop');
  await pt.browsers.credentials.update('bcr_1', { password: 'p2', totp_secret: null });
  await pt.browsers.credentials.delete('shop');
  expect(seen.map((s) => [s.method, s.url.replace('http://t', ''), s.body])).toEqual([
    ['POST', '/v1/browsers/credentials', { name: 'shop', origins: ['https://shop.example.com'], username: 'u', password: 'p', totp_secret: 'JBSWY3DPEHPK3PXP' }],
    ['GET', '/v1/browsers/credentials?limit=10', undefined],
    ['GET', '/v1/browsers/credentials/shop', undefined],
    ['PATCH', '/v1/browsers/credentials/bcr_1', { password: 'p2', totp_secret: null }],
    ['DELETE', '/v1/browsers/credentials/shop', undefined],
  ]);
});

test('a browser with credentials, attach, detach and login', async () => {
  const { seen, pt } = rig();
  await pt.browsers.create({ credentials: ['shop'] });
  await pt.browsers.attachCredentials('brw_1', ['mail']);
  await pt.browsers.detachCredential('brw_1', 'mail');
  await pt.browsers.login('brw_1', { credential: 'shop' });
  expect(seen.map((s) => [s.method, s.url.replace('http://t', ''), s.body])).toEqual([
    ['POST', '/v1/browsers', { credentials: ['shop'] }],
    ['POST', '/v1/browsers/brw_1/credentials', { credentials: ['mail'] }],
    ['DELETE', '/v1/browsers/brw_1/credentials/mail', undefined],
    ['POST', '/v1/browsers/brw_1/login', { credential: 'shop' }],
  ]);
  // A name that is not a path segment never reaches the URL.
  await expect(pt.browsers.detachCredential('brw_1', '../x')).rejects.toThrow('credential must be');
  expect(seen).toHaveLength(4);
});
