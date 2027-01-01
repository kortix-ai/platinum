import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const template = { id: 'tpl_regional_fixture', orgId: 'org_owner', region: 'us-east', state: 'building' };
let localQueries = 0;
mock.module('../db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [template] }) }) }),
    execute: async () => { localQueries++; return [{ id: 1 }]; },
  }, sql: {}, url: '',
}));
const regions = await import('../regions');
mock.module('../regions', () => ({ ...regions, apiOriginForRegion: () => 'https://us.example.test' }));
let forwarded = 0;
const proxy = await import('../crossRegionProxy');
mock.module('../crossRegionProxy', () => ({ ...proxy,
  servedHere: (region: string) => region === 'eu-west',
  forwardToRegion: async (c: any) => {
    forwarded++;
    expect(c.req.header('authorization')).toBe('Bearer owner-fixture');
    return Response.json({ regional: true });
  },
}));
const { templatesRoute } = await import('./templates');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: 'org_owner' }); await next(); });
app.route('/', templatesRoute);
afterEach(() => { template.orgId = 'org_owner'; template.region = 'us-east'; forwarded = 0; localQueries = 0; });

for (const [method, path] of [['POST', '/tpl_regional_fixture/cancel'], ['DELETE', '/tpl_regional_fixture']]) {
  const request = (proxied = false) => app.request(path, { method, headers: {
    authorization: 'Bearer owner-fixture', ...(proxied ? { 'x-pt-proxied': '1' } : {}),
  } });
  test(`${method} ${path} forwards once before inspecting foreign build/pin state`, async () => {
    expect((await request()).status).toBe(200);
    expect(forwarded).toBe(1);
    expect(localQueries).toBe(0);
  });
  test(`${method} ${path} rejects non-owners and routing loops without mutation`, async () => {
    template.orgId = 'org_other';
    expect((await request()).status).toBe(403);
    template.orgId = 'org_owner';
    expect((await request(true)).status).toBe(502);
    expect(forwarded).toBe(0);
    expect(localQueries).toBe(0);
  });
}

test('EU template deletion keeps its existing local in-flight build refusal', async () => {
  template.region = 'eu-west';
  const response = await app.request('/tpl_regional_fixture', { method: 'DELETE' });
  expect(response.status).toBe(409);
  expect((await response.json() as any).code).toBe('build_in_progress');
  expect(forwarded).toBe(0);
  expect(localQueries).toBe(1);
});
