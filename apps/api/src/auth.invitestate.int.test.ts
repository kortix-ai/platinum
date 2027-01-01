// Invitation transitions, against a REAL Postgres.
//
//   1. ACCEPT IS A CAS. The /v1 accept read the invite, inserted the member if a
//      read said it was absent, then marked the invite accepted `WHERE id = …`.
//      Concurrent accepts all passed the read and all inserted: bauth_member has
//      no unique (org, user), so the user ended up a member several times. And
//      an accept racing a cancel wrote 'accepted' over the cancel.
//   2. AN EXPIRED INVITE IS NOT A PENDING ONE. createInvite deduped on
//      status='pending' alone, so re-inviting someone whose invite had expired
//      handed back the dead invite (`deduped: true`, no mail, a link that 410s),
//      and the per-org cap counted expired rows nobody could use.
//
// Run: `bun test src/auth.invitestate.int.test.ts`
import { expect, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { authRoute } from './api/auth';
import { INVITE_PENDING_CAP_PER_ORG, INVITE_TTL_MS } from './invites';
import { moveInvitation } from './inviteState';
import { dbGlobal } from './db/global';
import type { AuthCtx } from './auth';

const pg = intPg(4);

let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const orgs: string[] = [];
const users: string[] = [];

async function org(): Promise<string> {
  const id = await makeOrg(pg);
  orgs.push(id);
  return id;
}
async function user(): Promise<{ id: string; email: string }> {
  const id = uniq('usr_invst');
  const email = `${id}@example.test`;
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${id}, 'Invite State', ${email}, true, now(), now())`;
  users.push(id);
  return { id, email };
}
async function invite(orgId: string, inviterId: string, opts: { email?: string; status?: string; expiresInMs?: number } = {}): Promise<string> {
  const id = uniq('inv');
  const expires = new Date(Date.now() + (opts.expiresInMs ?? INVITE_TTL_MS));
  await pg`INSERT INTO bauth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
           VALUES (${id}, ${orgId}, ${opts.email ?? `${id}@example.test`}, 'member',
                   ${opts.status ?? 'pending'}, ${expires}, ${inviterId})`;
  return id;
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
const post = (auth: Partial<AuthCtx>, path: string, body: unknown) =>
  appAs(auth).request(`/v1/auth${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  });
const memberRows = async (orgId: string, userId: string) =>
  (await pg`SELECT count(*)::int AS n FROM bauth_member WHERE organization_id = ${orgId} AND user_id = ${userId}`)[0].n as number;
const statusOf = async (id: string) => (await pg`SELECT status FROM bauth_invitation WHERE id = ${id}`)[0]?.status;

afterAll(async () => {
  if (DB_READY) {
    for (const o of orgs) {
      await pg`DELETE FROM bauth_invitation WHERE organization_id = ${o}`;
      await pg`DELETE FROM bauth_member WHERE organization_id = ${o}`;
    }
    for (const o of orgs) await cleanupOrg(pg, o);
    for (const u of users) {
      await pg`DELETE FROM bauth_session WHERE user_id = ${u}`;
      await pg`DELETE FROM bauth_user WHERE id = ${u}`;
    }
  }
  await pg.end();
});

describe('an invite code is for the invited address, proven', () => {
  // Before: any member listed every pending invite (its id is the accept code), and an account that had only
  // REGISTERED the invited address (sign-up does not wait for verification) could accept it.
  const get = (auth: Partial<AuthCtx>, path: string) => appAs(auth).request(`/v1/auth${path}`);

  dbTest('a member cannot list the org\'s invites; an owner or admin can', async () => {
    const o = await org();
    const inviter = await user();
    const inv = await invite(o, inviter.id);
    const member = await get({ orgId: o, userId: inviter.id, orgRole: 'member' } as any, '/orgs/invites');
    expect(member.status).toBe(403);
    for (const orgRole of ['owner', 'admin']) {
      const r = await get({ orgId: o, userId: inviter.id, orgRole } as any, '/orgs/invites');
      expect(r.status).toBe(200);
      expect(((await r.json()) as any[]).map((x) => x.id)).toContain(inv);
    }
  });

  dbTest('an unverified account at the invited address cannot accept while mail is on; verified, it can', async () => {
    const o = await org();
    const inviter = await user();
    const u = await user();
    await pg`UPDATE bauth_user SET email_verified = false WHERE id = ${u.id}`;
    const inv = await invite(o, inviter.id, { email: u.email });
    const prev = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = 're_test_not_used';
    try {
      const r = await post({ orgId: 'org_elsewhere', userId: u.id }, '/orgs/invites/accept', { code: inv });
      expect(r.status).toBe(403);
      expect(((await r.json()) as any).code).toBe('email_unverified');
      expect(await memberRows(o, u.id)).toBe(0);
      expect(await statusOf(inv)).toBe('pending');
      await pg`UPDATE bauth_user SET email_verified = true WHERE id = ${u.id}`;
      const ok = await post({ orgId: 'org_elsewhere', userId: u.id }, '/orgs/invites/accept', { code: inv });
      expect(ok.status).toBe(200);
      expect(await memberRows(o, u.id)).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = prev;
    }
  });
});

