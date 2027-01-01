// A saved profile's pinned machine against real Postgres (fingerprint.ts Machine, profiles.ts):
// browsers.default_platform for a create that names no platform, the first save pinning the
// saving browser's machine, every later browser from the profile presenting it, an explicit
// fingerprint.platform still winning for its own browser, and migration 0228's backfill pinning
// the profiles from before it to linux. The sandbox layer is faked at its one entry point
// (internalRequest) and the guest at execInvm, as limits.int.test.ts does; the browsers and
// browser_profiles rows are real.
//
// Config is set in this process only (__setConfigValueForTest): int files share one database
// and run in parallel, so a stored default platform would change their creates.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, afterEach, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from './image';
import { fingerprintFor, type Fingerprint } from './fingerprint';

// Profiles are sealed under secrets.ts's key.
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
type Call = { orgId: string; method: string; path: string; body?: any };
const calls: Call[] = [];
let templateId = '';
let hostId = '';

const STATE = {
  cookies: [{ name: 'sid', value: 'secret-session-value', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
  origins: [{ origin: 'https://app.example.com', localStorage: [{ name: 'token', value: 'secret-ls-value' }] }],
};

// Each mock keeps the real module's other exports and replaces only what this file controls.
const real = { dispatch: await import('../compat/core/dispatch'), invm: await import('../invmAgent') };
// The sandbox layer: a create lands a running row with the private port-3000 exposure the real
// create writes; delete tombstones it.
mock.module('../compat/core/dispatch', () => ({
  ...real.dispatch,
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ orgId: auth.orgId, method, path, body });
    if (method === 'POST' && path === '/') {
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template, hostId }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
// The guest: the profile capture answers STATE, its load succeeds, every other exec is the CDP probe.
mock.module('../invmAgent', () => ({
  ...real.invm,
  execInvm: async (_sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[3] === 'capture') return { ok: true, exit_code: 0, stdout: JSON.stringify({ ok: true, state: STATE }) + '\n' };
    if (cmd[0] === 'node' && cmd[3] === 'load') return { ok: true, exit_code: 0, stdout: '{"ok":true,"cookies":1,"origins":1}\n' };
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/155"}\n' };
  },
  writeFile: async () => {},
  deletePath: async () => ({ ok: true }),
}));

const { browsersRoute } = await import('../api/browsers');
const { K, __setConfigValueForTest } = await import('../config');
const { internalAuth } = await import('../internalRequest');
const { nativeBackend } = await import('../compat/browsers/core/native');
const { browserbaseRoutes } = await import('../compat/browsers/browserbase/router');
const { steelRoutes } = await import('../compat/browsers/steel/router');

function app(orgId: string) {
  const a = new Hono<any>();
  a.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org' }); await next(); });
  a.route('/v1/browsers', browsersRoute);
  return a;
}
const call = async (orgId: string, method: string, path: string, body?: unknown) => {
  const res = await app(orgId).request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};
/** Create a browser and return it with the fingerprint its sandbox was given (null: none). */
async function create(orgId: string, body: Record<string, unknown> = {}): Promise<{ id: string; fp: Fingerprint | null }> {
  calls.length = 0;
  const r = await call(orgId, 'POST', '/v1/browsers', body);
  expect(r.status).toBe(201);
  const env = calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars ?? {};
  return { id: r.body.id, fp: env.PT_BROWSER_FP ? JSON.parse(Buffer.from(env.PT_BROWSER_FP, 'base64').toString()) : null };
}
const newProfile = async (orgId: string, name: string, extra: Record<string, unknown> = {}) => {
  const r = await call(orgId, 'POST', '/v1/browsers/profiles', { name, ...extra });
  expect(r.status).toBe(201);
  return r.body.id as string;
};
const save = (orgId: string, browserId: string, profileId: string) =>
  call(orgId, 'POST', `/v1/browsers/${browserId}/save-profile`, { profile_id: profileId });
const pinOf = async (profileId: string) => (await pg`SELECT fingerprint FROM browser_profiles WHERE id = ${profileId}`)[0].fingerprint;
const machineOf = async (browserId: string) => (await pg`SELECT fingerprint FROM browsers WHERE id = ${browserId}`)[0].fingerprint;
const setDefault = (v: string | undefined) => __setConfigValueForTest(K.BROWSERS_DEFAULT_PLATFORM, v);

const orgs: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  for (let i = 0; i < 5; i++) orgs.push(await makeOrg(pg));
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL, state = 'ready' WHERE id = ${templateId}`;
  hostId = await makeHost(pg);
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
});
afterEach(() => setDefault(undefined));
afterAll(async () => {
  if (!DB_READY) return;
  for (const k of [K.BROWSERS_ENABLED, K.BROWSERS_DEFAULT_PLATFORM]) __setConfigValueForTest(k, undefined);
  for (const org of orgs) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  // A parallel browser int file may have made its sandboxes from this template: then it is only
  // renamed, so no later create picks it.
  try { await pg`DELETE FROM templates WHERE id = ${templateId}`; }
  catch { await pg`UPDATE templates SET name = ${`retired-${templateId}`} WHERE id = ${templateId}`; }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`.catch(() => {});
  await pg.end();
});

