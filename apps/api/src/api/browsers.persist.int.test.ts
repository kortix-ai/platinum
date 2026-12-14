// Persist profiles and load-profile through /v1/browsers against real Postgres: the profile's one
// lease (browser_profiles.exclusive_browser_id, profileLease.ts: concurrent creates, kept while
// paused, released after the last save on delete and on a failed create, a gone holder cleared, no
// statement for a browser that does not hold), the save on every stop the API makes (pause, delete, the idle timeout, max_duration
// pause and delete), a failed or slow save that never keeps a browser running, a resume that keeps
// the lease, and load-profile into a running browser (state replaces, full restarts Chromium) with
// its error codes. The sandbox layer is faked at internalRequest; the guest at its exec and file
// calls; the object store is the in-memory one. The stop claim, the host command it enqueues, the
// reconciler's idle sweep and the expiry sweep are real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, beforeEach, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from '../browsers/image';
import { profileArchive } from '../test/profileArchiveFixture';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
let templateId = '';
let hostId = '';

// One ordered log of what reached the sandbox layer and the guest, to check a save ran before its stop.
const log: string[] = [];
const real = { dispatch: await import('../compat/core/dispatch'), invm: await import('../invmAgent') };
// The next sandbox create is refused before any sandbox exists (a quota or credit refusal).
let refuseCreate = false;
// The env the last sandbox create carried (what the guest's supervisor reads).
let lastCreateEnv: Record<string, string> = {};