describe('who is an admin stays an owner\'s call', () => {
  // Before: role changes were owner-only, but an admin could remove another admin and invite (or re-role an
  // invite to) admin, which made and unmade admins without an owner.
  const req = (auth: Partial<AuthCtx>, method: string, path: string, body?: unknown) => appAs(auth).request(`/v1/auth${path}`, {
    method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  });
  const member = async (orgId: string, userId: string, role: string) =>
    pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${uniq('mem')}, ${orgId}, ${userId}, ${role}, now())`;

  dbTest('an admin cannot remove another admin; an owner can; an admin still removes a member', async () => {
    const o = await org();
    const [own, adm, adm2, mem] = [await user(), await user(), await user(), await user()];
    await member(o, own.id, 'owner'); await member(o, adm.id, 'admin'); await member(o, adm2.id, 'admin'); await member(o, mem.id, 'member');
    const asAdmin = { orgId: o, userId: adm.id, orgRole: 'admin' } as any;
    const r = await req(asAdmin, 'DELETE', `/orgs/members/${adm2.id}`);
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).code).toBe('owner_required');
    expect(await memberRows(o, adm2.id)).toBe(1);
    expect((await req(asAdmin, 'DELETE', `/orgs/members/${mem.id}`)).status).toBe(200);
    expect((await req({ orgId: o, userId: own.id, orgRole: 'owner' } as any, 'DELETE', `/orgs/members/${adm2.id}`)).status).toBe(200);
    expect(await memberRows(o, adm2.id)).toBe(0);
  });

  dbTest('an admin cannot invite an admin or turn an invite into an admin one; an owner can', async () => {
    const o = await org();
    const [own, adm] = [await user(), await user()];
    await member(o, own.id, 'owner'); await member(o, adm.id, 'admin');
    const asAdmin = { orgId: o, userId: adm.id, orgRole: 'admin' } as any;
    const r = await req(asAdmin, 'POST', '/orgs/members/invite', { email: `${uniq('new')}@example.test`, role: 'admin' });
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).code).toBe('owner_required');
    const inv = await invite(o, own.id);
    expect((await req(asAdmin, 'PATCH', `/orgs/invites/${inv}`, { role: 'admin' })).status).toBe(403);
    expect((await req({ orgId: o, userId: own.id, orgRole: 'owner' } as any, 'PATCH', `/orgs/invites/${inv}`, { role: 'admin' })).status).toBe(200);
  });
});

describe('accepting an invite is a guarded transition', () => {
  dbTest('ten concurrent accepts of one invite make ONE member and one success', async () => {
    const o = await org();
    const owner = await user();
    const u = await user();
    const inv = await invite(o, owner.id, { email: u.email });
    const rs = await Promise.all(Array.from({ length: 10 }, () =>
      post({ orgId: 'org_elsewhere', userId: u.id }, '/orgs/invites/accept', { code: inv })));
    const codes = rs.map((r) => r.status);
    expect(codes.filter((c) => c === 200).length).toBe(1);
    expect(codes.filter((c) => c !== 200).every((c) => c === 409)).toBe(true);
    expect(await memberRows(o, u.id)).toBe(1);
    expect(await statusOf(inv)).toBe('accepted');
  });

  dbTest('two different pending invites for one user still make one member', async () => {
    const o = await org();
    const owner = await user();
    const u = await user();
    const a = await invite(o, owner.id, { email: u.email });
    const b = await invite(o, owner.id, { email: u.email });
    await Promise.all([
      post({ orgId: 'org_elsewhere', userId: u.id }, '/orgs/invites/accept', { code: a }),
      post({ orgId: 'org_elsewhere', userId: u.id }, '/orgs/invites/accept', { code: b }),
    ]);
    expect(await memberRows(o, u.id)).toBe(1);
  });

  dbTest('a cancelled invite is not resurrected as accepted', async () => {
    const o = await org();
    const owner = await user();
    const inv = await invite(o, owner.id, { status: 'cancelled' });
    expect(await dbGlobal.transaction((tx) => moveInvitation(tx, inv, 'accepted'))).toBe(false);
    expect(await statusOf(inv)).toBe('cancelled');
  });

  dbTest('an expired pending invite cannot be accepted', async () => {
    const o = await org();
    const owner = await user();
    const inv = await invite(o, owner.id, { expiresInMs: -60_000 });
    expect(await dbGlobal.transaction((tx) => moveInvitation(tx, inv, 'accepted'))).toBe(false);
    expect(await statusOf(inv)).toBe('pending');
  });
});

describe('only a pending invite can be revoked', () => {
  const revoke = (orgId: string, userId: string, id: string) =>
    appAs({ orgId, userId, orgRole: 'owner' }).request(`/v1/auth/orgs/invites/${id}`, { method: 'DELETE' });
  const audited = async (id: string) =>
    Number((await pg`
      SELECT (SELECT count(*) FROM audit_events WHERE action = 'org.invite_revoked' AND resource_id = ${id})
           + (SELECT count(*) FROM audit_outbox WHERE payload->>'action' = 'org.invite_revoked' AND payload->>'resourceId' = ${id}) AS n`)[0].n);

  dbTest('one that was accepted, declined or cancelled is 409, keeps its record and is not audited', async () => {
    const o = await org();
    const owner = await user();
    for (const status of ['accepted', 'rejected', 'cancelled']) {
      const inv = await invite(o, owner.id, { status });
      const r = await revoke(o, owner.id, inv);
      expect({ status, code: r.status, body: await r.json() }).toEqual({ status, code: 409, body: { error: `invite already ${status}`, code: 'invite_not_pending' } });
      expect(await statusOf(inv)).toBe(status);
      expect(await audited(inv)).toBe(0);
    }
  });

  dbTest('a pending one is removed, expired or not', async () => {
    const o = await org();
    const owner = await user();
    for (const expiresInMs of [60_000, -60_000]) {
      const inv = await invite(o, owner.id, { expiresInMs });
      const r = await revoke(o, owner.id, inv);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ok: true });
      expect(await statusOf(inv)).toBeUndefined();
      expect(await audited(inv)).toBe(1);
    }
  });

  dbTest('a revoke that waits on an accept does not remove what the accept made', async () => {
    const o = await org();
    const owner = await user();
    const inv = await invite(o, owner.id);
    let revoked!: Promise<Response>;
    await dbGlobal.transaction(async (tx) => {
      expect(await moveInvitation(tx, inv, 'accepted')).toBe(true);
      revoked = Promise.resolve(revoke(o, owner.id, inv));
      // Commit only once the delete is waiting on this row.
      for (let i = 0; ; i++) {
        const [w] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity
                              WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE 'delete from "bauth_invitation"%'`;
        if (w.n > 0) break;
        if (i > 200) throw new Error('the revoke never waited on the invite');
        await Bun.sleep(20);
      }
    });
    expect((await revoked).status).toBe(409);
    expect(await statusOf(inv)).toBe('accepted');
  });
});

