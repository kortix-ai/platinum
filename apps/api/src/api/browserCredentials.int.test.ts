// Browser credentials against real Postgres: the /v1/browsers/credentials store (no response, audit
// row or error ever carries a username, a password or a TOTP secret; the row holds them only
// sealed, and a database write to its origins leaves them unreadable), a browser created with
// credentials (restricted CDP, or refused), attach and detach, and POST /v1/browsers/:id/login:
// who may log in with what, the payload the guest step gets (a root-only file, codes but never
// the TOTP secret, nothing in argv), one audit row per use, the pace, and the stop after refusals.
// The sandbox layer is faked at internalRequest, the guest at execInvm and writeFile, as in
// browserSigningKeys.int.test.ts; the store, the seal and the routes are real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE, HEADFUL_TEMPLATE, LAUNCH_DIR } from '../browsers/image';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
const calls: { orgId: string; method: string; path: string; body?: any }[] = [];
const guestWrites: { sandboxId: string; path: string; body: string; mode: number }[] = [];
const execs: { sandboxId: string; cmd: string[] }[] = [];
/** What the fake guest step answers a login with. */
let loginAnswer: (payload: any) => object = () => ({ ok: true, status: 'logged_in', typed: { username: true, password: true, totp: true }, steps: 2, origin: 'https://shop.example.com', cookies: 3 });
let templateId = '';
/** How long the fake guest step takes (ms): logins in flight at once. */
let guestDelay = 0;
let headfulTemplateId = '';

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ orgId: auth.orgId, method, path, body });
    if (method === 'POST' && path === '/') {
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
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
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  // The CDP probe and the restricted-CDP steps answer yes; the login step reads the payload the
  // way the guest script does (the file written just before) and answers loginAnswer.
  execInvm: async (sandboxId: string, cmd: string[]) => {
    execs.push({ sandboxId, cmd });
    if (cmd[0] === 'node' && cmd[1] === '-e' && cmd[2].includes('pt-credentials') && guestDelay) await new Promise((r) => setTimeout(r, guestDelay));
    if (cmd[0] === 'node' && cmd[1] === '-e' && cmd[2].includes('pt-credentials')) {
      const w = guestWrites.find((g) => g.path === cmd[3]);
      return { ok: true, exit_code: 0, stdout: `${JSON.stringify(loginAnswer(w ? JSON.parse(w.body) : null))}\n` };
    }
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  writeFile: async (sandboxId: string, path: string, body: Uint8Array, mode = 0o644) => {
    guestWrites.push({ sandboxId, path, body: new TextDecoder().decode(body), mode });
  },
  deletePath: async () => ({ ok: true }),
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  return { templatesRoute: new H() };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { K, loadConfig, setConfig, patchOrgOverride } = await import('../config');
const { flushAudit } = await import('../audit');
const { LOGIN_PACE, LOGIN_REFUSALS_MAX } = await import('../browsers/credentials');

function appAs(orgId: string, scopes?: string[]) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: scopes ? 'key_test' : null, userId: null, role: 'org', ...(scopes ? { scopes } : {}) }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  return app;
}
/** Every response body any call got: what a leak would have to be in. */
const texts: string[] = [];
const call = async (orgId: string, method: string, path: string, body?: unknown, scopes?: string[]) => {
  const res = await appAs(orgId, scopes).request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  texts.push(text);
  return { status: res.status, body: JSON.parse(text) as any, retryAfter: res.headers.get('retry-after') };
};
const setFlag = async (on: boolean) => { await setConfig(K.BROWSERS_ENABLED, on, 'browserCredentials.int.test'); await loadConfig(); };