mock.module('../compat/core/dispatch', () => ({
  ...real.dispatch,
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _q?: any, service?: any) => {
    if (method === 'POST' && path === '/') {
      if (refuseCreate) { refuseCreate = false; return { status: 402, body: { error: 'out of credits', code: 'insufficient_credits' } }; }
      lastCreateEnv = body.envVars ?? {};
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId, hostId }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb, started_at = now(), auto_stop_minutes = ${body.auto_stop_minutes ?? 0},
                 metadata = ${pg.json({ ...(body.metadata ?? {}), ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      log.push(`create ${id}`);
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    // The port's exposure as the sandbox layer keeps it: an expose puts it back, an unexpose takes it away,
    // so a mint after an unexpose has to expose again (as mintCdp does).
    if (method === 'POST' && path.endsWith('/expose')) {
      const sid = path.split('/')[1];
      log.push(`expose ${sid}`);
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = metadata || ${pg.json({ exposures: { 3000: { public: false, has_token: true, generation: 0 } } })} WHERE id = ${sid}`;
      return { status: 200, body: {} };
    }
    if (method === 'POST' && path.endsWith('/pause')) {
      const sid = path.slice(1, -'/pause'.length);
      log.push(`pause ${sid}`);
      await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sid}`;
      return { status: 200, body: { state: 'stopped' } };
    }
    if (method === 'POST' && path.endsWith('/resume')) {
      const sid = path.slice(1, -'/resume'.length);
      log.push(`resume ${sid}`);
      await pg`UPDATE sandboxes SET state = 'running', started_at = now() WHERE id = ${sid}`;
      return { status: 200, body: { state: 'running' } };
    }
    if (method === 'DELETE' && path.endsWith('/expose/3000')) {
      log.push(`unexpose ${path.split('/')[1]}`);
      await pg`UPDATE sandboxes SET exposed_ports = '[]'::jsonb, metadata = metadata - 'exposures' WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: {} };
    }
    if (method === 'DELETE' && !path.includes('/expose/')) {
      log.push(`delete ${path.slice(1)}`);
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));

// The guest. capture answers `captured`; load and replace record the state file they were handed;
// archive-capture writes `captureArchive`; archive-load answers `loadAnswer`.
const guestFs = new Map<string, Uint8Array>();
const loaded: { sandboxId: string; mode: string; state: any }[] = [];
const COOKIE = (name: string) => ({ name, value: 'v', domain: 'app.example', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' });
let captured: any = { cookies: [COOKIE('sid')], origins: [{ origin: 'https://app.example', localStorage: [{ name: 'k', value: 'v' }] }] };
let captureFails: string | null = null;
let captureDelayMs = 0;
let captureBumpsActivity = false;
// Runs inside a capture, before it answers; and the most captures that ran at once.
let duringCapture: ((sandboxId: string) => Promise<void>) | null = null;
// Runs inside the next CDP probe, before it answers: what happens while a request waits on the guest.
let duringProbe: ((sandboxId: string) => Promise<void>) | null = null;
let capturesNow = 0, capturesMax = 0;
let captureArchive: Uint8Array = profileArchive();
let loadAnswer: Record<string, unknown> = { ok: true, chromium_version: '155.0.8059.84' };
const answer = (o: unknown, ok = true) => ({ ok: true, exit_code: ok ? 0 : 1, stdout: JSON.stringify(o) + '\n' });
mock.module('../invmAgent', () => ({
  ...real.invm,
  execInvm: async (sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[3] === 'capture') {
      log.push(`capture ${sandboxId}`);
      capturesMax = Math.max(capturesMax, ++capturesNow);
      try { if (duringCapture) await duringCapture(sandboxId); } finally { capturesNow--; }
      // Someone uses the browser during the save (or, for a capture over 30 s, the exec's own heartbeat does).
      if (captureBumpsActivity) await pg`UPDATE sandboxes SET last_activity_at = now() WHERE id = ${sandboxId}`;
      if (captureDelayMs) await Bun.sleep(captureDelayMs);
      return captureFails ? answer({ ok: false, error: captureFails }, false) : answer({ ok: true, state: captured });
    }
    if (cmd[0] === 'node' && cmd[3] === 'archive-wipe') { log.push(`archive-wipe ${sandboxId}`); return answer({ ok: true }); }
    if (cmd[0] === 'node' && (cmd[3] === 'load' || cmd[3] === 'replace')) {
      const state = JSON.parse(Buffer.from(guestFs.get(`${sandboxId}:${cmd[4]}`)!).toString('utf8'));
      guestFs.delete(`${sandboxId}:${cmd[4]}`);
      loaded.push({ sandboxId, mode: cmd[3], state });
      log.push(`${cmd[3]} ${sandboxId}`);
      return answer({ ok: true, cookies: state.cookies.length, origins: state.origins.length, ...(cmd[3] === 'replace' ? { cleared: 3, dir: cmd[5] } : {}) });
    }
    if (cmd[0] === 'node' && cmd[3] === 'archive-capture') {
      const args = JSON.parse(cmd[4]);
      log.push(`archive-capture ${sandboxId}`);
      if (captureDelayMs) await Bun.sleep(captureDelayMs);
      if (captureFails) return answer({ ok: false, error: captureFails }, false);
      guestFs.set(`${sandboxId}:${args.out}`, captureArchive);
      return answer({ ok: true, path: args.out, bytes: captureArchive.length, unpacked_bytes: 1, chromium_version: '155.0.8059.84' });
    }
    if (cmd[0] === 'node' && cmd[3] === 'archive-load') { log.push(`archive-load ${sandboxId}`); return answer(loadAnswer, loadAnswer.ok === true); }
    if (cmd[3] === 'restricted-sweep-restart') { log.push(`sweep-restart ${sandboxId}`); return { ok: true, exit_code: 0, stdout: '' }; }
    if (cmd[0] === 'mkdir' || (cmd[0] === 'sh' && cmd[2]?.includes('kill -CONT'))) return { ok: true, exit_code: 0, stdout: '' };
    if (cmd[0] === 'sh' && cmd[2]?.includes('/proc/net/tcp')) return { ok: true, exit_code: 0, stdout: '' };
    // Every other exec is the CDP probe: Chromium answers (after `duringProbe`, once, when a test sets it).
    log.push(`probe ${sandboxId}`);
    if (duringProbe) { const f = duringProbe; duringProbe = null; await f(sandboxId); }
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/155.0.8059.84"}\n' };
  },
  readFileStream: async (sandboxId: string, path: string) => {
    const b = guestFs.get(`${sandboxId}:${path}`);
    if (!b) throw new Error(`no such file: ${path}`);
    return { size: b.length, mode: 0o600, returned: b.length, eof: true, body: new Response(b).body, stream: new Response(b).body };
  },
  writeFile: async (sandboxId: string, path: string, body: Uint8Array) => { guestFs.set(`${sandboxId}:${path}`, Buffer.from(body)); },
  deletePath: async (sandboxId: string, path: string) => { guestFs.delete(`${sandboxId}:${path}`); return { ok: true }; },
  // The planted process (the sealed-load test): the gate's touch is what matters, so the guest takes
  // it at once instead of the real RPC waiting out its timeout against a host that is not there.
  procStart: async (sandboxId: string) => { log.push(`proc_start ${sandboxId}`); return { ok: true, handle: 'proc_test', pid: 4242 }; },
}));

// What a create, a stop and a delete cost the profile's global row: every statement on
// browser_profiles through dbGlobal while `profileOps` is set. A write of the holder column reads
// `take` or `release`; any other write (a save) reads `write`.
let profileOps: string[] | null = null;
const realGlobal = await import('../db/global');
const onProfiles = (t: any) => t?.[Symbol.for('drizzle:Name')] === 'browser_profiles';
const countedGlobal = new Proxy(realGlobal.dbGlobal as any, {
  get(target, key) {
    const v = target[key];
    if (typeof v !== 'function') return v;
    if (key === 'select') return (...a: any[]) => {
      const q = v.apply(target, a);
      const from = q.from.bind(q);
      q.from = (t: any, ...r: any[]) => { if (profileOps && onProfiles(t)) profileOps.push('select'); return from(t, ...r); };
      return q;
    };
    if (key === 'update') return (t: any) => {
      const q = v.call(target, t);
      if (!profileOps || !onProfiles(t)) return q;
      const set = q.set.bind(q);
      q.set = (values: Record<string, unknown>) => {
        profileOps?.push('exclusiveBrowserId' in values ? (values.exclusiveBrowserId ? 'take' : 'release') : 'write');
        return set(values);
      };
      return q;
    };
    return v.bind(target);
  },
});
mock.module('../db/global', () => ({ ...realGlobal, dbGlobal: countedGlobal }));

const { browsersRoute, browsersGate } = await import('./browsers');
const { K, __setConfigValueForTest } = await import('../config');
const { setProfileArchiveStoreForTests, memoryArchiveStore } = await import('../browsers/profileArchiveStore');
const { reapExpiredBrowsers } = await import('../browsers/expiry');
const { __persistTest, startPersistStop } = await import('../browsers/persist');
const { enforceIdleStop } = await import('../reconciler');
const { flushAudit } = await import('../audit');
const { sandboxesRoute } = await import('./sandboxes');
const { STARTING_STALE_MS } = await import('../browsers/service');

function appAs(orgId: string) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org' }); await next(); });
  app.use('/v1/browsers/*', browsersGate);
  app.use('/v1/browsers', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  return app;
}
async function call(orgId: string, method: string, path: string, body?: unknown) {
  const res = await appAs(orgId).request(path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const holderOf = async (pid: string) => (await pg`SELECT exclusive_browser_id FROM browser_profiles WHERE id = ${pid}`)[0]?.exclusive_browser_id ?? null;
const browserRow = async (id: string) => (await pg`SELECT * FROM browsers WHERE id = ${id}`)[0];
const sandboxOf = async (id: string) => (await pg`SELECT s.* FROM sandboxes s JOIN browsers b ON b.sandbox_id = s.id WHERE b.id = ${id}`)[0];
const ops = (sid: string) => log.filter((l) => l.endsWith(` ${sid}`)).map((l) => l.split(' ')[0]);
const newProfile = async (org: string, name: string, format?: 'full') =>
  (await call(org, 'POST', '/v1/browsers/profiles', { name, ...(format ? { format } : {}) })).body.id as string;
const STATE = { cookies: [COOKIE('stored')], origins: [] };

let org = '', org2 = '';
let store = memoryArchiveStore();
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  org2 = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL, state = 'ready' WHERE id = ${templateId}`;
  hostId = await makeHost(pg);
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
});
beforeEach(() => {
  store = memoryArchiveStore();
  setProfileArchiveStoreForTests(store);
  log.length = 0;
  loaded.length = 0;
  captureFails = null;
  captureDelayMs = 0;
  captureArchive = profileArchive();
  loadAnswer = { ok: true, chromium_version: '155.0.8059.84' };
  captured = { cookies: [COOKIE('sid')], origins: [{ origin: 'https://app.example', localStorage: [{ name: 'k', value: 'v' }] }] };
  captureBumpsActivity = false;
  refuseCreate = false;
  duringCapture = null;
  profileOps = null;
  capturesNow = 0; capturesMax = 0;
  __persistTest.requestBudgetMs = 45_000;
  __persistTest.sweepBudgetMs = 240_000;
  __persistTest.heartbeatMs = 25_000;
});
afterAll(async () => {
  setProfileArchiveStoreForTests(undefined);
  if (!DB_READY) return;
  __setConfigValueForTest(K.BROWSERS_ENABLED, undefined);
  for (const o of [org, org2]) {
    await pg`DELETE FROM browsers WHERE org_id = ${o}`;
    await pg`DELETE FROM browser_extensions WHERE org_id = ${o}`;
    await pg`DELETE FROM browser_profiles WHERE org_id = ${o}`;
    await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

// ── persist: true ───────────────────────────────────────────────────────────

dbTest('persist needs a profile; the create takes the profile\'s lease, reads show it, and any other create from it is 409', async () => {
  const noProfile = await call(org, 'POST', '/v1/browsers', { persist: true });
  expect([noProfile.status, noProfile.body.code]).toEqual([400, 'bad_request']);
  expect(noProfile.body.error).toMatch(/persist: needs profile_id/);
  const unknown = await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: 'bpf_nope' });
  expect([unknown.status, unknown.body.code]).toEqual([404, 'not_found']);
  // Another org's profile is unknown here.
  const theirs = await newProfile(org2, 'theirs');
  expect((await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: theirs })).status).toBe(404);

  const pid = await newProfile(org, 'lease-basic');
  const b = await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid });
  expect(b.status).toBe(201);
  expect(b.body).toMatchObject({ profile_id: pid, persist: true, last_persist_at: null, last_persist_error: null });
  expect(await holderOf(pid)).toBe(b.body.id);
  expect((await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body.exclusive_browser_id).toBe(b.body.id);
  // One browser per held profile: a create without persist is refused too, naming the holder.
  const second = await call(org, 'POST', '/v1/browsers', { profile_id: pid });
  expect(second).toMatchObject({ status: 409, body: { code: 'profile_in_use', browser_id: b.body.id } });
  // Without persist, from a profile nobody holds: today's create, which records where it started and holds nothing.
  const free = await newProfile(org, 'lease-basic-free');
  const plain = await call(org, 'POST', '/v1/browsers', { profile_id: free });
  expect(plain.body).toMatchObject({ profile_id: free, persist: false });
  expect(await holderOf(free)).toBeNull();
  const none = await call(org, 'POST', '/v1/browsers', {});
  expect(none.body).toMatchObject({ profile_id: null, persist: false });
  expect(await holderOf(pid)).toBe(b.body.id);
  for (const id of [b.body.id, plain.body.id, none.body.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);
  expect(await holderOf(pid)).toBeNull();
});

dbTest('one writer: of concurrent persist creates exactly one wins; the rest are 409 profile_in_use naming it', async () => {
  const pid = await newProfile(org, 'lease-race');
  const tries = await Promise.all(Array.from({ length: 6 }, (_, i) => call(org, 'POST', '/v1/browsers', { name: `race-${i}`, persist: true, profile_id: pid })));
  const won = tries.filter((t) => t.status === 201);
  const lost = tries.filter((t) => t.status === 409);
  expect(won.length).toBe(1);
  expect(lost.length).toBe(5);
  const holder = won[0].body.id;
  for (const l of lost) expect(l.body).toMatchObject({ code: 'profile_in_use', browser_id: holder });
  expect(lost[0].body.error).toContain(holder);
  expect(await holderOf(pid)).toBe(holder);
  // The refused creates left no browser row and made no sandbox.
  const rows = await pg`SELECT id FROM browsers WHERE org_id = ${org} AND name LIKE 'race-%' AND deleted_at IS NULL`;
  expect(rows.map((r: any) => r.id)).toEqual([holder]);
  expect(log.filter((l) => l.startsWith('create ')).length).toBe(1);
  await call(org, 'DELETE', `/v1/browsers/${holder}`);
});

dbTest('a paused holder keeps the lease; its delete releases it; a non-holder\'s save-profile is 409, the holder\'s is not', async () => {
  const pid = await newProfile(org, 'lease-life');
  const holder = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body.id;
  const reader = (await call(org, 'POST', '/v1/browsers', {})).body.id;
  // Another browser may never write the held profile.
  const refused = await call(org, 'POST', `/v1/browsers/${reader}/save-profile`, { profile_id: pid });
  expect(refused).toMatchObject({ status: 409, body: { code: 'profile_in_use', browser_id: holder } });
  expect(ops((await browserRow(reader)).sandbox_id)).not.toContain('capture');
  // The holder may save explicitly into its own profile.
  expect((await call(org, 'POST', `/v1/browsers/${holder}/save-profile`, { profile_id: pid })).status).toBe(200);

  expect((await call(org, 'POST', `/v1/browsers/${holder}/pause`)).body.status).toBe('paused');
  expect(await holderOf(pid)).toBe(holder);
  const second = await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid });
  expect(second).toMatchObject({ status: 409, body: { code: 'profile_in_use', browser_id: holder } });

  expect((await call(org, 'DELETE', `/v1/browsers/${holder}`)).status).toBe(200);
  expect(await holderOf(pid)).toBeNull();
  const next = await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid });
  expect(next.status).toBe(201);
  expect(await holderOf(pid)).toBe(next.body.id);
  for (const id of [reader, next.body.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);
});

dbTest('a create that fails gives the lease back; a holder that is provably gone is cleared by the next persist create', async () => {
  const pid = await newProfile(org, 'lease-fail', 'full');
  const upload = await appAs(org).request(`/v1/browsers/profiles/${pid}/archive`, { method: 'PUT', headers: { 'content-type': 'application/zstd' }, body: profileArchive() });
  expect(upload.status).toBe(200);
  loadAnswer = { ok: false, error: 'tar exited 2' };
  const failed = await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid, name: 'fails' });
  expect([failed.status, failed.body.code]).toEqual([500, 'browser_profile_load_failed']);
  expect(await holderOf(pid)).toBeNull();
  loadAnswer = { ok: true, chromium_version: '155.0.8059.84' };

  // A holder whose release never ran (a control plane that died mid-delete): its row says deleted.
  const stale = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body.id;
  await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${stale}`;
  expect(await holderOf(pid)).toBe(stale);
  const fresh = await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid });
  expect(fresh.status).toBe(201);
  expect(await holderOf(pid)).toBe(fresh.body.id);
  // A live holder is never cleared.
  expect((await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body).toMatchObject({ code: 'profile_in_use', browser_id: fresh.body.id });
  await call(org, 'DELETE', `/v1/browsers/${fresh.body.id}`);
});

dbTest('persist and exclusive are one lease: each refuses the other, naming the holder', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserAccounts: true } });
  try {
    const pid = await newProfile(org, 'lease-one');
    const ex = (await call(org, 'POST', '/v1/browsers', { profile_id: pid, exclusive: true })).body;
    expect(await holderOf(pid)).toBe(ex.id);
    expect((await call(org, 'POST', '/v1/browsers', { profile_id: pid, persist: true })).body).toMatchObject({ code: 'profile_in_use', browser_id: ex.id });
    expect((await call(org, 'DELETE', `/v1/browsers/${ex.id}`)).status).toBe(200);
    expect(await holderOf(pid)).toBeNull();
    const p = (await call(org, 'POST', '/v1/browsers', { profile_id: pid, persist: true })).body;
    expect((await call(org, 'POST', '/v1/browsers', { profile_id: pid, exclusive: true })).body).toMatchObject({ code: 'profile_in_use', browser_id: p.id });
    await call(org, 'DELETE', `/v1/browsers/${p.id}`);
    expect(await holderOf(pid)).toBeNull();
  } finally { __setConfigValueForTest(K.ORG_OVERRIDES, undefined); }
});

dbTest('without persist or the grant a create takes no lease: its create, pause and delete cost the profile the one read it always made', async () => {
  const pid = await newProfile(org, 'lease-none');
  profileOps = [];
  const b = await call(org, 'POST', '/v1/browsers', { profile_id: pid });
  expect(b.status).toBe(201);
  // profileLoader's read, which also carries the holder the create checks: nothing else on the profile.
  expect(profileOps).toEqual(['select']);
  profileOps = [];
  expect((await call(org, 'POST', `/v1/browsers/${b.body.id}/pause`)).status).toBe(200);
  expect((await call(org, 'DELETE', `/v1/browsers/${b.body.id}`)).status).toBe(200);
  expect(profileOps).toEqual([]);
  expect(await holderOf(pid)).toBeNull();
});

dbTest('delete runs save, then release; a repeated DELETE saves nothing and leaves the next holder alone', async () => {
  const pid = await newProfile(org, 'lease-delete-order');
  const b = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  // The lease is still this browser's while its last save runs.
  let holderDuringSave: string | null = 'unread';
  duringCapture = async () => { holderDuringSave = await holderOf(pid); };
  profileOps = [];
  expect((await call(org, 'DELETE', `/v1/browsers/${b.id}`)).status).toBe(200);
  expect(profileOps).toEqual(['select', 'write', 'release']);
  expect(holderDuringSave).toBe(b.id);
  expect(await holderOf(pid)).toBeNull();
  duringCapture = null;

  const next = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  log.length = 0;
  profileOps = [];
  expect((await call(org, 'DELETE', `/v1/browsers/${b.id}`)).status).toBe(200);
  expect(ops(b.sandbox_id)).not.toContain('capture');
  // Released again by holder id, which matches nothing now: the next holder keeps the profile.
  expect(profileOps).toEqual(['release']);
  expect(await holderOf(pid)).toBe(next.id);
  await call(org, 'DELETE', `/v1/browsers/${next.id}`);
});

dbTest('a holder whose create was interrupted is reclaimed once it is past STARTING_STALE_MS, and not while its create may still run', async () => {
  const pid = await newProfile(org, 'lease-interrupted');
  const b = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  // As a control plane that died mid-create leaves it: never ready, the lease still naming it. Six
  // minutes in, its create may still be running (CREATE_DEADLINE_MS): it keeps the profile.
  await pg`UPDATE browsers SET ready_at = NULL, created_at = now() - interval '6 minutes' WHERE id = ${b.id}`;
  expect((await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body).toMatchObject({ code: 'profile_in_use', browser_id: b.id });
  await pg`UPDATE browsers SET created_at = now() - make_interval(secs => ${STARTING_STALE_MS / 1000 + 60}) WHERE id = ${b.id}`;
  const next = await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid });
  expect(next.status).toBe(201);
  expect(await holderOf(pid)).toBe(next.body.id);
  for (const id of [b.id, next.body.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);
});

// ── the save at every stop ──────────────────────────────────────────────────

dbTest('pause saves first, then pauses; a resumed persist browser keeps its lease and saves again; delete saves a running one and releases', async () => {
  const pid = await newProfile(org, 'stops-explicit');
  const b = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  const sid = b.sandbox_id;
  log.length = 0;
  const paused = await call(org, 'POST', `/v1/browsers/${b.id}/pause`);
  expect(paused.body).toMatchObject({ status: 'paused', last_persist_error: null });
  expect(paused.body.last_persist_at).not.toBeNull();
  expect(ops(sid)).toEqual(['capture', 'pause']);
  const p1 = (await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body;
  expect(p1).toMatchObject({ format: 'state', cookie_count: 1, origins: ['https://app.example'] });

  // Resumed: still the holder, and its next stop saves the newer state.
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/resume`)).status).toBe(200);
  expect(await holderOf(pid)).toBe(b.id);
  captured = { cookies: [COOKIE('a'), COOKIE('b')], origins: [] };
  log.length = 0;
  await call(org, 'POST', `/v1/browsers/${b.id}/pause`);
  expect(ops(sid)).toEqual(['capture', 'pause']);
  expect((await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body).toMatchObject({ cookie_count: 2, origins: [] });

  // Deleted while paused: it saved when it paused, so nothing runs in the guest.
  log.length = 0;
  expect((await call(org, 'DELETE', `/v1/browsers/${b.id}`)).status).toBe(200);
  expect(ops(sid)).toEqual(['delete']);
  expect(await holderOf(pid)).toBeNull();

  // Deleted while running: saved, then deleted.
  const r = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  captured = { cookies: [COOKIE('c'), COOKIE('d'), COOKIE('e')], origins: [] };
  log.length = 0;
  expect((await call(org, 'DELETE', `/v1/browsers/${r.id}`)).status).toBe(200);
  expect(ops(r.sandbox_id)).toEqual(['capture', 'delete']);
  expect((await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body.cookie_count).toBe(3);
  expect(await holderOf(pid)).toBeNull();
  // A browser without persist never saves at its stops.
  const plain = (await call(org, 'POST', '/v1/browsers', { profile_id: pid })).body;
  log.length = 0;
  await call(org, 'POST', `/v1/browsers/${plain.id}/pause`);
  await call(org, 'DELETE', `/v1/browsers/${plain.id}`);
  expect(ops(plain.sandbox_id)).toEqual(['pause', 'delete']);
  await flushAudit();
  const audits = await pg`SELECT status, metadata FROM audit_events WHERE action = 'browser.save_profile' AND resource_id = ${pid} AND actor_type = 'system'`;
  expect(audits.length).toBe(3);
  expect(audits.every((a: any) => a.status === 'ok' && a.metadata.persist === true)).toBe(true);
});