describe('an expired invite does not block a re-invite', () => {
  dbTest('re-inviting after expiry creates a fresh invite instead of returning the dead one', async () => {
    const o = await org();
    const owner = await user();
    await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
             VALUES (${uniq('mem')}, ${o}, ${owner.id}, 'owner', now())`;
    const email = `${uniq('reinv')}@example.test`;
    const dead = await invite(o, owner.id, { email, expiresInMs: -60_000 });
    const r = await post({ orgId: o, userId: owner.id, orgRole: 'owner' }, '/orgs/members/invite', { email });
    expect(r.status).toBe(200);
    const body = await r.json() as any;
    expect(body.deduped).toBeUndefined();
    expect(body.id).not.toBe(dead);
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  dbTest('expired invites do not count against the pending cap', async () => {
    const o = await org();
    const owner = await user();
    await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
             VALUES (${uniq('mem')}, ${o}, ${owner.id}, 'owner', now())`;
    for (let i = 0; i < INVITE_PENDING_CAP_PER_ORG; i++) await invite(o, owner.id, { expiresInMs: -60_000 });
    const r = await post({ orgId: o, userId: owner.id, orgRole: 'owner' }, '/orgs/members/invite',
      { email: `${uniq('cap')}@example.test` });
    expect(r.status).toBe(200);
  });
});

describe('revoking an invite does not refill the mail budget', () => {
  dbTest('invite -> revoke -> re-invite to one address stops at the per-org mailbox budget', async () => {
    const { INVITE_SEND_LIMITS } = await import('./invites');
    const o = await org();
    const owner = await user();
    await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
             VALUES (${uniq('mem')}, ${o}, ${owner.id}, 'owner', now())`;
    const as = { orgId: o, userId: owner.id, orgRole: 'owner' as const };
    const email = `${uniq('bomb')}@example.test`;
    for (let i = 0; i < INVITE_SEND_LIMITS.orgMailbox.burst; i++) {
      const r = await post(as, '/orgs/members/invite', { email });
      expect(r.status).toBe(200);
      const { id, deduped } = await r.json() as any;
      expect(deduped).toBeUndefined();
      const del = await appAs(as).request(`/v1/auth/orgs/invites/${id}`, { method: 'DELETE' });
      expect(del.status).toBeLessThan(300);
    }
    const r = await post(as, '/orgs/members/invite', { email });
    expect(r.status).toBe(429);
    expect(((await r.json()) as any).code).toBe('invite_rate_limited');
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    // nothing was written for the refused one
    expect((await pg`SELECT count(*)::int AS n FROM bauth_invitation WHERE organization_id = ${o}`)[0].n).toBe(0);
  });
});