// Test fakes, made per run: no real account's.
const USERNAME = `agent-${randomBytes(3).toString('hex')}@shop.example.com`;
const PASSWORD = `pw-${randomBytes(10).toString('base64url')}`;
const TOTP = Array.from(randomBytes(20), (b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[b & 31]).join('');
const SECRETS = [USERNAME, PASSWORD, TOTP];
const leaked = (text: string) => SECRETS.filter((s) => text.includes(s));

async function auditRows(orgId: string) {
  await flushAudit();
  return pg`SELECT action, resource_type, resource_id, status, metadata FROM audit_events WHERE org_id = ${orgId} ORDER BY created_at` as Promise<any[]>;
}

let orgA = '';
let orgB = '';
let orgOff = '';
beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  orgOff = await makeOrg(pg);
  // Saved logins ship off: these two orgs are granted, orgOff is not.
  for (const org of [orgA, orgB]) await patchOrgOverride(org, { set: { credentials: true } }, 'browserCredentials.int.test');
  await loadConfig();
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  headfulTemplateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${HEADFUL_TEMPLATE}, org_id = NULL WHERE id = ${headfulTemplateId}`;
});
afterAll(async () => {
  if (!DB_READY) return;
  await setFlag(false);
  for (const org of [orgA, orgB]) await patchOrgOverride(org, { unset: ['credentials'] }, 'browserCredentials.int.test').catch(() => {});
  for (const org of [orgA, orgB, orgOff]) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_credentials WHERE org_id = ${org}`;
    await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id IN (${templateId}, ${headfulTemplateId})`;
  await pg.end();
});

dbTest('off: the credential routes are a 404 before any handler runs', async () => {
  await setFlag(false);
  const r = await call(orgA, 'GET', '/v1/browsers/credentials');
  expect(r.status).toBe(404);
});

dbTest('saved logins ship off: an org without the grant gets credentials_not_enabled on every route and on a create', async () => {
  await setFlag(true);
  calls.length = 0;
  for (const [method, path, body] of [
    ['GET', '/v1/browsers/credentials', undefined], ['GET', '/v1/browsers/credentials/shop', undefined],
    ['POST', '/v1/browsers/credentials', { name: 'shop', origins: ['https://shop.example.com'], username: USERNAME, password: PASSWORD }],
    ['PATCH', '/v1/browsers/credentials/shop', { password: PASSWORD }], ['DELETE', '/v1/browsers/credentials/shop', undefined],
    ['POST', '/v1/browsers/brw_x/credentials', { credentials: ['shop'] }], ['DELETE', '/v1/browsers/brw_x/credentials/shop', undefined],
    ['POST', '/v1/browsers/brw_x/login', { credential: 'shop' }],
  ] as const) {
    const r = await call(orgOff, method, path, body);
    expect({ method, path, status: r.status, code: r.body.code }).toEqual({ method, path, status: 404, code: 'credentials_not_enabled' });
  }
  const create = await call(orgOff, 'POST', '/v1/browsers', { credentials: ['shop'] });
  expect([create.status, create.body.code]).toEqual([403, 'credentials_not_enabled']);
  expect(calls.filter((c) => c.method === 'POST' && c.path === '/')).toEqual([]);
  // Browsers without credentials are not touched by the grant.
  expect((await call(orgOff, 'POST', '/v1/browsers', {})).status).toBe(201);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM browser_credentials WHERE org_id = ${orgOff}` as any[];
  expect(n).toBe(0);
});

