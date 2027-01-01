// Where the suspension gate actually bites, at the routing layer.
//
// orgSuspension.int.test.ts proves the lookup and its cache; billingGate proves
// the spend override. Neither proves the thing a reviewer should care about
// most: WHICH REQUESTS the gate lets through. That is a property of route
// registration order and of one method test in the /v1 middleware, and it was
// wrong in three places on the first pass — DELETE sailed past it, invitations
// were accepted into frozen orgs, and the whole envd exec/write channel was
// registered ahead of the mount that carries the gate.
//
// These are all assertions about the SHAPE of the policy rather than about
// live HTTP, so they run against the real predicates and the real handlers
// where possible, and against the real DB for the accept path.
//
// Run: `bun test src/orgSuspension.gate.int.test.ts`
import { expect, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { authRoute } from './api/auth';
import { _resetOrgSuspensionCache } from './orgSuspension';
import { suspensionAllows } from './writeGatePolicy';
import type { AuthCtx } from './auth';

const pg = intPg(2);
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

const orgs: string[] = [];
const users: string[] = [];

async function org(opts: { suspended?: boolean } = {}): Promise<string> {
  const id = await makeOrg(pg);
  orgs.push(id);
  if (opts.suspended) {
    await pg`INSERT INTO org_suspensions (org_id, reason, expires_at)
             VALUES (${id}, 'abuse review', now() + interval '1 day')`;
  }
  _resetOrgSuspensionCache();
  return id;
}

async function user(): Promise<{ id: string; email: string }> {
  const id = uniq('usr_gate');
  const email = `${id}@example.test`;
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${id}, 'Gate Test', ${email}, true, now(), now())`;
  users.push(id);
  return { id, email };
}

function appAs(auth: Partial<AuthCtx>) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { orgId: '', apiKeyId: null, sessionId: 'sess_test', role: 'org', ...auth } as AuthCtx);
    await next();
  });
  app.route('/v1/auth', authRoute);
  return app;
}

afterAll(async () => {
  if (DB_READY) {
    for (const id of orgs) {
      await pg`DELETE FROM bauth_invitation WHERE organization_id = ${id}`;
      await pg`DELETE FROM bauth_member WHERE organization_id = ${id}`;
      await cleanupOrg(pg, id);
    }
    for (const id of users) await pg`DELETE FROM bauth_user WHERE id = ${id}`;
  }
  await pg.end();
});

// The /v1 write middleware's allowlist. Imported rather than re-stated so a
// change to the real policy has to come through here.
describe('suspension write allowlist', () => {
  dbTest('lets a suspended org create a replacement org and switch out of it', () => {
    expect(suspensionAllows('/v1/auth/orgs')).toBe(true);
    expect(suspensionAllows('/v1/auth/orgs/switch')).toBe(true);
    expect(suspensionAllows('/v1/orgs/switch')).toBe(true);      // documented alias
  });

  dbTest('lets a member leave a suspended org', () => {
    expect(suspensionAllows('/v1/auth/orgs/leave')).toBe(true);
    expect(suspensionAllows('/v1/orgs/leave')).toBe(true);
  });

  // A freeze applied for non-payment has to leave a way to pay.
  dbTest('leaves the billing surface open', () => {
    expect(suspensionAllows('/v1/billing/checkout')).toBe(true);
    expect(suspensionAllows('/v1/billing/auto-topup')).toBe(true);
  });

  dbTest('freezes everything else, including the invite and key surfaces', () => {
    for (const p of [
      '/v1/sandboxes',
      '/v1/templates',
      '/v1/volumes',
      '/v1/auth/api-keys',
      '/v1/auth/orgs/members/invite',
      '/v1/auth/orgs/members/someone',
      // Near-misses on the allowlist entries: a prefix match would wrongly
      // open all of these.
      '/v1/auth/orgs/quota',
      '/v1/billingx/checkout',
      '/v1/auth/orgs/leave/extra',
    ]) {
      expect(suspensionAllows(p)).toBe(false);
    }
  });

  dbTest('normalises a trailing slash rather than falling open', () => {
    expect(suspensionAllows('/v1/auth/orgs/leave/')).toBe(true);
    expect(suspensionAllows('/v1/sandboxes/')).toBe(false);
  });

  // Suspension deliberately does NOT copy the tombstone's method policy. A
  // deleted tenant is winding down, so letting it shed resources is a kindness;
  // a suspended one is coming back, and "unsuspend restores it intact" is only
  // true if it cannot delete in the meantime. This asserts the two allowlists
  // really are different objects rather than one aliased to the other, which is
  // what the method split above depends on.
  dbTest('the suspension allowlist is strictly wider than the tombstone one', () => {
    const { tombstoneAllows } = require('./writeGatePolicy');
    expect(tombstoneAllows('/v1/billing/checkout')).toBe(false);
    expect(suspensionAllows('/v1/billing/checkout')).toBe(true);
    // Everything the tombstone permits, suspension permits too.
    for (const p of ['/v1/auth/orgs', '/v1/auth/orgs/switch', '/v1/auth/orgs/leave']) {
      expect(tombstoneAllows(p)).toBe(true);
      expect(suspensionAllows(p)).toBe(true);
    }
  });
});

describe('suspension covers the paths that route around the /v1 middleware', () => {
  // The bug this pins: the write gate keys on the CALLER's active org, and an
  // outsider accepting an invite is sitting in a different tenant entirely — so
  // a frozen org kept growing through every invite it had already sent.
  dbTest('an invite into a suspended org cannot be accepted', async () => {
    const frozen = await org({ suspended: true });
    const home = await org();
    const inviter = await user();
    const me = await user();
    const invId = uniq('inv');
    await pg`INSERT INTO bauth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
             VALUES (${invId}, ${frozen}, ${me.email}, 'member', 'pending',
                     now() + interval '1 day', ${inviter.id})`;

    const res = await appAs({ orgId: home, userId: me.id, orgRole: 'member' })
      .request('/v1/auth/orgs/invites/accept', {
        method: 'POST', body: JSON.stringify({ code: invId }),
        headers: { 'content-type': 'application/json' },
      });
    expect(res.status).toBe(403);
    expect((await res.json() as any).code).toBe('organization_suspended');

    // No membership was handed out, and the invite is still pending so it works
    // again once the freeze lifts.
    const [m] = await pg`SELECT count(*)::int AS n FROM bauth_member
                          WHERE organization_id = ${frozen} AND user_id = ${me.id}`;
    expect(m.n).toBe(0);
    const [inv] = await pg`SELECT status FROM bauth_invitation WHERE id = ${invId}`;
    expect(inv.status).toBe('pending');
  });

  dbTest('the same invite is acceptable once the suspension lapses', async () => {
    const frozen = await org({ suspended: true });
    const home = await org();
    const inviter = await user();
    const me = await user();
    const invId = uniq('inv');
    await pg`INSERT INTO bauth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
             VALUES (${invId}, ${frozen}, ${me.email}, 'member', 'pending',
                     now() + interval '1 day', ${inviter.id})`;
    // Only time moves — nobody clears the row.
    await pg`UPDATE org_suspensions SET expires_at = now() - interval '1 second' WHERE org_id = ${frozen}`;
    _resetOrgSuspensionCache();

    const res = await appAs({ orgId: home, userId: me.id, orgRole: 'member' })
      .request('/v1/auth/orgs/invites/accept', {
        method: 'POST', body: JSON.stringify({ code: invId }),
        headers: { 'content-type': 'application/json' },
      });
    expect(res.status).toBe(200);
    const [m] = await pg`SELECT count(*)::int AS n FROM bauth_member
                          WHERE organization_id = ${frozen} AND user_id = ${me.id}`;
    expect(m.n).toBe(1);
  });
});
