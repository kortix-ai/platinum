// /v1/browsers for a platform customer that runs all of its own users under one
// organization, against real Postgres: sealed (non-exportable) profiles and owner
// tags (metadata) with the metadata[key]=value list filters.
//
// A sealed profile refuses its state to every key, an admin key included, and
// says why in the audit log; it still loads into a create and takes a save; it
// can never be made exportable again, not even by a direct UPDATE (the trigger
// in migration 0218). Metadata is checked, stored and returned on browsers and
// profiles, and the lists return only the rows whose tags hold every pair,
// page by page.
//
// The sandbox layer is faked at its one entry point (internalRequest) and the
// guest at execInvm, as in browsers.int.test.ts; the tables, the routes, the
// encryption and the audit writer are real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from '../browsers/image';

// Profiles are encrypted under secrets.ts's key.
process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
const calls: { method: string; path: string }[] = [];
const guestCalls: { op: string; sandboxId: string; body?: string }[] = [];
// What the capture script reads from the guest's Chromium.
let guestState: unknown = { cookies: [], origins: [] };
let templateId = '';

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ method, path });
    if (method === 'POST' && path === '/') {
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'POST' && (path.endsWith('/pause') || path.endsWith('/resume'))) {
      const stop = path.endsWith('/pause');
      await pg`UPDATE sandboxes SET state = ${stop ? 'stopped' : 'running'} WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: { state: stop ? 'stopped' : 'running' } };
    }
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  execInvm: async (sandboxId: string, cmd: string[]) => {
    if (cmd[0] === 'node' && cmd[3] === 'capture') {
      guestCalls.push({ op: 'capture', sandboxId });
      return { ok: true, exit_code: 0, stdout: JSON.stringify({ ok: true, state: guestState }) + '\n' };
    }
    if (cmd[0] === 'node' && cmd[3] === 'load') {
      guestCalls.push({ op: 'load', sandboxId });
      return { ok: true, exit_code: 0, stdout: '{"ok":true,"cookies":2,"origins":1}\n' };
    }
    // Every other exec is the CDP probe (or a restored guest's listening check): Chromium answers.
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  // A profile's state on its way to the load; a restricted browser's CDP filter is written too, and not counted.
  writeFile: async (sandboxId: string, path: string, body: Uint8Array) => {
    if (path.startsWith('/tmp/pt-profile-')) guestCalls.push({ op: 'write', sandboxId, body: new TextDecoder().decode(body) });
  },
  deletePath: async () => ({ ok: true }),
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  const none = (c: any) => c.json({ error: 'no builds here' }, 500);
  return { templatesRoute: new H().post('/from-image', none).post('/from-spec', none) };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { K, loadConfig, setConfig } = await import('../config');
const { flushAudit } = await import('../audit');

type As = { scopes?: string[]; role?: string };
function appAs(orgId: string, as: As = {}) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: as.role ?? 'org', ...(as.scopes ? { scopes: as.scopes } : {}) }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  return app;
}
const call = async (orgId: string, method: string, path: string, body?: unknown, as: As = {}) => {
  const res = await appAs(orgId, as).request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};
const setFlag = async (on: boolean) => { await setConfig(K.BROWSERS_ENABLED, on, 'browsers.tenancy.int.test'); await loadConfig(); };

// What Playwright's storageState() writes; every value that must never leave carries "secret-".
const PW_STATE = {
  cookies: [
    { name: 'sid', value: 'secret-session-value', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
    { name: 'pref', value: 'secret-pref', domain: '.example.com', path: '/', expires: 1893456000, httpOnly: false, secure: false, sameSite: 'Strict' },
  ],
  origins: [{ origin: 'https://app.example.com', localStorage: [{ name: 'token', value: 'secret-ls-value' }] }],
};

let orgA = '';
let orgB = '';
beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setFlag(true);
});
afterAll(async () => {
  if (!DB_READY) return;
  await setFlag(false);
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

const newProfile = async (name: string, extra: Record<string, unknown> = {}) => {
  const made = await call(orgA, 'POST', '/v1/browsers/profiles', { name, ...extra });
  expect(made.status).toBe(201);
  return made.body;
};

// ── sealed profiles ─────────────────────────────────────────────────────────

// Every kind of key that may otherwise read a profile's state: an operator's admin token (from
// another org: it reads every org's rows), a full key, a browsers:write key, and a * key.
const DOWNLOADERS: [string, string, As][] = [
  ['admin (cross-org)', 'B', { role: 'admin' }],
  ['full key', 'A', {}],
  ['browsers:write', 'A', { scopes: ['browsers:write'] }],
  ['*', 'A', { scopes: ['*'] }],
];

dbTest('a sealed profile refuses its state to every key, an admin key included, and the audit log says why', async () => {
  const pid = (await newProfile('sealed-keys')).id;
  expect((await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, PW_STATE)).status).toBe(200);
  // Each kind of key reads an exportable profile's state.
  for (const [, org, as] of DOWNLOADERS) {
    expect((await call(org === 'A' ? orgA : orgB, 'GET', `/v1/browsers/profiles/${pid}/state`, undefined, as)).body).toEqual(PW_STATE);
  }

  // Sealed at the row, as `exportable: false` at create or PATCH writes it.
  await pg`UPDATE browser_profiles SET exportable = false WHERE id = ${pid}`;
  const answers = [];
  for (const [who, org, as] of DOWNLOADERS) {
    const r = await call(org === 'A' ? orgA : orgB, 'GET', `/v1/browsers/profiles/${pid}/state`, undefined, as);
    answers.push({ who, status: r.status, code: r.body.code, leaked: r.status === 200 || JSON.stringify(r.body).includes('secret-') });
  }
  // The download paths that hand out a sealed profile's state: none.
  expect(answers.filter((a) => a.leaked).map((a) => a.who)).toEqual([]);
  for (const a of answers) expect(a).toMatchObject({ status: 403, code: 'profile_sealed' });

  // Every refusal is recorded, with its code.
  await flushAudit();
  const rows = await pg`SELECT status, metadata FROM audit_events
                         WHERE action = 'browser.profile_download' AND resource_id = ${pid} AND status = 'error'`;
  expect(rows.map((r: any) => r.metadata.code)).toEqual(DOWNLOADERS.map(() => 'profile_sealed'));
  // A browsers:read key is still refused on scope first.
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`, undefined, { scopes: ['browsers:read'] })).body.code).toBe('forbidden');
}, 20_000);