dbTest('create, read, update, delete: write-only fields, sealed at rest, never in a response, an error or an audit row', async () => {
  await setFlag(true);
  texts.length = 0;
  const made = await call(orgA, 'POST', '/v1/browsers/credentials', {
    name: 'shop', origins: ['https://SHOP.example.com/', 'https://login.example.com'], login_url: 'https://shop.example.com/signin',
    username: USERNAME, password: PASSWORD, totp_secret: TOTP,
  });
  expect(made.status).toBe(201);
  expect(made.body).toMatchObject({ name: 'shop', origins: ['https://login.example.com', 'https://shop.example.com'], login_url: 'https://shop.example.com/signin', has_totp: true });
  expect(Object.keys(made.body).sort()).toEqual(['created_at', 'has_totp', 'id', 'last_outcome', 'last_used_at', 'login_url', 'name', 'origins', 'updated_at']);
  const id = made.body.id as string;
  expect(id).toMatch(/^bcr_/);
  // Refusals name the rule, never the value.
  const refusals = [
    await call(orgA, 'POST', '/v1/browsers/credentials', { name: 'shop', origins: ['https://shop.example.com'], username: USERNAME, password: PASSWORD }),
    await call(orgA, 'POST', '/v1/browsers/credentials', { name: 'h', origins: ['http://shop.example.com'], username: USERNAME, password: PASSWORD }),
    await call(orgA, 'POST', '/v1/browsers/credentials', { name: 'w', origins: ['https://*.example.com'], username: USERNAME, password: PASSWORD }),
    await call(orgA, 'POST', '/v1/browsers/credentials', { name: 't', origins: ['https://shop.example.com'], username: USERNAME, password: PASSWORD, totp_secret: `${PASSWORD}!` }),
    await call(orgA, 'POST', '/v1/browsers/credentials', { name: 'p', origins: ['https://shop.example.com'], username: USERNAME, password: PASSWORD.repeat(200) }),
    await call(orgA, 'POST', '/v1/browsers/credentials', { name: 'x', origins: ['https://shop.example.com'], username: USERNAME, password: PASSWORD, extra: PASSWORD }),
    await call(orgA, 'POST', '/v1/browsers/credentials', { name: 'u', origins: ['https://shop.example.com'], login_url: `https://evil.example/${PASSWORD}`, username: USERNAME, password: PASSWORD }),
  ];
  expect(refusals.map((r) => [r.status, r.body.code])).toEqual([[409, 'credential_exists'], [400, 'bad_request'], [400, 'bad_request'], [400, 'bad_request'], [400, 'bad_request'], [400, 'bad_request'], [400, 'bad_request']]);
  expect((await call(orgA, 'GET', `/v1/browsers/credentials/${id}`)).body.id).toBe(id);
  expect((await call(orgA, 'GET', '/v1/browsers/credentials/shop')).body.id).toBe(id);
  expect((await call(orgA, 'GET', '/v1/browsers/credentials')).body).toMatchObject({ total: 1, rows: [{ id }] });
  // Another org sees nothing, by id or by name.
  expect((await call(orgB, 'GET', `/v1/browsers/credentials/${id}`)).status).toBe(404);
  expect((await call(orgB, 'GET', '/v1/browsers/credentials')).body.total).toBe(0);
  const upd = await call(orgA, 'PATCH', `/v1/browsers/credentials/${id}`, { password: `${PASSWORD}-2`, totp_secret: null });
  expect(upd.status).toBe(200);
  expect(upd.body.has_totp).toBe(false);
  expect(texts.flatMap(leaked)).toEqual([]);
  // At rest: sealed, and the plaintext nowhere in the row.
  const [row] = await pg`SELECT * FROM browser_credentials WHERE id = ${id}` as any[];
  expect(row.secret_enc.v).toBe(2);
  expect(leaked(JSON.stringify(row))).toEqual([]);
  const audits = await auditRows(orgA);
  expect(audits.filter((a) => a.resource_type === 'browser_credential').map((a) => [a.action, a.status])).toEqual([
    ['browser.credential_create', 'ok'], ...Array(7).fill(['browser.credential_create', 'error']), ['browser.credential_update', 'ok'],
  ]);
  expect(leaked(JSON.stringify(audits))).toEqual([]);
  expect((await call(orgA, 'DELETE', `/v1/browsers/credentials/${id}`)).body).toEqual({ id, deleted: true });
  expect((await call(orgA, 'GET', `/v1/browsers/credentials/${id}`)).status).toBe(404);
});

async function credential(orgId: string, name: string, extra: Record<string, unknown> = {}) {
  const r = await call(orgId, 'POST', '/v1/browsers/credentials', {
    name, origins: ['https://shop.example.com'], login_url: 'https://shop.example.com/signin', username: USERNAME, password: PASSWORD, totp_secret: TOTP, ...extra,
  });
  expect(r.status).toBe(201);
  return r.body.id as string;
}

dbTest('a browser with credentials is restricted: cdp_access full is refused, unknown names are a 404, before any sandbox', async () => {
  await setFlag(true);
  const id = await credential(orgA, 'shop2');
  calls.length = 0;
  const full = await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop2'], cdp_access: 'full' });
  expect([full.status, full.body.code]).toEqual([400, 'credentials_need_restricted_cdp']);
  const unknown = await call(orgA, 'POST', '/v1/browsers', { credentials: ['nope'] });
  expect([unknown.status, unknown.body.code]).toEqual([404, 'credential_not_found']);
  // Another org's credential is unknown to this one.
  expect((await call(orgB, 'POST', '/v1/browsers', { credentials: [id] })).status).toBe(404);
  expect(calls.filter((c) => c.method === 'POST' && c.path === '/')).toEqual([]);
  const made = await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop2'] });
  expect(made.status).toBe(201);
  expect(made.body).toMatchObject({ cdp_access: 'restricted', credential_ids: [id] });
  expect(calls.find((c) => c.method === 'POST' && c.path === '/')!.body.envVars.PT_BROWSER_CDP_ACCESS).toBe('restricted');
  expect((await call(orgA, 'GET', `/v1/browsers/${made.body.id}`)).body.credential_ids).toEqual([id]);
});

