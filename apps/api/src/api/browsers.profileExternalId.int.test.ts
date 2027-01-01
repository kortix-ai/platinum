// external_id on saved browser profiles (browsers/profiles.ts createProfile), through the real
// routes against real Postgres: a platform that runs one profile per user account names each by
// its own account id. Off unless the org has limits.org_overrides[org].browserAccounts: every
// external_id input is refused (403 browser_accounts_not_enabled) and nothing is made. With it:
// a create is idempotent on the id (201 created: true, then 200 created: false with the same
// profile and nothing applied), five creates at once converge on one row (the hand migration's
// unique index), ?external_id= finds the one profile, another org may use the same id, a PATCH
// to an id another profile has is 409 external_id_taken naming it, and null clears it.
//
// Needs both migration lanes applied (db:migrate, then apps/api/migrations/*.sql), as CI does:
// the convergence rests on browser_profiles_org_external_uniq.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);

const pg = intPg();
const { browsersRoute, browsersGate } = await import('./browsers');
const { K, loadConfig, setConfig, __setConfigValueForTest, cfgJson } = await import('../config');
const { flushAudit } = await import('../audit');

let orgA = '', orgB = '';
const call = async (org: string, method: string, path: string, body?: unknown, role = 'org') => {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId: org, apiKeyId: null, role, userId: null }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() as any };
};
const grant = (org: string, on: boolean | undefined) => {
  const map = { ...(cfgJson<Record<string, any>>(K.ORG_OVERRIDES) || {}) };
  map[org] = { ...(map[org] ?? {}), browserAccounts: on };
  if (on === undefined) delete map[org].browserAccounts;
  __setConfigValueForTest(K.ORG_OVERRIDES, map);
};
const rowsOf = async (org: string) => pg`SELECT id, name, external_id FROM browser_profiles WHERE org_id = ${org} ORDER BY created_at`;
const tag = ulid().toLowerCase().slice(-8);

beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  await setConfig(K.BROWSERS_ENABLED, true, 'browsers.profileExternalId.int.test');
  await loadConfig();
});
afterAll(async () => {
  if (!DB_READY) return;
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  await setConfig(K.BROWSERS_ENABLED, false, 'browsers.profileExternalId.int.test');
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM browser_profiles WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

dbTest('off by default: every external_id input is refused and nothing is made; plain profiles work as before', async () => {
  grant(orgA, undefined);
  const create = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `off-${tag}`, external_id: `acct-off-${tag}` });
  expect([create.status, create.body.code]).toEqual([403, 'browser_accounts_not_enabled']);
  expect((await rowsOf(orgA)).length).toBe(0);
  const list = await call(orgA, 'GET', `/v1/browsers/profiles?external_id=acct-off-${tag}`);
  expect([list.status, list.body.code]).toEqual([403, 'browser_accounts_not_enabled']);
  // A grant set to false is off too.
  grant(orgA, false);
  expect((await call(orgA, 'POST', '/v1/browsers/profiles', { external_id: `acct-off-${tag}` })).status).toBe(403);

  // Without the field nothing changed: a name is still required, and reads carry external_id: null.
  const plain = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `plain-${tag}` });
  expect(plain.status).toBe(201);
  expect(plain.body).toMatchObject({ name: `plain-${tag}`, external_id: null });
  expect(plain.body.created).toBeUndefined();
  // Without the grant a taken name's refusal is as before.
  const taken = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `plain-${tag}` });
  expect([taken.status, taken.body.code, taken.body.profile_id]).toEqual([409, 'name_taken', undefined]);
  const noName = await call(orgA, 'POST', '/v1/browsers/profiles', {});
  expect([noName.status, noName.body.code]).toEqual([400, 'bad_request']);
  expect(noName.body.error).toContain('name: give a name');
  const patch = await call(orgA, 'PATCH', `/v1/browsers/profiles/${plain.body.id}`, { external_id: `acct-off-${tag}` });
  expect([patch.status, patch.body.code]).toEqual([403, 'browser_accounts_not_enabled']);
  expect((await rowsOf(orgA)).map((r: any) => r.external_id)).toEqual([null]);
  // An operator (admin) key is never refused.
  const admin = await call(orgA, 'GET', `/v1/browsers/profiles?external_id=acct-off-${tag}`, undefined, 'admin');
  expect([admin.status, admin.body.total]).toEqual([200, 0]);
});

dbTest('a create is idempotent on the external_id: the same profile, as it is, and nothing applied', async () => {
  grant(orgA, true);
  const xid = `acct_${tag}:linkedin`;
  const first = await call(orgA, 'POST', '/v1/browsers/profiles', { external_id: xid, exportable: false, metadata: { account: 'a1' } });
  expect(first.status).toBe(201);
  // Named after the id when no name is given.
  expect(first.body).toMatchObject({ external_id: xid, name: xid, created: true, exportable: false, metadata: { account: 'a1' } });

  const again = await call(orgA, 'POST', '/v1/browsers/profiles', { name: 'something else', external_id: xid, exportable: true, metadata: { account: 'zz' } });
  expect(again.status).toBe(200);
  expect(again.body).toMatchObject({ id: first.body.id, name: xid, external_id: xid, created: false, exportable: false, metadata: { account: 'a1' } });
  expect((await rowsOf(orgA)).filter((r: any) => r.external_id === xid)).toHaveLength(1);

  // The audit row says which.
  await flushAudit();
  const audits = await pg`SELECT status, metadata FROM audit_events WHERE action = 'browser.profile_create' AND resource_id = ${first.body.id} ORDER BY created_at, id`;
  expect(audits.map((a: any) => [a.status, a.metadata.created])).toEqual([['ok', true], ['ok', false]]);
});