dbTest('the idle timeout: the reconciler leaves a persist browser to the browsers sweep, which saves it, then stops it', async () => {
  const pid = await newProfile(org, 'stops-idle');
  const p = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid, idle_timeout_minutes: 1 })).body;
  const plain = (await call(org, 'POST', '/v1/browsers', { idle_timeout_minutes: 1 })).body;
  for (const sid of [p.sandbox_id, plain.sandbox_id]) {
    await pg`UPDATE sandboxes SET last_activity_at = now() - interval '10 minutes', started_at = now() - interval '10 minutes',
               created_at = now() - interval '10 minutes' WHERE id = ${sid}`;
  }
  log.length = 0;
  await enforceIdleStop();
  // The reconciler stopped the plain browser and left the persist one running.
  expect((await sandboxOf(plain.id)).state).toBe('stopping');
  expect((await sandboxOf(p.id)).state).toBe('running');
  expect(ops(p.sandbox_id)).toEqual([]);

  const pass = await reapExpiredBrowsers();
  expect(pass.persisting).toContain(p.id);
  await __persistTest.settle();
  expect(ops(p.sandbox_id)).toEqual(['capture']);
  const s = await sandboxOf(p.id);
  expect(s.state).toBe('stopping');
  const cmds = await pg`SELECT op FROM host_commands WHERE sandbox_id = ${p.sandbox_id}`;
  expect(cmds.map((c: any) => c.op)).toEqual(['sandbox.stop']);
  expect((await browserRow(p.id)).last_persist_at).not.toBeNull();
  expect((await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body.cookie_count).toBe(1);
  // The save's own guest exec refreshes last_activity_at (invmAgent.ts execHeartbeat): the stop still happens.
  // A second pass finds nothing: the claim moved it.
  expect((await reapExpiredBrowsers()).persisting ?? []).not.toContain(p.id);
  for (const id of [p.id, plain.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);
});

dbTest('max_duration: on_expire pause saves then stops; on_expire delete saves then deletes and releases the lease', async () => {
  const expire = async (sid: string) => pg`UPDATE sandboxes SET started_at = now() - interval '5 minutes',
      metadata = jsonb_set(metadata, '{browser_lifetime,started_ms}', to_jsonb(floor(EXTRACT(EPOCH FROM now() - interval '5 minutes') * 1000)::bigint))
    WHERE id = ${sid}`;
  const pidPause = await newProfile(org, 'stops-expire-pause');
  const pidDelete = await newProfile(org, 'stops-expire-delete');
  const a = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pidPause, max_duration_minutes: 1 })).body;
  const d = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pidDelete, max_duration_minutes: 1, on_expire: 'delete' })).body;
  await expire(a.sandbox_id);
  await expire(d.sandbox_id);
  log.length = 0;
  const pass = await reapExpiredBrowsers();
  expect(pass.persisting).toEqual(expect.arrayContaining([a.id, d.id]));
  await __persistTest.settle();
  expect(ops(a.sandbox_id)).toEqual(['capture']);
  expect((await sandboxOf(a.id)).state).toBe('stopping');
  expect(await holderOf(pidPause)).toBe(a.id);
  expect(ops(d.sandbox_id)).toEqual(['capture', 'delete']);
  expect((await call(org, 'GET', `/v1/browsers/${d.id}`)).body.status).toBe('deleted');
  expect(await holderOf(pidDelete)).toBeNull();
  for (const pid of [pidPause, pidDelete]) expect((await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body.cookie_count).toBe(1);
  await call(org, 'DELETE', `/v1/browsers/${a.id}`);
});