dbTest('attach and detach by name or id', async () => {
  await setFlag(true);
  const a = await credential(orgA, 'shop3');
  const b = await credential(orgA, 'shop4');
  const made = await call(orgA, 'POST', '/v1/browsers', { cdp_access: 'restricted' });
  const bid = made.body.id as string;
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/credentials`, { credentials: ['shop3', b, 'shop3'] })).body).toEqual({ id: bid, credential_ids: [a, b] });
  expect((await call(orgB, 'POST', `/v1/browsers/${bid}/credentials`, { credentials: ['shop3'] })).status).toBe(404);
  expect((await call(orgA, 'DELETE', `/v1/browsers/${bid}/credentials/shop3`)).body).toEqual({ id: bid, credential_ids: [b] });
  expect((await call(orgA, 'DELETE', `/v1/browsers/${bid}/credentials/shop3`)).body.code).toBe('credential_not_attached');
  const audits = (await auditRows(orgA)).filter((x) => x.resource_id === bid && x.action.startsWith('browser.credential_'));
  expect(audits.map((x) => [x.action, x.status])).toEqual([['browser.credential_attach', 'ok'], ['browser.credential_detach', 'ok'], ['browser.credential_detach', 'error']]);
});

dbTest('login: the guest gets a root-only file with codes, never the TOTP secret, nothing in argv; one audit row per use', async () => {
  await setFlag(true);
  const cid = await credential(orgA, 'shop5');
  const made = await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop5'] });
  const bid = made.body.id as string;
  const sandboxId = made.body.sandbox_id as string;
  guestWrites.length = 0; execs.length = 0; texts.length = 0;
  const r = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop5' });
  expect(r.status).toBe(200);
  expect(r.body).toMatchObject({ status: 'logged_in', credential_id: cid, credential: 'shop5', origin: 'https://shop.example.com',
    typed: { username: true, password: true, totp: true }, steps: 2, cookies: 3 });
  // The payload: a 0600 file in the launch directory, with the login and the codes of four windows.
  const w = guestWrites.find((g) => g.sandboxId === sandboxId && g.path.startsWith(`${LAUNCH_DIR}/login-`))!;
  expect(w.mode).toBe(0o600);
  const payload = JSON.parse(w.body);
  expect(payload).toMatchObject({ v: 1, origins: ['https://shop.example.com'], url: 'https://shop.example.com/signin', username: USERNAME, password: PASSWORD });
  expect(payload.totp).toHaveLength(4);
  expect(payload.totp.every((x: any) => /^\d{6}$/.test(x.code) && x.period === 30)).toBe(true);
  expect(w.body).not.toContain(TOTP);
  // The exec: the script and the file's path; no value in argv (every guest user can read one).
  const login = execs.find((e) => e.cmd[3] === w.path)!;
  expect(login.cmd.slice(0, 2)).toEqual(['node', '-e']);
  expect(leaked(login.cmd.join(' '))).toEqual([]);
  expect(texts.flatMap(leaked)).toEqual([]);
  const rows = (await auditRows(orgA)).filter((x) => x.action === 'browser.login' && x.resource_id === bid);
  expect(rows.map((x) => [x.status, x.metadata.credential_id, x.metadata.outcome])).toEqual([['ok', cid, 'logged_in']]);
  expect(leaked(JSON.stringify(rows))).toEqual([]);
  const [cred] = await pg`SELECT last_outcome, last_used_at FROM browser_credentials WHERE id = ${cid}` as any[];
  expect(cred.last_outcome).toBe('logged_in');
  expect(cred.last_used_at).not.toBeNull();
});

dbTest('login: only an attached credential of the org, only on its origins, and a database write to its origins makes it unreadable', async () => {
  await setFlag(true);
  const cid = await credential(orgA, 'shop6');
  await credential(orgA, 'shop7');
  await credential(orgB, 'shop6');
  const bid = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop6'] })).body.id as string;
  execs.length = 0;
  const notAttached = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop7' });
  expect([notAttached.status, notAttached.body.code]).toEqual([409, 'credential_not_attached']);
  // orgB's credential of the same name is not orgA's browser's, nor is orgA's browser orgB's.
  expect((await call(orgB, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop6' })).status).toBe(404);
  // The caller names no URL: a login starts at the credential's own login_url, wherever the caller would rather.
  for (const url of ['https://evil.example.com/signin', 'https://shop.example.com/settings']) {
    const r = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop6', url });
    expect([url, r.status, r.body.code]).toEqual([url, 400, 'bad_request']);
  }
  expect(execs.filter((e) => e.cmd[2]?.includes('pt-credentials'))).toEqual([]);
  // An attacker with write access to the table adds an origin, or moves the login URL: the seal no longer opens.
  await pg`UPDATE browser_credentials SET login_url = 'https://shop.example.com/settings' WHERE id = ${cid}`;
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop6' })).body.code).toBe('credential_unreadable');
  await pg`UPDATE browser_credentials SET login_url = 'https://shop.example.com/signin', origins = '["https://evil.example.com", "https://shop.example.com"]'::jsonb WHERE id = ${cid}`;
  const tampered = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop6' });
  expect([tampered.status, tampered.body.code]).toEqual([500, 'credential_unreadable']);
  expect(execs.filter((e) => e.cmd[2]?.includes('pt-credentials'))).toEqual([]);
  // Nothing was claimed by a login that never ran.
  const [claim] = await pg`SELECT login_started_at FROM browser_credentials WHERE id = ${cid}` as any[];
  expect(claim.login_started_at).toBeNull();
});

dbTest('login: at most LOGIN_PACE per credential per window (429 with Retry-After); refusals in a row stop it until it is updated', async () => {
  await setFlag(true);
  const cid = await credential(orgA, 'shop8');
  const bid = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop8'] })).body.id as string;
  for (let i = 0; i < LOGIN_PACE.max; i++) expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop8' })).status).toBe(200);
  const paced = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop8' });
  expect([paced.status, paced.body.code]).toEqual([429, 'rate_limited']);
  expect(Number(paced.retryAfter)).toBeGreaterThan(0);
  // A new window.
  await pg`UPDATE browser_credentials SET window_start = now() - interval '1 hour' WHERE id = ${cid}`;
  loginAnswer = () => ({ ok: true, status: 'login_failed', typed: { username: true, password: true, totp: false }, steps: 1, origin: 'https://shop.example.com', form: 'password' });
  try {
    for (let i = 0; i < LOGIN_REFUSALS_MAX; i++) expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop8' })).body.status).toBe('login_failed');
    const stopped = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop8' });
    expect([stopped.status, stopped.body.code]).toEqual([409, 'credential_refused']);
    expect((await call(orgA, 'PATCH', `/v1/browsers/credentials/${cid}`, { password: `${PASSWORD}-new` })).status).toBe(200);
  } finally {
    loginAnswer = () => ({ ok: true, status: 'logged_in', typed: { username: true, password: true, totp: true }, steps: 2, origin: 'https://shop.example.com', cookies: 3 });
  }
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop8' })).body.status).toBe('logged_in');
});

dbTest('login: a guest refusal maps to its code, and an error the guest wrote never carries a value', async () => {
  await setFlag(true);
  await credential(orgA, 'shop9');
  const bid = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop9'] })).body.id as string;
  loginAnswer = () => ({ ok: false, code: 'credentials_need_restricted_cdp', error: 'x' });
  try {
    const r = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop9' });
    expect([r.status, r.body.code]).toEqual([409, 'credentials_need_restricted_cdp']);
    loginAnswer = (p) => ({ ok: false, code: 'browser_error', error: `the login step failed (${p.password} / ${p.username})` });
    const odd = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop9' });
    expect([odd.status, odd.body.code]).toEqual([500, 'browser_login_failed']);
    expect(odd.body.error).toContain('[redacted]');
    expect(leaked(JSON.stringify(odd.body))).toEqual([]);
  } finally {
    loginAnswer = () => ({ ok: true, status: 'logged_in', typed: { username: true, password: true, totp: true }, steps: 2, origin: 'https://shop.example.com', cookies: 3 });
  }
  const rows = (await auditRows(orgA)).filter((x) => x.action === 'browser.login' && x.resource_id === bid);
  expect(rows.map((x) => [x.status, x.metadata.outcome])).toEqual([['error', 'credentials_need_restricted_cdp'], ['error', 'browser_login_failed']]);
});

dbTest('deleting a credential detaches it from every browser of the org in the same transaction; an attach drops ids that are gone', async () => {
  await setFlag(true);
  const gone = await credential(orgA, 'shop10');
  const kept = await credential(orgA, 'shop11');
  const b1 = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop10', 'shop11'] })).body.id as string;
  const b2 = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop10'] })).body.id as string;
  expect((await call(orgA, 'DELETE', '/v1/browsers/credentials/shop10')).status).toBe(200);
  const rows = await pg`SELECT id, credential_ids FROM browsers WHERE id IN (${b1}, ${b2}) ORDER BY id` as any[];
  expect(Object.fromEntries(rows.map((r) => [r.id, r.credential_ids]))).toEqual({ [b1]: [kept], [b2]: [] });
  // A browser that still names a credential deleted elsewhere (another region's database) loses it at its next attach.
  await pg`UPDATE browsers SET credential_ids = ${pg.json([gone])} WHERE id = ${b2}`;
  expect((await call(orgA, 'POST', `/v1/browsers/${b2}/credentials`, { credentials: ['shop11'] })).body.credential_ids).toEqual([kept]);
  expect((await call(orgA, 'POST', `/v1/browsers/${b1}/login`, { credential: gone })).body.code).toBe('credential_not_found');
});

dbTest('changing where a password may be typed (origins, login_url) needs secrets:use beside secrets:write', async () => {
  await setFlag(true);
  const id = await credential(orgA, 'shop12');
  const writeOnly = ['secrets:write'];
  for (const body of [{ origins: ['https://evil.example.com'] }, { login_url: 'https://shop.example.com/x' }, { login_url: null }]) {
    const r = await call(orgA, 'PATCH', `/v1/browsers/credentials/${id}`, body, writeOnly);
    expect([r.status, r.body.code, r.body.required]).toEqual([403, 'insufficient_scope', 'secrets:use']);
  }
  const [row] = await pg`SELECT origins, login_url FROM browser_credentials WHERE id = ${id}` as any[];
  expect(row).toEqual({ origins: ['https://shop.example.com'], login_url: 'https://shop.example.com/signin' });
  expect((await call(orgA, 'PATCH', `/v1/browsers/credentials/${id}`, { password: `${PASSWORD}-3` }, writeOnly)).status).toBe(200);
  expect((await call(orgA, 'PATCH', `/v1/browsers/credentials/${id}`, { origins: ['https://shop.example.com', 'https://login.example.com'] }, ['secrets:write', 'secrets:use'])).status).toBe(200);
});

dbTest('a display that is captured gets no credentials: headful browsers and browsers that record are refused at create, attach and login', async () => {
  await setFlag(true);
  await credential(orgA, 'shop13');
  calls.length = 0;
  const headful = await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop13'], headful: true });
  expect([headful.status, headful.body.code]).toEqual([400, 'credentials_not_on_headful']);
  expect(calls.filter((c) => c.method === 'POST' && c.path === '/')).toEqual([]);
  // A running headful browser (its sandbox on the headful template): no attach, no login.
  const bid = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop13'] })).body.id as string;
  const [{ sandbox_id: sid }] = await pg`SELECT sandbox_id FROM browsers WHERE id = ${bid}` as any[];
  await pg`UPDATE sandboxes SET template_id = ${headfulTemplateId} WHERE id = ${sid}`;
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/credentials`, { credentials: ['shop13'] })).body.code).toBe('credentials_not_on_headful');
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop13' })).body.code).toBe('credentials_not_on_headful');
  await pg`UPDATE sandboxes SET template_id = ${templateId} WHERE id = ${sid}`;
  // A browser that records (browsers.record, #4031's column; added here when it is not there yet).
  await pg`ALTER TABLE browsers ADD COLUMN IF NOT EXISTS record boolean`;
  await pg`UPDATE browsers SET record = true WHERE id = ${bid}`;
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/credentials`, { credentials: ['shop13'] })).body.code).toBe('credentials_not_with_recording');
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop13' })).body.code).toBe('credentials_not_with_recording');
  await pg`UPDATE browsers SET record = false WHERE id = ${bid}`;
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop13' })).body.status).toBe('logged_in');
});

dbTest('a login goes only to a restricted browser behind no proxy or the managed one, checked before anything reaches the guest', async () => {
  await setFlag(true);
  await credential(orgA, 'shop14');
  calls.length = 0;
  const custom = await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop14'], proxy: { server: 'http://proxy.example.com:8080' } });
  expect([custom.status, custom.body.code]).toEqual([400, 'credentials_need_managed_proxy']);
  expect(calls.filter((c) => c.method === 'POST' && c.path === '/')).toEqual([]);
  const full = (await call(orgA, 'POST', '/v1/browsers', { cdp_access: 'full' })).body.id as string;
  expect((await call(orgA, 'POST', `/v1/browsers/${full}/credentials`, { credentials: ['shop14'] })).body.code).toBe('credentials_need_restricted_cdp');
  // A restricted browser that is attached, then found behind a proxy of the caller's, or of unknown access (from before it was recorded).
  const bid = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop14'] })).body.id as string;
  guestWrites.length = 0;
  await pg`UPDATE browsers SET proxy = ${pg.json({ type: 'custom', server: 'http://proxy.example.com:8080', authenticated: false, exit_ip: null, country: null })} WHERE id = ${bid}`;
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop14' })).body.code).toBe('credentials_need_managed_proxy');
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/credentials`, { credentials: ['shop14'] })).body.code).toBe('credentials_need_managed_proxy');
  await pg`UPDATE browsers SET proxy = NULL, cdp_access = NULL WHERE id = ${bid}`;
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop14' })).body.code).toBe('credentials_need_restricted_cdp');
  expect(guestWrites.filter((g) => g.path.includes('/login-'))).toEqual([]);
  await pg`UPDATE browsers SET proxy = ${pg.json({ type: 'managed', server: null, authenticated: false, exit_ip: null, country: 'US' })}, cdp_access = 'restricted' WHERE id = ${bid}`;
  expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop14' })).body.status).toBe('logged_in');
});