dbTest('a profile created sealed reads exportable: false, takes uploads, and is invisible to another org', async () => {
  const p = await newProfile('sealed-at-create', { exportable: false });
  expect(p).toMatchObject({ exportable: false, metadata: {} });
  const put = await call(orgA, 'PUT', `/v1/browsers/profiles/${p.id}/state`, PW_STATE);
  expect(put.status).toBe(200);
  expect(put.body).toMatchObject({ cookie_count: 2, exportable: false });
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${p.id}`)).body.exportable).toBe(false);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${p.id}/state`)).status).toBe(403);
  // Another org gets the same 404 as for a profile that does not exist.
  expect((await call(orgB, 'GET', `/v1/browsers/profiles/${p.id}/state`)).status).toBe(404);
  expect((await call(orgB, 'PATCH', `/v1/browsers/profiles/${p.id}`, { exportable: false })).status).toBe(404);
  // An exportable profile stays exportable by default.
  expect((await newProfile('exportable-default')).exportable).toBe(true);
  for (const exportable of ['no', 0, null]) {
    expect((await call(orgA, 'POST', '/v1/browsers/profiles', { name: `bad-${String(exportable)}`, exportable })).status).toBe(400);
  }
});

dbTest('a sealed profile still loads into a create and takes save-profile', async () => {
  const pid = (await newProfile('sealed-roundtrip', { exportable: false })).id;
  expect((await call(orgA, 'PUT', `/v1/browsers/profiles/${pid}/state`, PW_STATE)).status).toBe(200);

  guestCalls.length = 0;
  const started = await call(orgA, 'POST', '/v1/browsers', { name: 'from-sealed', profile_id: pid });
  expect(started.status).toBe(201);
  expect(started.body.status).toBe('running');
  const write = guestCalls.find((g) => g.op === 'write')!;
  expect(write.sandboxId).toBe(started.body.sandbox_id);
  expect(JSON.parse(write.body!)).toEqual(PW_STATE);
  expect(guestCalls.some((g) => g.op === 'load' && g.sandboxId === started.body.sandbox_id)).toBe(true);

  guestState = { ...PW_STATE, cookies: [...PW_STATE.cookies, { name: 'new', value: 'secret-new', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }] };
  const saved = await call(orgA, 'POST', `/v1/browsers/${started.body.id}/save-profile`, { profile_id: pid });
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ id: pid, cookie_count: 3, exportable: false });
  expect(JSON.stringify(saved.body)).not.toContain('secret-');
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`)).body.code).toBe('profile_sealed');

  // The saved state is what the next browser gets.
  guestCalls.length = 0;
  const next = await call(orgA, 'POST', '/v1/browsers', { profile_id: pid });
  expect(next.status).toBe(201);
  expect(JSON.parse(guestCalls.find((g) => g.op === 'write')!.body!).cookies).toHaveLength(3);
  for (const b of [started, next]) await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`);
}, 30_000);

