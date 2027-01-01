import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

process.env.PT_REGION = 'eu-west';
process.env.PT_REGIONAL_API = '1';
mock.module('./regions', () => ({
  apiOriginForRegion: (r: string) => `https://${r}.example.test`,
  isPublicRegion: (r: string) => ['eu-west', 'us-east'].includes(r),
  myDatacenters: () => ['eu-west'],
  resolveRegionToDatacenters: (r: string) => [r],
  publicRegionForDatacenter: (r: string) => r,
  listRegions: () => [],
}));
const { adminHostRegion } = await import('./adminHostRegion');
const { PROXY_HEADER } = await import('./crossRegionProxy');
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; process.env.PT_REGIONAL_API = '1'; });
let role = 'admin', localCalls = 0;
const app = new Hono();
app.use('*', async (c, next) => { c.set('auth' as never, { role } as never); await next(); });
app.use('/v1/admin/hosts/*', adminHostRegion);
app.all('/v1/admin/hosts/*', (c) => { localCalls++; return c.json({ local: true }); });

test('US host mutation forwards the original body and credentials exactly once, with bounded request and no redirects', async () => {
  role = 'admin'; localCalls = 0;
  const calls: any[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url, init, body: await new Response(init.body).text() });
    return Response.json({ host: 'us1' });
  }) as any;
  const response = await app.request('/v1/admin/hosts/us1/state?region=us-east', {
    method: 'POST', headers: { authorization: 'Bearer test-caller', cookie: 'session=test', 'content-type': 'application/json' },
    body: '{"state":"quarantined"}',
  });
  expect(response.status).toBe(200);
  expect(localCalls).toBe(0);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe('https://us-east.example.test/v1/admin/hosts/us1/state?region=us-east');
  expect(calls[0].init.method).toBe('POST');
  expect(calls[0].body).toBe('{"state":"quarantined"}');
  expect(calls[0].init.headers.get('authorization')).toBe('Bearer test-caller');
  expect(calls[0].init.headers.get('cookie')).toBe('session=test');
  expect(calls[0].init.headers.get(PROXY_HEADER)).toBe('1');
  expect(calls[0].init.redirect).toBe('manual');
  expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
});

test('EU host actions stay local without any peer request', async () => {
  role = 'admin'; localCalls = 0;
  globalThis.fetch = (async () => { throw new Error('must not dial'); }) as any;
  expect((await app.request('/v1/admin/hosts/eu1/state?region=eu-west', { method: 'POST' })).status).toBe(200);
  expect((await app.request('/v1/admin/hosts/eu1', { method: 'DELETE' })).status).toBe(200);
  expect(localCalls).toBe(2);
});

test('non-admin, unknown region and proxy loops cannot reach a peer or local mutation', async () => {
  let calls = 0; localCalls = 0;
  globalThis.fetch = (async () => { calls++; return Response.json({}); }) as any;
  role = 'org';
  expect((await app.request('/v1/admin/hosts/us1?region=us-east', { method: 'DELETE' })).status).toBe(403);
  role = 'admin';
  expect((await app.request('/v1/admin/hosts/us1?region=https://foreign.invalid', { method: 'DELETE' })).status).toBe(400);
  expect((await app.request('/v1/admin/hosts/us1?region=us-east', { method: 'DELETE', headers: { [PROXY_HEADER]: '1' } })).status).toBe(502);
  expect(calls).toBe(0); expect(localCalls).toBe(0);
});

test('peer failure never retries or falls through to EU mutation', async () => {
  role = 'admin'; localCalls = 0; let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('unreachable'); }) as any;
  const response = await app.request('/v1/admin/hosts/us1?region=us-east', { method: 'DELETE' });
  expect(response.status).toBe(503);
  expect(calls).toBe(1); expect(localCalls).toBe(0);
});
