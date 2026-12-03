// POST /v1/browsers with a region this control plane does not serve. A browser's row lives
// where its sandbox is (db/ownership.ts), so the route hands the whole request to that region
// (regionalCreate.ts) before anything is made here. Before this, the create ran locally and its
// in-process sandbox create tried the hop itself, with no Authorization and a dispatcher-local
// URL, so every browser create naming another region failed.
//
// regionalCreate itself is tested in regionalCreate.test.ts; this file proves the browser route
// asks it first and makes nothing locally when it answers.
import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { z } from 'zod';

const calls = { regional: [] as string[], loads: 0, checks: 0, creates: 0, audits: [] as string[] };

const realRegionalCreate = await import('../regionalCreate');
mock.module('../regionalCreate', () => ({
  ...realRegionalCreate,
  // eu-west is served here; us-east is forwarded with the caller's credential.
  regionalCreate: async (c: any, region: string) => {
    calls.regional.push(region);
    if (region === 'eu-west') return null;
    return Response.json({ forwarded_to: region, authorization: c.req.header('authorization'), body: JSON.parse(await c.req.text()) }, 201);
  },
}));
// Every mock keeps the module's real exports: a stub that lists only what this file uses breaks
// the route the moment it imports one more name (and, in a shared process, every later importer).
const real = {
  service: await import('../browsers/service'),
  profiles: await import('../browsers/profiles'),
  proxy: await import('../browsers/proxy'),
  audit: await import('../audit'),
  config: await import('../config'),
};
mock.module('../browsers/service', () => ({
  ...real.service,
  createBrowser: async () => { calls.creates++; return { status: 201, body: { id: 'brw_local' } }; },
  listBrowsers: async () => ({ rows: [], total: 0, has_more: false, next_cursor: null }),
}));
mock.module('../browsers/profiles', () => ({
  ...real.profiles,
  profileLoader: async () => { calls.loads++; return async () => {}; },
}));
mock.module('../browsers/proxy', () => ({
  ...real.proxy,
  ProxyInput: z.object({ type: z.string() }).passthrough(),
  checkProxy: () => { calls.checks++; },
}));
mock.module('../audit', () => ({ ...real.audit, audit: async (_c: any, action: string) => { calls.audits.push(action); } }));
mock.module('../config', () => ({ ...real.config, browsersEnabled: () => true }));

const { browsersRoute } = await import('./browsers');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_fixture', role: 'member', apiKeyId: 'key_fixture' }); await next(); });
app.route('/v1/browsers', browsersRoute);

const create = (body: unknown) => app.request('/v1/browsers', {
  method: 'POST', headers: { authorization: 'Bearer pt_live_fixture', 'content-type': 'application/json' }, body: JSON.stringify(body),
});

afterEach(() => { calls.regional = []; calls.loads = 0; calls.checks = 0; calls.creates = 0; calls.audits = []; });

test('a create naming another region is forwarded whole, with the caller credential, and nothing is made here', async () => {
  const body = { region: 'us-east', name: 'checkout', profile_id: 'bpf_fixture', proxy: { type: 'managed', country: 'us' } };
  const r = await create(body);
  expect(r.status).toBe(201);
  expect(await r.json()).toEqual({ forwarded_to: 'us-east', authorization: 'Bearer pt_live_fixture', body });
  expect(calls.regional).toEqual(['us-east']);
  // No profile load, no proxy check, no row, no sandbox, no local audit: the target region does all of it.
  expect({ loads: calls.loads, checks: calls.checks, creates: calls.creates, audits: calls.audits })
    .toEqual({ loads: 0, checks: 0, creates: 0, audits: [] });
});

test('a create naming this region is made here', async () => {
  const r = await create({ region: 'eu-west', profile_id: 'bpf_fixture', proxy: { type: 'managed', country: 'de' } });
  expect(r.status).toBe(201);
  expect(await r.json()).toEqual({ id: 'brw_local' });
  expect(calls.regional).toEqual(['eu-west']);
  expect({ loads: calls.loads, checks: calls.checks, creates: calls.creates, audits: calls.audits })
    .toEqual({ loads: 1, checks: 1, creates: 1, audits: ['browser.create'] });
});

test('a create naming no region never asks for a hop', async () => {
  const r = await create({ name: 'plain' });
  expect(r.status).toBe(201);
  expect(calls.regional).toEqual([]);
  expect(calls.creates).toBe(1);
});

test('a body the schema refuses is a 400 before any hop', async () => {
  const r = await create({ region: 'us-east', bogus: true });
  expect(r.status).toBe(400);
  expect(calls.regional).toEqual([]);
  expect(calls.creates).toBe(0);
});