dbTest('a browser created from a sealed profile never saves into an exportable one: no copy of the state to download', async () => {
  const sealed = (await newProfile('taint-sealed', { exportable: false })).id;
  expect((await call(orgA, 'PUT', `/v1/browsers/profiles/${sealed}/state`, PW_STATE)).status).toBe(200);
  const open = (await newProfile('taint-open')).id;
  const b = await call(orgA, 'POST', '/v1/browsers', { name: 'tainted', profile_id: sealed });
  expect(b.status).toBe(201);
  expect((await pg`SELECT sealed_at FROM browsers WHERE id = ${b.body.id}`)[0].sealed_at).not.toBeNull();

  // The repro: save the sealed profile's browser into an exportable profile, then download that.
  guestState = PW_STATE;
  guestCalls.length = 0;
  for (const as of [{}, { role: 'admin' }, { scopes: ['browsers:write'] }] as As[]) {
    const r = await call(orgA, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: open }, as);
    expect([r.status, r.body.code]).toEqual([409, 'profile_sealed']);
  }
  // Refused before the browser was touched; the exportable profile holds nothing.
  expect(guestCalls.filter((g) => g.op === 'capture')).toEqual([]);
  const down = await call(orgA, 'GET', `/v1/browsers/profiles/${open}/state`);
  expect(down.body).toEqual({ cookies: [], origins: [] });
  expect(JSON.stringify(down.body)).not.toContain('secret-');
  await flushAudit();
  const refusals = await pg`SELECT status, metadata FROM audit_events WHERE action = 'browser.save_profile' AND resource_id = ${open}`;
  expect(refusals.length).toBe(3);
  for (const r of refusals) expect(r).toMatchObject({ status: 'error', metadata: { browser_id: b.body.id, code: 'profile_sealed' } });

  // Back into a sealed profile it still saves, and an untainted browser still saves into an exportable one.
  expect((await call(orgA, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: sealed })).status).toBe(200);
  const plain = await call(orgA, 'POST', '/v1/browsers', { name: 'untainted', profile_id: open });
  expect((await pg`SELECT sealed_at FROM browsers WHERE id = ${plain.body.id}`)[0].sealed_at).toBeNull();
  const ok = await call(orgA, 'POST', `/v1/browsers/${plain.body.id}/save-profile`, { profile_id: open });
  expect([ok.status, ok.body.cookie_count]).toEqual([200, 2]);
  // Deleting the sealed profile does not unmark the browser: the mark is on the browser, not looked up.
  expect((await call(orgA, 'DELETE', `/v1/browsers/profiles/${sealed}`)).status).toBe(200);
  expect((await call(orgA, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: open })).body.code).toBe('profile_sealed');
  for (const x of [b, plain]) await call(orgA, 'DELETE', `/v1/browsers/${x.body.id}`);
}, 30_000);