dbTest('browsers.default_platform is what a create that names no platform presents, and GET /limits says which', async () => {
  const org = orgs[0];
  // Unset: linux, drawn from the browser exactly as before this setting existed.
  const plain = await create(org);
  expect(plain.fp).toEqual(fingerprintFor(plain.id));
  expect(plain.fp!.userAgent).toContain('X11; Linux x86_64');
  expect(await machineOf(plain.id)).toEqual({ seed: plain.id, platform: 'linux' });
  expect((await call(org, 'GET', '/v1/browsers/limits')).body.default_platform).toBe('linux');

  setDefault('windows');
  const win = await create(org);
  expect(win.fp).toEqual(fingerprintFor(win.id, { platform: 'windows' }));
  expect(win.fp!.userAgent).toContain('Windows NT 10.0; Win64; x64');
  expect(await machineOf(win.id)).toEqual({ seed: win.id, platform: 'windows' });
  expect((await call(org, 'GET', '/v1/browsers/limits')).body.default_platform).toBe('windows');
  // A create that names its platform keeps it; one that names only a place takes the default.
  expect((await create(org, { fingerprint: { platform: 'linux' } })).fp!.platform).toBe('linux');
  expect((await create(org, { fingerprint: { country: 'DE' } })).fp).toMatchObject({ platform: 'windows', timezone: 'Europe/Berlin' });

  setDefault('macos');
  expect((await call(org, 'GET', '/v1/browsers/limits')).body.default_platform).toBe('mac');
  expect((await create(org)).fp!.navigatorPlatform).toBe('MacIntel');

  // No fingerprint: Chromium as it is, on the guest's own OS, which is what its row records.
  const none = await create(org, { fingerprint: false });
  expect(none.fp).toBeNull();
  expect(await machineOf(none.id)).toEqual({ platform: 'linux' });
}, 60_000);

