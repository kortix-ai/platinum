// POST /v1/auth/orgs with `api_key` (one key for the new org, shown once),
// against a REAL Postgres: the default answer is unchanged, the key and the org
// commit together, and every caller that may not have one is refused with
// nothing made.
//
// Run: `bun test src/auth.orgcreatekey.int.test.ts`
import { afterAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { authRoute } from './api/auth';
import { authenticate } from './auth';
import { _resetOrgSuspensionCache } from './orgSuspension';
import { _resetOrgTombstoneCache } from './orgTombstone';
import { requiredScope } from './scopes';
import { sha256Hex } from './crypto';
import { __setConfigValueForTest, K } from './config';
import type { AuthCtx } from './auth';

const pg = intPg(2);
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const users: string[] = [];
const homes: string[] = [];
const HOUR = 3_600_000;

/** A person with a home org, and a key of that org as authenticate() would describe it. */
async function caller(key: { expiresAt?: Date; revoked?: boolean; oidc?: boolean } = {}) {
  const orgId = await makeOrg(pg, { internal: true });
  const userId = uniq('usr_ock');
  const apiKeyId = uniq('key_ock');
  homes.push(orgId); users.push(userId);
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${userId}, 'Org Create Key', ${userId + '@example.test'}, true, now(), now())`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${uniq('mem')}, ${orgId}, ${userId}, 'owner', now())`;
  let trust: string | null = null;
  if (key.oidc) {
    trust = uniq('oidt');
    await pg`INSERT INTO oidc_trusts (id, org_id, issuer, audience, subject_pattern, claims, scopes, ttl_seconds)
             VALUES (${trust}, ${orgId}, 'https://ci.example.test', 'platinum', 'x', ${pg.json({})}, ${pg.json(['*'])}, 3600)`;
  }
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name, expires_at, revoked_at, oidc_trust_id)
           VALUES (${apiKeyId}, ${orgId}, ${userId}, ${'pt_live_' + apiKeyId}, ${'0'.repeat(64)}, ${pg.json(['*'])}, 'caller',
                   ${key.expiresAt ?? null}, ${key.revoked ? new Date() : null}, ${trust})`;
  _resetOrgSuspensionCache(); _resetOrgTombstoneCache();
  return { orgId, userId, apiKeyId, role: 'org', orgRole: 'owner', scopes: ['*'] } as AuthCtx;
}

async function create(auth: AuthCtx, body: unknown, idemKey?: string) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.onError((e: any, c: any) => c.json({ code: e?.name === 'ZodError' ? 'bad_request' : 'internal', error: String(e) }, e?.name === 'ZodError' ? 400 : 500));
  app.route('/v1/auth', authRoute);
  const res = await app.request('/v1/auth/orgs', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(idemKey ? { 'idempotency-key': idemKey } : {}) } });
  return { status: res.status, json: (await res.json()) as any };
}

/** The orgs this person was made a member of besides their home. */
const madeBy = async (a: AuthCtx) => pg`SELECT organization_id AS id FROM bauth_member WHERE user_id = ${a.userId!} AND organization_id <> ${a.orgId}`;
const keysOf = async (orgId: string) => pg`SELECT id, user_id, prefix, hash, scopes, name, expires_at, revoked_at, parent_key_id FROM api_keys WHERE org_id = ${orgId}`;

/** A refusal: the status and code, no org, no key, no token in the answer. */
async function refused(a: AuthCtx, status: number, code: string, key: unknown = { name: 'cli' }) {
  const r = await create(a, { name: 'Side Org', api_key: key });
  expect({ status: r.status, code: r.json.code }).toEqual({ status, code });
  expect(JSON.stringify(r.json)).not.toContain('pt_live_');
  expect(await madeBy(a)).toHaveLength(0);
  expect(await keysOf(a.orgId)).toHaveLength(1);   // the caller's own
  return r.json;
}

afterAll(async () => {
  if (DB_READY && users.length) {
    const made = (await pg`SELECT DISTINCT organization_id AS id FROM bauth_member WHERE user_id = ANY(${users})`).map((r: any) => r.id as string);
    for (const id of new Set([...made, ...homes])) {
      await pg`DELETE FROM audit_events WHERE org_id = ${id}`;
      await pg`DELETE FROM api_keys WHERE org_id = ${id}`;
      await pg`DELETE FROM oidc_trusts WHERE org_id = ${id}`;
      await pg`DELETE FROM org_suspensions WHERE org_id = ${id}`;
      await pg`DELETE FROM org_tombstones WHERE org_id = ${id}`;
      await pg`DELETE FROM bauth_member WHERE organization_id = ${id}`;
      await cleanupOrg(pg, id);
    }
    await pg`DELETE FROM bauth_user WHERE id = ANY(${users})`;
  }
  await pg.end();
});

describe('POST /v1/auth/orgs with api_key', () => {
  dbTest('without api_key the answer is what it was, and no key is made', async () => {
    const a = await caller();
    const r = await create(a, { name: 'Side Org' });
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(['id', 'my_role', 'name', 'slug']);
    expect(await keysOf(r.json.id)).toHaveLength(0);
  });

  dbTest('with it: one full-access key of the new org, owned by the caller, stored as a hash, that signs in', async () => {
    const a = await caller();
    const r = await create(a, { name: 'Side Org', api_key: { name: 'cli' } });
    expect(r.status).toBe(200);
    const { api_key: key, ...org } = r.json;
    expect(org).toEqual({ id: org.id, name: 'Side Org', slug: org.slug, my_role: 'owner' });
    expect(Object.keys(key).sort()).toEqual(['expiresAt', 'id', 'name', 'prefix', 'scopes', 'token']);
    const rows = await keysOf(org.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: key.id, user_id: a.userId, prefix: key.prefix, scopes: ['*'], name: 'cli', expires_at: null, hash: await sha256Hex(key.token) });
    expect(await authenticate(key.token)).toMatchObject({ orgId: org.id, userId: a.userId, apiKeyId: key.id, orgRole: 'owner', scopes: ['*'], role: 'org' });
    // Nothing new in the org the call came from.
    expect(await keysOf(a.orgId)).toHaveLength(1);
  });

  dbTest('both the org and the key are in the new org\'s audit log, without the token', async () => {
    const a = await caller();
    const { json } = await create(a, { name: 'Side Org', api_key: { name: 'cli' } });
    const rows = await pg`SELECT action, resource_id, actor_user_id, api_key_id, metadata FROM audit_events WHERE org_id = ${json.id} ORDER BY action`;
    expect(rows.map((r: any) => [r.action, r.resource_id, r.actor_user_id, r.api_key_id])).toEqual([
      ['apikey.created', json.api_key.id, a.userId, a.apiKeyId],
      ['org.create', json.id, a.userId, a.apiKeyId],
    ]);
    expect(JSON.stringify(rows)).not.toContain(json.api_key.token);
  });

  dbTest('one transaction: when the key cannot be stored, there is no org either', async () => {
    const a = await caller();
    await pg.unsafe(`CREATE FUNCTION ock_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no key today'; END $$`);
    await pg.unsafe(`CREATE TRIGGER ock_refuse BEFORE INSERT ON api_keys FOR EACH ROW WHEN (NEW.name = 'ock-refuse') EXECUTE FUNCTION ock_refuse()`);
    try {
      expect((await create(a, { name: 'Side Org', api_key: { name: 'ock-refuse' } })).status).toBe(500);
      expect(await madeBy(a)).toHaveLength(0);
    } finally {
      await pg.unsafe(`DROP TRIGGER ock_refuse ON api_keys`);
      await pg.unsafe(`DROP FUNCTION ock_refuse()`);
    }
  });
});

