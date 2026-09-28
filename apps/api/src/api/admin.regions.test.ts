// Exercise the real overview route against separate regional inventories.
import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

process.env.PT_REGION = 'eu-west';
process.env.PT_REGIONAL_API = '1';
const dialect = new PgDialect();
let queries = 0;
mock.module('../db/client', () => ({ db: {
  execute: async (q: any) => {
    queries++;
    const text = dialect.sqlToQuery(q).sql;
    if (text.includes('FROM hosts')) return [{ id: 'eu1', region: 'eu-west', state: 'ready' }];
    if (text.includes('GROUP BY state')) return [{ state: 'running', n: 103 }];
    if (text.includes('FROM sandboxes')) return [{ id: 'eu-sandbox', created_at: '2026-01-01' }];
    if (text.includes('FROM templates')) return [{ id: 'global-template' }];
    if (text.includes('FROM host_commands')) return [];
    throw new Error('unexpected query');
  },
}, sql: {}, url: '' }));
const config = await import('../config');
mock.module('../config', () => ({ ...config, cfgJson: (key: string) => key === config.K.REGIONS ? {
  'eu-west': { label: 'Europe', datacenters: ['eu-west'], api_origin: 'https://eu.example.test' },
  'us-east': { label: 'US East', datacenters: ['us-east'], api_origin: 'https://us.example.test' },
} : config.cfgJson(key) }));
const { adminRoute } = await import('./admin');
const { PROXY_HEADER } = await import('../crossRegionProxy');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin' }); await next(); });
app.route('/internal/admin', adminRoute);
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; process.env.PT_REGIONAL_API = '1'; });

test('GET /internal/admin/overview.json?regions=all asks US once with caller credentials and includes its quarantined host', async () => {
  let calls = 0;
  globalThis.fetch = (async (url: any, init: any) => {
    calls++;
    expect(String(url)).toBe('https://us.example.test/internal/admin/overview.json?include_lost=true');
    expect(init.headers.authorization).toBe('Bearer admin-test');
    expect(init.headers[PROXY_HEADER]).toBe('1');
    expect(init.redirect).toBe('manual');
    return Response.json({ hosts: [{ id: 'us1', region: 'us-east', state: 'quarantined' }],
      sandboxes: [], templates: [{ id: 'global-template' }], commands: [], stats: { stopped: 2 } });
  }) as any;
  const response = await app.request('/internal/admin/overview.json?regions=all&include_lost=true', { headers: { authorization: 'Bearer admin-test' } });
  expect(response.status).toBe(200);
  const body: any = await response.json();
  expect(body.hosts.map((h: any) => h.id)).toEqual(['eu1', 'us1']);
  expect(body.stats).toEqual({ running: 103, stopped: 2 });
  expect(body.templates).toHaveLength(1);
  expect(body.unavailableRegions).toEqual([]);
  expect(calls).toBe(1);
});

test('local-only and second-hop overview never fan out', async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('unexpected peer'); }) as any;
  for (const request of [
    new Request('http://localhost/internal/admin/overview.json'),
    new Request('http://localhost/internal/admin/overview.json?regions=all', { headers: { [PROXY_HEADER]: '1' } }),
  ]) expect((await app.request(request)).status).toBe(200);
  process.env.PT_REGIONAL_API = '0';
  const body: any = await (await app.request('/internal/admin/overview.json?regions=all')).json();
  expect(body.stats).toEqual({ running: 103 });
  expect(calls).toBe(0);
});

test('refused, redirected and malformed peers are explicit failures while EU stays visible', async () => {
  for (const peer of [new Response('', { status: 403 }), new Response('', { status: 302, headers: { location: 'https://foreign.invalid' } }), Response.json({})]) {
    globalThis.fetch = (async () => peer) as any;
    const body: any = await (await app.request('/internal/admin/overview.json?regions=all')).json();
    expect(body.hosts.map((h: any) => h.id)).toEqual(['eu1']);
    expect(body.unavailableRegions).toHaveLength(1);
    expect(body.unavailableRegions[0].region).toBe('us-east');
    expect(body.stats.running).toBe(103);
  }
});

test('GET /internal/admin/regions.json includes US independently of host quarantine without a database query', async () => {
  queries = 0;
  const response = await app.request('/internal/admin/regions.json');
  expect(response.status).toBe(200);
  const body: any = await response.json();
  expect(body.homeRegion).toBe('eu-west');
  expect(body.regions.map((r: any) => r.key)).toEqual(['eu-west', 'us-east']);
  expect(queries).toBe(0);
});