dbTest('the first save pins the profile to the saving browser; every later browser from it is that machine, whatever the default', async () => {
  const org = orgs[1];
  setDefault('windows');
  const pid = await newProfile(org, 'pinned');
  expect((await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body.fingerprint).toBeNull();
  // The browser that signs in started without the profile: its own seed, the default platform.
  const signIn = await create(org);
  const saved = await save(org, signIn.id, pid);
  expect(saved.status).toBe(200);
  expect(saved.body.fingerprint).toEqual({ platform: 'windows' });
  expect(await pinOf(pid)).toEqual({ seed: signIn.id, platform: 'windows' });
  expect((await call(org, 'GET', '/v1/browsers/profiles')).body.rows.find((r: any) => r.id === pid).fingerprint).toEqual({ platform: 'windows' });

  // The default goes back to linux: a browser from the profile is still the machine that signed in.
  setDefault('linux');
  const again = await create(org, { profile_id: pid });
  expect(again.fp).toEqual(signIn.fp);
  expect(await machineOf(again.id)).toEqual({ seed: signIn.id, platform: 'windows' });

  // An explicit platform wins for its own browser (the same seed, so the same machine otherwise)...
  const asMac = await create(org, { profile_id: pid, fingerprint: { platform: 'mac' } });
  expect(asMac.fp).toEqual(fingerprintFor(signIn.id, { platform: 'mac' }));
  // ...and a save from it, or from any other machine, never moves the pin.
  expect((await save(org, asMac.id, pid)).body.fingerprint).toEqual({ platform: 'windows' });
  const other = await create(org, { fingerprint: { platform: 'linux' } });
  expect((await save(org, other.id, pid)).status).toBe(200);
  expect(await pinOf(pid)).toEqual({ seed: signIn.id, platform: 'windows' });

  // A browser from the profile saved into a fresh one pins the machine it presents there too.
  const second = await newProfile(org, 'copied');
  expect((await save(org, again.id, second)).body.fingerprint).toEqual({ platform: 'windows' });
  expect(await pinOf(second)).toEqual({ seed: signIn.id, platform: 'windows' });
}, 60_000);

dbTest('migration 0228: a profile from before pinning is pinned to linux and stays the machine it was under any default', async () => {
  const org = orgs[2];
  const old = await newProfile(org, 'from-before');
  const alreadyPinned = await newProfile(org, 'already-pinned');
  await pg`UPDATE browser_profiles SET fingerprint = NULL WHERE id = ${old}`;
  await pg`UPDATE browser_profiles SET fingerprint = ${pg.json({ platform: 'windows', seed: 'brw_x' })} WHERE id = ${alreadyPinned}`;
  // The migration's own backfill statement, narrowed to this org: int files share one database.
  const file = await Bun.file(new URL('../../drizzle/migrations/0228_browser_pinned_machine.sql', import.meta.url)).text();
  const backfill = file.split('--> statement-breakpoint').map((s) => s.replace(/^--.*$/gm, '').trim()).find((s) => /^UPDATE\b/.test(s))!;
  expect(backfill).toMatch(/WHERE "fingerprint" IS NULL;$/);
  await pg.unsafe(`${backfill.slice(0, -1)} AND org_id = $1`, [org]);
  expect(await pinOf(old)).toEqual({ platform: 'linux' });
  expect(await pinOf(alreadyPinned)).toEqual({ platform: 'windows', seed: 'brw_x' });
  expect((await call(org, 'GET', `/v1/browsers/profiles/${old}`)).body.fingerprint).toEqual({ platform: 'linux' });

  // The default flipped to windows: the old profile's browsers draw exactly what they drew
  // before (seed = the profile, platform linux).
  setDefault('windows');
  const fromOld = await create(org, { profile_id: old });
  expect(fromOld.fp).toEqual(fingerprintFor(old));
  expect(fromOld.fp!.userAgent).toContain('X11; Linux x86_64');
  // A save from a Windows browser keeps it linux.
  const win = await create(org);
  expect((await save(org, win.id, old)).body.fingerprint).toEqual({ platform: 'linux' });
  expect((await create(org, { profile_id: old })).fp).toEqual(fingerprintFor(old));
}, 60_000);

dbTest('what a save pins: no fingerprint pins linux, an upload pins nothing, a browser from before the column pins nothing, sealed the same', async () => {
  const org = orgs[3];
  setDefault('windows');
  // An upload has no browser behind it: nothing is pinned, and a create draws the default.
  const uploaded = await newProfile(org, 'uploaded');
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${uploaded}/state`, STATE)).body.fingerprint).toBeNull();
  expect(await pinOf(uploaded)).toBeNull();
  expect((await create(org, { profile_id: uploaded })).fp).toEqual(fingerprintFor(uploaded, { platform: 'windows' }));

  // A browser without a fingerprint was the guest's real Linux Chromium: that is what gets pinned.
  const raw = await create(org, { fingerprint: false });
  expect((await save(org, raw.id, uploaded)).body.fingerprint).toEqual({ platform: 'linux' });
  expect(await pinOf(uploaded)).toEqual({ platform: 'linux' });
  expect((await create(org, { profile_id: uploaded })).fp).toEqual(fingerprintFor(uploaded, { platform: 'linux' }));

  // A browser made before browsers.fingerprint existed: its machine is unknown, so nothing is pinned.
  const legacyProfile = await newProfile(org, 'legacy-save');
  const legacy = await create(org);
  await pg`UPDATE browsers SET fingerprint = NULL WHERE id = ${legacy.id}`;
  expect((await save(org, legacy.id, legacyProfile)).status).toBe(200);
  expect(await pinOf(legacyProfile)).toBeNull();

  // A sealed profile is pinned like any other, and shows it; its state still never leaves.
  const sealed = await newProfile(org, 'sealed', { exportable: false });
  // Restricted: only such a browser saves into a sealed profile.
  const signIn = await create(org, { cdp_access: 'restricted' });
  expect((await save(org, signIn.id, sealed)).body).toMatchObject({ exportable: false, fingerprint: { platform: 'windows' } });
  expect(await pinOf(sealed)).toEqual({ seed: signIn.id, platform: 'windows' });
  expect((await call(org, 'GET', `/v1/browsers/profiles/${sealed}/state`)).status).toBe(403);
  setDefault('linux');
  expect((await create(org, { profile_id: sealed })).fp).toEqual(signIn.fp);
}, 60_000);

// The vendor compatibility layer (compat/browsers) creates through the native POST /v1/browsers,
// in-process: a Browserbase context or a Steel profileId is the native profile_id, so the pin applies.
dbTest('a Browserbase session with a context and a Steel session with a profileId start as the pinned machine', async () => {
  const org = orgs[4];
  const auth = { orgId: org, apiKeyId: null, role: 'org' } as any;
  const native = new Hono<any>();
  native.use('*', async (c, next) => { c.set('auth', internalAuth(c.req.raw)); await next(); });
  native.route('/v1/browsers', browsersRoute);
  // A Steel create also mints its live view links (api/browserLive.ts, not under test here).
  native.post('/v1/browsers/:id/live-url', async (c) => {
    const { mode } = await c.req.json() as { mode: string };
    return c.json({ id: 'blv_test', mode, url: `https://live.test/${mode}`, cdp_url: 'wss://cdp.test/', expires_at: new Date(Date.now() + 60_000).toISOString() }, 201);
  });
  const deps = {
    authenticate: async () => auth,
    backend: (a: any, token: string, req: Request) => nativeBackend({ auth: a, token, dispatch: (r: Request) => native.fetch(r), from: req }),
  };
  const vendors = new Hono();
  vendors.route('/compat/browserbase', browserbaseRoutes(deps as any));
  vendors.route('/compat/steel', steelRoutes(deps as any));
  const vendor = async (path: string, body: unknown) => {
    calls.length = 0;
    const r = await vendors.request(path, {
      method: 'POST', headers: { 'x-bb-api-key': 'pt_live_x', 'steel-api-key': 'pt_live_x', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const env = calls.find((c) => c.method === 'POST' && c.path === '/')?.body.envVars ?? {};
    return { status: r.status, body: await r.json() as any, fp: env.PT_BROWSER_FP ? JSON.parse(Buffer.from(env.PT_BROWSER_FP, 'base64').toString()) as Fingerprint : null };
  };

  // Pinned to Windows by its first save; the default stays linux.
  const pid = await newProfile(org, 'compat-pinned');
  const signIn = await create(org, { fingerprint: { platform: 'windows' } });
  expect((await save(org, signIn.id, pid)).body.fingerprint).toEqual({ platform: 'windows' });

  const bb = await vendor('/compat/browserbase/v1/sessions', { browserSettings: { context: { id: pid } } });
  expect(bb.status).toBe(201);
  expect(bb.fp).toEqual(signIn.fp);
  expect(await machineOf(bb.body.id)).toEqual({ seed: signIn.id, platform: 'windows' });
  const steel = await vendor('/compat/steel/v1/sessions', { profileId: pid });
  expect([200, 201]).toContain(steel.status);
  expect(steel.fp).toEqual(signIn.fp);
  // The vendor's own OS choice is an explicit platform: it wins for that session, on the pinned seed.
  const asMac = await vendor('/compat/browserbase/v1/sessions', { browserSettings: { context: { id: pid }, fingerprint: { operatingSystems: ['macos'] } } });
  expect(asMac.fp).toEqual(fingerprintFor(signIn.id, { platform: 'mac' }));
  // And a session without a context draws the default, linux.
  expect((await vendor('/compat/browserbase/v1/sessions', {})).fp!.platform).toBe('linux');
  expect(await pinOf(pid)).toEqual({ seed: signIn.id, platform: 'windows' });
}, 60_000);