describe('the new key never outlives the key that asked for it', () => {
  dbTest('no expiry named: the caller key\'s own is taken', async () => {
    const until = new Date(Date.now() + HOUR);
    const r = await create(await caller({ expiresAt: until }), { name: 'Side Org', api_key: { name: 'cli' } });
    expect(r.json.api_key.expiresAt).toBe(until.toISOString());
    expect((await keysOf(r.json.id))[0].expires_at.toISOString()).toBe(until.toISOString());
  });

  dbTest('an earlier expiry is kept; a later one, and "never", are refused', async () => {
    const until = new Date(Date.now() + 2 * HOUR), sooner = new Date(Date.now() + HOUR).toISOString();
    const ok = await create(await caller({ expiresAt: until }), { name: 'Side Org', api_key: { name: 'cli', expires_at: sooner } });
    expect(ok.json.api_key.expiresAt).toBe(sooner);
    const later = await refused(await caller({ expiresAt: until }), 403, 'expiry_exceeds_caller', { name: 'cli', expires_at: new Date(+until + 1000).toISOString() });
    expect(later.max_expires_at).toBe(until.toISOString());
    await refused(await caller({ expiresAt: until }), 403, 'expiry_exceeds_caller', { name: 'cli', expires_at: null });
  });

  dbTest('a caller key revoked or expired since it signed in makes nothing', async () => {
    await refused(await caller({ revoked: true }), 401, 'unauthorized');
    await refused(await caller({ expiresAt: new Date(Date.now() - 1000) }), 401, 'unauthorized');
    // Nor does it learn whether its user is at the cap.
    __setConfigValueForTest(K.MAX_ORGS_PER_USER, 1);
    try { await refused(await caller({ revoked: true }), 401, 'unauthorized'); } finally { __setConfigValueForTest(K.MAX_ORGS_PER_USER, undefined); }
  });
});