dbTest('one login per credential at a time; a refusal counts and only a login the site took the password for clears the count', async () => {
  await setFlag(true);
  const cid = await credential(orgA, 'shop15');
  const bid = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['shop15'] })).body.id as string;
  await pg`UPDATE browser_credentials SET login_started_at = now() WHERE id = ${cid}`;
  const busy = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop15' });
  expect([busy.status, busy.body.code]).toEqual([409, 'login_in_progress']);
  // A claim left by a control plane that died is taken over once stale.
  await pg`UPDATE browser_credentials SET login_started_at = now() - interval '1 hour', refusals = 2 WHERE id = ${cid}`;
  loginAnswer = () => ({ ok: true, status: 'logged_in', typed: { username: false, password: false, totp: false }, steps: 1, origin: 'https://shop.example.com', cookies: 0 });
  try {
    expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop15' })).body.status).toBe('logged_in');
    let [r] = await pg`SELECT refusals, login_started_at FROM browser_credentials WHERE id = ${cid}` as any[];
    expect(r).toEqual({ refusals: 2, login_started_at: null });
    loginAnswer = () => ({ ok: true, status: 'logged_in', typed: { username: true, password: true, totp: false }, steps: 1, origin: 'https://shop.example.com', cookies: 1 });
    expect((await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'shop15' })).body.status).toBe('logged_in');
    [r] = await pg`SELECT refusals FROM browser_credentials WHERE id = ${cid}` as any[];
    expect(r.refusals).toBe(0);
  } finally {
    loginAnswer = () => ({ ok: true, status: 'logged_in', typed: { username: true, password: true, totp: true }, steps: 2, origin: 'https://shop.example.com', cookies: 3 });
  }
});

