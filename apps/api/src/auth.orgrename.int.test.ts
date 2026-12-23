// PATCH /v1/auth/orgs/current (rename the caller's own org), against a REAL
// Postgres: who may, what is written, and that a refusal writes nothing.
//
// Run: `bun test src/auth.orgrename.int.test.ts`
import { afterAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { authRoute } from './api/auth';
import { _resetOrgSuspensionCache } from './orgSuspension';
import { _resetOrgTombstoneCache } from './orgTombstone';
import { requiredScope } from './scopes';
import { suspensionAllows, tombstoneAllows } from './writeGatePolicy';
import type { AuthCtx } from './auth';

const pg = intPg(2);
const PATH = '/v1/auth/orgs/current';
const orgs: string[] = [];

async function org(): Promise<string> {
  const id = await makeOrg(pg, { internal: true });
  orgs.push(id);
  _resetOrgSuspensionCache();
  _resetOrgTombstoneCache();
  return id;
}

async function rename(auth: Partial<AuthCtx> & { orgId: string }, body: unknown = { name: 'New Name' }) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { apiKeyId: 'key_rename', userId: 'usr_rename', role: 'org', orgRole: 'owner', scopes: ['*'], ...auth } as AuthCtx);
    await next();
  });
  app.onError((e: any, c: any) => c.json({ code: e?.name === 'ZodError' ? 'bad_request' : 'internal' }, e?.name === 'ZodError' ? 400 : 500));
  app.route('/v1/auth', authRoute);
  const res = await app.request(PATH, { method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  return { status: res.status, json: (await res.json()) as any };
}

const row = async (id: string) => (await pg`SELECT name, slug, logo, metadata FROM bauth_organization WHERE id = ${id}`)[0];
const audits = async (id: string) => pg`SELECT metadata, api_key_id, resource_id FROM audit_events WHERE org_id = ${id} AND action = 'org.renamed'`;

/** A refusal: the status and code, the old name kept, nothing audited. */
async function refused(id: string, auth: Partial<AuthCtx>, status: number, code: string, body?: unknown) {
  const r = await rename({ orgId: id, ...auth }, body);
  expect({ status: r.status, code: r.json.code }).toEqual({ status, code });
  expect((await row(id)).name).toBe('test org');
  expect(await audits(id)).toHaveLength(0);
}

afterAll(async () => {
  if (DB_READY) {
    for (const id of orgs) {
      await pg`DELETE FROM audit_events WHERE org_id = ${id}`;
      await pg`DELETE FROM org_suspensions WHERE org_id = ${id}`;
      await pg`DELETE FROM org_tombstones WHERE org_id = ${id}`;
      await cleanupOrg(pg, id);
    }
  }
  await pg.end();
});

describe('PATCH /v1/auth/orgs/current', () => {
  dbTest('an owner and an admin rename their own org, and each rename is audited', async () => {
    const id = await org();
    const other = await org();
    const r = await rename({ orgId: id }, { name: '  Acme  ' });
    expect(r).toEqual({ status: 200, json: { id, name: 'Acme', slug: id, my_role: 'owner' } });
    expect((await rename({ orgId: id, orgRole: 'admin' }, { name: 'Acme Two' })).status).toBe(200);
    expect((await row(id)).name).toBe('Acme Two');
    expect((await row(other)).name).toBe('test org');
    const seen = await audits(id);
    expect(seen.map((a: any) => a.metadata).sort((a: any, b: any) => a.to.length - b.to.length))
      .toEqual([{ from: 'test org', to: 'Acme' }, { from: 'Acme', to: 'Acme Two' }]);
    expect(seen.every((a: any) => a.resource_id === id && a.api_key_id === 'key_rename')).toBe(true);
  });

  dbTest('only the name is read: slug, logo and metadata in the body change nothing', async () => {
    const id = await org();
    const before = await row(id);
    const r = await rename({ orgId: id }, { name: 'Acme', slug: 'taken', logo: 'x', metadata: { internal: 'false', postpaid: 'true' }, id: 'org_other' });
    expect(r.status).toBe(200);
    expect(await row(id)).toEqual({ ...before, name: 'Acme' });
  });

  dbTest('a member, and a key tied to no user, are refused', async () => {
    const id = await org();
    await refused(id, { orgRole: 'member' }, 403, 'forbidden');
    await refused(id, { orgRole: undefined, userId: undefined }, 403, 'forbidden');
    // A bare operator token has no role in the org.
    await refused(id, { role: 'admin', orgRole: undefined, userId: undefined, scopes: undefined }, 403, 'forbidden');
  });

  dbTest("an OAuth app's token is refused, whatever its user's role and scopes", async () => {
    await refused(await org(), { oauth: true }, 403, 'oauth_forbidden');
  });

  dbTest('a scoped key is refused, by the route and by the /v1 scope gate', async () => {
    const id = await org();
    await refused(id, { scopes: ['sandboxes:*', 'templates:*'] }, 403, 'insufficient_scope');
    await refused(id, { scopes: ['sandbox:sbx_1'] }, 403, 'insufficient_scope');
    expect(requiredScope('PATCH', PATH).resource).toBeNull();
  });

  dbTest('a suspended org is refused, by the route and by the /v1 write gate', async () => {
    const id = await org();
    await pg`INSERT INTO org_suspensions (org_id, reason, expires_at) VALUES (${id}, 'abuse review', now() + interval '1 day')`;
    await refused(id, {}, 403, 'organization_suspended');
    await refused(id, { role: 'admin' }, 403, 'organization_suspended');
    expect(suspensionAllows(PATH)).toBe(false);
    expect(suspensionAllows('/v1/orgs/current')).toBe(false);
  });

  dbTest('a deleted org is refused, by the route and by the /v1 write gate', async () => {
    const id = await org();
    await pg`INSERT INTO org_tombstones (org_id) VALUES (${id})`;
    await refused(id, {}, 410, 'organization_deleted');
    await refused(id, { role: 'admin' }, 410, 'organization_deleted');
    expect(tombstoneAllows(PATH)).toBe(false);
    expect(tombstoneAllows('/v1/orgs/current')).toBe(false);
  });

  dbTest('a name outside 2 to 80 characters after trimming is a 400', async () => {
    const id = await org();
    for (const body of [{}, { name: 'a' }, { name: ' a ' }, { name: 'x'.repeat(81) }, { name: 7 }]) {
      await refused(id, {}, 400, 'bad_request', body);
    }
    expect((await rename({ orgId: id }, { name: 'x'.repeat(80) })).status).toBe(200);
  });
});