describe('who is refused, as on POST /v1/auth/api-keys', () => {
  dbTest("an OAuth app's token", async () => {
    await refused({ ...await caller(), oauth: true }, 403, 'oauth_forbidden');
  });
  dbTest('an impersonation session, which still makes an org without a key', async () => {
    const a = { ...await caller(), apiKeyId: null, scopes: undefined, sessionId: 'ses_1', impersonatedBy: 'usr_admin' } as AuthCtx;
    await refused(a, 403, 'impersonated_session');
    expect((await create(a, { name: 'Side Org' })).status).toBe(200);
  });
  dbTest('a key minted by an OIDC exchange', async () => {
    await refused(await caller({ oidc: true }), 403, 'oidc_key_forbidden');
  });
  dbTest('a scoped key, by the route and by the /v1 scope gate', async () => {
    await refused({ ...await caller(), scopes: ['sandboxes:*'] }, 403, 'insufficient_scope');
    await refused({ ...await caller(), scopes: ['sandbox:sbx_1'] }, 403, 'insufficient_scope');
    expect(requiredScope('POST', '/v1/auth/orgs').resource).toBeNull();
  });
  dbTest('a key tied to no user', async () => {
    const a = await caller();
    const r = await create({ ...a, userId: undefined }, { name: 'Side Org', api_key: { name: 'cli' } });
    expect(r.status).toBe(403);
    expect(await madeBy(a)).toHaveLength(0);
  });
  dbTest('a caller in a suspended org, which still makes an org without a key', async () => {
    const a = await caller();
    await pg`INSERT INTO org_suspensions (org_id, reason, expires_at) VALUES (${a.orgId}, 'abuse review', now() + interval '1 day')`;
    await refused(a, 403, 'organization_suspended');
    expect((await create(a, { name: 'Side Org' })).status).toBe(200);
  });
  dbTest('a caller in a deleted org, which still makes an org without a key', async () => {
    const a = await caller();
    await pg`INSERT INTO org_tombstones (org_id) VALUES (${a.orgId})`;
    await refused(a, 410, 'organization_deleted');
    expect((await create(a, { name: 'Side Org' })).status).toBe(200);
  });
  dbTest('a bad key request: no name, a past or malformed expiry', async () => {
    for (const key of [{}, { name: '' }, { name: 'cli', expires_at: '2020-01-01T00:00:00Z' }, { name: 'cli', expires_at: 'soon' }, true]) {
      await refused(await caller(), 400, 'bad_request', key);
    }
  });
});

describe('a create whose answer was lost, sent again with its Idempotency-Key', () => {
  const body = { name: 'Side Org', api_key: { name: 'cli' } };

  dbTest('finds the first org and key and makes neither again; the token is not handed over twice', async () => {
    const a = await caller();
    const first = await create(a, body, 'try-of-today');
    const again = await create(a, body, 'try-of-today');
    expect(first.json.api_key.token).toStartWith('pt_live_');
    expect(again).toEqual({ status: 200, json: { ...first.json, api_key: { ...first.json.api_key, token: null } } });
    expect(await madeBy(a)).toHaveLength(1);
    expect(await keysOf(first.json.id)).toHaveLength(1);
    // Without a key the caller asked for two, and another key is another create.
    expect((await create(a, body)).json.id).not.toBe(first.json.id);
    expect((await create(a, body, 'try-of-tomorrow')).json.id).not.toBe(first.json.id);
  });

  dbTest('eight at once make one org and one key, and one answer has the token', async () => {
    const a = await caller();
    const all = await Promise.all(Array.from({ length: 8 }, () => create(a, body, 'all-at-once')));
    expect(all.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(new Set(all.map((r) => r.json.id)).size).toBe(1);
    expect(all.filter((r) => r.json.api_key.token)).toHaveLength(1);
    expect(await madeBy(a)).toHaveLength(1);
    expect(await keysOf(all[0].json.id)).toHaveLength(1);
  });

  dbTest('the first create may have filled the cap: the repeat is still answered', async () => {
    const a = await caller();
    const first = await create(a, body, 'fills-the-cap');
    __setConfigValueForTest(K.MAX_ORGS_PER_USER, 1);
    try {
      expect((await create(a, body, 'another-org')).json.code).toBe('org_limit_reached');
      expect((await create(a, body, 'fills-the-cap')).json.id).toBe(first.json.id);
    } finally { __setConfigValueForTest(K.MAX_ORGS_PER_USER, undefined); }
  });

  dbTest('the same key for another name, without the key, by another user, or of a deleted org', async () => {
    const a = await caller();
    const first = await create(a, body, 'one-key-only');
    for (const other of [{ ...body, name: 'Other Org' }, { name: body.name }]) {
      const r = await create(a, other, 'one-key-only');
      expect({ status: r.status, code: r.json.code }).toEqual({ status: 409, code: 'idempotency_key_reused' });
    }
    expect(await madeBy(a)).toHaveLength(1);
    const b = await create(await caller(), body, 'one-key-only');
    expect(b.status).toBe(200);
    expect(b.json.id).not.toBe(first.json.id);
    await pg`INSERT INTO org_tombstones (org_id) VALUES (${first.json.id})`;
    expect((await create(a, body, 'one-key-only')).json.code).toBe('idempotency_key_reused');
    expect((await create(a, body, 'short')).json.code).toBe('idempotency_key_invalid');
  });
});
