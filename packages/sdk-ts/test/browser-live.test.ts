// browsers.liveUrl, revokeLiveUrl and handoff.*: the paths and bodies each sends.
import { expect, test } from 'bun:test';
import { Platinum } from '../src/index';

test('live links and the handoff: each call sends its method, path and only the options given', async () => {
  const sent: Array<[string, string, unknown]> = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push([init?.method ?? 'GET', new URL(String(url)).pathname, init?.body ? JSON.parse(String(init.body)) : undefined]);
    return new Response(JSON.stringify({ id: 'lvl_1', mode: 'view', url: 'https://platinum.dev/live#wss://x', cdp_url: 'wss://x', expires_at: 'z', handoff: null }), { status: 200 });
  }) as typeof globalThis.fetch;
  const dn = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch });
  const link = await dn.browsers.liveUrl('brw_1');
  await dn.browsers.liveUrl('brw_1', { mode: 'control', ttlSeconds: 600 });
  await dn.browsers.revokeLiveUrl('brw_1', 'lvl_1');
  await dn.browsers.handoff.start('brw_1', { instructions: 'Solve the CAPTCHA', timeoutSeconds: 300, block: 'all' });
  await dn.browsers.handoff.start('brw_1', { mode: 'drive' });
  await dn.browsers.handoff.get('brw_1');
  await dn.browsers.handoff.complete('brw_1', { result: 'failed', note: 'no code' });
  await dn.browsers.handoff.complete('brw_1');
  expect(link.url).toBe('https://platinum.dev/live#wss://x');
  expect(sent).toEqual([
    ['POST', '/v1/browsers/brw_1/live-url', {}],
    ['POST', '/v1/browsers/brw_1/live-url', { mode: 'control', ttl_seconds: 600 }],
    ['DELETE', '/v1/browsers/brw_1/live-url/lvl_1', undefined],
    ['POST', '/v1/browsers/brw_1/handoff', { instructions: 'Solve the CAPTCHA', timeout_seconds: 300, block: 'all' }],
    ['POST', '/v1/browsers/brw_1/handoff', { mode: 'drive' }],
    ['GET', '/v1/browsers/brw_1', undefined],
    ['POST', '/v1/browsers/brw_1/handoff/complete', { result: 'failed', note: 'no code' }],
    ['POST', '/v1/browsers/brw_1/handoff/complete', {}],
  ]);
  // An id that is not one path segment never reaches the wire.
  await expect(dn.browsers.revokeLiveUrl('brw_1', '../x')).rejects.toThrow();
});

test('a live link limited to origins sends allowed_origins and allow_subdomains, and reads its rules back', async () => {
  const sent: unknown[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(init?.body ? JSON.parse(String(init.body)) : undefined);
    return new Response(JSON.stringify({ id: 'lvl_1', mode: 'drive', url: 'u', cdp_url: 'wss://x', expires_at: 'z',
      allowed_origins: ['https://www.linkedin.com'], allow_subdomains: true, origin_rules: ['https://*.linkedin.com'] }), { status: 200 });
  }) as typeof globalThis.fetch;
  const dn = new Platinum({ token: 'tok', apiUrl: 'http://t', fetch });
  const link = await dn.browsers.liveUrl('brw_1', { mode: 'drive', allowedOrigins: ['https://www.linkedin.com'], allowSubdomains: true });
  await dn.browsers.liveUrl('brw_1', { mode: 'control', allowedOrigins: ['https://accounts.example.com'] });
  expect(sent).toEqual([
    { mode: 'drive', allowed_origins: ['https://www.linkedin.com'], allow_subdomains: true },
    { mode: 'control', allowed_origins: ['https://accounts.example.com'] },
  ]);
  expect(link.origin_rules).toEqual(['https://*.linkedin.com']);
});