dbTest('a browser comes to hold sealed state later, and is marked: its profile sealed after it started, or a save into a sealed profile', async () => {
  const open = (await newProfile('later-open')).id;
  const target = (await newProfile('later-target')).id;
  // (a) Started from an exportable profile, which is then sealed: marked at the seal.
  expect((await call(orgA, 'PUT', `/v1/browsers/profiles/${open}/state`, PW_STATE)).status).toBe(200);
  const a = await call(orgA, 'POST', '/v1/browsers', { name: 'later-a', profile_id: open });
  expect((await pg`SELECT sealed_at FROM browsers WHERE id = ${a.body.id}`)[0].sealed_at).toBeNull();
  expect((await call(orgA, 'PATCH', `/v1/browsers/profiles/${open}`, { exportable: false })).status).toBe(200);
  expect((await pg`SELECT sealed_at FROM browsers WHERE id = ${a.body.id}`)[0].sealed_at).not.toBeNull();
  guestState = PW_STATE;
  expect((await call(orgA, 'POST', `/v1/browsers/${a.body.id}/save-profile`, { profile_id: target })).body.code).toBe('profile_sealed');
  // A seal that reached this region's browsers only through the profile (another region sealed it): the
  // save itself finds it, marks the browser, and refuses.
  const a2 = await call(orgA, 'POST', '/v1/browsers', { name: 'later-a2', profile_id: target });
  const other = (await newProfile('later-other')).id;
  await pg`UPDATE browser_profiles SET exportable = false WHERE id = ${target}`;
  expect((await call(orgA, 'POST', `/v1/browsers/${a2.body.id}/save-profile`, { profile_id: other })).body.code).toBe('profile_sealed');
  expect((await pg`SELECT sealed_at FROM browsers WHERE id = ${a2.body.id}`)[0].sealed_at).not.toBeNull();

  // (b) A browser with no profile signs in, then saves into a sealed profile: marked from then on. Restricted:
  // only such a browser saves into a sealed profile.
  const sealed = (await newProfile('later-sealed', { exportable: false })).id;
  const b = await call(orgA, 'POST', '/v1/browsers', { name: 'later-b', cdp_access: 'restricted' });
  expect((await call(orgA, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: other })).status).toBe(200);
  expect((await call(orgA, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: sealed })).status).toBe(200);
  expect((await pg`SELECT sealed_at FROM browsers WHERE id = ${b.body.id}`)[0].sealed_at).not.toBeNull();
  expect((await call(orgA, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: other })).body.code).toBe('profile_sealed');
  // Another org's caller cannot mark a browser it does not own by naming it.
  const theirs = (await call(orgB, 'POST', '/v1/browsers/profiles', { name: 'later-theirs', exportable: false })).body.id;
  const c = await call(orgA, 'POST', '/v1/browsers', { name: 'later-c' });
  expect((await call(orgB, 'POST', `/v1/browsers/${c.body.id}/save-profile`, { profile_id: theirs })).status).toBe(404);
  expect((await pg`SELECT sealed_at FROM browsers WHERE id = ${c.body.id}`)[0].sealed_at).toBeNull();
  for (const x of [a, a2, b, c]) await call(orgA, 'DELETE', `/v1/browsers/${x.body.id}`);
}, 30_000);