dbTest('a full profile: the stop saves a new version and does not wait for Chromium to come back', async () => {
  const pid = await newProfile(org, 'stops-full', 'full');
  const b = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  log.length = 0;
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/pause`)).body.status).toBe('paused');
  // The copy, then the pause: no CDP probe waiting for Chromium in between.
  expect(ops(b.sandbox_id)).toEqual(['archive-capture', 'pause']);
  const prof = (await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body;
  expect(prof).toMatchObject({ format: 'full', archive: { version: 1, source: 'capture', browser_id: b.id } });
  expect(store.objects.size).toBe(1);
  await call(org, 'POST', `/v1/browsers/${b.id}/resume`);
  log.length = 0;
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);
  expect(ops(b.sandbox_id)).toEqual(['archive-capture', 'delete']);
  expect((await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body.archive.version).toBe(2);
});

dbTest('a failed save never keeps a browser running: the stop happens and the browser says why; the profile keeps its last good save', async () => {
  const pid = await newProfile(org, 'stops-fail');
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${pid}/state`, STATE)).status).toBe(200);
  const b = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  captureFails = 'Chromium is not answering on its DevTools endpoint';
  const paused = await call(org, 'POST', `/v1/browsers/${b.id}/pause`);
  expect(paused.status).toBe(200);
  expect(paused.body).toMatchObject({ status: 'paused', last_persist_at: null, last_persist_error: { code: 'browser_profile_save_failed' } });
  expect(paused.body.last_persist_error.message).toMatch(/not answering/);
  expect(paused.body.last_persist_error.at).toMatch(/^\d{4}-/);
  // The profile still holds what it held.
  expect((await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body.cookie_count).toBe(1);
  expect((await call(org, 'GET', `/v1/browsers/profiles/${pid}/state`)).body.cookies[0].name).toBe('stored');

  // A save that succeeds clears the error.
  await call(org, 'POST', `/v1/browsers/${b.id}/resume`);
  captureFails = null;
  const ok = await call(org, 'POST', `/v1/browsers/${b.id}/pause`);
  expect(ok.body.last_persist_error).toBeNull();
  expect(ok.body.last_persist_at).not.toBeNull();

  // A save slower than its budget: the pause goes on at the budget, and says so.
  await call(org, 'POST', `/v1/browsers/${b.id}/resume`);
  __persistTest.requestBudgetMs = 300;
  captureDelayMs = 2_000;
  const t0 = Date.now();
  const slow = await call(org, 'POST', `/v1/browsers/${b.id}/pause`);
  expect(Date.now() - t0).toBeLessThan(1_500);
  expect(slow.body).toMatchObject({ status: 'paused', last_persist_error: { code: 'browser_profile_save_failed' } });
  expect(slow.body.last_persist_error.message).toMatch(/did not finish within 0 s/);
  await Bun.sleep(2_000);

  // A delete whose save fails still deletes and releases.
  await call(org, 'POST', `/v1/browsers/${b.id}/resume`);
  captureDelayMs = 0;
  captureFails = 'the guest is gone';
  expect((await call(org, 'DELETE', `/v1/browsers/${b.id}`)).status).toBe(200);
  expect((await call(org, 'GET', `/v1/browsers/${b.id}`)).body.status).toBe('deleted');
  expect(await holderOf(pid)).toBeNull();
  // A deleted profile: the next stop's save fails with not_found, and the stop still happens.
  const pid2 = await newProfile(org, 'stops-gone');
  const g = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid2 })).body;
  captureFails = null;
  await call(org, 'DELETE', `/v1/browsers/profiles/${pid2}`);
  const after = await call(org, 'POST', `/v1/browsers/${g.id}/pause`);
  expect(after.body).toMatchObject({ status: 'paused', last_persist_error: { code: 'not_found' } });
  await call(org, 'DELETE', `/v1/browsers/${g.id}`);
});

// ── load-profile ────────────────────────────────────────────────────────────

dbTest('load-profile, state: Chromium starts again on an empty profile and the state is loaded into it, as a create does', async () => {
  const pid = await newProfile(org, 'load-state');
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${pid}/state`, STATE)).status).toBe(200);
  const b = (await call(org, 'POST', '/v1/browsers', {})).body;
  log.length = 0;
  const r = await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: pid });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ id: pid, format: 'state', cookie_count: 1, origins: [], chromium_restarted: true });
  // Emptied, Chromium answering again, then the create's own load: nothing of what it held is left.
  const seq = ops(b.sandbox_id);
  expect(seq.indexOf('archive-wipe')).toBeGreaterThanOrEqual(0);
  expect(seq.indexOf('probe', seq.indexOf('archive-wipe'))).toBeGreaterThan(seq.indexOf('archive-wipe'));
  expect(seq.at(-1)).toBe('load');
  expect(loaded).toEqual([{ sandboxId: b.sandbox_id, mode: 'load', state: STATE }]);
  // The state file never stays in the guest.
  expect([...guestFs.keys()].filter((k) => k.startsWith(b.sandbox_id))).toEqual([]);
  // An empty profile leaves the browser empty: wiped, nothing loaded.
  const empty = await newProfile(org, 'load-empty');
  log.length = 0;
  const e = await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: empty });
  expect(e.body).toMatchObject({ cookie_count: 0, chromium_restarted: true });
  expect(ops(b.sandbox_id).filter((o) => o !== 'probe')).toEqual(['archive-wipe']);
  await flushAudit();
  const audits = await pg`SELECT status, metadata FROM audit_events WHERE action = 'browser.load_profile' AND resource_id = ${pid}`;
  expect([...audits]).toEqual([{ status: 'ok', metadata: { browser_id: b.id } }]);
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);
});

dbTest('load-profile, full: the archive replaces the running browser\'s profile directory through the create\'s load, which restarts Chromium', async () => {
  const pid = await newProfile(org, 'load-full', 'full');
  const archive = profileArchive();
  expect((await appAs(org).request(`/v1/browsers/profiles/${pid}/archive`, { method: 'PUT', headers: { 'content-type': 'application/zstd' }, body: archive })).status).toBe(200);
  const b = (await call(org, 'POST', '/v1/browsers', {})).body;
  log.length = 0;
  const r = await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: pid });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ id: pid, format: 'full', archive: { version: 1 }, chromium_restarted: true });
  // Unpacked and swapped in, then Chromium answered again before the call returned.
  const seq = ops(b.sandbox_id);
  expect(seq).toContain('archive-load');
  expect(seq.lastIndexOf('probe')).toBeGreaterThan(seq.indexOf('archive-load'));
  // Format refusals are full profiles' own: a newer Chromium, no storage.
  loadAnswer = { ok: false, code: 'profile_chromium_newer', error: 'this profile was written by Chromium 155.0.8059.84, newer than this browser\'s Chromium 154.0.1.0' };
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: pid })).body.code).toBe('profile_chromium_newer');
  setProfileArchiveStoreForTests(null);
  const noStore = await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: pid });
  expect([noStore.status, noStore.body.code]).toEqual([503, 'profile_storage_unavailable']);
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);
});

dbTest('load-profile refusals: unknown profile 404, a browser not running 409, a persist browser and another profile 409, a profile another browser holds 409; its own profile loads', async () => {
  const mine = await newProfile(org, 'load-mine');
  const other = await newProfile(org, 'load-other');
  const b = (await call(org, 'POST', '/v1/browsers', {})).body;
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: 'bpf_nope' })).status).toBe(404);
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, {})).body.code).toBe('bad_request');
  expect((await call(org, 'POST', `/v1/browsers/brw_nope/load-profile`, { profile_id: mine })).status).toBe(404);
  expect((await call(org2, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: mine })).status).toBe(404);
  await call(org, 'POST', `/v1/browsers/${b.id}/pause`);
  const notRunning = await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: mine });
  expect([notRunning.status, notRunning.body.code]).toEqual([409, 'browser_not_running']);

  const p = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: mine })).body;
  const mismatch = await call(org, 'POST', `/v1/browsers/${p.id}/load-profile`, { profile_id: other });
  expect([mismatch.status, mismatch.body.code]).toEqual([409, 'persist_profile_mismatch']);
  expect(mismatch.body.error).toContain(mine);
  expect(loaded).toEqual([]);
  // Its own profile loads, and it keeps writing to it.
  expect((await call(org, 'POST', `/v1/browsers/${p.id}/load-profile`, { profile_id: mine })).status).toBe(200);
  expect(await holderOf(mine)).toBe(p.id);
  // A profile another browser holds runs in that browser only: no load into a second one, nothing wiped.
  const reader = (await call(org, 'POST', '/v1/browsers', {})).body;
  log.length = 0;
  const held = await call(org, 'POST', `/v1/browsers/${reader.id}/load-profile`, { profile_id: mine });
  expect(held).toMatchObject({ status: 409, body: { code: 'profile_in_use', browser_id: p.id } });
  expect(ops(reader.sandbox_id).filter((o) => o !== 'probe')).toEqual([]);
  expect(await holderOf(mine)).toBe(p.id);
  for (const id of [b.id, p.id, reader.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);
});

// browsers/unlocked.ts: a browser started unlocked (site isolation off) is recorded on its row, and no profile ever
// loads into it, state or full: a full load restarts Chromium under the same env, so it would stay unlocked.
dbTest('load-profile refuses a browser that started unlocked (409 browser_unlocked) before anything reaches it; the same org\'s browser created from a profile starts locked', async () => {
  const pid = await newProfile(org, 'load-unlocked');
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${pid}/state`, STATE)).status).toBe(200);
  const full = await newProfile(org, 'load-unlocked-full', 'full');
  expect((await appAs(org).request(`/v1/browsers/profiles/${full}/archive`, { method: 'PUT', headers: { 'content-type': 'application/zstd' }, body: profileArchive() })).status).toBe(200);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [org]: { browserUnlocked: true } });
  try {
    const u = (await call(org, 'POST', '/v1/browsers', {})).body;
    expect(lastCreateEnv.PT_BROWSER_UNLOCKED).toBe('1');
    expect((await browserRow(u.id)).unlocked_at).not.toBeNull();
    log.length = 0;
    for (const profile of [pid, full]) {
      const r = await call(org, 'POST', `/v1/browsers/${u.id}/load-profile`, { profile_id: profile });
      expect([r.status, r.body.code]).toEqual([409, 'browser_unlocked']);
    }
    // Refused before the guest was touched: nothing wiped, unpacked or loaded.
    expect(ops(u.sandbox_id).filter((o) => o !== 'probe')).toEqual([]);
    expect(loaded).toEqual([]);

    // The grant, but a create from a profile: locked, recorded so, and a load into it goes through.
    const locked = (await call(org, 'POST', '/v1/browsers', { profile_id: pid })).body;
    expect(lastCreateEnv.PT_BROWSER_UNLOCKED).toBeUndefined();
    expect((await browserRow(locked.id)).unlocked_at).toBeNull();
    expect((await call(org, 'POST', `/v1/browsers/${locked.id}/load-profile`, { profile_id: pid })).status).toBe(200);
    for (const id of [u.id, locked.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);
  } finally { __setConfigValueForTest(K.ORG_OVERRIDES, undefined); }
  // Without the grant: locked.
  const plain = (await call(org, 'POST', '/v1/browsers', {})).body;
  expect(lastCreateEnv.PT_BROWSER_UNLOCKED).toBeUndefined();
  expect((await browserRow(plain.id)).unlocked_at).toBeNull();
  // Review: an env that names the key is refused whatever the row says (the guest's list step reads only the env).
  await pg`UPDATE sandboxes SET env_vars = coalesce(env_vars, '{}'::jsonb) || '{"PT_BROWSER_UNLOCKED": "1"}'::jsonb WHERE id = ${plain.sandbox_id}`;
  const viaEnv = await call(org, 'POST', `/v1/browsers/${plain.id}/load-profile`, { profile_id: pid });
  expect([viaEnv.status, viaEnv.body.code]).toEqual([409, 'browser_unlocked']);
  await pg`UPDATE sandboxes SET env_vars = env_vars - 'PT_BROWSER_UNLOCKED' WHERE id = ${plain.sandbox_id}`;
  expect((await call(org, 'POST', `/v1/browsers/${plain.id}/load-profile`, { profile_id: pid })).status).toBe(200);
  // Review: its own org sets the key through the sandbox API (applied at the next cold boot), boots, then removes it
  // (the running Chromium keeps it until the boot after). The set marked the row for good, so the load stays refused.
  const sandboxApp = new Hono<any>();
  sandboxApp.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: 'key_env', role: 'org', orgRole: 'owner', scopes: ['*'] }); await next(); });
  sandboxApp.route('/v1/sandboxes', sandboxesRoute);
  const patchEnv = async (sid: string, env: Record<string, string | null>) => (await sandboxApp.request(`/v1/sandboxes/${sid}/env`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ env }),
  })).status;
  expect(await patchEnv(plain.sandbox_id, { PT_BROWSER_UNLOCKED: '1' })).toBe(200);
  expect((await browserRow(plain.id)).unlocked_at).not.toBeNull();
  expect(await patchEnv(plain.sandbox_id, { PT_BROWSER_UNLOCKED: null })).toBe(200);
  expect((await browserRow(plain.id)).unlocked_at).not.toBeNull();
  const viaPatch = await call(org, 'POST', `/v1/browsers/${plain.id}/load-profile`, { profile_id: pid });
  expect([viaPatch.status, viaPatch.body.code]).toEqual([409, 'browser_unlocked']);
  // Review: during the create the row has no sandbox_id yet (it is written once the sandbox is up); the browser_id
  // the sandbox carries from the create finds it, so a set in that window marks it too.
  const early = (await call(org, 'POST', '/v1/browsers', {})).body;
  await pg`UPDATE browsers SET sandbox_id = NULL WHERE id = ${early.id}`;
  expect(await patchEnv(early.sandbox_id, { PT_BROWSER_UNLOCKED: '1' })).toBe(200);
  expect((await browserRow(early.id)).unlocked_at).not.toBeNull();
  await pg`UPDATE browsers SET sandbox_id = ${early.sandbox_id} WHERE id = ${early.id}`;
  for (const id of [plain.id, early.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);
});

