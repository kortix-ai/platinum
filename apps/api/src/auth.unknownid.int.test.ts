// Account mutations on an id that is not this org's are 404 and leave no audit
// row — against a REAL Postgres, because "no row was changed" is the property.
//
// The giga eval (errors.account_routes_machine_codes, dev 2026-10-16) found all
// three answering 200 {ok:true} for a made-up id, AND writing the audit row:
// org B's DELETE of org A's key id came back 200 with an `apikey.revoked` event
// in B's log, while the key kept working. Isolation held; the answer and the
// audit trail lied.
//
// Run: `bun test src/auth.unknownid.int.test.ts`
import { expect, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { authRoute } from './api/auth';
import type { AuthCtx } from './auth';

const pg = intPg(2);

let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const orgs: string[] = [];
const users: string[] = [];

async function org(): Promise<string> {
  const id = await makeOrg(pg);
  orgs.push(id);
  return id;
}

async function owner(orgId: string): Promise<string> {
  const id = uniq('usr_uid');
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${id}, 'Unknown Id Test', ${id + '@example.test'}, true, now(), now())`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
           VALUES (${uniq('mem')}, ${orgId}, ${id}, 'owner', now())`;
  users.push(id);
  return id;
}

async function apiKey(orgId: string): Promise<string> {
  const id = uniq('key_uid');
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
           VALUES (${id}, ${orgId}, ${'pt_live_' + id}, ${'0'.repeat(64)}, ${pg.json(['*'])}, 'unknown-id test')`;
  return id;
}

async function invite(orgId: string, inviterId: string): Promise<string> {
  const id = uniq('inv_uid');
  await pg`INSERT INTO bauth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
           VALUES (${id}, ${orgId}, ${id + '@example.test'}, 'member', 'pending', now() + interval '1 day', ${inviterId})`;
  return id;
}

function appAs(orgId: string, userId: string) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { orgId, userId, apiKeyId: null, role: 'org', orgRole: 'owner' } as AuthCtx);
    await next();
  });
  app.route('/v1/auth', authRoute);
  return app;
}

const auditRows = async (orgId: string, action: string, resourceId: string) => {
  const [{ n }] = await pg`
    SELECT (SELECT count(*) FROM audit_events WHERE org_id = ${orgId} AND action = ${action} AND resource_id = ${resourceId})
         + (SELECT count(*) FROM audit_outbox WHERE payload->>'orgId' = ${orgId} AND payload->>'action' = ${action}
                                                AND payload->>'resourceId' = ${resourceId}) AS n`;
  return Number(n);
};

afterAll(async () => {
  if (DB_READY) {
    for (const id of orgs) {
      await pg`DELETE FROM audit_events WHERE org_id = ${id}`;
      await pg`DELETE FROM api_keys WHERE org_id = ${id}`;
      await pg`DELETE FROM bauth_invitation WHERE organization_id = ${id}`;
      await pg`DELETE FROM bauth_member WHERE organization_id = ${id}`;
      await cleanupOrg(pg, id);
    }
    for (const id of users) await pg`DELETE FROM bauth_user WHERE id = ${id}`;
  }
  await pg.end();
});

describe('account mutations on an id that is not this org\'s', () => {
  dbTest('DELETE /api-keys/:id: unknown is 404; another org\'s is 404, unrevoked and unaudited', async () => {
    const a = await org(); const b = await org();
    const ua = await owner(a); const ub = await owner(b);
    const keyA = await apiKey(a);

    const unknown = await appAs(b, ub).request('/v1/auth/api-keys/key_01GIGANOTAREALKEYID', { method: 'DELETE' });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as any).code).toBe('api_key_not_found');

    const foreign = await appAs(b, ub).request(`/v1/auth/api-keys/${keyA}`, { method: 'DELETE' });
    expect(foreign.status).toBe(404);
    const [k] = await pg`SELECT revoked_at FROM api_keys WHERE id = ${keyA}`;
    expect(k.revoked_at).toBeNull();
    expect(await auditRows(b, 'apikey.revoked', keyA)).toBe(0);

    // The positive control: the owner's own revoke still works and is audited.
    const own = await appAs(a, ua).request(`/v1/auth/api-keys/${keyA}`, { method: 'DELETE' });
    expect(own.status).toBe(200);
    const [k2] = await pg`SELECT revoked_at FROM api_keys WHERE id = ${keyA}`;
    expect(k2.revoked_at).not.toBeNull();
    expect(await auditRows(a, 'apikey.revoked', keyA)).toBe(1);
  });

  dbTest('PATCH /orgs/members/:userId: a non-member is 404 and unaudited', async () => {
    const a = await org(); const b = await org();
    const ua = await owner(a); const ub = await owner(b);
    for (const target of ['user_01GIGANOTAREALUSER', ua]) {
      const res = await appAs(b, ub).request(`/v1/auth/orgs/members/${target}`, {
        method: 'PATCH', body: JSON.stringify({ role: 'member' }), headers: { 'content-type': 'application/json' },
      });
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).code).toBe('member_not_found');
      expect(await auditRows(b, 'org.member_role_updated', target)).toBe(0);
    }
    // A's owner was not touched from B.
    const [m] = await pg`SELECT role FROM bauth_member WHERE organization_id = ${a} AND user_id = ${ua}`;
    expect(m.role).toBe('owner');
  });

  dbTest('DELETE /orgs/invites/:id: unknown or another org\'s is 404, the invite survives, nothing is audited', async () => {
    const a = await org(); const b = await org();
    const ua = await owner(a); const ub = await owner(b);
    const invA = await invite(a, ua);
    for (const id of ['inv_01GIGANOTAREALINVITE', invA]) {
      const res = await appAs(b, ub).request(`/v1/auth/orgs/invites/${id}`, { method: 'DELETE' });
      expect(res.status).toBe(404);
      expect(((await res.json()) as any).code).toBe('invite_not_found');
      expect(await auditRows(b, 'org.invite_revoked', id)).toBe(0);
    }
    const [inv] = await pg`SELECT id FROM bauth_invitation WHERE id = ${invA}`;
    expect(inv?.id).toBe(invA);

    const own = await appAs(a, ua).request(`/v1/auth/orgs/invites/${invA}`, { method: 'DELETE' });
    expect(own.status).toBe(200);
    expect(await auditRows(a, 'org.invite_revoked', invA)).toBe(1);
  });
});
