// Exercise the real overview route against separate regional inventories.
import { beforeEach, afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

process.env.PT_REGION = 'eu-west';
process.env.PT_REGIONAL_API = '1';
const dialect = new PgDialect();
let queries = 0;
let rejections: any[] = [];
let templateSql = '';
let queryTexts: string[] = [];
mock.module('../db/client', () => ({ db: {
  execute: async (q: any) => {
    queries++;
    const text = dialect.sqlToQuery(q).sql;
    queryTexts.push(text);
    if (text.includes('FROM hosts')) return [{ id: 'eu1', region: 'eu-west', state: 'ready',
      cpu_total: 240, cpu_allocated: 100, ram_total_mb: 384000, ram_allocated_mb: 102400,
      disk_total_gb: 1000, disk_allocated_gb: 100, cpu_used_pct: 20, mem_used_pct: 30, placement_healthy: true }];
    if (text.includes('GROUP BY state')) return [{ state: 'running', n: 103 }];
    if (text.includes('FROM audit_events')) return rejections;
    if (text.includes("date_trunc('hour'")) return [{ hour: '2026-09-28T09:00:00Z', n: 4 }];
    if (text.includes("WHERE org_id = 'org_pool_warm_internal'")) return [{ n: 2 }];
    if (text.includes('FROM sandboxes')) return [{ id: 'eu-sandbox', created_at: '2026-01-01' }];
    if (text.includes('FROM templates')) { templateSql = text; return [{ id: 'global-template' }]; }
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
const { _resetAnalyticsCache } = await import('../analyticsCache');
beforeEach(() => { _resetAnalyticsCache(); queryTexts = []; });
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; process.env.PT_REGIONAL_API = '1'; rejections = []; });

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
  // build_spec is ~790 KB per image-built template; the list serves its size only.
  expect(templateSql).toContain('build_spec_bytes');
  expect(templateSql).not.toMatch(/build_spec\s*,/);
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

test('capacity fans out once with the admin cookie, aggregates US, and serves second hops locally', async () => {
  let calls = 0;
  globalThis.fetch = (async (url: any, init: any) => {
    calls++;
    expect(String(url)).toBe('https://us.example.test/internal/admin/capacity.json');
    expect(init.headers.cookie).toBe('pt.session_token=fixture');
    expect(init.headers[PROXY_HEADER]).toBe('1');
    const body: any = await (await app.request('/internal/admin/capacity.json?regions=all', { headers: init.headers })).json();
    body.hosts[0] = { ...body.hosts[0], id: 'us1', region: 'us-east', publicRegion: 'us-east' };
    return Response.json(body);
  }) as any;
  const response = await app.request('/internal/admin/capacity.json?regions=all', { headers: { cookie: 'pt.session_token=fixture' } });
  expect(response.status).toBe(200);
  const body: any = await response.json();
  expect(calls).toBe(1);
  expect(body.hosts.map((h: any) => h.id)).toEqual(['eu1', 'us1']);
  expect(body.cluster).toMatchObject({ hosts_total: 2, cpu_total: 480, running_sbx: 206, warm_pool_current: 4 });
  expect(body.hourly_created[0].n).toBe(8);
  expect(body.stats).toEqual({ running: 206 });
  expect(body.unavailableRegions).toEqual([]);
});

test('capacity is local by default and in single-region lanes; malformed US capacity is visible as incomplete', async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return Response.json({}); }) as any;
  expect((await app.request('/internal/admin/capacity.json')).status).toBe(200);
  process.env.PT_REGIONAL_API = '0';
  expect((await app.request('/internal/admin/capacity.json?regions=all')).status).toBe(200);
  expect(calls).toBe(0);
  process.env.PT_REGIONAL_API = '1';
  const body: any = await (await app.request('/internal/admin/capacity.json?regions=all')).json();
  expect(body.cluster.hosts_total).toBe(1);
  expect(body.unavailableRegions).toEqual([{ region: 'us-east', error: 'invalid regional capacity' }]);
});

test('recent rejections retain their reasons and capped counts without claiming current exhaustion', async () => {
  const excluded_hosts = [{ host_id: 'eu1', reason: 'ram_allocation_limit', ram_allocated_mb: 307000, ram_limit_mb: 307200 }];
  rejections = Array.from({ length: 51 }, () => ({ created_at: new Date(), org_id: 'ci-org', resource_id: '4c/16384m/40g@eu-west', excluded_hosts }));
  const response = await app.request('/internal/admin/capacity.json');
  expect(response.status).toBe(200);
  const body: any = await response.json();
  expect(body.recommendation.action).toBe('ok');
  expect(body.cluster.headroom_std).toBe(140);
  expect(body.hosts[0].ramLimitMb).toBe(307200);
  expect(body.recent_no_capacity).toHaveLength(50);
  expect(body.recent_no_capacity[0].excludedHosts).toEqual(excluded_hosts);
  expect(body.rejection_summary).toEqual({ last_hour: 50, last_hour_exact: false, last_5_min: 50, last_5_min_exact: false, last_5_min_opted_out: 0 });
});


test('host-only inventory skips unused reads and discards extra sections from an older peer', async () => {
  globalThis.fetch = (async (url: any) => {
    expect(String(url)).toBe('https://us.example.test/internal/admin/overview.json?view=hosts');
    return Response.json({ hosts: [{ id: 'us1', region: 'us-east' }],
      sandboxes: [{ id: 'unused' }], templates: [], commands: [{ id: 'unused' }], stats: { running: 10 } });
  }) as any;
  const body: any = await (await app.request('/internal/admin/overview.json?view=hosts&regions=all')).json();
  expect(body.hosts.map((h: any) => h.id)).toEqual(['eu1', 'us1']);
  expect(body.sandboxes).toEqual([]);
  expect(body.commands).toEqual([]);
  expect(body.templates).toEqual([]);
  expect(body.stats).toEqual({});
  expect(queryTexts).toHaveLength(1);
  expect(queryTexts[0]).toContain('FROM hosts');
});

test('template-only catalogue reads once locally, even when all regions are requested', async () => {
  globalThis.fetch = (async () => { throw new Error('global catalogue must not fan out'); }) as any;
  const body: any = await (await app.request('/internal/admin/overview.json?view=templates&regions=all')).json();
  expect(body.templates).toEqual([{ id: 'global-template' }]);
  expect(body.hosts).toEqual([]);
  expect(body.unavailableRegions).toEqual([]);
  expect(queryTexts).toHaveLength(1);
  expect(queryTexts[0]).toContain('FROM templates');
});

test('capacity coalesces only local analytics while rechecking hosts and each caller region access', async () => {
  const callers: string[] = [];
  globalThis.fetch = (async (_url: any, init: any) => {
    callers.push(init.headers.authorization);
    return new Response('', { status: init.headers.authorization === 'Bearer denied' ? 403 : 503 });
  }) as any;
  const bodies = await Promise.all(['Bearer first', 'Bearer denied'].map(async authorization =>
    (await app.request('/internal/admin/capacity.json?regions=all', { headers: { authorization } })).json() as Promise<any>));
  expect(callers).toEqual(['Bearer first', 'Bearer denied']);
  expect(bodies.map(b => b.unavailableRegions[0].error)).toEqual(['503', '403']);
  expect(queryTexts.filter(q => q.includes('GROUP BY state'))).toHaveLength(1);
  expect(queryTexts.filter(q => q.includes("date_trunc('hour'"))).toHaveLength(1);
  expect(queryTexts.filter(q => q.includes('FROM audit_events'))).toHaveLength(1);
  expect(queryTexts.filter(q => q.includes('FROM hosts'))).toHaveLength(2);
  await app.request('/internal/admin/capacity.json');
  expect(queryTexts.filter(q => q.includes('GROUP BY state'))).toHaveLength(1);
  expect(queryTexts.filter(q => q.includes('FROM hosts'))).toHaveLength(3);
});