// ── the review's cases ──────────────────────────────────────────────────────

dbTest('a sealed profile loaded into a running browser marks it: it saves only into sealed profiles from then on', async () => {
  const sealed = (await call(org, 'POST', '/v1/browsers/profiles', { name: 'seal-load', exportable: false })).body.id;
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${sealed}/state`, STATE)).status).toBe(200);
  const open = await newProfile(org, 'seal-load-open');
  // Restricted: only such a browser takes a sealed profile's state.
  const b = (await call(org, 'POST', '/v1/browsers', { cdp_access: 'restricted' })).body;
  // Before the load it saves anywhere.
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/save-profile`, { profile_id: open })).status).toBe(200);
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: sealed })).status).toBe(200);
  expect((await browserRow(b.id)).sealed_at).not.toBeNull();
  log.length = 0;
  const r = await call(org, 'POST', `/v1/browsers/${b.id}/save-profile`, { profile_id: open });
  expect([r.status, r.body.code]).toEqual([409, 'profile_sealed']);
  expect(ops(b.sandbox_id)).not.toContain('capture');
  // Into the sealed profile, and loading an exportable one again, keep the mark.
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/save-profile`, { profile_id: sealed })).status).toBe(200);
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: open })).status).toBe(200);
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/save-profile`, { profile_id: open })).body.code).toBe('profile_sealed');
  // A persist browser created from a sealed profile is marked too (and restricted), and still saves into its own.
  const p = (await call(org, 'POST', '/v1/browsers', { profile_id: sealed, persist: true })).body;
  expect((await browserRow(p.id)).sealed_at).not.toBeNull();
  expect([p.cdp_access, (await browserRow(p.id)).cdp_access]).toEqual(['restricted', 'restricted']);
  expect((await call(org, 'POST', `/v1/browsers/${p.id}/pause`)).body).toMatchObject({ status: 'paused', last_persist_error: null });
  for (const id of [b.id, p.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);
});

dbTest('one save at a time: two DELETEs at once capture once; a pause during a sweep\'s save waits for it and saves nothing more', async () => {
  const pid = await newProfile(org, 'single-flight');
  const b = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  captureDelayMs = 300;
  log.length = 0;
  const [d1, d2] = await Promise.all([call(org, 'DELETE', `/v1/browsers/${b.id}`), call(org, 'DELETE', `/v1/browsers/${b.id}`)]);
  expect([d1.status, d2.status]).toEqual([200, 200]);
  expect(ops(b.sandbox_id).filter((o) => o === 'capture')).toEqual(['capture']);
  expect(ops(b.sandbox_id).indexOf('delete')).toBeGreaterThan(ops(b.sandbox_id).indexOf('capture'));
  expect(await holderOf(pid)).toBeNull();
  expect((await browserRow(b.id)).persist_claim).toBeNull();

  // An idle sweep saving, and a pause arriving in the middle of it.
  const c = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid, idle_timeout_minutes: 1 })).body;
  await pg`UPDATE sandboxes SET last_activity_at = now() - interval '10 minutes', started_at = now() - interval '10 minutes',
             created_at = now() - interval '10 minutes' WHERE id = ${c.sandbox_id}`;
  captureDelayMs = 500;
  log.length = 0;
  await reapExpiredBrowsers();
  await Bun.sleep(100);
  const paused = await call(org, 'POST', `/v1/browsers/${c.id}/pause`);
  await __persistTest.settle();
  expect(ops(c.sandbox_id).filter((o) => o === 'capture')).toEqual(['capture']);
  // The sweep stopped it after its save; the pause then found it no longer running.
  expect([200, 409]).toContain(paused.status);
  expect(['stopping', 'stopped']).toContain((await sandboxOf(c.id)).state);
  await call(org, 'DELETE', `/v1/browsers/${c.id}`);
});

dbTest('the idle stop after a save checks the browser was not used during it', async () => {
  const pid = await newProfile(org, 'idle-recheck');
  const b = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid, idle_timeout_minutes: 1 })).body;
  const idle = () => pg`UPDATE sandboxes SET last_activity_at = now() - interval '10 minutes', started_at = now() - interval '10 minutes',
                 created_at = now() - interval '10 minutes' WHERE id = ${b.sandbox_id}`;
  await idle();
  captureBumpsActivity = true;
  await reapExpiredBrowsers();
  await __persistTest.settle();
  // Used during the save: saved, and left running.
  expect((await sandboxOf(b.id)).state).toBe('running');
  // A save as long as an exec heartbeat cannot tell its own refresh from a use: then only the start is checked.
  await idle();
  __persistTest.heartbeatMs = 0;
  await reapExpiredBrowsers();
  await __persistTest.settle();
  expect((await sandboxOf(b.id)).state).toBe('stopping');
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);
});