dbTest('a sealed browser still works through /v1/browsers: create, CDP URL, save into its sealed profile, pause and resume', async () => {
  const sealed = (await newProfile('works-sealed', { exportable: false })).id;
  expect((await call(orgA, 'PUT', `/v1/browsers/profiles/${sealed}/state`, PW_STATE)).status).toBe(200);
  const b = await call(orgA, 'POST', '/v1/browsers', { name: 'works', profile_id: sealed });
  expect([b.status, b.body.status]).toEqual([201, 'running']);
  expect(b.body.cdp_url).toMatch(/^wss?:/);
  const url = await call(orgA, 'POST', `/v1/browsers/${b.body.id}/cdp-url`, {});
  expect([url.status, typeof url.body.cdp_url]).toEqual([200, 'string']);
  guestState = PW_STATE;
  expect((await call(orgA, 'POST', `/v1/browsers/${b.body.id}/save-profile`, { profile_id: sealed })).status).toBe(200);
  expect((await call(orgA, 'POST', `/v1/browsers/${b.body.id}/pause`)).body.status).toBe('paused');
  expect((await call(orgA, 'POST', `/v1/browsers/${b.body.id}/resume`)).status).toBe(200);
  expect((await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`)).status).toBe(200);
}, 30_000);

dbTest('a sealed profile can never be unsealed, by the API or by a direct UPDATE; its owner can still delete it', async () => {
  const pid = (await newProfile('seal-later')).id;
  // true on an exportable profile changes nothing.
  expect((await call(orgA, 'PATCH', `/v1/browsers/profiles/${pid}`, { exportable: true })).body.exportable).toBe(true);
  const sealed = await call(orgA, 'PATCH', `/v1/browsers/profiles/${pid}`, { exportable: false });
  expect(sealed.status).toBe(200);
  expect(sealed.body.exportable).toBe(false);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}/state`)).body.code).toBe('profile_sealed');

  // Unsealing is refused for every key, an admin key included.
  for (const [, org, as] of DOWNLOADERS) {
    const r = await call(org === 'A' ? orgA : orgB, 'PATCH', `/v1/browsers/profiles/${pid}`, { exportable: true }, as);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('profile_sealed');
  }
  // Metadata alongside an unseal is refused whole.
  expect((await call(orgA, 'PATCH', `/v1/browsers/profiles/${pid}`, { exportable: true, metadata: { owner: 'x' } })).status).toBe(409);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`)).body).toMatchObject({ exportable: false, metadata: {} });
  // Sealing again is a no-op, not an error.
  expect((await call(orgA, 'PATCH', `/v1/browsers/profiles/${pid}`, { exportable: false })).status).toBe(200);

  // Below the API: the column's trigger refuses the write.
  let err: any = null;
  try { await pg`UPDATE browser_profiles SET exportable = true WHERE id = ${pid}`; } catch (e) { err = e; }
  expect(err?.code).toBe('23514');
  expect(String(err?.message)).toContain('is sealed');
  const [row] = await pg`SELECT exportable FROM browser_profiles WHERE id = ${pid}`;
  expect(row.exportable).toBe(false);

  // An empty PATCH says what it wants.
  expect((await call(orgA, 'PATCH', `/v1/browsers/profiles/${pid}`, {})).status).toBe(400);

  await flushAudit();
  const audits = await pg`SELECT status, metadata FROM audit_events WHERE action = 'browser.profile_update' AND resource_id = ${pid} ORDER BY created_at, id`;
  expect(audits.some((a: any) => a.status === 'ok' && a.metadata.exportable === false)).toBe(true);
  expect(audits.filter((a: any) => a.status === 'error' && a.metadata.code === 'profile_sealed').length).toBeGreaterThanOrEqual(DOWNLOADERS.length);

  expect((await call(orgA, 'DELETE', `/v1/browsers/profiles/${pid}`)).status).toBe(200);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${pid}`)).status).toBe(404);
}, 20_000);

// ── metadata ────────────────────────────────────────────────────────────────

const BAD_METADATA: [string, unknown][] = [
  ['not an object', 'owner=u1'],
  ['a number value', { owner: 1 }],
  ['an empty value', { owner: '' }],
  ['a key with a space', { 'my key': 'v' }],
  ['a key with a bracket', { 'a]b': 'v' }],
  ['a 65-character key', { ['k'.repeat(65)]: 'v' }],
  ['a 513-character value', { owner: 'v'.repeat(513) }],
  ['51 keys', Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 'v']))],
  ['over 16 KiB in all', Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'.repeat(500)]))],
];