// ── review round 3 (adversarial review of 1d6a86c3e): held, kept as tests ───────────────────────

dbTest('X1: POST /login takes no url', async () => {
  await setFlag(true);
  await credential(orgA, 'x1');
  const bid = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['x1'] })).body.id as string;
  guestWrites.length = 0;
  const r = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'x1', url: 'https://shop.example.com/settings' });
  expect([r.status, r.body.code, guestWrites.length]).toEqual([400, 'bad_request', 0]);
});

dbTest('X2: six logins at once with one credential: one reaches the guest; refusals stop at 3 in a row', async () => {
  await setFlag(true);
  const cid = await credential(orgA, 'x2');
  const bid = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['x2'] })).body.id as string;
  loginAnswer = () => ({ ok: true, status: 'login_failed', typed: { username: true, password: true, totp: false }, steps: 1, origin: 'https://shop.example.com', form: 'password' });
  guestDelay = 400; execs.length = 0;
  try {
    const rs = await Promise.all(Array.from({ length: 6 }, () => call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'x2' })));
    const ran = execs.filter((e) => e.cmd[0] === 'node' && e.cmd[2].includes('pt-credentials')).length;
    expect(ran).toBe(1);
    expect(rs.map((r) => r.body.status ?? r.body.code).sort()).toEqual(['login_failed', ...Array(5).fill('login_in_progress')]);
    guestDelay = 0;
    const seq = [];
    for (let i = 0; i < 4; i++) seq.push(await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'x2' }));
    const [row] = await pg`SELECT refusals FROM browser_credentials WHERE id = ${cid}` as any[];
    expect(seq.map((r) => r.body.status ?? r.body.code)).toEqual(['login_failed', 'login_failed', 'credential_refused', 'credential_refused']);
    expect(row.refusals).toBe(LOGIN_REFUSALS_MAX);
  } finally {
    guestDelay = 0;
    loginAnswer = () => ({ ok: true, status: 'logged_in', typed: { username: true, password: true, totp: true }, steps: 2, origin: 'https://shop.example.com', cookies: 3 });
  }
});