dbTest('sweep saves are fair: at most 2 at once per organization, others still start', async () => {
  const hold: (() => void)[] = [];
  const work = () => new Promise<void>((r) => hold.push(r));
  expect([startPersistStop('brw_fair_a1', 'org_fair_a', work), startPersistStop('brw_fair_a2', 'org_fair_a', work),
    startPersistStop('brw_fair_a3', 'org_fair_a', work), startPersistStop('brw_fair_b1', 'org_fair_b', work),
    startPersistStop('brw_fair_a1', 'org_fair_a', work)]).toEqual([true, true, false, true, false]);
  for (const r of hold) r();
  await __persistTest.settle();
  expect(startPersistStop('brw_fair_a3', 'org_fair_a', async () => {})).toBe(true);
  await __persistTest.settle();
});

dbTest('the owner takes a lease back; a refused create gives its lease back before its row goes', async () => {
  const pid = await newProfile(org, 'lease-release');
  const holder = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  expect((await call(org, 'GET', `/v1/browsers/profiles/${pid}`)).body.exclusive_browser_id).toBe(holder.id);
  const r = await call(org, 'DELETE', `/v1/browsers/profiles/${pid}/lease`);
  expect([r.status, r.body.exclusive_browser_id]).toEqual([200, null]);
  expect((await call(org2, 'DELETE', `/v1/browsers/profiles/${pid}/lease`)).status).toBe(404);
  // The old holder saves nothing more into it; a new persist browser takes it.
  const p = await call(org, 'POST', `/v1/browsers/${holder.id}/pause`);
  expect(p.body).toMatchObject({ status: 'paused', last_persist_error: { code: 'profile_in_use' } });
  const next = await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid });
  expect(next.status).toBe(201);
  for (const id of [holder.id, next.body.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);

  refuseCreate = true;
  const refused = await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid, name: 'refused-create' });
  expect([refused.status, refused.body.code]).toEqual([402, 'insufficient_credits']);
  expect(await holderOf(pid)).toBeNull();
  expect((await pg`SELECT id FROM browsers WHERE org_id = ${org} AND name = 'refused-create'`).length).toBe(0);
  await flushAudit();
  expect((await pg`SELECT status FROM audit_events WHERE action = 'browser.profile_lease_release' AND resource_id = ${pid}`).length).toBeGreaterThanOrEqual(1);
});

// ── the re-review's cases ───────────────────────────────────────────────────

dbTest('a save that runs out of time keeps its claim until it settles: pause, resume, pause never runs two captures at once', async () => {
  const pid = await newProfile(org, 'late-claim');
  const b = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  __persistTest.requestBudgetMs = 300;
  duringCapture = () => Bun.sleep(1_500);
  log.length = 0;
  const first = await call(org, 'POST', `/v1/browsers/${b.id}/pause`);
  expect(first.body).toMatchObject({ status: 'paused', last_persist_error: { code: 'browser_profile_save_failed' } });
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/resume`)).status).toBe(200);
  // The first save still runs: the second pause waits for its claim instead of starting another capture.
  const second = await call(org, 'POST', `/v1/browsers/${b.id}/pause`);
  expect(second.body.status).toBe('paused');
  await Bun.sleep(1_600);
  expect(capturesMax).toBe(1);
  // Skipped because the claim was held past its wait: recorded as such.
  expect(['save_in_progress', 'browser_profile_save_failed']).toContain(second.body.last_persist_error?.code);
  expect((await browserRow(b.id)).persist_claim).toBeNull();
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);
});

dbTest('a stop that finds the claim held past its wait stops without saving, and says save_in_progress', async () => {
  const pid = await newProfile(org, 'held-claim');
  const b = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: pid })).body;
  await pg`UPDATE browsers SET persist_claim = 'someone-else', persist_claim_at = now() WHERE id = ${b.id}`;
  __persistTest.requestBudgetMs = 300;
  log.length = 0;
  const r = await call(org, 'POST', `/v1/browsers/${b.id}/pause`);
  expect(r.body).toMatchObject({ status: 'paused', last_persist_error: { code: 'save_in_progress' } });
  expect(ops(b.sandbox_id)).toEqual(['pause']);
  await pg`UPDATE browsers SET persist_claim = NULL, persist_claim_at = NULL WHERE id = ${b.id}`;
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);
});

dbTest('the seal is asked again right before the store: a browser marked during its capture does not save into an exportable profile', async () => {
  const open = await newProfile(org, 'recheck-open');
  const b = (await call(org, 'POST', '/v1/browsers', {})).body;
  duringCapture = async () => { await pg`UPDATE browsers SET sealed_at = now() WHERE id = ${b.id}`; };
  const r = await call(org, 'POST', `/v1/browsers/${b.id}/save-profile`, { profile_id: open });
  expect([r.status, r.body.code]).toEqual([409, 'profile_sealed']);
  expect(ops(b.sandbox_id)).toContain('capture');
  expect((await call(org, 'GET', `/v1/browsers/profiles/${open}`)).body).toMatchObject({ cookie_count: 0, saved_at: null });
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);
});

// ── the third review's case ─────────────────────────────────────────────────

dbTest('a sealed profile never loads into a browser whose sandbox the sandbox API already reached: a planted process would read it', async () => {
  const sealed = (await call(org, 'POST', '/v1/browsers/profiles', { name: 'touched-sealed', exportable: false })).body.id;
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${sealed}/state`, STATE)).status).toBe(200);
  // A restricted browser; then the caller reaches its guest through the sandbox API (the real route and gate).
  const b = (await call(org, 'POST', '/v1/browsers', { cdp_access: 'restricted' })).body;
  const sandboxApp = new Hono<any>();
  sandboxApp.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: 'key_touch', role: 'org', orgRole: 'owner', scopes: ['*'] }); await next(); });
  sandboxApp.route('/v1/sandboxes', sandboxesRoute);
  await sandboxApp.request(`/v1/sandboxes/${b.sandbox_id}/processes`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: ['sh', '-c', 'while :; do sleep 1; done'] }),
  });
  expect((await browserRow(b.id)).sandbox_touched_at).not.toBeNull();
  log.length = 0;
  const r = await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: sealed });
  expect([r.status, r.body.code]).toEqual([409, 'profile_sealed']);
  expect(r.body.error).toMatch(/sandbox API/);
  // Nothing of the profile reached it: not marked, not wiped, nothing loaded.
  expect((await browserRow(b.id)).sealed_at).toBeNull();
  expect(ops(b.sandbox_id).filter((o) => o !== 'probe')).toEqual([]);
  // An exportable profile still loads into it, and a fresh browser takes the sealed one.
  const open = await newProfile(org, 'touched-open');
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: open })).status).toBe(200);
  const fresh = (await call(org, 'POST', '/v1/browsers', { cdp_access: 'restricted' })).body;
  expect((await call(org, 'POST', `/v1/browsers/${fresh.id}/load-profile`, { profile_id: sealed })).status).toBe(200);
  expect((await browserRow(fresh.id)).sealed_at).not.toBeNull();
  // Marked, its sandbox now refuses the same call.
  const after = await sandboxApp.request(`/v1/sandboxes/${fresh.sandbox_id}/processes`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: ['true'] }),
  });
  expect([after.status, ((await after.json()) as any).code]).toEqual([403, 'profile_sealed']);
  for (const id of [b.id, fresh.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);
});

dbTest('a browser made before touches were recorded (no pristine_at) is refused a sealed load, even untouched', async () => {
  const sealed = (await call(org, 'POST', '/v1/browsers/profiles', { name: 'pre-pristine-sealed', exportable: false })).body.id;
  const b = (await call(org, 'POST', '/v1/browsers', { cdp_access: 'restricted' })).body;
  expect((await browserRow(b.id)).pristine_at).not.toBeNull();
  // As a row from before the release, or touched during the deploy's overlap, reads: no pristine_at, no touch.
  await pg`UPDATE browsers SET pristine_at = NULL WHERE id = ${b.id}`;
  expect((await browserRow(b.id)).sandbox_touched_at).toBeNull();
  log.length = 0;
  const r = await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: sealed });
  expect([r.status, r.body.code]).toEqual([409, 'profile_sealed']);
  expect(r.body.error).toMatch(/predates/);
  expect((await browserRow(b.id)).sealed_at).toBeNull();
  expect(ops(b.sandbox_id).filter((o) => o !== 'probe')).toEqual([]);
  // An exportable profile still loads into it.
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: await newProfile(org, 'pre-pristine-open') })).status).toBe(200);
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);
});

// ── a sealed profile runs only under restricted CDP ───────────────────────────────────────────────
// A full-CDP client reads every cookie (Storage.getCookies), so a sealed profile's state never goes into a
// browser whose CDP is not restricted: not at its create, not by load-profile, not by a save into it.