dbTest('metadata is checked before anything is made, then stored and returned on browsers and profiles', async () => {
  calls.length = 0;
  for (const [why, metadata] of BAD_METADATA) {
    const b = await call(orgA, 'POST', '/v1/browsers', { metadata });
    expect([why, b.status, b.body.code]).toEqual([why, 400, 'bad_request']);
    const p = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `bad-md-${why}`.slice(0, 64), metadata });
    expect([why, p.status]).toEqual([why, 400]);
  }
  // No sandbox was asked for, and no profile was made.
  expect(calls).toEqual([]);
  expect((await pg`SELECT count(*)::int AS n FROM browser_profiles WHERE org_id = ${orgA} AND name LIKE 'bad-md-%'`)[0].n).toBe(0);

  const tags = { owner: 'user_123', 'kortix.project': 'p-9', 'team:x': 'a b=c&d' };
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'tagged', metadata: tags });
  expect(made.status).toBe(201);
  expect(made.body.metadata).toEqual(tags);
  expect((await call(orgA, 'GET', `/v1/browsers/${made.body.id}`)).body.metadata).toEqual(tags);
  const [brow] = await pg`SELECT metadata FROM browsers WHERE id = ${made.body.id}`;
  expect(brow.metadata).toEqual(tags);
  // Exactly 50 keys and 16 KiB fit.
  const fifty = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, 'v'.repeat(300)]));
  const big = await newProfile('fifty-keys', { metadata: fifty });
  expect(big.metadata).toEqual(fifty);

  const untagged = await call(orgA, 'POST', '/v1/browsers', { name: 'untagged' });
  expect(untagged.body.metadata).toEqual({});
  const p = await newProfile('tagged-profile', { metadata: { owner: 'user_123' } });
  expect(p.metadata).toEqual({ owner: 'user_123' });
  // PATCH replaces the metadata whole, and checks it the same way.
  const replaced = await call(orgA, 'PATCH', `/v1/browsers/profiles/${p.id}`, { metadata: { owner: 'user_456' } });
  expect(replaced.body).toMatchObject({ metadata: { owner: 'user_456' }, exportable: true });
  for (const [why, metadata] of BAD_METADATA) {
    expect([why, (await call(orgA, 'PATCH', `/v1/browsers/profiles/${p.id}`, { metadata })).status]).toEqual([why, 400]);
  }
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${p.id}`)).body.metadata).toEqual({ owner: 'user_456' });
  for (const b of [made, untagged]) await call(orgA, 'DELETE', `/v1/browsers/${b.body.id}`);
}, 30_000);

dbTest('metadata[key]=value lists only the rows that carry every pair, page by page, and only in the caller\'s org', async () => {
  const tag = `t${Date.now()}`;
  const mk = async (metadata?: Record<string, string>) => {
    const r = await call(orgA, 'POST', '/v1/browsers', metadata ? { metadata } : {});
    expect(r.status).toBe(201);
    return r.body.id as string;
  };
  const u1 = [await mk({ run: tag, owner: 'u1' }), await mk({ run: tag, owner: 'u1', team: 'a' }), await mk({ run: tag, owner: 'u1' })];
  const u2 = [await mk({ run: tag, owner: 'u2' }), await mk({ run: tag, owner: 'u2', team: 'a' })];
  await mk();
  // A deleted browser drops out of the filtered list too.
  const gone = await mk({ run: tag, owner: 'u1' });
  expect((await call(orgA, 'DELETE', `/v1/browsers/${gone}`)).status).toBe(200);

  const list = async (qs: string, org = orgA) => call(org, 'GET', `/v1/browsers?${qs}`);
  const all = await list(`metadata[run]=${tag}&metadata[owner]=u1`);
  expect(all.status).toBe(200);
  expect(all.body.total).toBe(3);
  expect(all.body.rows.map((r: any) => r.id).sort()).toEqual([...u1].sort());
  for (const r of all.body.rows) expect(r.metadata).toMatchObject({ owner: 'u1', run: tag });

  // Paging: total and has_more count the filtered rows only.
  const p1 = await list(`metadata[run]=${tag}&metadata[owner]=u1&limit=2`);
  const p2 = await list(`metadata[run]=${tag}&metadata[owner]=u1&limit=2&offset=2`);
  expect([p1.body.rows.length, p1.body.total, p1.body.has_more]).toEqual([2, 3, true]);
  expect([p2.body.rows.length, p2.body.total, p2.body.has_more]).toEqual([1, 3, false]);
  expect([...p1.body.rows, ...p2.body.rows].map((r: any) => r.id).sort()).toEqual([...u1].sort());

  // AND across keys; exact values only.
  expect((await list(`metadata[run]=${tag}&metadata[team]=a`)).body.rows.map((r: any) => r.id).sort()).toEqual([u1[1], u2[1]].sort());
  expect((await list(`metadata[run]=${tag}&metadata[owner]=u1&metadata[team]=a`)).body.rows.map((r: any) => r.id)).toEqual([u1[1]]);
  expect((await list(`metadata[run]=${tag}&metadata[owner]=U1`)).body.total).toBe(0);
  expect((await list(`metadata[run]=${tag}&metadata[owner]=u`)).body.total).toBe(0);
  // Percent-encoded brackets, as SDKs send them.
  expect((await list(`metadata%5Brun%5D=${tag}&metadata%5Bowner%5D=u2`)).body.rows.map((r: any) => r.id).sort()).toEqual([...u2].sort());
  // Another org with the same tags sees nothing.
  expect((await list(`metadata[run]=${tag}`, orgB)).body.total).toBe(0);
  // No filter: every browser, untagged ones included.
  expect((await list('limit=200')).body.total).toBeGreaterThanOrEqual(6);

  // A filter that cannot be honoured is refused, never ignored.
  for (const qs of ['metadata=u1', 'metadata[]=u1', 'metadata[a b]=u1', 'metadata[owner]=', `metadata[owner]=${'v'.repeat(513)}`,
    'metadata[owner]=u1&metadata[owner]=u2', 'metadata[a]=1&metadata[b]=1&metadata[c]=1&metadata[d]=1&metadata[e]=1&metadata[f]=1']) {
    const r = await list(qs);
    expect([qs, r.status, r.body.code]).toEqual([qs, 400, 'bad_request']);
  }
  for (const id of [...u1, ...u2]) await call(orgA, 'DELETE', `/v1/browsers/${id}`);
}, 60_000);

dbTest('profiles: metadata[key]=value lists only matching profiles, page by page', async () => {
  const tag = `t${Date.now()}`;
  const a = [await newProfile(`${tag}-a1`, { metadata: { run: tag, owner: 'u1' } }), await newProfile(`${tag}-a2`, { metadata: { run: tag, owner: 'u1' }, exportable: false })];
  const b = await newProfile(`${tag}-b1`, { metadata: { run: tag, owner: 'u2' } });
  await newProfile(`${tag}-none`);
  const list = async (qs: string, org = orgA) => call(org, 'GET', `/v1/browsers/profiles?${qs}`);

  const mine = await list(`metadata[run]=${tag}&metadata[owner]=u1`);
  expect(mine.body.total).toBe(2);
  expect(mine.body.rows.map((r: any) => r.id).sort()).toEqual(a.map((p) => p.id).sort());
  const p1 = await list(`metadata[run]=${tag}&metadata[owner]=u1&limit=1`);
  const p2 = await list(`metadata[run]=${tag}&metadata[owner]=u1&limit=1&offset=1`);
  expect([p1.body.rows.length, p1.body.has_more, p2.body.rows.length, p2.body.has_more]).toEqual([1, true, 1, false]);
  expect([p1.body.rows[0].id, p2.body.rows[0].id].sort()).toEqual(a.map((p) => p.id).sort());
  expect((await list(`metadata[run]=${tag}&metadata[owner]=u2`)).body.rows.map((r: any) => r.id)).toEqual([b.id]);
  expect((await list(`metadata[run]=${tag}`, orgB)).body.total).toBe(0);
  // A browsers:read key may list and filter.
  expect((await call(orgA, 'GET', `/v1/browsers/profiles?metadata[run]=${tag}`, undefined, { scopes: ['browsers:read'] })).body.total).toBe(3);
  expect((await list('metadata=u1')).status).toBe(400);
  // Replacing the tags moves a profile between the filtered lists.
  await call(orgA, 'PATCH', `/v1/browsers/profiles/${b.id}`, { metadata: { run: tag, owner: 'u1' } });
  expect((await list(`metadata[run]=${tag}&metadata[owner]=u1`)).body.total).toBe(3);
});
