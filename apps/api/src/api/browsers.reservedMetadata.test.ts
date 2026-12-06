// `pt.compat.` metadata is the SDK compatibility layer's bookkeeping (compat/browsers): a vendor
// session's release saves into the profile it names. A native create or profile write carrying
// such a key is refused, before any regional hop, so no browser holds compat state the layer did
// not set; the layer's own requests are in-process (internalRequest.ts) and pass.
import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { internalRequest } from '../internalRequest';

const calls = { regional: 0, creates: 0, profileCreates: 0, profileUpdates: 0 };
const real = {
  regionalCreate: await import('../regionalCreate'),
  service: await import('../browsers/service'),
  profiles: await import('../browsers/profiles'),
  audit: await import('../audit'),
  config: await import('../config'),
};
mock.module('../regionalCreate', () => ({ ...real.regionalCreate, regionalCreate: async () => { calls.regional++; return null; } }));
mock.module('../browsers/service', () => ({
  ...real.service,
  createBrowser: async () => { calls.creates++; return { status: 201, body: { id: 'brw_local' } }; },
}));
mock.module('../browsers/profiles', () => ({
  ...real.profiles,
  profileLoader: async () => undefined,
  createProfile: async () => { calls.profileCreates++; return { id: 'bpf_new' }; },
  updateProfile: async () => { calls.profileUpdates++; return { id: 'bpf_new' }; },
}));
mock.module('../audit', () => ({ ...real.audit, audit: async () => {} }));
mock.module('../config', () => ({ ...real.config, browsersEnabled: () => true }));

const { browsersRoute } = await import('./browsers');
const AUTH = { orgId: 'org_fixture', role: 'org', apiKeyId: 'key_fixture' };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', AUTH); await next(); });
app.route('/v1/browsers', browsersRoute);

const init = (method: string, body: unknown): RequestInit => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const external = (method: string, path: string, body: unknown) => app.request(path, init(method, body));
const inProcess = (method: string, path: string, body: unknown) => app.fetch(internalRequest(path, init(method, body), AUTH as any));

afterEach(() => { calls.regional = 0; calls.creates = 0; calls.profileCreates = 0; calls.profileUpdates = 0; });

test('a native create with a pt.compat. key is refused before any hop or browser', async () => {
  const r = await external('POST', '/v1/browsers', { region: 'us-east', metadata: { team: 'a', 'pt.compat.persist': 'release', 'pt.compat.profile_id': 'bpf_x' } });
  expect(r.status).toBe(400);
  expect(await r.json()).toEqual({
    error: 'metadata: keys starting with "pt.compat." are reserved for the SDK compatibility layer (pt.compat.persist, pt.compat.profile_id)',
    code: 'bad_request',
  });
  expect([calls.regional, calls.creates]).toEqual([0, 0]);
});

test('the compat layer\'s in-process create carries its keys', async () => {
  const r = await inProcess('POST', '/v1/browsers', { metadata: { 'pt.compat.vendor': 'steel', team: 'a' } });
  expect([r.status, calls.creates]).toEqual([201, 1]);
});

test('ordinary metadata, including a key that only starts like it, is untouched', async () => {
  expect((await external('POST', '/v1/browsers', { metadata: { 'pt.compatible': 'yes', pt: 'x' } })).status).toBe(201);
});

test('profile create and update refuse the keys from outside and take them in-process', async () => {
  const c = await external('POST', '/v1/browsers/profiles', { name: 'p', metadata: { 'pt.compat.idempotency': 'abc' } });
  expect(c.status).toBe(400);
  const u = await external('PATCH', '/v1/browsers/profiles/bpf_01M914X4YQM3N2FZHBWRXN9PC8', { metadata: { 'pt.compat.idempotency': 'abc' } });
  expect(u.status).toBe(400);
  expect([calls.profileCreates, calls.profileUpdates]).toEqual([0, 0]);
  expect((await inProcess('POST', '/v1/browsers/profiles', { name: 'p', metadata: { 'pt.compat.idempotency': 'abc' } })).status).toBe(201);
  expect(calls.profileCreates).toBe(1);
});