const sealedWithState = async (name: string) => {
  const id = (await call(org, 'POST', '/v1/browsers/profiles', { name, exportable: false })).body.id as string;
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${id}/state`, STATE)).status).toBe(200);
  return id;
};
const browsersOfOrg = async () => Number((await pg`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${org}`)[0].n);

dbTest('a create from a sealed profile is restricted when cdp_access is left out, and "full" is refused before anything is made', async () => {
  const sealed = await sealedWithState('sealed-create');
  const before = await browsersOfOrg();
  log.length = 0;
  for (const body of [{ profile_id: sealed, cdp_access: 'full' }, { profile_id: sealed, cdp_access: 'full', persist: true }]) {
    const r = await call(org, 'POST', '/v1/browsers', body);
    expect([r.status, r.body.code]).toEqual([400, 'sealed_profile_requires_restricted_cdp']);
    expect(r.body.error).toMatch(/restricted/);
  }
  // No browser row, no sandbox, no lease.
  expect(await browsersOfOrg()).toBe(before);
  expect(log.filter((l) => l.startsWith('create '))).toEqual([]);
  expect(await holderOf(sealed)).toBeNull();
  // Left out: restricted, as created and as read; held or not.
  for (const body of [{ profile_id: sealed }, { profile_id: sealed, persist: true }]) {
    const b = (await call(org, 'POST', '/v1/browsers', body)).body;
    expect(b.cdp_access).toBe('restricted');
    expect((await browserRow(b.id)).cdp_access).toBe('restricted');
    expect((await browserRow(b.id)).sealed_at).not.toBeNull();
    await call(org, 'DELETE', `/v1/browsers/${b.id}`);
  }
  // An exportable profile's create keeps its own default.
  const open = (await call(org, 'POST', '/v1/browsers', { profile_id: await newProfile(org, 'sealed-create-open') })).body;
  expect((await browserRow(open.id)).cdp_access).toBe('full');
  await call(org, 'DELETE', `/v1/browsers/${open.id}`);
});

dbTest('load-profile of a sealed profile into a full-CDP browser is refused, before the browser is marked, wiped or loaded', async () => {
  const sealed = await sealedWithState('sealed-load-full');
  for (const cdp of ['full', null]) {
    const b = (await call(org, 'POST', '/v1/browsers', {})).body;
    // null: a browser from before cdp_access was recorded is not restricted either.
    if (cdp === null) await pg`UPDATE browsers SET cdp_access = NULL WHERE id = ${b.id}`;
    log.length = 0;
    const r = await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: sealed });
    expect([r.status, r.body.code]).toEqual([409, 'sealed_profile_requires_restricted_cdp']);
    expect((await browserRow(b.id)).sealed_at).toBeNull();
    expect(ops(b.sandbox_id).filter((o) => o !== 'probe')).toEqual([]);
    await call(org, 'DELETE', `/v1/browsers/${b.id}`);
  }
});

dbTest('a full-CDP browser never saves into a sealed profile (state or full), and its persist save at a stop says why', async () => {
  const state = await sealedWithState('sealed-save-full');
  const full = (await call(org, 'POST', '/v1/browsers/profiles', { name: 'sealed-save-full-archive', format: 'full', exportable: false })).body.id;
  const b = (await call(org, 'POST', '/v1/browsers', {})).body;
  log.length = 0;
  for (const pid of [state, full]) {
    const r = await call(org, 'POST', `/v1/browsers/${b.id}/save-profile`, { profile_id: pid });
    expect([r.status, r.body.code]).toEqual([409, 'sealed_profile_requires_restricted_cdp']);
  }
  // Nothing was read out of it, and it is not marked.
  expect(ops(b.sandbox_id).filter((o) => o !== 'probe')).toEqual([]);
  expect((await browserRow(b.id)).sealed_at).toBeNull();
  expect((await call(org, 'GET', `/v1/browsers/profiles/${state}`)).body).toMatchObject({ cookie_count: 1 });
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);
  // A persist browser made from the sealed profile before this rule (full CDP): its stop saves nothing.
  const p = (await call(org, 'POST', '/v1/browsers', { profile_id: state, persist: true })).body;
  await pg`UPDATE browsers SET cdp_access = 'full' WHERE id = ${p.id}`;
  log.length = 0;
  const paused = await call(org, 'POST', `/v1/browsers/${p.id}/pause`);
  expect(paused.body).toMatchObject({ status: 'paused', last_persist_at: null, last_persist_error: { code: 'sealed_profile_requires_restricted_cdp' } });
  expect(ops(p.sandbox_id)).not.toContain('capture');
  await call(org, 'DELETE', `/v1/browsers/${p.id}`);
});

dbTest('a save into a sealed profile needs a browser the sandbox API never reached, as a sealed load does', async () => {
  const sealed = await sealedWithState('sealed-save-touched');
  const b = (await call(org, 'POST', '/v1/browsers', { cdp_access: 'restricted' })).body;
  const sandboxApp = new Hono<any>();
  sandboxApp.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: 'key_touch', role: 'org', orgRole: 'owner', scopes: ['*'] }); await next(); });
  sandboxApp.route('/v1/sandboxes', sandboxesRoute);
  // A background process the caller started while the browser was plain keeps running after a save would mark it.
  await sandboxApp.request(`/v1/sandboxes/${b.sandbox_id}/processes`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: ['sh', '-c', 'while :; do sleep 1; done'] }),
  });
  expect((await browserRow(b.id)).sandbox_touched_at).not.toBeNull();
  log.length = 0;
  const r = await call(org, 'POST', `/v1/browsers/${b.id}/save-profile`, { profile_id: sealed });
  expect([r.status, r.body.code]).toEqual([409, 'profile_sealed']);
  expect(r.body.error).toMatch(/sandbox API/);
  expect(ops(b.sandbox_id)).not.toContain('capture');
  expect((await browserRow(b.id)).sealed_at).toBeNull();
  // A browser from before touches were recorded cannot be vouched for either.
  const old = (await call(org, 'POST', '/v1/browsers', { cdp_access: 'restricted' })).body;
  await pg`UPDATE browsers SET pristine_at = NULL WHERE id = ${old.id}`;
  const o = await call(org, 'POST', `/v1/browsers/${old.id}/save-profile`, { profile_id: sealed });
  expect([o.status, o.body.code]).toEqual([409, 'profile_sealed']);
  expect(o.body.error).toMatch(/predates/);
  // An untouched restricted browser saves into it, and is marked.
  const fresh = (await call(org, 'POST', '/v1/browsers', { cdp_access: 'restricted' })).body;
  expect((await call(org, 'POST', `/v1/browsers/${fresh.id}/save-profile`, { profile_id: sealed })).status).toBe(200);
  expect((await browserRow(fresh.id)).sealed_at).not.toBeNull();
  for (const id of [b.id, old.id, fresh.id]) await call(org, 'DELETE', `/v1/browsers/${id}`);
});

// ── a full-CDP browser that holds sealed state gets no URL ──────────────────────────────────────

dbTest('a full-CDP browser that holds a sealed profile\'s state gets no CDP URL, live link or resume; a restricted one and an unsealed one do', async () => {
  const { createLiveUrl } = await import('../browsers/live');
  const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e: any) { return `${e.status} ${e.code}`; } };
  // Marked, with full CDP: made before a sealed profile's browsers were restricted, as a row reads.
  const marked = (await call(org, 'POST', '/v1/browsers', {})).body;
  await pg`UPDATE browsers SET sealed_at = now() WHERE id = ${marked.id}`;
  for (const rotate of [false, true]) {
    const r = await call(org, 'POST', `/v1/browsers/${marked.id}/cdp-url`, rotate ? { rotate: true } : {});
    expect([rotate, r.status, r.body.code]).toEqual([rotate, 409, 'sealed_profile_requires_restricted_cdp']);
  }
  expect(await code(createLiveUrl({ orgId: org, apiKeyId: null, role: 'org' } as any, marked.id, 'view', 300))).toBe('409 sealed_profile_requires_restricted_cdp');
  // Paused, it is not woken by a resume: refused before the sandbox is asked.
  expect((await call(org, 'POST', `/v1/browsers/${marked.id}/pause`)).body.status).toBe('paused');
  log.length = 0;
  const resumed = await call(org, 'POST', `/v1/browsers/${marked.id}/resume`);
  expect([resumed.status, resumed.body.code]).toEqual([409, 'sealed_profile_requires_restricted_cdp']);
  expect(ops(marked.sandbox_id)).not.toContain('resume');
  // Started from a profile sealed in another region, not yet marked: refused, and marked.
  const pid = await newProfile(org, 'sealed-elsewhere-url');
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${pid}/state`, STATE)).status).toBe(200);
  const later = (await call(org, 'POST', '/v1/browsers', { profile_id: pid })).body;
  expect((await call(org, 'POST', `/v1/browsers/${later.id}/cdp-url`, {})).status).toBe(200);
  await pg`UPDATE browser_profiles SET exportable = false WHERE id = ${pid}`;
  // The first ask's unsealed answer is kept for 5 s (sealedSandbox.ts UNSEALED_TTL_MS).
  await Bun.sleep(5_100);
  expect((await call(org, 'POST', `/v1/browsers/${later.id}/cdp-url`, {})).body.code).toBe('sealed_profile_requires_restricted_cdp');
  expect((await browserRow(later.id)).sealed_at).not.toBeNull();
  // A restricted browser that holds sealed state, and a plain one, get theirs.
  const restricted = (await call(org, 'POST', '/v1/browsers', { cdp_access: 'restricted' })).body;
  await pg`UPDATE browsers SET sealed_at = now() WHERE id = ${restricted.id}`;
  const plain = (await call(org, 'POST', '/v1/browsers', {})).body;
  for (const b of [restricted, plain]) {
    const r = await call(org, 'POST', `/v1/browsers/${b.id}/cdp-url`, {});
    expect([r.status, typeof r.body.cdp_url]).toEqual([200, 'string']);
  }
  for (const b of [marked, later, restricted, plain]) await call(org, 'DELETE', `/v1/browsers/${b.id}`);
}, 30_000);

dbTest('the operator\'s sweep cuts off every URL of a live full-CDP browser that holds sealed state, and restarts a running one\'s proxy; a dry run only counts', async () => {
  const { revokeSealedFullCdp } = await import('../browsers/service');
  const admin = { role: 'admin', orgId: org, apiKeyId: null } as any;
  const running = (await call(org, 'POST', '/v1/browsers', {})).body;
  const paused = (await call(org, 'POST', '/v1/browsers', {})).body;
  const restricted = (await call(org, 'POST', '/v1/browsers', { cdp_access: 'restricted' })).body;
  await pg`UPDATE browsers SET sealed_at = now() WHERE id IN ${pg([running.id, paused.id, restricted.id])}`;
  expect((await call(org, 'POST', `/v1/browsers/${paused.id}/pause`)).body.status).toBe('paused');
  log.length = 0;
  const dry = await revokeSealedFullCdp(admin);
  expect(dry).toMatchObject({ dry_run: true, revoked: 0, proxies_restarted: 0, failed: [] });
  expect(dry.found).toBeGreaterThanOrEqual(2);
  expect(log.filter((l) => l.startsWith('unexpose') || l.startsWith('sweep-restart'))).toEqual([]);
  const done = await revokeSealedFullCdp(admin, false);
  expect(done).toMatchObject({ dry_run: false, failed: [] });
  expect(done.revoked).toBe(done.found);
  expect(ops(running.sandbox_id)).toEqual(expect.arrayContaining(['unexpose', 'sweep-restart']));
  expect(ops(paused.sandbox_id)).toEqual(['unexpose']);
  expect(ops(restricted.sandbox_id)).toEqual([]);
  for (const b of [running, paused, restricted]) await call(org, 'DELETE', `/v1/browsers/${b.id}`);
});