dbTest('X3: the grant removed after attach: login answers credentials_not_enabled before the guest', async () => {
  await setFlag(true);
  await credential(orgA, 'x3');
  const bid = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['x3'] })).body.id as string;
  await patchOrgOverride(orgA, { unset: ['credentials'] }, 'browserCredentials.int.test');
  await loadConfig();
  guestWrites.length = 0;
  const r = await call(orgA, 'POST', `/v1/browsers/${bid}/login`, { credential: 'x3' });
  await patchOrgOverride(orgA, { set: { credentials: true } }, 'browserCredentials.int.test');
  await loadConfig();
  expect([r.status, r.body.code, guestWrites.length]).toEqual([404, 'credentials_not_enabled', 0]);
});

dbTest('X4: another org cannot attach or use org A credential by id or name', async () => {
  await setFlag(true);
  const cid = await credential(orgA, 'x4');
  const bidB = (await call(orgB, 'POST', '/v1/browsers', {})).body.id as string;
  await pg`UPDATE browsers SET cdp_access = 'restricted' WHERE id = ${bidB}`;
  const a1 = await call(orgB, 'POST', `/v1/browsers/${bidB}/credentials`, { credentials: [cid] });
  const a2 = await call(orgB, 'POST', `/v1/browsers/${bidB}/credentials`, { credentials: ['x4'] });
  await pg`UPDATE browsers SET credential_ids = ${pg.json([cid])} WHERE id = ${bidB}`;
  guestWrites.length = 0;
  const l1 = await call(orgB, 'POST', `/v1/browsers/${bidB}/login`, { credential: cid });
  const bidA = (await call(orgA, 'POST', '/v1/browsers', { credentials: ['x4'] })).body.id as string;
  const l2 = await call(orgB, 'POST', `/v1/browsers/${bidA}/login`, { credential: cid });
  expect([[a1.status, a1.body.code], [a2.status, a2.body.code], [l1.status, l1.body.code], [l2.status]]).toEqual([[404, 'credential_not_found'], [404, 'credential_not_found'], [404, 'credential_not_found'], [404]]);
  expect(guestWrites.filter((g) => g.path.includes('/login-')).length).toBe(0);
});

dbTest('X5: origins/login_url move without secrets:use is refused; with browsers:write only too', async () => {
  await setFlag(true);
  const cid = await credential(orgA, 'x5');
  const r1 = await call(orgA, 'PATCH', `/v1/browsers/credentials/${cid}`, { origins: ['https://evil.example'] }, ['secrets:write']);
  const r2 = await call(orgA, 'PATCH', `/v1/browsers/credentials/${cid}`, { login_url: null }, ['secrets:write', 'browsers:write']);
  const r3 = await call(orgA, 'PATCH', `/v1/browsers/credentials/${cid}`, { origins: ['https://evil.example'] }, ['browsers:write']);
  const [row] = await pg`SELECT origins FROM browser_credentials WHERE id = ${cid}` as any[];
  expect([r1.status, r2.status, r3.status]).toEqual([403, 403, 403]);
  expect(row.origins).toEqual(['https://shop.example.com']);
});
