// POST /api/auth/organization/invite-member is held to the same invitation send
// budgets as POST /v1/auth/orgs/members/invite (invites.ts takeInviteSend).
//
// The better-auth route never passes createInvite, so before this its only
// limit was the plugin's per-org pending cap: invite -> cancel -> re-invite
// wrote invitations to any address without bound. The budgets are taken in the
// organization plugin's beforeCreateInvitation hook, which only a NEW invitation
// reaches. The end-to-end route is auth.invitemember.int.test.ts (real
// Postgres); this file pins the hook as configured and the library contract it
// relies on. An inviter whose own address is unverified is refused before any
// budget is taken, as on /v1.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// The inviter's bauth_user row, as invites.ts inviterEmailVerified reads it.
let inviterRows: Array<{ emailVerified: boolean }> = [{ emailVerified: true }];
mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => inviterRows }) }) }),
    execute: async () => [],
  },
  sql: {},
  url: '',
}));

const { auth } = await import('./auth/index');
const { INVITE_SEND_LIMITS } = await import('./invites');
const { __resetBucketsForTest } = await import('./rateLimit');

const hooks = (auth.options.plugins as any[])
  .find((p) => p?.id === 'organization')?.options?.organizationHooks;

// The argument better-auth's crud-invites.mjs passes.
const args = (orgId: string, userId: string, email: string) => ({
  invitation: { email, role: 'member', organizationId: orgId, inviterId: userId, teamIds: [] },
  inviter: { id: userId, email: `${userId}@example.com` },
  organization: { id: orgId, name: 'Acme', slug: 'acme' },
});

async function invite(orgId: string, userId: string, email: string) {
  try { return { ok: true as const, res: await hooks.beforeCreateInvitation(args(orgId, userId, email)) }; }
  catch (e: any) { return { ok: false as const, e }; }
}

beforeEach(() => { __resetBucketsForTest(); inviterRows = [{ emailVerified: true }]; });

describe('beforeCreateInvitation takes the invite send budgets', () => {
  test('an ordinary invitation gets the dashboard-shaped inv_<ulid> id, as before', async () => {
    const r = await invite('org_a', 'usr_a', 'new@example.com');
    expect(r.ok).toBe(true);
    expect((r as any).res.data.id).toMatch(/^inv_[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  test(`one org inviting one mailbox is refused after ${INVITE_SEND_LIMITS.orgMailbox.burst}, with the /v1 code`, async () => {
    for (let i = 0; i < INVITE_SEND_LIMITS.orgMailbox.burst; i++) {
      expect((await invite('org_b', 'usr_b', 'victim@example.com')).ok).toBe(true);
    }
    const r = await invite('org_b', 'usr_b', 'victim@example.com');
    expect(r.ok).toBe(false);
    const e = (r as any).e;
    expect(e.statusCode).toBe(429);
    expect(e.body.code).toBe('invite_rate_limited');
    expect(Number(e.headers['retry-after'])).toBeGreaterThan(0);
  });

  test('a +tag variant is the same mailbox (folded like /v1)', async () => {
    for (let i = 0; i < INVITE_SEND_LIMITS.orgMailbox.burst; i++) await invite('org_c', 'usr_c', `ab+${i}@gmail.com`);
    expect((await invite('org_c', 'usr_c', 'a.b@gmail.com')).ok).toBe(false);
  });

  test('re-creating orgs does not reset the inviter', async () => {
    let sent = 0;
    for (let org = 0; org < 2; org++) {
      for (let i = 0; i < INVITE_SEND_LIMITS.org.burst; i++) {
        if ((await invite(`org_r${org}`, 'usr_recycler', `r${org}_${i}@example.com`)).ok) sent++;
      }
    }
    expect(sent).toBe(INVITE_SEND_LIMITS.inviter.burst);
  });

  test('the two routes share one budget: a /v1 send counts against better-auth', async () => {
    const { takeInviteSend } = await import('./invites');
    for (let i = 0; i < INVITE_SEND_LIMITS.orgMailbox.burst; i++) {
      expect(takeInviteSend('org_d', 'usr_d', 'shared@example.com').ok).toBe(true);
    }
    expect((await invite('org_d', 'usr_d', 'shared@example.com')).ok).toBe(false);
  });
});

describe('beforeCreateInvitation refuses an unverified inviter', () => {
  test('403 email_unverified, the /v1 code, for an unverified or missing inviter', async () => {
    for (const rows of [[{ emailVerified: false }], []]) {
      inviterRows = rows;
      const r = await invite('org_u', 'usr_u', 'new@example.com');
      expect(r.ok).toBe(false);
      expect((r as any).e.statusCode).toBe(403);
      expect((r as any).e.body).toEqual({ message: 'verify your email address before inviting members', code: 'email_unverified' });
    }
  });

  test('a refused send spends no budget', async () => {
    inviterRows = [{ emailVerified: false }];
    for (let i = 0; i < INVITE_SEND_LIMITS.orgMailbox.burst + 2; i++) await invite('org_v', 'usr_v', 'once@example.com');
    inviterRows = [{ emailVerified: true }];
    for (let i = 0; i < INVITE_SEND_LIMITS.orgMailbox.burst; i++) {
      expect((await invite('org_v', 'usr_v', 'once@example.com')).ok).toBe(true);
    }
  });
});

describe('the library contract the hook relies on', () => {
  const src = readFileSync(
    new URL('../node_modules/better-auth/dist/plugins/organization/routes/crud-invites.mjs', import.meta.url), 'utf8');

  test('better-auth passes { invitation, inviter, organization } and merges the returned data', () => {
    const at = src.indexOf('organizationHooks.beforeCreateInvitation({');
    expect(at).toBeGreaterThan(-1);
    const call = src.slice(at, at + 400);
    for (const k of ['invitation:', 'inviter:', 'organization']) expect(call).toContain(k);
    // The inviter is the session user, whose id the verified check reads.
    expect(call).toContain('inviter: session.user');
    expect(call).toContain('response.data');
  });

  test('a resend returns before the hook, so it is never charged as a new send', () => {
    const resendAt = src.indexOf('if (alreadyInvited.length && ctx.body.resend) {');
    const hookAt = src.indexOf('organizationHooks.beforeCreateInvitation({');
    expect(resendAt).toBeGreaterThan(-1);
    expect(resendAt).toBeLessThan(hookAt);
    expect(src.slice(resendAt, hookAt)).toContain('return ctx.json(updatedInvitation)');
  });

  test('the /v1 path never calls into better-auth, so it is not charged twice', () => {
    const invites = readFileSync(new URL('./invites.ts', import.meta.url), 'utf8');
    expect(invites).not.toContain('createInvitation');
    expect(invites).not.toContain('auth.api');
    expect(invites).toContain('tx.insert(bauthInvitation)');
  });
});