dbTest('five creates at once with one external_id make one profile, and each answers its id', async () => {
  grant(orgA, true);
  const xid = `burst-${tag}`;
  const answers = await Promise.all([1, 2, 3, 4, 5].map((i) => call(orgA, 'POST', '/v1/browsers/profiles', { name: `burst-${i}-${tag}`, external_id: xid })));
  expect(answers.every((a) => a.status === 201 || a.status === 200)).toBe(true);
  expect(new Set(answers.map((a) => a.body.id)).size).toBe(1);
  expect(answers.filter((a) => a.body.created === true)).toHaveLength(1);
  expect(answers.filter((a) => a.status === 201)).toHaveLength(1);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM browser_profiles WHERE org_id = ${orgA} AND external_id = ${xid}`;
  expect(n).toBe(1);
});

dbTest('?external_id= finds the one profile; another org has none of it and may use the same id', async () => {
  grant(orgA, true);
  grant(orgB, true);
  const xid = `find-${tag}`;
  const made = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `find-${tag}`, external_id: xid });
  await call(orgA, 'POST', '/v1/browsers/profiles', { name: `noise-${tag}`, external_id: `noise-${tag}` });
  const byX = await call(orgA, 'GET', `/v1/browsers/profiles?external_id=${encodeURIComponent(xid)}`);
  expect(byX.status).toBe(200);
  expect(byX.body.total).toBe(1);
  expect(byX.body.rows.map((r: any) => r.id)).toEqual([made.body.id]);
  expect((await call(orgA, 'GET', '/v1/browsers/profiles?external_id=nobody')).body).toMatchObject({ rows: [], total: 0 });
  expect((await call(orgB, 'GET', `/v1/browsers/profiles?external_id=${xid}`)).body.total).toBe(0);
  const theirs = await call(orgB, 'POST', '/v1/browsers/profiles', { name: `find-${tag}`, external_id: xid });
  expect(theirs.status).toBe(201);
  expect(theirs.body.id).not.toBe(made.body.id);
  // Two values, or an empty one, are refused.
  expect((await call(orgA, 'GET', `/v1/browsers/profiles?external_id=a&external_id=b`)).status).toBe(400);
  expect((await call(orgA, 'GET', `/v1/browsers/profiles?external_id=`)).status).toBe(400);
});

dbTest('PATCH sets, refuses another profile\'s id naming it, and clears; bad ids are 400', async () => {
  grant(orgA, true);
  const held = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `held-${tag}`, external_id: `held-${tag}` });
  const other = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `other-${tag}` });
  const clash = await call(orgA, 'PATCH', `/v1/browsers/profiles/${other.body.id}`, { external_id: `held-${tag}` });
  expect(clash.status).toBe(409);
  expect(clash.body).toMatchObject({ code: 'external_id_taken', profile_id: held.body.id });
  expect((await call(orgA, 'GET', `/v1/browsers/profiles/${other.body.id}`)).body.external_id).toBe(null);
  expect((await call(orgA, 'PATCH', `/v1/browsers/profiles/${other.body.id}`, { external_id: `other-x-${tag}` })).body.external_id).toBe(`other-x-${tag}`);
  expect((await call(orgA, 'PATCH', `/v1/browsers/profiles/${other.body.id}`, { external_id: null })).body.external_id).toBe(null);
  // A freed id can be taken again.
  expect((await call(orgA, 'PATCH', `/v1/browsers/profiles/${held.body.id}`, { external_id: null })).status).toBe(200);
  expect((await call(orgA, 'PATCH', `/v1/browsers/profiles/${other.body.id}`, { external_id: `held-${tag}` })).body.external_id).toBe(`held-${tag}`);
  for (const bad of [{ external_id: 'has space' }, { external_id: '' }, { external_id: 'x'.repeat(129) }]) {
    const r = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `bad-${tag}`, ...bad });
    expect([r.status, r.body.code]).toEqual([400, 'bad_request']);
  }
  // An id over the 64 characters a name takes needs a name of its own.
  const long = await call(orgA, 'POST', '/v1/browsers/profiles', { external_id: 'y'.repeat(100) });
  expect([long.status, long.body.code]).toEqual([400, 'bad_request']);
  const named = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `long-${tag}`, external_id: 'y'.repeat(100) });
  expect([named.status, named.body.external_id]).toEqual([201, 'y'.repeat(100)]);
  // A fresh external_id whose name is taken is still name_taken.
  const dupName = await call(orgA, 'POST', '/v1/browsers/profiles', { name: `long-${tag}`, external_id: `fresh-${tag}` });
  expect([dupName.status, dupName.body.code]).toEqual([409, 'name_taken']);
  // The refusal names the profile that holds the name.
  expect(dupName.body.profile_id).toBe(named.body.id);
});
