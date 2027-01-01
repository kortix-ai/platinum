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

const calls = { regional: [] as string[], loads: 0, checks: 0, creates: 0, audits: [] as string[], regions: [] as Array<string | undefined> };
// The org's default browser region (config.ts browserRegionFor) and whether it may use it (orgMayUseRegion).
const org = { preset: null as string | null, granted: true };

// Each mock keeps the real module's other exports and replaces only what this file controls. A
// fixed export list broke this file at load every time the route gained an import (three open PRs
// on 2026-12-02), long before any assertion ran.
const real = {
  regionalCreate: await import('../regionalCreate'),
  service: await import('../browsers/service'),
  profiles: await import('../browsers/profiles'),
  proxy: await import('../browsers/proxy'),
  audit: await import('../audit'),
  config: await import('../config'),
};

mock.module('../regionalCreate', () => ({
  ...real.regionalCreate,
  // eu-west is served here; us-east is forwarded with the caller's credential.
  regionalCreate: async (c: any, region: string) => {
    calls.regional.push(region);
    if (region === 'eu-west') return null;
    return Response.json({ forwarded_to: region, authorization: c.req.header('authorization'), body: JSON.parse(await c.req.text()) }, 201);
  },
}));
class BrowserError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
mock.module('../browsers/service', () => ({
  ...real.service,
  BrowserError, DEFAULT_CDP_TTL_S: 3600,
  createBrowser: async (_auth: unknown, input: { region?: string }) => { calls.creates++; calls.regions.push(input.region); return { status: 201, body: { id: 'brw_local' } }; },
  buildTemplate: async () => ({ status: 200, body: {} }), cdpUrl: async () => ({}), deleteBrowser: async () => ({}),
  getBrowser: async () => ({}), listBrowsers: async () => ({ rows: [], total: 0, has_more: false }),
  pauseBrowser: async () => ({}), resumeBrowser: async () => ({}),
}));
mock.module('../browsers/profiles', () => ({
  ...real.profiles,
  profileLoader: async () => { calls.loads++; return { pin: null, sealed: false, prepare: async () => {} }; },
  MAX_PROFILE_STATE_BYTES: 4 * 1024 * 1024,
  createProfile: async () => ({}), deleteProfile: async () => ({}), getProfile: async () => ({}),
  getProfileState: async () => ({ json: '{}' }), listProfiles: async () => ({ rows: [] }),
  putProfileState: async () => ({}), saveProfile: async () => ({}),
}));
mock.module('../browsers/proxy', () => ({
  ...real.proxy,
  ProxyInput: z.object({ type: z.string() }).passthrough(),
  checkProxy: () => { calls.checks++; },
}));
mock.module('../audit', () => ({ ...real.audit, audit: async (_c: any, action: string) => { calls.audits.push(action); } }));
// An in-process create (the vendor compat layers) is marked by internalAuth; here, by a test header.
const realInternal = await import('../internalRequest');
mock.module('../internalRequest', () => ({
  ...realInternal,
  internalAuth: (req: Request) => (req.headers.get('x-test-in-process') ? { orgId: 'org_fixture', role: 'member' } : undefined),
}));
mock.module('../config', () => ({
  ...real.config, browsersEnabled: () => true,
  browserRegionFor: (orgId: string) => (orgId === 'org_fixture' ? org.preset : null),
  orgMayUseRegion: (_orgId: string, region: string) => org.granted || region === 'eu-west',
}));

const { browsersRoute } = await import('./browsers');
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId: 'org_fixture', role: 'member', apiKeyId: 'key_fixture' }); await next(); });
app.route('/v1/browsers', browsersRoute);

const create = (body: unknown) => app.request('/v1/browsers', {
  method: 'POST', headers: { authorization: 'Bearer pt_live_fixture', 'content-type': 'application/json' }, body: JSON.stringify(body),
});

afterEach(() => {
  calls.regional = []; calls.loads = 0; calls.checks = 0; calls.creates = 0; calls.audits = []; calls.regions = [];
  org.preset = null; org.granted = true;
});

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

// An org's default browser region (limits.org_overrides[org].browserRegion). A client that sends no region
// (the published SDK adapter's browser create) got the template's home region, eu-west, whatever the org's
// grants: a US runner's every CDP round trip then crossed the Atlantic.
test('a create naming no region goes to the org default region, forwarded whole', async () => {
  org.preset = 'us-east';
  const body = { name: 'plain' };
  const r = await create(body);
  expect(r.status).toBe(201);
  expect(await r.json()).toEqual({ forwarded_to: 'us-east', authorization: 'Bearer pt_live_fixture', body });
  expect(calls.regional).toEqual(['us-east']);
  expect(calls.creates).toBe(0);
});

test('an org default this control plane serves is the landing region of the local create', async () => {
  org.preset = 'eu-west';
  const r = await create({ name: 'plain' });
  expect(r.status).toBe(201);
  expect(calls.regional).toEqual(['eu-west']);
  expect(calls.regions).toEqual(['eu-west']);
});

test('a region the create names wins over the org default', async () => {
  org.preset = 'us-east';
  const r = await create({ region: 'eu-west', name: 'named' });
  expect(r.status).toBe(201);
  expect(calls.regional).toEqual(['eu-west']);
  expect(calls.regions).toEqual(['eu-west']);
});

test('an org default the org may no longer use is no default: the create lands as before', async () => {
  org.preset = 'us-east'; org.granted = false;
  const r = await create({ name: 'plain' });
  expect(r.status).toBe(201);
  expect(calls.regional).toEqual([]);
  expect(calls.regions).toEqual([undefined]);
});

test('an in-process create (a vendor compat layer) never takes the org default: it lands as before', async () => {
  org.preset = 'us-east';
  const r = await app.request('/v1/browsers', {
    method: 'POST', body: JSON.stringify({ name: 'compat' }),
    headers: { authorization: 'Bearer pt_live_fixture', 'content-type': 'application/json', 'x-test-in-process': '1' },
  });
  expect(r.status).toBe(201);
  expect(calls.regional).toEqual([]);
  expect(calls.regions).toEqual([undefined]);
});
