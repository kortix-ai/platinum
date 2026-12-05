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
  createBrowser: async () => { calls.creates++; return { status: 201, body: { id: 'brw_local' } }; },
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