dbTest('a full-CDP browser\'s URLs are cut off the moment it is found to hold sealed state: at the profile\'s seal, at a check that marks it, at a refused URL', async () => {
  const unexposed = (sid: string) => ops(sid).filter((o) => o === 'unexpose').length;
  // At the seal: this region's live browsers from the profile are marked; a full-CDP one is cut off.
  const pid = await newProfile(org, 'cut-at-seal');
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${pid}/state`, STATE)).status).toBe(200);
  const full = (await call(org, 'POST', '/v1/browsers', { profile_id: pid })).body;
  const restricted = (await call(org, 'POST', '/v1/browsers', { profile_id: pid, cdp_access: 'restricted' })).body;
  log.length = 0;
  expect((await call(org, 'PATCH', `/v1/browsers/profiles/${pid}`, { exportable: false })).status).toBe(200);
  expect([unexposed(full.sandbox_id), unexposed(restricted.sandbox_id)]).toEqual([1, 0]);

  // At a check that marks it: its profile sealed in another region (no mark here), then a downloads call.
  const elsewhere = await newProfile(org, 'cut-at-check');
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${elsewhere}/state`, STATE)).status).toBe(200);
  const b = (await call(org, 'POST', '/v1/browsers', { profile_id: elsewhere })).body;
  await pg`UPDATE browser_profiles SET exportable = false WHERE id = ${elsewhere}`;
  log.length = 0;
  await call(org, 'GET', `/v1/browsers/${b.id}/downloads`);
  expect((await browserRow(b.id)).sealed_at).not.toBeNull();
  expect(unexposed(b.sandbox_id)).toBe(1);

  // At a refused URL: a browser marked before this rule, whose URLs nothing cut yet.
  const marked = (await call(org, 'POST', '/v1/browsers', {})).body;
  await pg`UPDATE browsers SET sealed_at = now() WHERE id = ${marked.id}`;
  log.length = 0;
  expect((await call(org, 'POST', `/v1/browsers/${marked.id}/cdp-url`, {})).body.code).toBe('sealed_profile_requires_restricted_cdp');
  expect(unexposed(marked.sandbox_id)).toBe(1);
  for (const x of [full, restricted, b, marked]) await call(org, 'DELETE', `/v1/browsers/${x.id}`);
}, 30_000);

dbTest('a cdp-url that passed the seal check before the mark, and whose mint puts the cut port back, is refused and cut again', async () => {
  const { cutSealedFullCdp } = await import('../browsers/service');
  const b = (await call(org, 'POST', '/v1/browsers', {})).body;
  // While the request waits on its guest probe (after refuseSealedFullCdp passed), the browser is marked
  // and its URLs cut, as a profile's seal in this region does (the mark commits first).
  duringProbe = async (sid) => {
    await pg`UPDATE browsers SET sealed_at = now() WHERE id = ${b.id}`;
    await cutSealedFullCdp(org, sid);
  };
  log.length = 0;
  const r = await call(org, 'POST', `/v1/browsers/${b.id}/cdp-url`, {});
  expect([r.status, r.body.code, r.body.cdp_url]).toEqual([409, 'sealed_profile_requires_restricted_cdp', undefined]);
  // The mint put the port back (expose), the re-read found the mark, and the port was taken away again.
  const seq = ops(b.sandbox_id).filter((o) => o === 'expose' || o === 'unexpose');
  expect(seq).toEqual(['unexpose', 'expose', 'unexpose']);
  expect((await pg`SELECT exposed_ports FROM sandboxes WHERE id = ${b.sandbox_id}`)[0].exposed_ports).toEqual([]);
  duringProbe = null;
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);
});

dbTest('the cut restarts a running browser\'s CDP proxy (its connections through any process drop) and ends its active hand-off as failed', async () => {
  const { cutSealedFullCdp } = await import('../browsers/service');
  const { insertHandoff, readHandoff } = await import('../browsers/live');
  const running = (await call(org, 'POST', '/v1/browsers', {})).body;
  const paused = (await call(org, 'POST', '/v1/browsers', {})).body;
  expect((await call(org, 'POST', `/v1/browsers/${paused.id}/pause`)).body.status).toBe('paused');
  const now = Date.now();
  expect(await insertHandoff({
    id: `hnd_${running.id.slice(4)}`, browser_id: running.id, org_id: org, sandbox_id: running.sandbox_id, status: 'active', block: 'input',
    instructions: null, link_id: 'lvl_cut', started_at: new Date(now).toISOString(), expires_at: new Date(now + 600_000).toISOString(), ended_at: null, note: null,
  })).toBe(true);
  log.length = 0;
  for (const b of [running, paused]) await cutSealedFullCdp(org, b.sandbox_id);
  expect(ops(running.sandbox_id)).toEqual(['unexpose', 'sweep-restart']);
  expect(ops(paused.sandbox_id)).toEqual(['unexpose']);
  const h = await readHandoff(running.sandbox_id, running.id);
  expect([h?.status, h?.note]).toEqual(['failed', expect.stringContaining('sealed profile')]);
  for (const b of [running, paused]) await call(org, 'DELETE', `/v1/browsers/${b.id}`);
});

// ── extensions and sealed profiles: the create-time rule, kept for every later way in ──────────────

/** An extension of the org's, as the store holds it: `permissions` decide what a sealed browser takes. */
const extensionRow = async (orgId: string, permissions: string[]) => {
  const id = `bex_test_${Math.random().toString(36).slice(2, 12)}`;
  await pg`INSERT INTO browser_extensions (id, org_id, name, version, chrome_id, permissions, host_permissions, content_script_worlds, bundle, size_bytes, unpacked_bytes, files, sha256)
           VALUES (${id}, ${orgId}, ${'ext-' + id}, '1.0.0', ${'c'.repeat(32)}, ${pg.json(permissions)}, ${pg.json([])}, ${pg.json(['MAIN'])}, ${Buffer.from('zip')}, 3, 3, 1, ${'0'.repeat(64)})`;
  return id;
};
const attach = (id: string) => [{ id, name: 'ext-' + id, version: '1.0.0', chrome_id: 'c'.repeat(32) }];

dbTest('a sealed profile loads, saves and persists only into a browser whose extensions a sealed browser allows', async () => {
  const bad = await extensionRow(org, ['storage', 'cookies']);
  const good = await extensionRow(org, ['storage']);
  const sealed = (await call(org, 'POST', '/v1/browsers/profiles', { name: 'ext-sealed', exportable: false })).body.id;
  expect((await call(org, 'PUT', `/v1/browsers/profiles/${sealed}/state`, STATE)).status).toBe(200);
  const open = await newProfile(org, 'ext-open');
  // A create that names the extension is refused at the route, with the profile's lease untouched.
  const refused = await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: sealed, extensions: [bad] });
  expect([refused.status, refused.body.code]).toEqual([400, 'extension_not_allowed']);
  expect(await holderOf(sealed)).toBeNull();

  // A browser that carries it (a row, as a create would have recorded it) is refused every later way in.
  const b = (await call(org, 'POST', '/v1/browsers', { cdp_access: 'restricted' })).body;
  await pg`UPDATE browsers SET extensions = ${pg.json(attach(bad))} WHERE id = ${b.id}`;
  log.length = 0;
  const load = await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: sealed });
  expect([load.status, load.body.code]).toEqual([409, 'extension_not_allowed']);
  expect(load.body.error).toContain(bad);
  expect((await browserRow(b.id)).sealed_at).toBeNull();
  expect(ops(b.sandbox_id).filter((o) => o !== 'probe')).toEqual([]);
  const save = await call(org, 'POST', `/v1/browsers/${b.id}/save-profile`, { profile_id: sealed });
  expect([save.status, save.body.code]).toEqual([409, 'extension_not_allowed']);
  expect(ops(b.sandbox_id).filter((o) => o !== 'probe')).toEqual([]);
  // An exportable profile is not the rule's business.
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: open })).status).toBe(200);
  // With an extension the rule allows, or none, the same load goes in.
  await pg`UPDATE browsers SET extensions = ${pg.json(attach(good))} WHERE id = ${b.id}`;
  expect((await call(org, 'POST', `/v1/browsers/${b.id}/load-profile`, { profile_id: sealed })).status).toBe(200);
  await call(org, 'DELETE', `/v1/browsers/${b.id}`);

  // A persist browser that carries it saves nothing into the sealed profile at its stop, and says why.
  const p = (await call(org, 'POST', '/v1/browsers', { persist: true, profile_id: sealed })).body;
  await pg`UPDATE browsers SET extensions = ${pg.json(attach(bad))} WHERE id = ${p.id}`;
  log.length = 0;
  const paused = await call(org, 'POST', `/v1/browsers/${p.id}/pause`);
  expect(paused.body).toMatchObject({ status: 'paused', last_persist_at: null, last_persist_error: { code: 'extension_not_allowed' } });
  expect(ops(p.sandbox_id)).not.toContain('capture');
  await call(org, 'DELETE', `/v1/browsers/${p.id}`);
});
